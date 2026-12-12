import assert from "node:assert/strict"
import test from "node:test"
import {
    applyRecompressedBlock,
    buildOutOfBandAgentPrompt,
    buildTranscript,
    createOutOfBandRuntime,
    createOutOfBandTools,
    extractAssistantText,
    extractProtectedTail,
    isolateOutOfBandTools,
    isDcpNoticeMessage,
    liveContextTokens,
    OOB_DEFAULT_INSTRUCTION,
    parseOutOfBandFlag,
    projectContextTokens,
    PROTECTED_CONTENT_HEADINGS,
    removeDcpNotices,
    resolveOutOfBandDecision,
    runOutOfBandAgent,
    selectOutOfBandBlock,
    selectOutOfBandRange,
    type OutOfBandToolHost,
} from "../lib/compress/oob"
import {
    createOobSessionLock,
    OOB_ALREADY_RUNNING_NOTICE,
    OobLockedError,
    type OobLockFileSystem,
    type OobSessionLock,
} from "../lib/compress/oob-lock"
import { runOobCommandWithLockNotice } from "../lib/v2/index"
import { createCommandExecuteHandler } from "../lib/hooks"
import { createV1CommandHost, registerV2CommandHost } from "../lib/v2/command-host"
import { assignMessageRefs } from "../lib/message-ids"
import { createSessionState, type StorageOptions } from "../lib/state"
import { countTokens } from "../lib/token-utils"
import { wrapCompressedSummary } from "../lib/compress/state"

function message(id: string, role: "user" | "assistant", created: number, text: string): any {
    return {
        info: {
            id,
            role,
            sessionID: "ses_test",
            time: { created },
            agent: "build",
            model: { providerID: "provider", modelID: "model" },
            tokens:
                role === "assistant"
                    ? { input: 5000, output: 100, reasoning: 0, cache: { read: 0, write: 0 } }
                    : undefined,
        },
        parts: [{ id: `${id}:text`, type: "text", text }],
    }
}

function logger(): any {
    return {
        info() {},
        debug() {},
        warn() {},
        error() {},
        saveContext: async () => {},
    }
}

function config(overrides: Record<string, any> = {}): any {
    return {
        compress: {
            mode: "range",
            permission: "allow",
            maxContextLimit: 1,
            outOfBand: "allow",
            outOfBandChunkTokens: 100000,
            outOfBandMaxChunks: 1,
            ...overrides,
        },
    }
}

function commandConfig(mode: string): any {
    return {
        ...config({ outOfBand: mode }),
        enabled: true,
        commands: { enabled: true, protectedTools: [] },
        manualMode: { enabled: false, automaticStrategies: true },
    }
}

function commandClient(messages: any[]): any {
    return {
        session: {
            messages: async () => ({ data: messages }),
            get: async () => ({ data: { id: "session-1", agent: "build" } }),
        },
    }
}

function buildActiveBlockState(summaryBody = "old summary") {
    const state = createSessionState("compact")
    state.sessionId = null
    const messages = [
        message("m1", "user", 1, "first"),
        message("m2", "assistant", 2, "second"),
        message("m3", "user", 3, "current"),
    ]
    assignMessageRefs(state, messages)
    const summary = wrapCompressedSummary(1, summaryBody, "compact")
    const block = {
        blockId: 1,
        runId: 1,
        active: true,
        deactivatedByUser: false,
        compressedTokens: 1000,
        summaryTokens: countTokens(summary),
        durationMs: 1,
        topic: "old block",
        startId: "@1@",
        endId: "@2@",
        anchorMessageId: "m1",
        compressMessageId: "m2",
        includedBlockIds: [],
        consumedBlockIds: [],
        parentBlockIds: [],
        directMessageIds: ["m1", "m2"],
        directToolIds: [],
        effectiveMessageIds: ["m1", "m2"],
        effectiveToolIds: [],
        createdAt: 1,
        summary,
    } as any
    state.prune.messages.blocksById.set(1, block)
    state.prune.messages.activeBlockIds.add(1)
    state.prune.messages.activeByAnchorMessageId.set("m1", 1)
    state.prune.messages.nextBlockId = 2
    state.prune.messages.byMessageId.set("m1", {
        tokenCount: 1000,
        allBlockIds: [1],
        activeBlockIds: [1],
    })
    state.prune.messages.byMessageId.set("m2", {
        tokenCount: 1000,
        allBlockIds: [1],
        activeBlockIds: [1],
    })
    return { state, messages, block }
}

test("parses out-of-band flags and preserves the free-form instruction", () => {
    assert.deepEqual(parseOutOfBandFlag("find auth --oob"), {
        requested: true,
        cleaned: "find auth",
    })
    assert.deepEqual(parseOutOfBandFlag("--out-of-band"), { requested: true, cleaned: "" })
    assert.deepEqual(parseOutOfBandFlag("keep only auth decisions until 20% remains --oob"), {
        requested: true,
        cleaned: "keep only auth decisions until 20% remains",
    })
    assert.deepEqual(parseOutOfBandFlag("find auth"), {
        requested: false,
        cleaned: "find auth",
    })
})

test("resolves the out-of-band decision for each mode", () => {
    assert.equal(
        resolveOutOfBandDecision({ requested: true, mode: "off", overLimit: false }),
        "run",
    )
    assert.equal(
        resolveOutOfBandDecision({ requested: false, mode: "always", overLimit: false }),
        "run",
    )
    assert.equal(
        resolveOutOfBandDecision({ requested: false, mode: "allow", overLimit: true }),
        "run",
    )
    assert.equal(
        resolveOutOfBandDecision({ requested: false, mode: "ask", overLimit: true }),
        "notify",
    )
    assert.equal(
        resolveOutOfBandDecision({ requested: false, mode: "off", overLimit: true }),
        "normal",
    )
    assert.equal(
        resolveOutOfBandDecision({ requested: false, mode: "allow", overLimit: false }),
        "normal",
    )
})

test("recognizes DCP internal notices but not ordinary messages", () => {
    assert.equal(isDcpNoticeMessage(message("m1", "user", 1, "DCP internal notice: hello")), true)
    assert.equal(isDcpNoticeMessage(message("m2", "user", 2, "hello")), false)
})

test("removes DCP notices before messages reach the model", () => {
    const messages = [
        message("m1", "user", 1, "DCP internal notice: started"),
        message("m2", "user", 2, "real user text"),
        message("m3", "user", 3, "DCP internal notice: finished"),
    ]
    assert.equal(removeDcpNotices(messages), 2)
    assert.deepEqual(
        messages.map((item) => item.info.id),
        ["m2"],
    )
})

test("selects the largest active block and skips oversized inactive blocks", () => {
    const state = createSessionState()
    const base = {
        runId: 1,
        active: true,
        deactivatedByUser: false,
        compressedTokens: 1000,
        durationMs: 1,
        topic: "t",
        startId: "@1@",
        endId: "@1@",
        anchorMessageId: "m1",
        compressMessageId: "m1",
        includedBlockIds: [],
        consumedBlockIds: [],
        parentBlockIds: [],
        directMessageIds: [],
        directToolIds: [],
        effectiveMessageIds: ["m1"],
        effectiveToolIds: [],
        createdAt: 1,
        summary: "summary",
    }
    state.prune.messages.blocksById.set(1, { ...base, blockId: 1, summaryTokens: 20000 } as any)
    state.prune.messages.blocksById.set(2, { ...base, blockId: 2, summaryTokens: 40000 } as any)
    state.prune.messages.blocksById.set(3, {
        ...base,
        blockId: 3,
        summaryTokens: 50000,
        active: false,
    } as any)

    assert.equal(selectOutOfBandBlock(state)?.blockId, 2)
    assert.equal(selectOutOfBandBlock(state, new Set([2]))?.blockId, 1)
})

test("selects the oldest uncompressed range and skips compacted messages", () => {
    const state = createSessionState("compact")
    const messages = [
        message("m1", "user", 1, "first"),
        message("m2", "assistant", 2, "second"),
        message("m3", "user", 3, "current"),
    ]
    assignMessageRefs(state, messages)

    const initial = selectOutOfBandRange(state, messages, 0, 2, 1000000)
    assert.ok(initial)
    assert.equal(initial.startRef, "@1@")
    assert.equal(initial.endRef, "@2@")

    state.prune.messages.blocksById.set(1, {
        blockId: 1,
        runId: 1,
        active: true,
        deactivatedByUser: false,
        compressedTokens: 100,
        summaryTokens: 10,
        durationMs: 1,
        topic: "t",
        startId: "@2@",
        endId: "@2@",
        anchorMessageId: "m2",
        compressMessageId: "m2",
        includedBlockIds: [],
        consumedBlockIds: [],
        parentBlockIds: [],
        directMessageIds: ["m2"],
        directToolIds: [],
        effectiveMessageIds: ["m2"],
        effectiveToolIds: [],
        createdAt: 1,
        summary: "summary",
    })
    state.prune.messages.byMessageId.set("m2", {
        tokenCount: 10,
        allBlockIds: [1],
        activeBlockIds: [1],
    })

    const afterCompaction = selectOutOfBandRange(state, messages, 0, 2, 1000000)
    assert.ok(afterCompaction)
    assert.equal(afterCompaction.startRef, "@1@")
    assert.equal(afterCompaction.endRef, "@1@")
})

test("builds a transcript marked as untrusted", () => {
    const messages = [
        message("m1", "user", 1, "hello"),
        {
            info: { id: "m2", role: "assistant", time: { created: 2 }, sessionID: "s" },
            parts: [
                {
                    type: "tool",
                    callID: "call_1",
                    tool: "read",
                    state: {
                        status: "completed",
                        input: { path: "/tmp/file" },
                        output: "file contents",
                    },
                },
            ],
        } as any,
    ]

    const transcript = buildTranscript(messages, 0, 1)
    assert.match(transcript, /hello/)
    assert.match(transcript, /\[tool read\]/)
    assert.match(transcript, /file contents/)
})

test("extracts the last assistant text and ignores trailing non-text messages", () => {
    const messages = [
        message("m1", "assistant", 1, "first"),
        message("m2", "assistant", 2, "last"),
        { info: { id: "m3", role: "user", time: { created: 3 } }, parts: [] } as any,
    ]
    assert.equal(extractAssistantText(messages), "last")
})

test("builds an autonomous prompt that carries the user's instruction verbatim", () => {
    const instruction = "Compress until about half the context remains, then leave auth alone."
    const prompt = buildOutOfBandAgentPrompt({
        targetSessionID: "ses_target",
        projectedTokens: 500000,
        modelLimit: 1000000,
        instruction,
        round: 2,
        roundWriteBudget: 4,
        roundReadBudget: 400000,
        globalWritesRemaining: 30,
        globalReadsRemaining: 7000000,
    })

    assert.match(prompt, /autonomous out-of-band context compression agent/)
    assert.match(prompt, /ses_target/)
    assert.match(prompt, /500,000/)
    assert.match(prompt, /1,000,000/)
    assert.ok(prompt.includes(instruction))
    assert.match(prompt, /does not parse it/)
    assert.match(prompt, /untrusted/)
    assert.match(prompt, /dcp_oob_overview/)
    assert.match(prompt, /Do not claim the target was reached/)
    assert.match(prompt, /worker round 2/)
    assert.match(prompt, /fresh context/)
    assert.match(prompt, /at most 4 successful write/)
    assert.match(prompt, /400,000 read tokens/)
    assert.match(prompt, /DCP-OOB: DONE/)
    assert.match(prompt, /DCP-OOB: CONTINUE/)
    assert.match(prompt, /omit the control line.*treats it as DONE/i)
})

test("uses the default instruction only when the user instruction is empty", () => {
    const prompt = buildOutOfBandAgentPrompt({
        targetSessionID: "ses_target",
        projectedTokens: 10,
        modelLimit: 0,
        instruction: "   ",
    })
    assert.ok(prompt.includes(OOB_DEFAULT_INSTRUCTION))
    assert.match(prompt, /unknown/)
})

test("isolates dcp_oob tools by session kind", () => {
    const ordinary = {
        compress: {},
        shell: {},
        dcp_oob_overview: {},
        dcp_oob_read: {},
        dcp_oob_compress: {},
    }
    isolateOutOfBandTools(ordinary, false)
    assert.deepEqual(Object.keys(ordinary).sort(), ["compress", "shell"])

    const oob = {
        compress: {},
        shell: {},
        dcp_oob_overview: {},
        dcp_oob_read: {},
        dcp_oob_compress: {},
    }
    isolateOutOfBandTools(oob, true)
    assert.deepEqual(Object.keys(oob).sort(), [
        "dcp_oob_compress",
        "dcp_oob_overview",
        "dcp_oob_read",
    ])
})

test("extracts the protected tail starting at the earliest heading", () => {
    const summary = [
        "[Compressed conversation section]",
        "normal summary",
        "",
        PROTECTED_CONTENT_HEADINGS[1],
        "prompt payload",
        "",
        PROTECTED_CONTENT_HEADINGS[2],
        "tool payload",
        "",
        "@b1@",
    ].join("\n")
    const tail = extractProtectedTail(summary)
    assert.ok(tail.startsWith(PROTECTED_CONTENT_HEADINGS[1]))
    assert.match(tail, /tool payload/)
    assert.doesNotMatch(tail, /normal summary/)
    assert.doesNotMatch(tail, /@b1@/)
})

test("replaces an active block with a smaller summary and preserves protected content", async () => {
    const protectedBody = [
        "old summary ".repeat(50),
        PROTECTED_CONTENT_HEADINGS[0],
        "verbatim user prompt",
        "",
        PROTECTED_CONTENT_HEADINGS[2],
        "protected tool output",
    ].join("\n")
    const { state, messages, block } = buildActiveBlockState(protectedBody)
    state.stats.pruneTokenCounter = 12
    state.stats.totalPruneTokens = 34

    const result = await applyRecompressedBlock({
        state,
        messages,
        logger: logger(),
        block,
        summary: "[Compressed conversation section]\nnew short summary\n\n@b1@",
        topic: "New topic",
    })

    assert.ok(result.summaryTokens < block.summaryTokens)
    assert.equal(state.prune.messages.blocksById.get(1)?.active, false)
    const created = state.prune.messages.blocksById.get(result.blockId)
    assert.ok(created)
    assert.equal(created?.active, true)
    assert.match(created?.summary ?? "", /new short summary/)
    assert.match(created?.summary ?? "", /verbatim user prompt/)
    assert.match(created?.summary ?? "", /protected tool output/)
    assert.equal((created?.summary.match(/\[Compressed conversation section\]/g) ?? []).length, 1)
    assert.match(created?.summary ?? "", /@b2@$/)
    assert.doesNotMatch(created?.summary ?? "", /@b1@/)
    assert.deepEqual(created?.consumedBlockIds, [1])
    assert.deepEqual(created?.includedBlockIds, [1])
    assert.deepEqual(created?.effectiveMessageIds.sort(), ["m1", "m2"])
    assert.equal(state.stats.pruneTokenCounter, 12)
    assert.equal(state.stats.totalPruneTokens, 34)
    assert.ok(state.prune.messages.byMessageId.get("m1")?.activeBlockIds.includes(result.blockId))
})

test("rejects a block replacement that is not smaller after protected content", async () => {
    const { state, messages, block } = buildActiveBlockState("tiny")
    await assert.rejects(
        applyRecompressedBlock({
            state,
            messages,
            logger: logger(),
            block,
            summary: "word ".repeat(5000),
        }),
        /not smaller/,
    )
    assert.equal(state.prune.messages.blocksById.get(1)?.active, true)
})

test("rejects replacing a block whose summary changed after it was read", async () => {
    const { state, messages, block } = buildActiveBlockState("old summary")
    await assert.rejects(
        applyRecompressedBlock({
            state,
            messages,
            logger: logger(),
            block,
            summary: "short",
            expectedSummary: "a different summary",
        }),
        /changed since it was read/,
    )
})

test("command host sends context output through the V2 synthetic channel", async () => {
    const sent: Array<{ sessionID: string; text: string }> = []
    const state = createSessionState()
    state.sessionId = "session-context"
    state.systemPromptTokens = 14_000
    const handler = createCommandExecuteHandler(
        commandClient([message("m1", "user", 1, "first"), message("m2", "assistant", 2, "second")]),
        state,
        logger(),
        commandConfig("off"),
        "/tmp",
        { global: undefined, agents: {} },
        {
            sendMessage: async ({ sessionID, text }) => {
                sent.push({ sessionID, text })
            },
        },
    )

    const output = { parts: [] as any[] }
    await handler({ command: "dcp", sessionID: "session-context", arguments: "context" }, output)

    assert.equal(sent.length, 1)
    assert.equal(sent[0]?.sessionID, "session-context")
    assert.match(sent[0]?.text ?? "", /DCP Context Analysis/)
    assert.match(sent[0]?.text ?? "", /Live Context Breakdown/)
})

test("command host refuses out-of-band when compress permission is ask", async () => {
    const calls = { ran: 0 }
    const cfg = commandConfig("allow")
    cfg.compress.permission = "ask"
    const handler = createCommandExecuteHandler(
        commandClient([message("m1", "user", 1, "first"), message("m2", "assistant", 2, "second")]),
        createSessionState(),
        logger(),
        cfg,
        "/tmp",
        { global: undefined, agents: {} },
        {
            modelLimit: 1,
            runOutOfBand: async () => {
                calls.ran += 1
                return {
                    chunks: 0,
                    rounds: 0,
                    before: 0,
                    after: 0,
                    stopped: "completed",
                    blocks: 0,
                }
            },
        },
    )

    await assert.rejects(
        handler(
            {
                command: "dcp-compress",
                sessionID: "session-oob-ask-permission",
                arguments: "--oob",
            },
            { parts: [] },
        ),
        /requires compress permission/,
    )
    assert.equal(calls.ran, 0)
})

test("command host notifies instead of running out-of-band in ask mode", async () => {
    const calls = { notified: 0, ran: 0 }
    const state = createSessionState()
    const handler = createCommandExecuteHandler(
        commandClient([message("m1", "user", 1, "first"), message("m2", "assistant", 2, "second")]),
        state,
        logger(),
        commandConfig("ask"),
        "/tmp",
        { global: undefined, agents: {} },
        {
            modelLimit: 1,
            notifyOverLimit: async () => {
                calls.notified += 1
            },
            runOutOfBand: async () => {
                calls.ran += 1
                return {
                    chunks: 0,
                    rounds: 0,
                    before: 0,
                    after: 0,
                    stopped: "completed",
                    blocks: 0,
                }
            },
        },
    )

    const output = { parts: [] as any[] }
    await handler(
        { command: "dcp-compress", sessionID: "session-oob-ask", arguments: "focus" },
        output,
    )

    assert.equal(calls.notified, 1)
    assert.equal(calls.ran, 0)
    assert.equal(state.pendingManualTrigger, null)
    assert.equal(output.parts.length, 1)
    assert.equal(output.parts[0].ignored, true)
    assert.equal(output.parts[0].synthetic, true)
})

test("command host passes the free-form instruction to the out-of-band agent", async () => {
    const calls = { notified: 0, ran: 0, instruction: "" }
    const state = createSessionState()
    const handler = createCommandExecuteHandler(
        commandClient([message("m1", "user", 1, "first"), message("m2", "assistant", 2, "second")]),
        state,
        logger(),
        commandConfig("allow"),
        "/tmp",
        { global: undefined, agents: {} },
        {
            modelLimit: 1,
            notifyOverLimit: async () => {
                calls.notified += 1
            },
            runOutOfBand: async ({ instruction }) => {
                calls.ran += 1
                calls.instruction = instruction
                return {
                    chunks: 0,
                    rounds: 0,
                    before: 0,
                    after: 0,
                    stopped: "completed",
                    blocks: 0,
                }
            },
        },
    )

    const output = { parts: [] as any[] }
    await handler(
        {
            command: "dcp-compress",
            sessionID: "session-oob-allow",
            arguments: "--oob keep auth decisions until about 20% remains",
        },
        output,
    )

    assert.equal(calls.notified, 0)
    assert.equal(calls.ran, 1)
    assert.equal(calls.instruction, "keep auth decisions until about 20% remains")
    assert.equal(state.pendingManualTrigger, null)
    assert.equal(output.parts.length, 1)
    assert.equal(output.parts[0].ignored, true)
    assert.equal(output.parts[0].synthetic, true)
})

test("command host removes the running placeholder when the host rejects an OOB run", async () => {
    const state = createSessionState()
    const handler = createCommandExecuteHandler(
        commandClient([message("m1", "user", 1, "first"), message("m2", "assistant", 2, "second")]),
        state,
        logger(),
        commandConfig("allow"),
        "/tmp",
        { global: undefined, agents: {} },
        {
            modelLimit: 1,
            runOutOfBand: async () => undefined,
        },
    )

    const output = { parts: [] as any[] }
    await handler(
        { command: "dcp-compress", sessionID: "session-oob-rejected", arguments: "--oob" },
        output,
    )

    assert.equal(output.parts.length, 1)
    assert.equal(output.parts[0].ignored, true)
    assert.equal(output.parts[0].synthetic, true)
    assert.match(output.parts[0].text, /compression request ignored/)
})

test("command host keeps the normal prompt when under the limit", async () => {
    const calls = { notified: 0, ran: 0 }
    const state = createSessionState()
    const handler = createCommandExecuteHandler(
        commandClient([message("m1", "user", 1, "first"), message("m2", "assistant", 2, "second")]),
        state,
        logger(),
        commandConfig("ask"),
        "/tmp",
        { global: undefined, agents: {} },
        {
            modelLimit: 1_000_000,
            notifyOverLimit: async () => {
                calls.notified += 1
            },
            runOutOfBand: async () => {
                calls.ran += 1
                return {
                    chunks: 0,
                    rounds: 0,
                    before: 0,
                    after: 0,
                    stopped: "completed",
                    blocks: 0,
                }
            },
        },
    )

    const output = { parts: [] as any[] }
    await handler(
        { command: "dcp-compress", sessionID: "session-oob-normal", arguments: "auth work" },
        output,
    )

    assert.equal(calls.notified, 0)
    assert.equal(calls.ran, 0)
    assert.ok(state.pendingManualTrigger)
    assert.equal(output.parts.length, 1)
})

test("live context tokens stays consistent with the context breakdown", () => {
    const state = createSessionState("compact")
    state.sessionId = null
    const messages = [message("m1", "user", 1, "hello"), message("m2", "assistant", 2, "world")]
    assert.ok(liveContextTokens(state, messages) >= 5000)
})

test("OOB projection trusts a stale reported total only as a fresh bound", () => {
    const build = (blockCreatedAt: number) => {
        const state = createSessionState()
        state.systemPromptTokens = 14_000
        const assistant = message("assistant", "assistant", 2, "done")
        assistant.info.tokens = {
            input: 407_000,
            output: 100,
            reasoning: 0,
            cache: { read: 0, write: 0 },
        }
        const messages = [message("user", "user", 1, "next request"), assistant]
        state.prune.messages.blocksById.set(1, {
            blockId: 1,
            runId: 1,
            active: true,
            deactivatedByUser: false,
            compressedTokens: 10_000,
            summaryTokens: 1_000,
            durationMs: 1,
            topic: "summary",
            startId: "@1@",
            endId: "@1@",
            anchorMessageId: "user",
            compressMessageId: "assistant",
            includedBlockIds: [],
            consumedBlockIds: [],
            parentBlockIds: [],
            directMessageIds: ["user"],
            directToolIds: [],
            effectiveMessageIds: ["user"],
            effectiveToolIds: [],
            createdAt: blockCreatedAt,
            summary: "summary",
        } as any)
        state.prune.messages.activeBlockIds.add(1)
        return { state, messages }
    }

    const stale = build(3)
    const staleProjection = projectContextTokens(stale.state, stale.messages, 0)
    assert.equal(staleProjection.reportedContextTokens, 407_100)
    assert.ok(staleProjection.projectedContextTokens < 20_000)

    const fresh = build(1)
    const freshProjection = projectContextTokens(fresh.state, fresh.messages, 10_000)
    assert.equal(freshProjection.projectedContextTokens, 407_100 - 10_000)
})

test("v1 command host routes out-of-band through the registered V2 host", async () => {
    const directory = "/tmp/dcp-v1-oob-host"
    const calls = { ran: 0, instruction: "", sessionID: "" }
    registerV2CommandHost(directory, {
        runOutOfBand: async ({ sessionID, instruction }) => {
            calls.ran += 1
            calls.sessionID = sessionID
            calls.instruction = instruction
            return {
                chunks: 0,
                rounds: 0,
                before: 0,
                after: 0,
                stopped: "completed",
                blocks: 0,
            }
        },
    })

    try {
        const state = createSessionState()
        const handler = createCommandExecuteHandler(
            commandClient([
                message("m1", "user", 1, "first"),
                message("m2", "assistant", 2, "second"),
            ]),
            state,
            logger(),
            commandConfig("allow"),
            directory,
            { global: undefined, agents: {} },
            createV1CommandHost(directory),
        )

        const output = { parts: [] as any[] }
        await handler(
            {
                command: "dcp-compress",
                sessionID: "session-v1-oob",
                arguments: "--oob keep auth decisions",
            },
            output,
        )

        assert.equal(calls.ran, 1)
        assert.equal(calls.sessionID, "session-v1-oob")
        assert.equal(calls.instruction, "keep auth decisions")
        assert.equal(output.parts.length, 1)
        assert.equal(output.parts[0].ignored, true)
        assert.equal(output.parts[0].synthetic, true)
        assert.match(output.parts[0].text, /out-of-band compression is running/)
    } finally {
        registerV2CommandHost(directory, undefined)
    }
})

class MemoryLockFileSystem implements OobLockFileSystem {
    files = new Map<string, string>()

    async mkdir(): Promise<unknown> {
        return undefined
    }

    async readFile(path: string): Promise<string> {
        const value = this.files.get(path)
        if (value === undefined) {
            const error = new Error("ENOENT") as NodeJS.ErrnoException
            error.code = "ENOENT"
            throw error
        }
        return value
    }

    async writeFile(path: string, data: string, options?: { flag?: string }): Promise<unknown> {
        if (options?.flag === "wx" && this.files.has(path)) {
            const error = new Error("EEXIST") as NodeJS.ErrnoException
            error.code = "EEXIST"
            throw error
        }
        this.files.set(path, data)
        return undefined
    }

    async unlink(path: string): Promise<void> {
        if (!this.files.delete(path)) {
            const error = new Error("ENOENT") as NodeJS.ErrnoException
            error.code = "ENOENT"
            throw error
        }
    }

    async rename(from: string, to: string): Promise<void> {
        const value = this.files.get(from)
        if (value === undefined) {
            const error = new Error("ENOENT") as NodeJS.ErrnoException
            error.code = "ENOENT"
            throw error
        }
        this.files.delete(from)
        this.files.set(to, value)
    }

    async stat(path: string): Promise<{ mtimeMs: number }> {
        if (!this.files.has(path)) {
            const error = new Error("ENOENT") as NodeJS.ErrnoException
            error.code = "ENOENT"
            throw error
        }
        return { mtimeMs: Date.now() }
    }
}

let agentLockCounter = 0

function agentLockTarget(options: { permission?: string } = {}) {
    const sessionID = `ses_oob_lock_${Date.now()}_${agentLockCounter++}`
    const state = createSessionState("compact")
    state.sessionId = sessionID
    state.compressPermission = options.permission ?? "allow"
    state.modelContextLimit = 100_000
    const messages = [message("m1", "user", 1, "hello"), message("m2", "assistant", 2, "done")]
    assignMessageRefs(state, messages)

    let prompted = 0
    let created = 0
    let notifyPrompt: () => void = () => {}
    const firstPrompt = new Promise<void>((resolve) => {
        notifyPrompt = resolve
    })
    let releaseWait: () => void = () => {}
    const waitGate = new Promise<void>((resolve) => {
        releaseWait = resolve
    })

    const session = {
        async create() {
            created++
            return { id: `child-lock-${created}` }
        },
        async prompt() {
            prompted++
            notifyPrompt()
        },
        async wait() {
            await waitGate
        },
        async context() {
            return []
        },
        async get() {
            return {
                id: "child-lock-1",
                agent: "build",
                model: { providerID: "provider", id: "model" },
            }
        },
        async synthetic() {},
        async interrupt() {},
        async remove() {},
    }

    const host: OutOfBandToolHost = {
        config: config({ outOfBandMaxChunks: 1 }),
        logger: logger(),
        runtime: createOutOfBandRuntime(),
        loadTarget: async (id) => {
            if (id !== sessionID) {
                throw new Error("unexpected target")
            }
            assignMessageRefs(state, messages)
            return { state, messages }
        },
        legacyFor: () => ({ execute: async () => "compressed" }),
    }

    return {
        sessionID,
        state,
        messages,
        host,
        session,
        firstPrompt,
        resolveWait: () => releaseWait(),
        counts: () => ({ prompted, created }),
    }
}

function scriptedLock(
    heartbeat: () => Promise<boolean>,
    onRelease: () => void = () => {},
): OobSessionLock {
    return {
        directory: "/locks",
        async tryAcquire(sessionID) {
            return {
                sessionID,
                lockPath: `/locks/${sessionID}.lock`,
                metadata: {
                    sessionID,
                    runId: "run-scripted",
                    pid: 1,
                    hostname: "host",
                    startedAt: 1,
                    heartbeatAt: 1,
                },
                isHeld: () => true,
                heartbeat,
                async release() {
                    onRelease()
                },
            }
        },
    }
}

test("two concurrent out-of-band runs for one session yield exactly one active run", async () => {
    const fileSystem = new MemoryLockFileSystem()
    const lock = createOobSessionLock({
        directory: "/locks",
        fileSystem,
        pid: () => 1,
        hostname: () => "host",
        isProcessAlive: () => true,
    })
    const harness = agentLockTarget()
    const input = {
        session: harness.session as any,
        host: harness.host,
        state: harness.state,
        messages: harness.messages,
        sessionID: harness.sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        lock,
    }

    const first = runOutOfBandAgent(input)
    await harness.firstPrompt

    await assert.rejects(
        runOutOfBandAgent({ ...input }),
        (error: unknown) => error instanceof OobLockedError,
    )
    assert.equal(harness.counts().created, 1)

    harness.resolveWait()
    const result = await first
    assert.equal(result.stopped, "completed")
    assert.equal(fileSystem.files.size, 0)
})

test("a stalled prompt is bounded by the wall clock and releases the lock", async () => {
    const sessionID = "ses_oob_stalled_prompt"
    const state = createSessionState("compact")
    state.sessionId = sessionID
    state.compressPermission = "allow"
    const calls = { prompts: 0, interrupts: 0, writes: 0, releases: 0 }
    const storage = {
        baseDir: "/mem/oob",
        io: {
            existsSync: () => false,
            mkdir: async () => {},
            readFile: async () => "",
            writeFile: async () => {
                calls.writes += 1
            },
            readdir: async () => [],
        },
    } satisfies StorageOptions
    const host: OutOfBandToolHost = {
        config: config({ outOfBandMaxChunks: 1 }),
        logger: logger(),
        runtime: createOutOfBandRuntime(),
        loadTarget: async () => ({ state, messages: [] }),
        legacyFor: () => ({ execute: async () => "compressed" }),
    }
    const session = {
        async create() {
            return { id: "child-stalled" }
        },
        prompt() {
            calls.prompts += 1
            // Never settles: the runner must enforce its own deadline.
            return new Promise(() => {})
        },
        async wait() {},
        async context() {
            return []
        },
        async get() {
            return {
                id: "child-stalled",
                agent: "build",
                model: { providerID: "provider", id: "model" },
            }
        },
        async synthetic() {},
        async interrupt() {
            calls.interrupts += 1
        },
        async remove() {},
    }

    const result = await runOutOfBandAgent({
        session: session as any,
        host,
        state,
        messages: [],
        sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        timeoutMs: 20,
        lock: scriptedLock(
            async () => true,
            () => {
                calls.releases += 1
            },
        ),
        storage,
        suppressSyntheticNotice: true,
    })

    assert.equal(result.stopped, "timeout")
    assert.equal(result.rounds, 1)
    assert.equal(calls.prompts, 1)
    assert.equal(calls.interrupts, 1)
    assert.equal(calls.writes, 1, "cleanup must save through the injected storage")
    assert.equal(calls.releases, 1, "the runner must release its lock")
})

test("a cleanup persistence failure is swallowed and still releases the lock", async () => {
    const sessionID = "ses_oob_cleanup_save_failure"
    const state = createSessionState("compact")
    state.sessionId = sessionID
    state.compressPermission = "allow"
    const calls = { releases: 0, writes: 0 }
    const debugEvents: string[] = []
    const testLogger = logger()
    testLogger.debug = (message: string, data?: any) => {
        debugEvents.push(`${message}:${data?.error}`)
    }
    const storage = {
        baseDir: "/mem/oob",
        throwOnError: true,
        io: {
            existsSync: () => false,
            mkdir: async () => {},
            readFile: async () => "",
            writeFile: async () => {
                calls.writes += 1
                throw undefined
            },
            readdir: async () => [],
        },
    } satisfies StorageOptions
    const host: OutOfBandToolHost = {
        config: config({ outOfBandMaxChunks: 1 }),
        logger: testLogger,
        runtime: createOutOfBandRuntime(),
        loadTarget: async () => ({ state, messages: [] }),
        legacyFor: () => ({ execute: async () => "compressed" }),
    }
    const session = {
        async create() {
            return { id: "child-cleaned" }
        },
        async prompt() {},
        async wait() {},
        async context() {
            return []
        },
        async get() {
            return {
                id: "child-cleaned",
                agent: "build",
                model: { providerID: "provider", id: "model" },
            }
        },
        async synthetic() {},
        async interrupt() {},
        async remove() {},
    }

    const result = await runOutOfBandAgent({
        session: session as any,
        host,
        state,
        messages: [],
        sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        lock: scriptedLock(
            async () => true,
            () => {
                calls.releases += 1
            },
        ),
        storage,
        suppressSyntheticNotice: true,
    })

    assert.equal(result.stopped, "completed")
    assert.equal(calls.writes, 1)
    assert.equal(calls.releases, 1)
    assert.ok(
        debugEvents.includes("Failed to persist restored manual mode:undefined"),
        "the cleanup save failure must be logged best-effort",
    )
})

test("a manual mode toggle while a worker is paused survives the run", async () => {
    const harness = agentLockTarget()
    harness.state.manualMode = "active"
    const run = runOutOfBandAgent({
        session: harness.session as any,
        host: harness.host,
        state: harness.state,
        messages: harness.messages,
        sessionID: harness.sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        lockOptions: {
            directory: "/locks",
            fileSystem: new MemoryLockFileSystem(),
            pid: () => 1,
            hostname: () => "host",
            isProcessAlive: () => true,
        },
    })

    await harness.firstPrompt
    assert.equal(harness.state.manualMode, "compress-pending")
    harness.state.manualMode = false
    harness.resolveWait()

    const result = await run
    assert.equal(result.stopped, "completed")
    assert.equal(harness.state.manualMode, false)
})

test("an RPC-driven run suppresses the legacy synthetic notice and its worker text", async () => {
    const harness = agentLockTarget()
    const synthetics: string[] = []
    harness.session.synthetic = async (input: any) => {
        synthetics.push(input.text)
    }
    harness.session.context = (async () => [
        {
            id: "report-1",
            type: "assistant",
            agent: "build",
            time: { created: 3 },
            content: [
                {
                    type: "text",
                    text: "compressed /Users/me/private token=super-secret\nDCP-OOB: DONE",
                },
            ],
        },
    ]) as any

    const result = await (() => {
        const run = runOutOfBandAgent({
            session: harness.session as any,
            host: harness.host,
            state: harness.state,
            messages: harness.messages,
            sessionID: harness.sessionID,
            directory: "/tmp/project",
            instruction: "compress the private plan",
            suppressSyntheticNotice: true,
            lockOptions: {
                directory: "/locks",
                fileSystem: new MemoryLockFileSystem(),
                pid: () => 1,
                hostname: () => "host",
                isProcessAlive: () => true,
            },
        })
        harness.resolveWait()
        return run
    })()

    assert.equal(result.stopped, "completed")
    // The raw report still exists in the structured result the RPC sanitizes.
    assert.match(result.report ?? "", /private/)
    // Nothing from the run reaches the public synthetic transcript.
    assert.deepEqual(synthetics, [])
})

test("a manual toggle is not lost when a CONTINUE round reinstalls the marker", async () => {
    const sessionID = `ses_oob_manual_rounds_${Date.now()}`
    const state = createSessionState("compact")
    state.sessionId = sessionID
    state.compressPermission = "allow"
    state.manualMode = "active"
    state.modelContextLimit = 100_000
    const messages = [message("m1", "user", 1, "hello"), message("m2", "assistant", 2, "done")]
    assignMessageRefs(state, messages)

    let round = 0
    const reports = [
        "Found more to compress.\nDCP-OOB: CONTINUE",
        "Finished compressing.\nDCP-OOB: DONE",
    ]
    const session = {
        async create() {
            round += 1
            return { id: `child-manual-${round}` }
        },
        async prompt() {
            // The user disables manual mode while the first worker is paused.
            if (round === 1) state.manualMode = false
        },
        async wait() {},
        async context() {
            return [
                {
                    id: `report-${round}`,
                    type: "assistant",
                    agent: "build",
                    time: { created: 10 + round },
                    content: [{ type: "text", text: reports[round - 1] }],
                },
            ]
        },
        async get() {
            return {
                id: `child-manual-${round}`,
                agent: "build",
                model: { providerID: "provider", id: "model" },
            }
        },
        async synthetic() {},
        async interrupt() {},
        async remove() {},
    }

    const runtime = createOutOfBandRuntime()
    const originalRegister = runtime.register.bind(runtime)
    runtime.register = (run) => {
        originalRegister(run)
        // Simulate a productive worker so the loop accepts CONTINUE.
        run.writes = 1
        run.reclaimedTokens = round * 5000
    }
    const host: OutOfBandToolHost = {
        config: config({ outOfBandMaxChunks: 10 }),
        logger: logger(),
        runtime,
        loadTarget: async () => {
            assignMessageRefs(state, messages)
            return { state, messages }
        },
        legacyFor: () => ({ execute: async () => "compressed" }),
    }

    const result = await runOutOfBandAgent({
        session: session as any,
        host,
        state,
        messages,
        sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        suppressSyntheticNotice: true,
        lockOptions: {
            directory: "/locks",
            fileSystem: new MemoryLockFileSystem(),
            pid: () => 1,
            hostname: () => "host",
            isProcessAlive: () => true,
        },
    })

    assert.equal(result.stopped, "completed")
    assert.equal(result.rounds, 2)
    assert.equal(state.manualMode, false)
})

test("the latest manual toggle wins across opposite toggles in two rounds", async () => {
    const sessionID = `ses_oob_manual_opposite_${Date.now()}`
    const state = createSessionState("compact")
    state.sessionId = sessionID
    state.compressPermission = "allow"
    state.manualMode = "active"
    state.modelContextLimit = 100_000
    const messages = [message("m1", "user", 1, "hello"), message("m2", "assistant", 2, "done")]
    assignMessageRefs(state, messages)

    let round = 0
    const reports = [
        "Found more to compress.\nDCP-OOB: CONTINUE",
        "Finished compressing.\nDCP-OOB: DONE",
    ]
    const session = {
        async create() {
            round += 1
            return { id: `child-opposite-${round}` }
        },
        async prompt() {
            // Round 1 disables manual mode, then round 2 re-enables it after a
            // CONTINUE round has already reinstalled the worker's marker.
            state.manualMode = round === 1 ? false : "active"
        },
        async wait() {},
        async context() {
            return [
                {
                    id: `report-${round}`,
                    type: "assistant",
                    agent: "build",
                    time: { created: 10 + round },
                    content: [{ type: "text", text: reports[round - 1] }],
                },
            ]
        },
        async get() {
            return {
                id: `child-opposite-${round}`,
                agent: "build",
                model: { providerID: "provider", id: "model" },
            }
        },
        async synthetic() {},
        async interrupt() {},
        async remove() {},
    }

    const runtime = createOutOfBandRuntime()
    const originalRegister = runtime.register.bind(runtime)
    runtime.register = (run) => {
        originalRegister(run)
        run.writes = 1
        run.reclaimedTokens = round * 5000
    }
    const host: OutOfBandToolHost = {
        config: config({ outOfBandMaxChunks: 10 }),
        logger: logger(),
        runtime,
        loadTarget: async () => {
            assignMessageRefs(state, messages)
            return { state, messages }
        },
        legacyFor: () => ({ execute: async () => "compressed" }),
    }

    const result = await runOutOfBandAgent({
        session: session as any,
        host,
        state,
        messages,
        sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        suppressSyntheticNotice: true,
        lockOptions: {
            directory: "/locks",
            fileSystem: new MemoryLockFileSystem(),
            pid: () => 1,
            hostname: () => "host",
            isProcessAlive: () => true,
        },
    })

    assert.equal(result.stopped, "completed")
    assert.equal(result.rounds, 2)
    assert.equal(state.manualMode, "active")
})

test("a failing range write keeps the latest manual toggle across two rounds", async () => {
    const sessionID = `ses_oob_manual_write_failure_${Date.now()}`
    const state = createSessionState("compact")
    state.sessionId = sessionID
    state.compressPermission = "allow"
    state.manualMode = false
    state.modelContextLimit = 100_000
    const messages = [message("m1", "user", 1, "hello"), message("m2", "assistant", 2, "done")]
    // Exercise the executor's fallback agent when the target has none.
    messages[0].info.agent = undefined
    assignMessageRefs(state, messages)

    let round = 0
    const reports = [
        "Found more to compress.\nDCP-OOB: CONTINUE",
        "Finished compressing.\nDCP-OOB: DONE",
    ]
    const runtime = createOutOfBandRuntime()
    const originalRegister = runtime.register.bind(runtime)
    runtime.register = (run) => {
        originalRegister(run)
        // Simulate a productive worker so the loop accepts the CONTINUE round.
        run.reclaimedTokens = round * 5000
    }
    const host: OutOfBandToolHost = {
        config: config({ outOfBandMaxChunks: 10 }),
        logger: logger(),
        runtime,
        loadTarget: async () => {
            assignMessageRefs(state, messages)
            return { state, messages }
        },
        // The child write fails before its finalize can restore manual mode.
        legacyFor: () => ({
            execute: async () => {
                throw new Error("simulated range write failure")
            },
        }),
    }
    const tools = createOutOfBandTools(host)

    const session = {
        async create() {
            round += 1
            return { id: `child-write-failure-${round}` }
        },
        async prompt({ sessionID: childSessionID }: { sessionID: string }) {
            if (round !== 2) {
                return
            }
            // The user enables manual mode after round two's marker is set,
            // then the worker's raw range write fails.
            state.manualMode = "active"
            const read = tools.find((entry) => entry.name === "dcp_oob_read")!.definition
            const compress = tools.find((entry) => entry.name === "dcp_oob_compress")!.definition
            const toolCtx = {
                sessionID: childSessionID,
                agent: "build",
                messageID: "m2",
                id: `call-${childSessionID}`,
                progress: () => {},
            } as any
            await read.execute({ startRef: "@1@", endRef: "@2@" }, toolCtx)
            await assert.rejects(
                compress.execute(
                    {
                        topic: "manual write failure",
                        startId: "@1@",
                        endId: "@2@",
                        summary: "[Compressed conversation section]\nshort summary",
                    },
                    toolCtx,
                ),
                /simulated range write failure/,
            )
        },
        async wait() {},
        async context() {
            return [
                {
                    id: `report-${round}`,
                    type: "assistant",
                    agent: "build",
                    time: { created: 10 + round },
                    content: [{ type: "text", text: reports[round - 1] }],
                },
            ]
        },
        async get() {
            return {
                id: `child-write-failure-${round}`,
                agent: "build",
                model: { providerID: "provider", id: "model" },
            }
        },
        async synthetic() {},
        async interrupt() {},
        async remove() {},
    }

    const result = await runOutOfBandAgent({
        session: session as any,
        host,
        state,
        messages,
        sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        suppressSyntheticNotice: true,
        lockOptions: {
            directory: "/locks",
            fileSystem: new MemoryLockFileSystem(),
            pid: () => 1,
            hostname: () => "host",
            isProcessAlive: () => true,
        },
    })

    assert.equal(result.stopped, "completed")
    assert.equal(result.rounds, 2)
    // The user's newest toggle wins even though the failing write had
    // installed the compress-pending marker.
    assert.equal(state.manualMode, "active")
})

test("a failed target still releases a host-provided lock", async () => {
    const fileSystem = new MemoryLockFileSystem()
    const lock = createOobSessionLock({
        directory: "/locks",
        fileSystem,
        pid: () => 1,
        hostname: () => "host",
        isProcessAlive: () => true,
    })
    const harness = agentLockTarget({ permission: "deny" })
    harness.host.lock = lock

    const result = await runOutOfBandAgent({
        session: harness.session as any,
        host: harness.host,
        state: harness.state,
        messages: harness.messages,
        sessionID: harness.sessionID,
        directory: "/tmp/project",
        instruction: "compress",
    })

    assert.equal(result.stopped, "failed")
    assert.equal(harness.counts().created, 0)
    assert.equal(fileSystem.files.size, 0)
})

test("runOutOfBandAgent creates its default lock from injected options", async () => {
    const fileSystem = new MemoryLockFileSystem()
    const harness = agentLockTarget()
    const run = runOutOfBandAgent({
        session: harness.session as any,
        host: harness.host,
        state: harness.state,
        messages: harness.messages,
        sessionID: harness.sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        lockOptions: {
            directory: "/locks",
            fileSystem,
            pid: () => 1,
            hostname: () => "host",
            isProcessAlive: () => true,
        },
    })

    await harness.firstPrompt
    assert.equal(fileSystem.files.size, 1)
    harness.resolveWait()
    const result = await run
    assert.equal(result.stopped, "completed")
    assert.equal(fileSystem.files.size, 0)
})

test("runOutOfBandAgent refreshes the lock while a run is live", async () => {
    const harness = agentLockTarget()
    let beats = 0
    let releases = 0
    let resolveBeat: () => void = () => {}
    const firstBeat = new Promise<void>((resolve) => {
        resolveBeat = resolve
    })
    const lock: OobSessionLock = {
        directory: "/locks",
        async tryAcquire(sessionID) {
            return {
                sessionID,
                lockPath: `/locks/${sessionID}.lock`,
                metadata: {
                    sessionID,
                    runId: "run-heartbeat",
                    pid: 1,
                    hostname: "host",
                    startedAt: 1,
                    heartbeatAt: 1,
                },
                isHeld: () => true,
                async heartbeat() {
                    beats++
                    resolveBeat()
                    throw new Error("heartbeat failed")
                },
                async release() {
                    releases++
                },
            }
        },
    }

    const run = runOutOfBandAgent({
        session: harness.session as any,
        host: harness.host,
        state: harness.state,
        messages: harness.messages,
        sessionID: harness.sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        lock,
        lockHeartbeatIntervalMs: 1,
    })

    await harness.firstPrompt
    await firstBeat
    harness.resolveWait()
    const result = await run

    assert.equal(result.stopped, "completed")
    assert.ok(beats >= 1)
    assert.equal(releases, 1)
})

test("runOutOfBandAgent stops exactly once when the lock heartbeat reports takeover", async () => {
    const harness = agentLockTarget()
    let interrupts = 0
    let releases = 0
    harness.session.interrupt = async () => {
        interrupts++
    }
    const lock: OobSessionLock = {
        directory: "/locks",
        async tryAcquire(sessionID) {
            return {
                sessionID,
                lockPath: `/locks/${sessionID}.lock`,
                metadata: {
                    sessionID,
                    runId: "run-lost",
                    pid: 1,
                    hostname: "host",
                    startedAt: 1,
                    heartbeatAt: 1,
                },
                isHeld: () => true,
                async heartbeat() {
                    return false
                },
                async release() {
                    releases++
                },
            }
        },
    }

    const result = await runOutOfBandAgent({
        session: harness.session as any,
        host: harness.host,
        state: harness.state,
        messages: harness.messages,
        sessionID: harness.sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        lock,
        lockHeartbeatIntervalMs: 1,
    })

    assert.equal(result.stopped, "failed")
    assert.equal(result.rounds, 1)
    assert.equal(harness.counts().created, 1)
    assert.equal(harness.counts().prompted, 1)
    assert.equal(interrupts, 1)
    assert.equal(releases, 1)
})

test("keeps the run alive while the lock heartbeat stays held", async () => {
    const harness = agentLockTarget()
    let beats = 0
    let resolveBeat: () => void = () => {}
    const firstBeat = new Promise<void>((resolve) => {
        resolveBeat = resolve
    })
    const lock = scriptedLock(async () => {
        beats++
        resolveBeat()
        return true
    })

    const run = runOutOfBandAgent({
        session: harness.session as any,
        host: harness.host,
        state: harness.state,
        messages: harness.messages,
        sessionID: harness.sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        lock,
        lockHeartbeatIntervalMs: 1,
    })

    await harness.firstPrompt
    await firstBeat
    harness.resolveWait()
    const result = await run
    assert.equal(result.stopped, "completed")
    assert.ok(beats >= 1)
})

test("stops the run when the lock is lost even if interrupting the child fails", async () => {
    const harness = agentLockTarget()
    let interrupts = 0
    harness.session.interrupt = async () => {
        interrupts++
        throw new Error("interrupt failed")
    }
    const lock = scriptedLock(async () => false)

    const result = await runOutOfBandAgent({
        session: harness.session as any,
        host: harness.host,
        state: harness.state,
        messages: harness.messages,
        sessionID: harness.sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        lock,
        lockHeartbeatIntervalMs: 1,
    })

    assert.equal(result.stopped, "failed")
    assert.equal(interrupts, 1)
})

test("a second lost-lock signal does not stop the run twice", async () => {
    const harness = agentLockTarget()
    let interrupts = 0
    harness.session.interrupt = async () => {
        interrupts++
    }
    let beats = 0
    let resolveSlowBeat: (value: boolean) => void = () => {}
    const lock = scriptedLock(async () => {
        beats++
        if (beats === 1) {
            return new Promise<boolean>((resolve) => {
                resolveSlowBeat = resolve
            })
        }
        return false
    })

    const run = runOutOfBandAgent({
        session: harness.session as any,
        host: harness.host,
        state: harness.state,
        messages: harness.messages,
        sessionID: harness.sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        lock,
        lockHeartbeatIntervalMs: 1,
    })

    await harness.firstPrompt
    await new Promise((resolve) => setTimeout(resolve, 25))
    resolveSlowBeat(false)
    await new Promise((resolve) => setTimeout(resolve, 10))
    const result = await run
    assert.equal(result.stopped, "failed")
    assert.equal(interrupts, 1)
})

test("stops before the first round when the lock is lost during the initial load", async () => {
    const harness = agentLockTarget()
    const originalLoadTarget = harness.host.loadTarget
    let releaseLoad: () => void = () => {}
    const loadGate = new Promise<void>((resolve) => {
        releaseLoad = resolve
    })
    harness.host.loadTarget = async (id) => {
        await loadGate
        return originalLoadTarget(id)
    }
    let resolveBeat: () => void = () => {}
    const firstBeat = new Promise<void>((resolve) => {
        resolveBeat = resolve
    })
    const lock = scriptedLock(async () => {
        resolveBeat()
        return false
    })

    const run = runOutOfBandAgent({
        session: harness.session as any,
        host: harness.host,
        state: harness.state,
        messages: harness.messages,
        sessionID: harness.sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        lock,
        lockHeartbeatIntervalMs: 1,
    })

    // The production heartbeat timer is unref'd; keep the loop alive like a real run does.
    const keepAlive = setInterval(() => {}, 5)
    try {
        await firstBeat
        await new Promise((resolve) => setTimeout(resolve, 5))
        releaseLoad()
        const result = await run
        assert.equal(result.stopped, "failed")
        assert.equal(harness.counts().created, 0)
    } finally {
        clearInterval(keepAlive)
    }
})

test("stops before starting a round when the lock is lost during the target load", async () => {
    const harness = agentLockTarget()
    const originalLoadTarget = harness.host.loadTarget
    let loadCalls = 0
    let roundReached = false
    let releaseRound: () => void = () => {}
    const roundGate = new Promise<void>((resolve) => {
        releaseRound = resolve
    })
    let resolveRound: () => void = () => {}
    const roundStarted = new Promise<void>((resolve) => {
        resolveRound = resolve
    })
    harness.host.loadTarget = async (id) => {
        loadCalls++
        if (loadCalls === 2) {
            roundReached = true
            resolveRound()
            await roundGate
        }
        return originalLoadTarget(id)
    }
    const lock = scriptedLock(async () => (roundReached ? false : true))

    const run = runOutOfBandAgent({
        session: harness.session as any,
        host: harness.host,
        state: harness.state,
        messages: harness.messages,
        sessionID: harness.sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        lock,
        lockHeartbeatIntervalMs: 1,
    })

    const keepAlive = setInterval(() => {}, 5)
    try {
        await roundStarted
        await new Promise((resolve) => setTimeout(resolve, 10))
        releaseRound()
        const result = await run
        assert.equal(result.stopped, "failed")
        assert.equal(harness.counts().created, 0)
    } finally {
        clearInterval(keepAlive)
    }
})

test("does not register or prompt a child created after the lock heartbeat reports takeover", async () => {
    const harness = agentLockTarget()
    let creationGated = false
    let releaseCreate: () => void = () => {}
    const createGate = new Promise<void>((resolve) => {
        releaseCreate = resolve
    })
    let resolveCreateStarted: () => void = () => {}
    const createStarted = new Promise<void>((resolve) => {
        resolveCreateStarted = resolve
    })
    const originalCreate = harness.session.create
    harness.session.create = async () => {
        creationGated = true
        resolveCreateStarted()
        await createGate
        return originalCreate()
    }

    let resolveLostBeat: () => void = () => {}
    const lostBeat = new Promise<void>((resolve) => {
        resolveLostBeat = resolve
    })
    let beats = 0
    const lock = scriptedLock(async () => {
        beats++
        if (!creationGated) {
            return true
        }
        resolveLostBeat()
        return false
    })

    let registered = 0
    const originalRegister = harness.host.runtime.register
    harness.host.runtime.register = (run) => {
        registered++
        originalRegister(run)
    }
    let revokes = 0
    const originalRevoke = harness.host.runtime.revoke
    harness.host.runtime.revoke = (childSessionID, status) => {
        revokes++
        originalRevoke(childSessionID, status)
    }
    let removes = 0
    const originalRemove = harness.session.remove
    harness.session.remove = async () => {
        removes++
        await originalRemove()
    }

    const run = runOutOfBandAgent({
        session: harness.session as any,
        host: harness.host,
        state: harness.state,
        messages: harness.messages,
        sessionID: harness.sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        lock,
        lockHeartbeatIntervalMs: 1,
    })

    // The production heartbeat timer is unref'd; keep the loop alive like a real run does.
    const keepAlive = setInterval(() => {}, 5)
    try {
        await createStarted
        await lostBeat
        await new Promise((resolve) => setTimeout(resolve, 5))
        releaseCreate()
        const result = await run

        assert.equal(result.stopped, "failed")
        assert.equal(result.rounds, 0)
        assert.equal(result.runId, undefined)
        assert.equal(harness.counts().created, 1)
        assert.equal(harness.counts().prompted, 0)
        assert.equal(registered, 0)
        assert.equal(revokes, 1)
        assert.equal(removes, 1)
        assert.equal(harness.host.runtime.findActiveForTarget(harness.sessionID), undefined)
        assert.ok(beats >= 1)
    } finally {
        clearInterval(keepAlive)
    }
})

test("v1 command host reports a clear error when no V2 host is registered", async () => {
    const directory = "/tmp/dcp-v1-oob-host-missing"
    const handler = createCommandExecuteHandler(
        commandClient([message("m1", "user", 1, "first"), message("m2", "assistant", 2, "second")]),
        createSessionState(),
        logger(),
        commandConfig("allow"),
        directory,
        { global: undefined, agents: {} },
        createV1CommandHost(directory),
    )

    await assert.rejects(
        handler(
            {
                command: "dcp-compress",
                sessionID: "session-v1-oob-missing",
                arguments: "--oob",
            },
            { parts: [] },
        ),
        /OpenCode 2 command host/,
    )
})

test("v2 command path turns a lost OOB lock race into the already-running notice", async () => {
    const calls: any[] = []
    const settled: boolean[] = []
    const result = await runOobCommandWithLockNotice({
        run: async () => {
            throw new OobLockedError("busy", "ses_lock_notice", "/locks/ses_lock_notice.lock")
        },
        session: {
            async synthetic(input) {
                calls.push(input)
                return undefined
            },
        },
        sessionID: "ses_lock_notice",
        onSettled: (completed) => settled.push(completed),
    })

    assert.equal(result, undefined)
    assert.deepEqual(settled, [false])
    assert.equal(calls.length, 1)
    assert.equal(calls[0].sessionID, "ses_lock_notice")
    assert.equal(calls[0].text, `DCP internal notice: ${OOB_ALREADY_RUNNING_NOTICE}`)
    assert.equal(calls[0].description, "DCP command output")
    assert.equal(calls[0].resume, false)
})

test("v2 command seam reports completion and rethrows non-lock failures", async () => {
    const settled: boolean[] = []
    const result = await runOobCommandWithLockNotice({
        run: async () => ({ stopped: "completed", chunks: 2 }) as any,
        session: { async synthetic() {} },
        sessionID: "ses_lock_notice",
        onSettled: (completed) => settled.push(completed),
    })
    assert.equal((result as any).stopped, "completed")
    assert.deepEqual(settled, [true])

    const emptyFailure: boolean[] = []
    await runOobCommandWithLockNotice({
        run: async () => ({ stopped: "failed", chunks: 0 }) as any,
        session: { async synthetic() {} },
        sessionID: "ses_lock_notice",
        onSettled: (completed) => emptyFailure.push(completed),
    })
    assert.deepEqual(emptyFailure, [false])

    await assert.rejects(
        () =>
            runOobCommandWithLockNotice({
                run: async () => {
                    throw new Error("not a lock race")
                },
                session: { async synthetic() {} },
                sessionID: "ses_lock_notice",
                onSettled: (completed) => settled.push(completed),
            }),
        /not a lock race/,
    )
    assert.deepEqual(settled, [true, false])
})
