// Must stay first: keeps persisted state in a throwaway data directory.
import "./helpers/isolate-data-home"
import assert from "node:assert/strict"
import test from "node:test"
import { join } from "node:path"
import {
    applyRecompressedBlock,
    assertRunOwnership,
    buildOutOfBandAgentPrompt,
    buildTranscript,
    createAgentOutOfBandTool,
    createOutOfBandRuntime,
    createOutOfBandTools,
    extractAssistantText,
    extractProtectedTail,
    formatAgentOutOfBandResult,
    isolateOutOfBandTools,
    isDcpNoticeMessage,
    liveContextTokens,
    notifyOverLimit,
    OOB_DEFAULT_INSTRUCTION,
    parseOutOfBandFlag,
    projectContextTokens,
    PROTECTED_CONTENT_HEADINGS,
    removeDcpNotices,
    resolveOutOfBandDecision,
    runOutOfBandAgent,
    targetRevision,
    selectOutOfBandBlock,
    selectOutOfBandRange,
    OobChildDisposalError,
    OobDeadlineExceededError,
    OobPermissionDeniedError,
    OobPersistenceError,
    OobPublicationBlockedError,
    OobWriteRevokedError,
    type AgentOutOfBandToolHost,
    type OobSerialize,
    type OutOfBandAgentInput,
    type OutOfBandResult,
    type OutOfBandToolHost,
    type OobRun,
    type OobRunOwnership,
} from "../lib/compress/oob"
import {
    COMPRESSION_ALREADY_ACTIVE_MESSAGE,
    CompressionInProgressError,
    activeOobRunError,
    activeRunRecordPath,
    createCompressionAdmissionGuard,
    createMemoryOobActiveRunRegistry,
    createNodeOobActiveRunRegistryFileSystem,
    createOobActiveRunRegistry,
    createOobSessionLock,
    hasActiveOobRun,
    OOB_ALREADY_RUNNING_NOTICE,
    OobActiveRunRegistryError,
    OobLockedError,
    type CompressionAdmissionGuard,
    type OobActiveRunRecord,
    type OobActiveRunRegistry,
    type OobActiveRunRegistryFileSystem,
    type OobActiveRunRegistryNodeFileSystem,
    type OobLockFileHandle,
    type OobLockHandle,
    type OobLockFileStat,
    type OobLockFileSystem,
    type OobSessionLock,
} from "../lib/compress/oob-lock"
import { runOobCommandWithLockNotice, setup } from "../lib/v2/index"
import { createCommandExecuteHandler } from "../lib/hooks"
import { resolveAgentOutOfBandTool } from "../lib/compress/oob-guard"
import { getConfig, validateConfigTypes } from "../lib/config"
import { assignMessageRefs } from "../lib/message-ids"
import { createSessionState, type SessionState, type StorageOptions } from "../lib/state"
import { loadSessionState, saveSessionState } from "../lib/state/persistence"
import { countTokens } from "../lib/token-utils"
import { wrapCompressedSummary } from "../lib/compress/state"
import { finalizeSession } from "../lib/compress/pipeline"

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

function prepareSessionConfig(manualModeEnabled: boolean): any {
    const base = commandConfig("allow")
    return {
        ...base,
        compress: {
            ...base.compress,
            protectUserMessages: false,
            protectTags: false,
            protectedTools: [],
        },
        strategies: {
            deduplication: { enabled: false, protectedTools: [] },
            purgeErrors: { enabled: false, protectedTools: [] },
        },
        experimental: { allowSubAgents: false },
        protectedFilePatterns: [],
        manualMode: { enabled: manualModeEnabled, automaticStrategies: true },
        pruneNotification: "off",
    }
}

function memoryStorage(): {
    storage: StorageOptions
    files: Map<string, string>
    reads: string[]
    writes: string[]
    failWrites: boolean
} {
    const files = new Map<string, string>()
    const reads: string[] = []
    const writes: string[] = []
    const result = {
        storage: {} as StorageOptions,
        files,
        reads,
        writes,
        failWrites: false,
    }
    result.storage = {
        baseDir: "/mem/oob",
        throwOnError: true,
        io: {
            existsSync: (path) => files.has(path),
            mkdir: async () => {},
            readFile: async (path) => {
                reads.push(path)
                const content = files.get(path)
                if (content === undefined) throw new Error(`ENOENT: ${path}`)
                return content
            },
            writeFile: async (path, content) => {
                if (result.failWrites) throw new Error("disk full token=super-secret")
                writes.push(path)
                files.set(path, content)
            },
            readdir: async () => [...files.keys()],
        },
    }
    return result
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
    assert.equal(extractAssistantText([{ info: { role: "assistant" } } as any]), undefined)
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

class MemoryLockFileSystem implements OobLockFileSystem {
    inodes = new Map<number, { data: string; mtimeMs: number; closed: boolean }>()
    paths = new Map<string, number>()
    nextIno = 1
    now = () => Date.now()

    get files(): Map<string, string> {
        const view = new Map<string, string>()
        for (const [path, ino] of this.paths) {
            view.set(path, this.inodes.get(ino)!.data)
        }
        return view
    }

    private error(code: string): NodeJS.ErrnoException {
        const error = new Error(code) as NodeJS.ErrnoException
        error.code = code
        return error
    }

    async mkdir(): Promise<unknown> {
        return undefined
    }

    async readFile(path: string): Promise<string> {
        const ino = this.paths.get(path)
        if (ino === undefined) throw this.error("ENOENT")
        return this.inodes.get(ino)!.data
    }

    async open(path: string): Promise<OobLockFileHandle> {
        if (this.paths.has(path)) throw this.error("EEXIST")
        const ino = this.nextIno++
        const inode = { data: "", mtimeMs: this.now(), closed: false }
        this.inodes.set(ino, inode)
        this.paths.set(path, ino)
        return {
            write: async (data: string) => {
                inode.data = data
                inode.mtimeMs = this.now()
            },
            stat: async () => ({ mtimeMs: inode.mtimeMs, dev: 1, ino }),
            futimes: async (mtimeMs: number) => {
                inode.mtimeMs = mtimeMs
            },
            close: async () => {
                inode.closed = true
            },
        }
    }

    async unlink(path: string): Promise<void> {
        if (!this.paths.delete(path)) throw this.error("ENOENT")
    }

    async stat(path: string): Promise<OobLockFileStat> {
        const ino = this.paths.get(path)
        if (ino === undefined) throw this.error("ENOENT")
        return { mtimeMs: this.inodes.get(ino)!.mtimeMs, dev: 1, ino }
    }

    async readdir(path: string): Promise<string[]> {
        const prefix = path.endsWith("/") ? path : `${path}/`
        const names: string[] = []
        for (const full of this.paths.keys()) {
            if (full.startsWith(prefix) && !full.slice(prefix.length).includes("/")) {
                names.push(full.slice(prefix.length))
            }
        }
        return names
    }

    async rename(from: string, to: string): Promise<void> {
        const ino = this.paths.get(from)
        if (ino === undefined) throw this.error("ENOENT")
        this.paths.delete(to)
        this.paths.delete(from)
        this.paths.set(to, ino)
    }

    async link(from: string, to: string): Promise<void> {
        const ino = this.paths.get(from)
        if (ino === undefined) throw this.error("ENOENT")
        if (this.paths.has(to)) throw this.error("EEXIST")
        this.paths.set(to, ino)
    }
}

let agentLockCounter = 0

function agentLockTarget(options: { permission?: string } = {}) {
    const sessionID = `ses_oob_lock_${Date.now()}_${agentLockCounter++}`
    const state = createSessionState("compact")
    state.sessionId = sessionID
    state.compressPermission = (options.permission ?? "allow") as "ask" | "allow" | "deny"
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
                outcome: "succeeded",
                model: { providerID: "provider", id: "model" },
            }
        },
        async synthetic() {},
        async interrupt() {},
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
        storage: memoryStorage().storage,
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
                freshFor: () => true,
                leaseRemainingMs: () => Number.MAX_SAFE_INTEGER,
                heartbeat,
                renew: async () => true,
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
        storage: harness.storage,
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

test("a stalled prompt is bounded by the round deadline timer and releases the lock", async () => {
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
                outcome: "succeeded",
                model: { providerID: "provider", id: "model" },
            }
        },
        async synthetic() {},
        async interrupt() {
            calls.interrupts += 1
        },
    }

    const result = await runOutOfBandAgent({
        session: session as any,
        host,
        state,
        messages: [],
        sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        // Freeze the monotonic clock over the pre-round budget checks and put
        // the absolute deadline inside the first round. Deadline arithmetic
        // therefore never advances; the surviving prompt is bounded only by
        // the round's real 20ms deadline timer (timeoutMs). That keeps a loaded
        // CI runner from expiring the budget before round 1 starts (which
        // reported zero rounds and zero prompts).
        deadlineAt: 20,
        now: () => 0,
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
    assert.equal(calls.writes, 0, "a timed-out prompt must not publish a cleanup save")
    assert.equal(calls.releases, 1, "the runner must release its lock")
})

test("a cleanup persistence failure is reported and still releases the lock", async () => {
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
                outcome: "succeeded",
                model: { providerID: "provider", id: "model" },
            }
        },
        async synthetic() {},
        async interrupt() {},
    }

    await assert.rejects(
        runOutOfBandAgent({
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
        }),
        (error: unknown) => error instanceof OobPersistenceError,
    )

    assert.equal(calls.writes, 1)
    assert.equal(calls.releases, 1)
    assert.ok(
        debugEvents.includes("Failed to persist the restored out-of-band state:undefined"),
        "the cleanup save failure must be logged",
    )
})

test("cleanup publishes the freshly validated state after an in-band save", async () => {
    const sessionID = "ses_oob_fresh_cleanup_state"
    const storage = memoryStorage()
    const stateFile = join("/mem/oob", `${sessionID}.json`)
    const makeState = (blockIds: number[]) => {
        const base = buildActiveBlockState("summary ".repeat(20))
        base.state.sessionId = sessionID
        base.state.compressPermission = "allow"
        base.state.prune.messages.blocksById.clear()
        base.state.prune.messages.activeBlockIds.clear()
        base.state.prune.messages.byMessageId.clear()
        base.state.prune.messages.nextBlockId = blockIds.length + 1
        for (const blockId of blockIds) {
            base.state.prune.messages.blocksById.set(blockId, {
                ...base.block,
                blockId,
                runId: blockId,
                createdAt: blockId,
                summary: `summary ${blockId}`,
            } as any)
            base.state.prune.messages.activeBlockIds.add(blockId)
        }
        return base
    }
    const initial = makeState([1])
    const warnings: string[] = []
    const testLogger = logger()
    testLogger.warn = (message: string, data?: any) =>
        warnings.push(`${message}:${data?.error ?? data?.outcome ?? ""}`)
    let current = initial.state
    let loads = 0
    const host: OutOfBandToolHost = {
        config: config({ outOfBandMaxChunks: 1 }),
        logger: testLogger,
        runtime: createOutOfBandRuntime(),
        loadTarget: async (_id, options) => {
            loads += 1
            if (options?.readOnly && loads === 3) {
                // The post-round projection still sees the pre-save state.
                // An in-band save commits block 2 immediately after this read
                // returns and before the final validation.
                const stale = makeState([1])
                current = makeState([1, 2]).state
                return { state: stale.state, messages: initial.messages }
            }
            return { state: current, messages: initial.messages }
        },
        legacyFor: () => ({ execute: async () => "compressed" }),
    }
    const session = {
        async create() {
            return { id: "child-fresh" }
        },
        async prompt() {},
        async wait() {},
        async context() {
            return []
        },
        async get() {
            return {
                id: "child-fresh",
                agent: "build",
                outcome: "succeeded",
                model: { providerID: "provider", id: "model" },
            }
        },
        async synthetic() {},
        async interrupt() {},
    }

    const result = await runOutOfBandAgent({
        session: session as any,
        host,
        state: initial.state,
        messages: initial.messages,
        sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        lock: scriptedLock(async () => true),
        storage: storage.storage,
        suppressSyntheticNotice: true,
    })

    assert.equal(
        loads,
        4,
        `the post-round projection and the cleanup validation must both run (stopped=${result.stopped}; ${JSON.stringify(warnings)})`,
    )
    assert.equal(result.stopped, "completed")
    // The response must report the same validated record the save writes, not
    // the earlier post-round (or pre-round) projection.
    const preRoundProjection = projectContextTokens(initial.state, initial.messages, 0)
    const validatedProjection = projectContextTokens(current, initial.messages, 0)
    assert.equal(result.blocks, 2)
    assert.equal(result.after, validatedProjection.projectedContextTokens)
    assert.notEqual(result.after, preRoundProjection.projectedContextTokens)
    // The save must use the final read (blocks 1 and 2), not the stale
    // post-round snapshot (block 1 only) that the in-band save superseded.
    const persisted = JSON.parse(storage.files.get(stateFile)!)
    assert.deepEqual(persisted.prune.messages.activeBlockIds, [1, 2])
    assert.deepEqual(Object.keys(persisted.prune.messages.blocksById), ["1", "2"])
})

test("the successful response reports the validated record, not the pre-round projection", async () => {
    const sessionID = "ses_oob_response_validated_record"
    const storage = memoryStorage()
    const stateFile = join("/mem/oob", `${sessionID}.json`)
    const base = buildActiveBlockState("summary ".repeat(20))
    const preRound = base.state
    preRound.sessionId = sessionID
    preRound.compressPermission = "allow"
    const messages = base.messages
    // The cleanup validation observes two additional active blocks that no
    // earlier projection saw.
    const validated = buildActiveBlockState("summary ".repeat(20)).state
    validated.sessionId = sessionID
    validated.compressPermission = "allow"
    validated.prune.messages = structuredClone(preRound.prune.messages)
    for (const blockId of [2, 3]) {
        validated.prune.messages.blocksById.set(blockId, {
            ...base.block,
            blockId,
            runId: blockId,
            createdAt: blockId,
            summary: `summary ${blockId}`,
        } as any)
        validated.prune.messages.activeBlockIds.add(blockId)
    }
    let readOnlyLoads = 0
    const host: OutOfBandToolHost = {
        config: config({ outOfBandMaxChunks: 1 }),
        logger: logger(),
        runtime: createOutOfBandRuntime(),
        loadTarget: async (_id, options) => {
            if (!options?.readOnly) {
                return { state: preRound, messages }
            }
            readOnlyLoads += 1
            // The post-round projection sees the pre-round blocks; only the
            // cleanup validation observes the two additional active blocks.
            return readOnlyLoads === 1
                ? { state: preRound, messages }
                : { state: validated, messages }
        },
        legacyFor: () => ({ execute: async () => "compressed" }),
    }
    const session = {
        async create() {
            return { id: "child-validated" }
        },
        async prompt() {},
        async wait() {},
        async context() {
            return []
        },
        async get() {
            return {
                id: "child-validated",
                agent: "build",
                outcome: "succeeded",
                model: { providerID: "provider", id: "model" },
            }
        },
        async synthetic() {},
        async interrupt() {},
    }

    const result = await runOutOfBandAgent({
        session: session as any,
        host,
        state: preRound,
        messages,
        sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        lock: scriptedLock(async () => true),
        storage: storage.storage,
        suppressSyntheticNotice: true,
    })

    const preProjection = projectContextTokens(preRound, messages, 0)
    const validatedProjection = projectContextTokens(validated, messages, 0)
    assert.equal(
        readOnlyLoads,
        2,
        "the post-round projection and the cleanup validation are the only read-only loads",
    )
    assert.equal(result.stopped, "completed")
    assert.equal(result.blocks, 3)
    assert.equal(result.after, validatedProjection.projectedContextTokens)
    assert.notEqual(result.after, preProjection.projectedContextTokens)
    const persisted = JSON.parse(storage.files.get(stateFile)!)
    assert.deepEqual(persisted.prune.messages.activeBlockIds, [1, 2, 3])
})

test("the final cleanup read and save share the per-session serial section", async () => {
    const sessionID = "ses_oob_serial_cleanup"
    const storage = memoryStorage()
    const base = buildActiveBlockState("summary ".repeat(20))
    base.state.sessionId = sessionID
    base.state.compressPermission = "allow"
    const state = base.state
    const messages = base.messages
    let loads = 0
    let inCritical = false
    let readInsideCritical = false
    let writeInsideCritical = false
    let inBandStartedAtWrite = true
    let inBandStarted = false
    let tail: Promise<unknown> = Promise.resolve()
    let scheduled: Promise<void> | undefined
    const serialize = <T>(sid: string, operation: () => Promise<T>): Promise<T> => {
        assert.equal(sid, sessionID)
        const run = tail.then(async () => {
            inCritical = true
            try {
                return await operation()
            } finally {
                inCritical = false
            }
        }) as Promise<T>
        tail = run.then(
            () => undefined,
            () => undefined,
        )
        return run
    }
    const io = storage.storage.io!
    const originalWrite = io.writeFile!
    storage.storage.io = {
        ...io,
        writeFile: async (path, content, encoding, options) => {
            writeInsideCritical = inCritical
            inBandStartedAtWrite = inBandStarted
            await originalWrite(path, content, encoding, options)
        },
    }
    const host: OutOfBandToolHost = {
        config: config({ outOfBandMaxChunks: 1 }),
        logger: logger(),
        runtime: createOutOfBandRuntime(),
        loadTarget: async (_id, options) => {
            loads += 1
            if (options?.readOnly && loads === 4) {
                readInsideCritical = inCritical
                // Queue a same-session in-band save while the cleanup read is
                // running. With one critical section it can only run after the
                // cleanup save; with separate read/save sections it would run
                // in between and be overwritten.
                scheduled = serialize(sessionID, async () => {
                    inBandStarted = true
                })
            }
            return { state, messages }
        },
        legacyFor: () => ({ execute: async () => "compressed" }),
    }
    const session = {
        async create() {
            return { id: "child-serial" }
        },
        async prompt() {},
        async wait() {},
        async context() {
            return []
        },
        async get() {
            return {
                id: "child-serial",
                agent: "build",
                outcome: "succeeded",
                model: { providerID: "provider", id: "model" },
            }
        },
        async synthetic() {},
        async interrupt() {},
    }

    const result = await runOutOfBandAgent({
        session: session as any,
        host,
        state,
        messages,
        sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        lock: scriptedLock(async () => true),
        storage: storage.storage,
        serialize,
        suppressSyntheticNotice: true,
    })

    assert.equal(result.stopped, "completed")
    assert.equal(loads, 4)
    assert.equal(readInsideCritical, true, "the cleanup read must run inside the serial section")
    assert.equal(writeInsideCritical, true, "the cleanup save must run inside the same section")
    assert.equal(
        inBandStartedAtWrite,
        false,
        "an in-band save must not run between the cleanup read and save",
    )
    assert.ok(scheduled, "the test must queue an in-band save")
    await scheduled
    assert.equal(inBandStarted, true, "the queued in-band save must still run afterwards")
})

test("a worker write from an independent context queues and two publications both survive", async () => {
    const target = "ses_oob_worker_section"
    const child = "child-worker-section"
    const messages = [message("m1", "user", 1, "hello"), message("m2", "assistant", 2, "world")]
    let persisted: number[] = []
    let nextBlockId = 1
    let loads = 0
    let tail: Promise<unknown> = Promise.resolve()
    const serialize = <T>(sid: string, operation: () => Promise<T>): Promise<T> => {
        assert.equal(sid, target)
        const run = tail.then(() => operation())
        tail = run.then(
            () => undefined,
            () => undefined,
        )
        return run
    }
    const buildState = () => {
        const state = createSessionState("compact")
        state.sessionId = target
        state.compressPermission = "allow"
        state.modelContextLimit = 100_000
        assignMessageRefs(state, messages)
        for (const blockId of persisted) {
            state.prune.messages.blocksById.set(blockId, {
                blockId,
                runId: 1,
                active: true,
                deactivatedByUser: false,
                compressedTokens: 10,
                summaryTokens: 5,
                durationMs: 0,
                summary: "[Compressed conversation section]\nsummary",
                topic: "t",
                startId: "@1@",
                endId: "@2@",
                anchorMessageId: "m2",
                compressMessageId: "m2",
                includedBlockIds: [],
                consumedBlockIds: [],
                parentBlockIds: [],
                directMessageIds: [],
                directToolIds: [],
                effectiveMessageIds: [],
                effectiveToolIds: [],
                createdAt: 1,
            } as any)
            state.prune.messages.activeBlockIds.add(blockId)
        }
        return state
    }
    const host: OutOfBandToolHost = {
        config: config({ outOfBandMaxChunks: 10 }),
        logger: logger(),
        runtime: createOutOfBandRuntime(),
        serialize,
        loadTarget: async (_id, options) => {
            if (!options?.alreadySerialized) {
                return serialize(target, async () => ({ state: buildState(), messages }))
            }
            loads += 1
            return { state: buildState(), messages }
        },
        legacyFor: (state) => ({
            execute: async (_args, toolCtx) => {
                const blockId = nextBlockId++
                // A real range writer persists the block before finalize; the
                // fake records the same publication shape.
                state.prune.messages.blocksById.set(blockId, {
                    blockId,
                    runId: 1,
                    active: true,
                    deactivatedByUser: false,
                    compressedTokens: 10,
                    summaryTokens: 5,
                    durationMs: 0,
                    summary: "[Compressed conversation section]\nsummary",
                    topic: String((toolCtx as any).id ?? "call"),
                    startId: "@1@",
                    endId: "@2@",
                    anchorMessageId: "m2",
                    compressMessageId: "m2",
                    compressCallId: (toolCtx as any).id,
                    includedBlockIds: [],
                    consumedBlockIds: [],
                    parentBlockIds: [],
                    directMessageIds: [],
                    directToolIds: [],
                    effectiveMessageIds: [],
                    effectiveToolIds: [],
                    createdAt: 1,
                } as any)
                state.prune.messages.activeBlockIds.add(blockId)
                persisted = [...state.prune.messages.activeBlockIds]
                return "compressed"
            },
        }),
    }
    const initial = buildState()
    const run: OobRun = {
        targetSessionID: target,
        childSessionID: child,
        runId: "run-worker-section",
        startedAt: 1,
        expiresAt: Date.now() + 60_000,
        now: () => performance.now(),
        directory: "/tmp/project",
        instruction: "compress",
        toolCalls: 0,
        writes: 0,
        readTokens: 0,
        maxToolCalls: 30,
        maxWrites: 10,
        maxReadTokens: 200_000,
        lastProjectedTokens: 0,
        reclaimedTokens: 0,
        consecutiveNoProgress: 0,
        status: "running",
        initialBlockIds: [],
        revision: targetRevision(initial, messages),
        blockReads: new Map(),
        rangeReads: new Map([["@1@:@2@", buildTranscript(messages, 0, 1)]]),
        ownership: { runId: "run-worker-section", active: true, controller: new AbortController() },
    }
    host.runtime.register(run)
    const compress = createOutOfBandTools(host).find((entry) => entry.name === "dcp_oob_compress")!
    const toolCtx = {
        sessionID: child,
        agent: "build",
        messageID: "m2",
        id: "call",
        progress: () => {},
    } as any
    const args = {
        topic: "worker section",
        startId: "@1@",
        endId: "@2@",
        summary: "[Compressed conversation section]\nsummary",
    }

    // A command section holds the queue. The worker call is prepared from a
    // plain promise, i.e. a context that did NOT descend from the command. It
    // must queue, not run inline, and must not touch the target while held.
    let releaseCommand = () => {}
    const commandHeld = new Promise<void>((resolve) => {
        releaseCommand = resolve
    })
    const commandSection = serialize(target, async () => {
        await commandHeld
    })
    const worker = Promise.resolve().then(() => compress.execute(args, toolCtx))
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(loads, 0, "the worker must not load inline while the command section is held")
    assert.deepEqual(persisted, [])
    releaseCommand()
    await commandSection
    await worker
    assert.deepEqual(persisted, [1])

    // Two publications started from independent contexts must serialize: the
    // second read sees the first committed block, so neither write is lost.
    run.revision = targetRevision(buildState(), messages)
    await Promise.all([
        compress.execute({ ...args, topic: "first concurrent" }, toolCtx),
        compress.execute({ ...args, topic: "second concurrent" }, toolCtx),
    ])
    assert.deepEqual(
        [...persisted].sort((left, right) => left - right),
        [1, 2, 3],
        "both concurrent worker publications survive",
    )
})

test("a manual mode toggle while a worker is paused survives the run", async () => {
    const harness = agentLockTarget()
    harness.state.manualMode = "active"
    const run = runOutOfBandAgent({
        storage: harness.storage,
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
    assert.equal(harness.state.manualMode, "active")
    assert.equal((harness.state as any).manualModeBypass, undefined)
    harness.state.manualMode = false
    harness.resolveWait()

    const result = await run
    assert.equal(result.stopped, "completed")
    assert.equal(harness.state.manualMode, false)
})

test("an RPC-driven run suppresses the legacy synthetic notice and its worker text", async () => {
    const harness = agentLockTarget()
    const synthetics: string[] = []
    harness.session.synthetic = (async (input: any) => {
        synthetics.push(input.text)
    }) as any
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
            storage: harness.storage,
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
                outcome: "succeeded",
                model: { providerID: "provider", id: "model" },
            }
        },
        async synthetic() {},
        async interrupt() {},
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

    const storage = memoryStorage()
    const result = await runOutOfBandAgent({
        session: session as any,
        host,
        state,
        messages,
        sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        suppressSyntheticNotice: true,
        storage: storage.storage,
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
                outcome: "succeeded",
                model: { providerID: "provider", id: "model" },
            }
        },
        async synthetic() {},
        async interrupt() {},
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
        storage: memoryStorage().storage,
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
            const read = tools.find((entry) => entry.name === "dcp_oob_read")!
            const compress = tools.find((entry) => entry.name === "dcp_oob_compress")!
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
                outcome: "succeeded",
                model: { providerID: "provider", id: "model" },
            }
        },
        async synthetic() {},
        async interrupt() {},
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
        storage: memoryStorage().storage,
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

    await assert.rejects(
        runOutOfBandAgent({
            storage: harness.storage,
            session: harness.session as any,
            host: harness.host,
            state: harness.state,
            messages: harness.messages,
            sessionID: harness.sessionID,
            directory: "/tmp/project",
            instruction: "compress",
        }),
        (error: unknown) => error instanceof OobPermissionDeniedError,
    )

    assert.equal(harness.counts().created, 0)
    assert.equal(fileSystem.files.size, 0)
})

test("runOutOfBandAgent creates its default lock from injected options", async () => {
    const fileSystem = new MemoryLockFileSystem()
    const harness = agentLockTarget()
    const run = runOutOfBandAgent({
        storage: harness.storage,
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
                freshFor: () => true,
                leaseRemainingMs: () => Number.MAX_SAFE_INTEGER,
                async heartbeat() {
                    beats++
                    resolveBeat()
                    throw undefined
                },
                renew: async () => true,
                async release() {
                    releases++
                },
            }
        },
    }

    const run = runOutOfBandAgent({
        storage: harness.storage,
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
    const storage = memoryStorage()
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
                freshFor: () => true,
                leaseRemainingMs: () => Number.MAX_SAFE_INTEGER,
                async heartbeat() {
                    return false
                },
                renew: async () => true,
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
        storage: storage.storage,
    })

    assert.equal(result.stopped, "failed")
    assert.equal(result.rounds, 1)
    assert.equal(harness.counts().created, 1)
    assert.equal(harness.counts().prompted, 1)
    assert.equal(interrupts, 1)
    assert.equal(releases, 1)
    assert.equal(storage.writes.length, 0, "a lost lock must never persist state")
})

test("runOutOfBandAgent revokes only once when a second heartbeat reports takeover", async () => {
    const harness = agentLockTarget()
    const storage = memoryStorage()
    let interrupts = 0
    let releases = 0
    harness.session.interrupt = async () => {
        interrupts++
    }
    let revokes = 0
    const originalRevoke = harness.host.runtime.revoke
    harness.host.runtime.revoke = (childSessionID, status) => {
        revokes++
        originalRevoke(childSessionID, status)
    }
    // Hold every heartbeat in flight until two have been issued. Resolving both
    // as not-held in the same synchronous turn queues two stop continuations,
    // so the second one must take the already-lost guard rather than revoke,
    // abort, and release again.
    const pendingBeats: Array<(stillHeld: boolean) => void> = []
    let notifyTwoBeats: () => void = () => {}
    const twoBeats = new Promise<void>((resolve) => {
        notifyTwoBeats = resolve
    })
    const lock: OobSessionLock = {
        directory: "/locks",
        async tryAcquire(sessionID) {
            return {
                sessionID,
                lockPath: `/locks/${sessionID}.lock`,
                metadata: {
                    sessionID,
                    runId: "run-lost-twice",
                    pid: 1,
                    hostname: "host",
                    startedAt: 1,
                    heartbeatAt: 1,
                },
                isHeld: () => true,
                freshFor: () => true,
                leaseRemainingMs: () => Number.MAX_SAFE_INTEGER,
                heartbeat() {
                    return new Promise<boolean>((resolve) => {
                        pendingBeats.push(resolve)
                        if (pendingBeats.length >= 2) {
                            notifyTwoBeats()
                        }
                    })
                },
                renew: async () => true,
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
        storage: storage.storage,
    })

    await harness.firstPrompt
    await twoBeats
    for (const resolve of pendingBeats.splice(0)) {
        resolve(false)
    }
    harness.resolveWait()
    const result = await run

    assert.equal(result.stopped, "failed")
    assert.equal(result.rounds, 1)
    assert.equal(interrupts, 1)
    assert.equal(releases, 1)
    assert.equal(revokes, 2, "the lost-lock guard revokes once and disposal revokes once")
    assert.equal(storage.writes.length, 0, "a lost lock must never persist state")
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
        storage: harness.storage,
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

test("fails closed when the lock is lost and the child cannot be disposed", async () => {
    const harness = agentLockTarget()
    let interrupts = 0
    harness.session.interrupt = async () => {
        interrupts++
        throw new Error("interrupt failed")
    }
    const lock = scriptedLock(async () => false)

    await assert.rejects(
        runOutOfBandAgent({
            storage: harness.storage,
            session: harness.session as any,
            host: harness.host,
            state: harness.state,
            messages: harness.messages,
            sessionID: harness.sessionID,
            directory: "/tmp/project",
            instruction: "compress",
            lock,
            lockHeartbeatIntervalMs: 1,
        }),
        (error: unknown) => error instanceof OobChildDisposalError,
    )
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
        storage: harness.storage,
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
        storage: harness.storage,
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
        storage: harness.storage,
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

    const run = runOutOfBandAgent({
        session: harness.session as any,
        host: harness.host,
        state: harness.state,
        messages: harness.messages,
        sessionID: harness.sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        removeChild: async () => {
            removes++
        },
        storage: memoryStorage().storage,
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

test("logs a non-error heartbeat failure and keeps the run alive", async () => {
    const harness = agentLockTarget()
    const debugFields: any[] = []
    harness.host.logger = {
        ...harness.host.logger,
        async debug(message: string, fields: any) {
            if (message === "Failed to refresh the out-of-band compression lock") {
                debugFields.push(fields)
            }
        },
    } as any
    let resolveBeat: () => void = () => {}
    const firstBeat = new Promise<void>((resolve) => {
        resolveBeat = resolve
    })
    const lock = scriptedLock(async () => {
        resolveBeat()
        throw "heartbeat failed"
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
    assert.ok(debugFields.length >= 1)
    assert.equal(debugFields[0].error, "heartbeat failed")
})

test("ignores a non-error interrupt failure after losing the lock", async () => {
    const harness = agentLockTarget()
    let interrupts = 0
    const debugFields: any[] = []
    harness.host.logger = {
        ...harness.host.logger,
        async debug(message: string, fields: any) {
            if (message === "Failed to interrupt the out-of-band child after losing the lock") {
                debugFields.push(fields)
            }
        },
    } as any
    harness.session.interrupt = async () => {
        interrupts++
        throw "interrupt failed"
    }
    const lock = scriptedLock(async () => false)

    await assert.rejects(
        runOutOfBandAgent({
            session: harness.session as any,
            host: harness.host,
            state: harness.state,
            messages: harness.messages,
            sessionID: harness.sessionID,
            directory: "/tmp/project",
            instruction: "compress",
            lock,
            lockHeartbeatIntervalMs: 1,
        }),
        (error: unknown) => error instanceof OobChildDisposalError,
    )

    assert.equal(interrupts, 1)
})

function restoreFailureHarness(errorThrown: unknown) {
    const harness = agentLockTarget()
    const debugFields: any[] = []
    harness.host.logger = {
        ...harness.host.logger,
        error() {
            throw errorThrown
        },
        async debug(message: string, fields: any) {
            if (message === "Failed to persist restored manual mode") {
                debugFields.push(fields)
            }
        },
    } as any
    harness.host.loadTarget = async () => {
        throw new Error("target unavailable")
    }
    const restoreState = Object.create(harness.state)
    return { harness, restoreState, debugFields }
}

function runRestoreFailure(harness: ReturnType<typeof agentLockTarget>, restoreState: any) {
    return runOutOfBandAgent({
        session: harness.session as any,
        host: harness.host,
        state: restoreState,
        messages: harness.messages,
        sessionID: harness.sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        lock: scriptedLock(async () => true),
        lockHeartbeatIntervalMs: 1,
    })
}

test("restores the input state and logs an error object when persistence fails", async () => {
    const { harness, restoreState, debugFields } = restoreFailureHarness(
        new Error("state save exploded"),
    )

    await assert.rejects(
        runRestoreFailure(harness, restoreState),
        (error: unknown) => error instanceof OobPublicationBlockedError,
    )
})

test("restores the input state and logs a non-error persistence failure", async () => {
    const { harness, restoreState, debugFields } = restoreFailureHarness("state save exploded")

    await assert.rejects(
        runRestoreFailure(harness, restoreState),
        (error: unknown) => error instanceof OobPublicationBlockedError,
    )
})

test("disposes a still-active run when a revoke failure escapes the round", async () => {
    const harness = agentLockTarget()
    let revokes = 0
    const originalRevoke = harness.host.runtime.revoke
    harness.host.runtime.revoke = (childSessionID, status) => {
        revokes++
        if (revokes === 1) {
            throw new Error("revoke failed once")
        }
        originalRevoke(childSessionID, status)
    }
    const lock = scriptedLock(async () => true)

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
    harness.resolveWait()
    const result = await run

    assert.equal(result.stopped, "failed")
    assert.equal(revokes, 2)
    assert.equal(harness.host.runtime.findActiveForTarget(harness.sessionID), undefined)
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

function stalledSession(overrides: Record<string, any> = {}) {
    return {
        async create() {
            return { id: "child-stalled" }
        },
        async prompt() {},
        async wait() {},
        async context() {
            return []
        },
        async get() {
            return {
                id: "child-stalled",
                agent: "build",
                outcome: "succeeded",
                model: { providerID: "provider", id: "model" },
            }
        },
        async synthetic() {},
        async interrupt() {},
        ...overrides,
    }
}

test("a stalled child creation is bounded by the deadline and releases the lock", async () => {
    const sessionID = "ses_oob_stalled_create"
    const state = createSessionState("compact")
    state.sessionId = sessionID
    state.compressPermission = "allow"
    const calls = { prompts: 0, releases: 0 }
    const host: OutOfBandToolHost = {
        config: config({ outOfBandMaxChunks: 1 }),
        logger: logger(),
        runtime: createOutOfBandRuntime(),
        loadTarget: async () => ({ state, messages: [] }),
        legacyFor: () => ({ execute: async () => "" }),
    }
    const session = stalledSession({
        create() {
            return new Promise(() => {})
        },
        prompt() {
            calls.prompts += 1
        },
    })
    const storage = memoryStorage()

    const result = await runOutOfBandAgent({
        session: session as any,
        host,
        state,
        messages: [],
        sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        // Freeze the monotonic clock so the create-bound timeout fires while
        // the publication fence has not expired yet. Only the unresolved
        // create may block the save here.
        deadlineAt: 50,
        now: () => 0,
        timeoutMs: 50,
        cleanupTimeoutMs: 10,
        lock: scriptedLock(
            async () => true,
            () => {
                calls.releases += 1
            },
        ),
        storage: storage.storage,
        suppressSyntheticNotice: true,
    })

    assert.equal(result.stopped, "timeout")
    assert.equal(result.rounds, 0)
    assert.equal(calls.prompts, 0)
    assert.equal(calls.releases, 1, "the lock must be released after the bounded create")
    assert.equal(storage.writes.length, 0, "an unresolved create must not publish")
})

test("an unresolved child creation at the cleanup bound blocks publication", async () => {
    const sessionID = "ses_oob_unresolved_create_bound"
    const state = createSessionState("compact")
    state.sessionId = sessionID
    state.compressPermission = "allow"
    const storage = memoryStorage()
    const host: OutOfBandToolHost = {
        config: config({ outOfBandMaxChunks: 1 }),
        logger: logger(),
        runtime: createOutOfBandRuntime(),
        loadTarget: async () => ({ state, messages: [] }),
        legacyFor: () => ({ execute: async () => "" }),
    }
    const session = stalledSession({
        create() {
            return new Promise(() => {})
        },
    })

    let registryReleases = 0
    const result = await runOutOfBandAgent({
        session: session as any,
        host,
        state,
        messages: [],
        sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        // The clock never advances, so publication is not blocked by the
        // deadline fence; only the unresolved create may stop the save.
        deadlineAt: 50,
        now: () => 0,
        timeoutMs: 50,
        cleanupTimeoutMs: 10,
        lock: scriptedLock(async () => true),
        activeRuns: {
            directory: "/mem/runs",
            read: async () => undefined,
            write: async () => {},
            release: async () => {
                registryReleases += 1
            },
        },
        storage: storage.storage,
        suppressSyntheticNotice: true,
    })

    assert.equal(result.stopped, "timeout")
    assert.equal(storage.writes.length, 0, "an unconfirmed child must block publication")
    assert.equal(registryReleases, 0, "an unconfirmed child retains the active record")
})

test("a child created after the deadline is disposed", async () => {
    const sessionID = "ses_oob_late_child"
    const state = createSessionState("compact")
    state.sessionId = sessionID
    state.compressPermission = "allow"
    let releaseCreate: () => void = () => {}
    const createGate = new Promise<void>((resolve) => {
        releaseCreate = resolve
    })
    let resolveCreateStarted: () => void = () => {}
    const createStarted = new Promise<void>((resolve) => {
        resolveCreateStarted = resolve
    })
    const calls = { prompts: 0, interrupts: 0, removes: 0, revokes: 0, releases: 0 }
    const runtime = createOutOfBandRuntime()
    const originalRevoke = runtime.revoke.bind(runtime)
    runtime.revoke = (childSessionID, status) => {
        calls.revokes += 1
        originalRevoke(childSessionID, status)
    }
    const host: OutOfBandToolHost = {
        config: config({ outOfBandMaxChunks: 1 }),
        logger: logger(),
        runtime,
        loadTarget: async () => ({ state, messages: [] }),
        legacyFor: () => ({ execute: async () => "" }),
    }
    const session = stalledSession({
        async create() {
            resolveCreateStarted()
            await createGate
            return { id: "child-late" }
        },
        prompt() {
            calls.prompts += 1
        },
        async interrupt() {
            calls.interrupts += 1
        },
    })

    const run = runOutOfBandAgent({
        session: session as any,
        host,
        state,
        messages: [],
        sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        timeoutMs: 10,
        cleanupTimeoutMs: 200,
        lock: scriptedLock(
            async () => true,
            () => {
                calls.releases += 1
            },
        ),
        storage: memoryStorage().storage,
        removeChild: async () => {
            calls.removes += 1
        },
        suppressSyntheticNotice: true,
    })

    await createStarted
    await new Promise((resolve) => setTimeout(resolve, 20))
    releaseCreate()
    const result = await run

    assert.equal(result.stopped, "timeout")
    assert.equal(result.rounds, 0)
    assert.equal(calls.prompts, 0)
    assert.equal(calls.interrupts, 0)
    assert.equal(calls.revokes, 1, "the late child must be revoked")
    assert.equal(calls.removes, 1, "the late child must be removed")
    assert.equal(calls.releases, 1)
})

test("a timed-out round without an interrupt hook still returns", async () => {
    const sessionID = "ses_oob_no_interrupt"
    const state = createSessionState("compact")
    state.sessionId = sessionID
    state.compressPermission = "allow"
    const calls = { releases: 0 }
    const host: OutOfBandToolHost = {
        config: config({ outOfBandMaxChunks: 1 }),
        logger: logger(),
        runtime: createOutOfBandRuntime(),
        loadTarget: async () => ({ state, messages: [] }),
        legacyFor: () => ({ execute: async () => "" }),
    }
    const session = stalledSession({
        wait() {
            return new Promise(() => {})
        },
        interrupt: undefined,
    })

    const result = await runOutOfBandAgent({
        session: session as any,
        host,
        state,
        messages: [],
        sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        timeoutMs: 15,
        cleanupTimeoutMs: 10,
        lock: scriptedLock(
            async () => true,
            () => {
                calls.releases += 1
            },
        ),
        storage: memoryStorage().storage,
        removeChild: async () => {},
        suppressSyntheticNotice: true,
    })

    assert.equal(result.stopped, "timeout")
    assert.equal(result.rounds, 1)
    assert.equal(calls.releases, 1)
})

test("a stalled disposal fails the run closed and still releases the lock", async () => {
    const sessionID = "ses_oob_stalled_interrupt"
    const state = createSessionState("compact")
    state.sessionId = sessionID
    state.compressPermission = "allow"
    const calls = { interrupts: 0, releases: 0 }
    const host: OutOfBandToolHost = {
        config: config({ outOfBandMaxChunks: 1 }),
        logger: logger(),
        runtime: createOutOfBandRuntime(),
        loadTarget: async () => ({ state, messages: [] }),
        legacyFor: () => ({ execute: async () => "" }),
    }
    const session = stalledSession({
        wait() {
            return new Promise(() => {})
        },
        async interrupt() {
            calls.interrupts += 1
            return new Promise(() => {})
        },
    })

    let timer: ReturnType<typeof setTimeout> | undefined
    const guard = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("stalled interrupt stranded the run")), 500)
    })
    try {
        await assert.rejects(
            Promise.race([
                runOutOfBandAgent({
                    session: session as any,
                    host,
                    state,
                    messages: [],
                    sessionID,
                    directory: "/tmp/project",
                    instruction: "compress",
                    timeoutMs: 15,
                    cleanupTimeoutMs: 10,
                    lock: scriptedLock(
                        async () => true,
                        () => {
                            calls.releases += 1
                        },
                    ),
                    storage: memoryStorage().storage,
                    suppressSyntheticNotice: true,
                }),
                guard,
            ]),
            (error: unknown) => error instanceof OobChildDisposalError,
        )
        assert.equal(calls.interrupts, 1)
        assert.equal(calls.releases, 1)
    } finally {
        if (timer) clearTimeout(timer)
    }
})

test("a stalled child removal fails the run closed and releases the lock", async () => {
    const sessionID = "ses_oob_stalled_remove"
    const state = createSessionState("compact")
    state.sessionId = sessionID
    state.compressPermission = "allow"
    const calls = { removes: 0, releases: 0 }
    const host: OutOfBandToolHost = {
        config: config({ outOfBandMaxChunks: 1 }),
        logger: logger(),
        runtime: createOutOfBandRuntime(),
        loadTarget: async () => ({ state, messages: [] }),
        legacyFor: () => ({ execute: async () => "" }),
    }
    const session = stalledSession()

    await assert.rejects(
        runOutOfBandAgent({
            session: session as any,
            host,
            state,
            messages: [],
            sessionID,
            directory: "/tmp/project",
            instruction: "compress",
            cleanupTimeoutMs: 10,
            lock: scriptedLock(
                async () => true,
                () => {
                    calls.releases += 1
                },
            ),
            storage: memoryStorage().storage,
            removeChild: () => {
                calls.removes += 1
                return new Promise(() => {})
            },
            suppressSyntheticNotice: true,
        }),
        (error: unknown) => error instanceof OobChildDisposalError,
    )

    assert.equal(calls.removes, 1)
    assert.equal(calls.releases, 1)
})

test("block replacement and raw-range finalize keep manual mode off", async () => {
    const sessionID = "ses_oob_mixed_writes_manual"
    const { state, messages, block } = buildActiveBlockState("old summary ".repeat(60))
    state.sessionId = sessionID
    state.compressPermission = "allow"
    state.manualMode = false
    const storage = memoryStorage()
    const stateFile = join("/mem/oob", `${sessionID}.json`)

    state.manualMode = "compress-pending"
    await applyRecompressedBlock({
        state,
        messages,
        logger: logger(),
        block,
        summary: "short replacement",
        expectedSummary: block.summary,
        storage: storage.storage,
    })
    assert.equal(storage.writes.length, 1)
    // With no user-authored setting stored, the marker must omit manualMode so
    // a configured default of "on" survives instead of being persisted as off.
    assert.equal(JSON.parse(storage.files.get(stateFile)!).manualMode, undefined)

    state.manualMode = "compress-pending"
    const config = { ...commandConfig("allow"), pruneNotification: "off" }
    await finalizeSession(
        {
            client: { session: { get: async () => ({}) }, tui: { showToast: async () => {} } },
            state,
            logger: logger(),
            config,
            prompts: {
                reload() {},
                getRuntimePrompts() {
                    return {}
                },
            },
            storage: storage.storage,
        } as any,
        { sessionID, metadata: () => {}, ask: async () => {} },
        messages,
        [],
        "mixed writes",
    )

    assert.equal(state.manualMode, false)
    assert.equal(JSON.parse(storage.files.get(stateFile)!).manualMode, false)
})

test("an ordinary compress stays blocked during and after a suspended authorized write", async () => {
    const { prepareSession, finalizeSession } = await import("../lib/compress/pipeline")
    const sessionID = "ses_oob_bypass_scope"
    const state = createSessionState("compact")
    state.sessionId = sessionID
    state.compressPermission = "allow"
    state.manualMode = "active"
    const messages = [message("m1", "user", 1, "hello"), message("m2", "assistant", 2, "done")]
    assignMessageRefs(state, messages)
    const baseConfig = commandConfig("allow")
    const config = {
        ...baseConfig,
        compress: {
            ...baseConfig.compress,
            protectUserMessages: false,
            protectTags: false,
            protectedTools: [],
        },
        strategies: {
            deduplication: { enabled: false, protectedTools: [] },
            purgeErrors: { enabled: false, protectedTools: [] },
        },
        experimental: { allowSubAgents: false },
        protectedFilePatterns: [],
        manualMode: { enabled: true, automaticStrategies: true },
        pruneNotification: "off",
    }
    const testLogger = logger()
    const client = {
        session: { get: async () => ({ data: null }) },
        tui: { showToast: async () => {} },
    }
    const baseCtx = {
        client,
        state,
        logger: testLogger,
        config,
        prompts: {
            reload() {},
            getRuntimePrompts() {
                return {}
            },
        },
        storage: memoryStorage().storage,
    } as any
    const toolCtx = { sessionID, metadata: () => {}, ask: async () => {} }
    const ordinary = () => prepareSession(baseCtx, toolCtx, "ordinary compress")

    await assert.rejects(ordinary(), /Manual mode/)

    let releaseWrite: () => void = () => {}
    const writeGate = new Promise<void>((resolve) => {
        releaseWrite = resolve
    })
    let entered: () => void = () => {}
    const enteredWrite = new Promise<void>((resolve) => {
        entered = resolve
    })
    const authorized = prepareSession(
        {
            ...baseCtx,
            manualModeBypass: true,
            fetchSessionMessages: async () => {
                entered()
                await writeGate
                return messages
            },
        },
        toolCtx,
        "authorized range write",
    )

    await enteredWrite
    await assert.rejects(ordinary(), /Manual mode/, "the bypass must not leak to a concurrent tool")
    releaseWrite()
    const prepared = await authorized
    await assert.rejects(ordinary(), /Manual mode/, "the bypass must end with its invocation")

    await assert.rejects(ordinary(), /Manual mode/)
    assert.equal((state as any).manualModeBypass, undefined)
    assert.equal(state.manualMode, "active")
    await finalizeSession(
        {
            ...baseCtx,
            assertOwnership: () => {},
            validateTarget: async () => {},
        },
        toolCtx,
        prepared.rawMessages,
        [],
        "authorized range write",
    )
    // Finalizing the authorized write must not re-enable ordinary compression.
    await assert.rejects(ordinary(), /Manual mode/)
})

test("a block replacement persistence failure is surfaced", async () => {
    const sessionID = "ses_oob_block_persist_failure"
    const { state, messages, block } = buildActiveBlockState("old summary ".repeat(60))
    state.sessionId = sessionID
    const storage = memoryStorage()
    storage.failWrites = true
    let captured: unknown
    await assert.rejects(
        applyRecompressedBlock({
            state,
            messages,
            logger: logger(),
            block,
            summary: "short replacement",
            expectedSummary: block.summary,
            storage: storage.storage,
            onPersistenceError: (error) => {
                captured = error
            },
        }),
        /disk full/,
    )
    assert.ok(captured instanceof Error)
    assert.equal(storage.writes.length, 0)
})

test("the runner surfaces a worker persistence failure as a typed error", async () => {
    const sessionID = "ses_oob_runner_persist_failure"
    const state = createSessionState("compact")
    state.sessionId = sessionID
    state.compressPermission = "allow"
    state.modelContextLimit = 100_000
    const messages = [message("m1", "user", 1, "hello"), message("m2", "assistant", 2, "done")]
    assignMessageRefs(state, messages)
    const storage = memoryStorage()
    storage.failWrites = true
    let round = 0
    const reports = ["DCP-OOB: DONE"]
    const runtime = createOutOfBandRuntime()
    const originalRegister = runtime.register.bind(runtime)
    runtime.register = (run) => {
        originalRegister(run)
        run.writes = 1
        run.reclaimedTokens = 5000
        run.persistenceError = new Error("write failed")
    }
    const host: OutOfBandToolHost = {
        config: config({ outOfBandMaxChunks: 10 }),
        logger: logger(),
        runtime,
        storage: storage.storage,
        loadTarget: async () => {
            assignMessageRefs(state, messages)
            return { state, messages }
        },
        legacyFor: () => ({ execute: async () => "compressed" }),
    }
    const session = {
        async create() {
            round += 1
            return { id: `child-fail-${round}` }
        },
        async prompt() {},
        async wait() {},
        async context() {
            return [
                {
                    id: `report-${round}`,
                    type: "assistant",
                    agent: "build",
                    time: { created: 10 + round },
                    content: [{ type: "text", text: reports[0] }],
                },
            ]
        },
        async get() {
            return {
                id: `child-fail-${round}`,
                agent: "build",
                outcome: "succeeded",
                model: { providerID: "provider", id: "model" },
            }
        },
        async synthetic() {},
        async interrupt() {},
    }

    await assert.rejects(
        runOutOfBandAgent({
            session: session as any,
            host,
            state,
            messages,
            sessionID,
            directory: "/tmp/project",
            instruction: "compress",
            suppressSyntheticNotice: true,
            lock: scriptedLock(async () => true),
            storage: storage.storage,
        }),
        (error: unknown) => error instanceof OobPersistenceError,
    )
})

function completingTarget(loadTarget: OutOfBandToolHost["loadTarget"]) {
    const sessionID = "ses_oob_completing"
    const state = createSessionState("compact")
    state.sessionId = sessionID
    state.compressPermission = "allow"
    const host: OutOfBandToolHost = {
        config: config({ outOfBandMaxChunks: 1 }),
        logger: logger(),
        runtime: createOutOfBandRuntime(),
        loadTarget,
        legacyFor: () => ({ execute: async () => "" }),
    }
    const session = stalledSession({
        async create() {
            return { id: "child-completing" }
        },
    })
    return { sessionID, state, host, session }
}

test("a stalled cleanup validation fails closed without saving", async () => {
    const storage = memoryStorage()
    let loads = 0
    const target = completingTarget(async () => ({ state: createSessionState(), messages: [] }))
    target.host.loadTarget = async () => {
        loads += 1
        if (loads === 4) return new Promise(() => {})
        return { state: target.state, messages: [] }
    }

    await assert.rejects(
        runOutOfBandAgent({
            session: target.session as any,
            host: target.host,
            state: target.state,
            messages: [],
            sessionID: target.sessionID,
            directory: "/tmp/project",
            instruction: "compress",
            cleanupTimeoutMs: 10,
            lock: scriptedLock(async () => true),
            storage: storage.storage,
            suppressSyntheticNotice: true,
        }),
        (error: unknown) => error instanceof OobPublicationBlockedError,
    )
    assert.equal(loads, 4, "cleanup must stop after the bounded validation")
    assert.equal(storage.writes.length, 0, "an unvalidated target must not be saved")
})

test("a cleanup save whose preparation crosses the deadline writes nothing and times out", async () => {
    const storage = memoryStorage()
    const target = completingTarget(async () => ({
        state: createSessionState("compact"),
        messages: [],
    }))
    const state = target.state
    target.host.loadTarget = async () => ({ state, messages: [] })
    let clock = 0
    // Directory preparation happens after the first pre-write fence. Advancing
    // the monotonic clock here forces the second fence to stop the write.
    storage.storage.io = {
        ...storage.storage.io!,
        mkdir: async () => {
            clock = 200
        },
    }

    const result = await runOutOfBandAgent({
        session: target.session as any,
        host: target.host,
        state: target.state,
        messages: [],
        sessionID: target.sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        deadlineAt: 100,
        now: () => clock,
        cleanupTimeoutMs: 100,
        lock: scriptedLock(async () => true),
        storage: storage.storage,
        suppressSyntheticNotice: true,
    })

    assert.equal(result.stopped, "timeout", "a fence expiry is a timeout, not a persist failure")
    assert.equal(storage.writes.length, 0, "no write may start after the deadline")
})

test("late creation and disposal share one cleanup cutoff", async () => {
    const sessionID = "ses_oob_single_cleanup_cutoff"
    const state = createSessionState("compact")
    state.sessionId = sessionID
    state.compressPermission = "allow"
    const events: string[] = []
    let clock = 0
    const host: OutOfBandToolHost = {
        config: config({ outOfBandMaxChunks: 1 }),
        logger: logger(),
        runtime: createOutOfBandRuntime(),
        loadTarget: async () => ({ state, messages: [] }),
        legacyFor: () => ({ execute: async () => "" }),
    }
    const session = stalledSession({
        create() {
            return new Promise((resolve) => {
                setTimeout(() => {
                    events.push("create-resolved")
                    // Leave only a few milliseconds of the same cleanup
                    // window for disposal.
                    clock = 995
                    resolve({ id: "child-late" })
                }, 30)
            })
        },
    })
    const started = Date.now()

    await assert.rejects(
        runOutOfBandAgent({
            session: session as any,
            host,
            state,
            messages: [],
            sessionID,
            directory: "/tmp/project",
            instruction: "compress",
            deadlineAt: 20,
            now: () => clock,
            cleanupTimeoutMs: 1000,
            removeChild: async () => {
                events.push("dispose-start")
                return new Promise(() => {})
            },
            lock: scriptedLock(
                async () => true,
                () => events.push("released"),
            ),
            storage: memoryStorage().storage,
            suppressSyntheticNotice: true,
        }),
        (error: unknown) => error instanceof OobChildDisposalError,
    )

    assert.deepEqual(events, ["create-resolved", "dispose-start", "released"])
    assert.ok(
        Date.now() - started < 500,
        "disposal must share the create's cutoff instead of a fresh full window",
    )
})

test("a cleanup validation of a different session blocks publication", async () => {
    const storage = memoryStorage()
    let loads = 0
    const target = completingTarget(async () => ({ state: createSessionState(), messages: [] }))
    const other = createSessionState("compact")
    other.sessionId = "ses_oob_cleanup_other"
    other.compressPermission = "allow"
    target.host.loadTarget = async () => {
        loads += 1
        return { state: loads === 4 ? other : target.state, messages: [] }
    }

    await assert.rejects(
        runOutOfBandAgent({
            session: target.session as any,
            host: target.host,
            state: target.state,
            messages: [],
            sessionID: target.sessionID,
            directory: "/tmp/project",
            instruction: "compress",
            cleanupTimeoutMs: 10,
            lock: scriptedLock(async () => true),
            storage: storage.storage,
            suppressSyntheticNotice: true,
        }),
        (error: unknown) => error instanceof OobPublicationBlockedError,
    )
    assert.equal(loads, 4)
    assert.equal(storage.writes.length, 0)
})

test("a stalled pre-round reload returns a timeout partial without saving", async () => {
    const storage = memoryStorage()
    let loads = 0
    const target = completingTarget(async () => ({ state: createSessionState(), messages: [] }))
    target.host.loadTarget = async () => {
        loads += 1
        if (loads === 2) return new Promise(() => {})
        return { state: target.state, messages: [] }
    }

    const result = await runOutOfBandAgent({
        session: target.session as any,
        host: target.host,
        state: target.state,
        messages: [],
        sessionID: target.sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        timeoutMs: 20,
        cleanupTimeoutMs: 10,
        lock: scriptedLock(async () => true),
        storage: storage.storage,
        suppressSyntheticNotice: true,
    })

    assert.equal(result.stopped, "timeout")
    assert.equal(result.rounds, 0)
    assert.equal(loads, 2)
    assert.equal(storage.writes.length, 0)
})

test("a write-capable reload after lock loss is revoked before publishing", async () => {
    const harness = agentLockTarget()
    const storage = memoryStorage()
    let resolveLost: () => void = () => {}
    const lost = new Promise<void>((resolve) => {
        resolveLost = resolve
    })
    harness.host.loadTarget = async (_sessionID, options) => {
        await lost
        // Let the heartbeat's stopForLostLock continuation observe the signal
        // before the write-capable load checks ownership.
        await new Promise((resolve) => setImmediate(resolve))
        options?.assertOwnership?.()
        return { state: harness.state, messages: harness.messages }
    }
    let releases = 0
    const lock = scriptedLock(
        async () => {
            resolveLost()
            return false
        },
        () => {
            releases += 1
        },
    )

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
        storage: storage.storage,
    })

    assert.equal(result.stopped, "failed")
    assert.equal(releases, 1)
    assert.equal(storage.writes.length, 0)
})

test("a non-error target load failure is reported without leaking raw text", async () => {
    const target = completingTarget(async () => ({ state: createSessionState(), messages: [] }))
    target.host.loadTarget = async () => {
        throw "plain load failure"
    }
    await assert.rejects(
        runOutOfBandAgent({
            session: target.session as any,
            host: target.host,
            state: target.state,
            messages: [],
            sessionID: target.sessionID,
            directory: "/tmp/project",
            instruction: "compress",
            cleanupTimeoutMs: 10,
            lock: scriptedLock(async () => true),
            storage: memoryStorage().storage,
            suppressSyntheticNotice: true,
        }),
        (error: unknown) => error instanceof OobPublicationBlockedError,
    )
})

test("a pre-round reload that revokes permission fails the run", async () => {
    const target = completingTarget(async () => ({ state: createSessionState(), messages: [] }))
    const denyState = createSessionState("compact")
    denyState.sessionId = target.sessionID
    denyState.compressPermission = "deny"
    const storage = memoryStorage()
    let loads = 0
    target.host.loadTarget = async () => {
        loads += 1
        return { state: loads === 2 ? denyState : target.state, messages: [] }
    }

    await assert.rejects(
        runOutOfBandAgent({
            session: target.session as any,
            host: target.host,
            state: target.state,
            messages: [],
            sessionID: target.sessionID,
            directory: "/tmp/project",
            instruction: "compress",
            cleanupTimeoutMs: 10,
            lock: scriptedLock(async () => true),
            storage: storage.storage,
            suppressSyntheticNotice: true,
        }),
        (error: unknown) =>
            error instanceof OobPermissionDeniedError && error.reason === "permission",
    )

    assert.equal(loads, 3, "pre-round reload plus the read-only cleanup validation")
    assert.equal(storage.writes.length, 0, "a denial observed by the run must never save")
})

test("a lock takeover during the cleanup save fence prevents the commit", async () => {
    const sessionID = "ses_oob_cleanup_fence"
    const state = createSessionState("compact")
    state.sessionId = sessionID
    state.compressPermission = "allow"
    let resolveDirStarted: () => void = () => {}
    const dirStarted = new Promise<void>((resolve) => {
        resolveDirStarted = resolve
    })
    let resolveLost: () => void = () => {}
    const lost = new Promise<void>((resolve) => {
        resolveLost = resolve
    })
    let resolveDirGate: () => void = () => {}
    const dirGate = new Promise<void>((resolve) => {
        resolveDirGate = resolve
    })
    let writeCalls = 0
    let releases = 0
    const storage: StorageOptions = {
        baseDir: "/mem/fence",
        throwOnError: true,
        io: {
            existsSync: () => false,
            mkdir: async () => {
                resolveDirStarted()
                await dirGate
            },
            readFile: async () => "",
            writeFile: async () => {
                writeCalls += 1
            },
            readdir: async () => [],
        },
    }
    const host: OutOfBandToolHost = {
        config: config({ outOfBandMaxChunks: 1 }),
        logger: logger(),
        runtime: createOutOfBandRuntime(),
        loadTarget: async () => ({ state, messages: [] }),
        legacyFor: () => ({ execute: async () => "" }),
    }
    const lock = scriptedLock(
        async () => {
            await dirStarted
            resolveLost()
            return false
        },
        () => {
            releases += 1
        },
    )

    const run = runOutOfBandAgent({
        session: stalledSession() as any,
        host,
        state,
        messages: [],
        sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        cleanupTimeoutMs: 200,
        lock,
        lockHeartbeatIntervalMs: 1,
        storage,
        suppressSyntheticNotice: true,
    })

    await dirStarted
    await lost
    await new Promise((resolve) => setImmediate(resolve))
    resolveDirGate()
    await assert.rejects(run, (error: unknown) => error instanceof OobPersistenceError)

    assert.equal(writeCalls, 0, "the fenced write must never reach the filesystem")
    assert.equal(releases, 1)
})

test("a stalled verification reload after a round returns a timeout partial without saving", async () => {
    const storage = memoryStorage()
    let loads = 0
    const target = completingTarget(async () => ({ state: createSessionState(), messages: [] }))
    target.host.loadTarget = async () => {
        loads += 1
        if (loads === 3) return new Promise(() => {})
        return { state: target.state, messages: [] }
    }

    const result = await runOutOfBandAgent({
        session: target.session as any,
        host: target.host,
        state: target.state,
        messages: [],
        sessionID: target.sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        timeoutMs: 30,
        cleanupTimeoutMs: 10,
        lock: scriptedLock(async () => true),
        storage: storage.storage,
        suppressSyntheticNotice: true,
    })

    assert.equal(result.stopped, "timeout")
    assert.equal(loads, 3)
    assert.equal(storage.writes.length, 0, "a deadlined reload must not be saved")
    assert.equal(result.after, result.before, "the last verified projection must be reported")
})

test("a successful write followed by a stalled projection reports committed metrics", async () => {
    const sessionID = "ses_oob_write_then_stalled_projection"
    const { state, messages } = buildActiveBlockState("old summary ".repeat(60))
    state.sessionId = sessionID
    state.compressPermission = "allow"
    state.modelContextLimit = 100_000
    const storage = memoryStorage()
    const runtime = createOutOfBandRuntime()
    const host: OutOfBandToolHost = {
        config: config({ outOfBandMaxChunks: 10 }),
        logger: logger(),
        runtime,
        storage: storage.storage,
        loadTarget: async (_sessionID, options) => {
            if (options?.readOnly) {
                if (sawWrite) {
                    // The post-round projection stalls until the deadline.
                    return new Promise(() => {}) as any
                }
                // The overview sees one more message than the committed write,
                // so its read-only projection is larger. It must never be
                // paired with the earlier commit's blocks in the partial.
                return {
                    state,
                    messages: [
                        ...messages,
                        {
                            info: {
                                id: "m-overview-extra",
                                role: "user",
                                sessionID,
                                time: { created: messages.length + 1 },
                            },
                            parts: [
                                {
                                    id: "m-overview-extra:text",
                                    type: "text",
                                    text: "extra ".repeat(400),
                                },
                            ],
                        },
                    ],
                }
            }
            assignMessageRefs(state, messages)
            return { state, messages }
        },
        legacyFor: () => ({ execute: async () => "" }),
    }
    const tools = createOutOfBandTools(host)
    const read = tools.find((entry) => entry.name === "dcp_oob_read")!
    const compress = tools.find((entry) => entry.name === "dcp_oob_compress")!
    const overview = tools.find((entry) => entry.name === "dcp_oob_overview")!
    let sawWrite = false
    let registered: any
    let committed: { tokens: number; blocks: number; chunks: number } | undefined
    let writesAfterWrite = 0
    const originalRegister = runtime.register.bind(runtime)
    runtime.register = (run) => {
        originalRegister(run)
        registered = run
    }
    const session = {
        async create() {
            return { id: "child-write-projection" }
        },
        async prompt({ sessionID: childSessionID }: { sessionID: string }) {
            const toolCtx = {
                sessionID: childSessionID,
                messageID: "m2",
                id: "call-write",
            } as any
            await read.execute({ startRef: "@b1@" }, toolCtx)
            await compress.execute(
                {
                    topic: "replacement",
                    startId: "@b1@",
                    endId: "@b1@",
                    summary: "[Compressed conversation section]\nshort",
                },
                toolCtx,
            )
            committed = registered.committed
            assert.ok(committed, "the successful write records one commit snapshot")
            const committedTokens = committed!.tokens
            // Refresh the read-only projection (with one extra message) before
            // the post-round projection stalls, proving the overview cannot
            // mix its tokens with the committed blocks.
            await overview.execute({}, toolCtx)
            assert.notEqual(registered.lastProjectedTokens, committedTokens)
            sawWrite = true
            writesAfterWrite = storage.writes.length
        },
        async wait() {},
        async context() {
            return [
                {
                    id: "report-write-projection",
                    type: "assistant",
                    agent: "build",
                    time: { created: 9 },
                    content: [{ type: "text", text: "done\nDCP-OOB: DONE" }],
                },
            ]
        },
        async get() {
            return {
                id: "child-write-projection",
                agent: "build",
                outcome: "succeeded",
                model: { providerID: "provider", id: "model" },
            }
        },
        async synthetic() {},
        async interrupt() {},
    }
    const baseline = projectContextTokens(state, messages, 0).projectedContextTokens

    const result = await runOutOfBandAgent({
        session: session as any,
        host,
        state,
        messages,
        sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        timeoutMs: 60,
        cleanupTimeoutMs: 10,
        lock: scriptedLock(async () => true),
        storage: storage.storage,
        suppressSyntheticNotice: true,
    })

    assert.equal(result.stopped, "timeout")
    assert.equal(result.chunks, 1, "the successful write is counted")
    assert.ok(committed)
    assert.ok(committed!.tokens < baseline, "the write reduced the projection")
    assert.equal(result.after, committed!.tokens, "the committed projection is reported")
    assert.equal(result.blocks, committed!.blocks, "the committed block count is reported")
    assert.equal(result.chunks, committed!.chunks, "the committed chunk count is reported")
    assert.equal(
        storage.writes.length,
        writesAfterWrite,
        "the deadlined projection must not add a cleanup save",
    )
})

test("a worker persistence fence that expires reports a timeout with zero writes", async () => {
    const sessionID = "ses_oob_worker_persistence_fence_timeout"
    const { state, messages, block } = buildActiveBlockState("old summary ".repeat(60))
    state.sessionId = sessionID
    state.compressPermission = "allow"
    state.modelContextLimit = 100_000
    const storage = memoryStorage()
    let clock = 0
    // The first pre-write fence passes. Directory preparation then crosses the
    // absolute deadline, so the real persistence adapter's second fence throws
    // the typed deadline error before `writeFile`.
    storage.storage.io = {
        ...storage.storage.io,
        mkdir: async () => {
            clock = 200
        },
    }
    const runtime = createOutOfBandRuntime()
    const host: OutOfBandToolHost = {
        config: config({ outOfBandMaxChunks: 10 }),
        logger: logger(),
        runtime,
        storage: storage.storage,
        loadTarget: async () => {
            assignMessageRefs(state, messages)
            return { state, messages }
        },
        legacyFor: () => ({ execute: async () => "" }),
    }
    const compress = createOutOfBandTools(host).find((entry) => entry.name === "dcp_oob_compress")!
    const originalRegister = runtime.register.bind(runtime)
    runtime.register = (run) => {
        originalRegister(run)
        // The worker already read the block; drive the real write path directly.
        run.blockReads.set(1, block.summary)
    }
    const session = {
        async create() {
            return { id: "child-fence-timeout" }
        },
        async prompt({ sessionID: childSessionID }: { sessionID: string }) {
            // No fake catch here: the real fence rejection must reach the round.
            await compress.execute(
                {
                    topic: "replacement",
                    startId: "@b1@",
                    endId: "@b1@",
                    summary: "[Compressed conversation section]\nshort",
                },
                { sessionID: childSessionID, messageID: "m2", id: "call-write" } as any,
            )
        },
        async wait() {},
        async context() {
            return []
        },
        async get() {
            return {
                id: "child-fence-timeout",
                agent: "build",
                outcome: "succeeded",
                model: { providerID: "provider", id: "model" },
            }
        },
        async synthetic() {},
        async interrupt() {},
    }
    const baseline = projectContextTokens(state, messages, 0).projectedContextTokens

    const result = await runOutOfBandAgent({
        session: session as any,
        host,
        state,
        messages,
        sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        deadlineAt: 100,
        now: () => clock,
        timeoutMs: 100_000,
        cleanupTimeoutMs: 10,
        lock: scriptedLock(async () => true),
        storage: storage.storage,
        suppressSyntheticNotice: true,
    })

    assert.equal(result.stopped, "timeout", "the typed fence expiry is a timeout, not a failure")
    assert.equal(result.rounds, 1)
    assert.equal(result.chunks, 0, "a fenced write never becomes a committed chunk")
    assert.equal(result.after, baseline, "no projection is reported for an uncommitted write")
    assert.equal(result.blocks, result.blocksBefore)
    assert.deepEqual(storage.writes, [], "the fenced write must never reach the filesystem")
})

test("an unrelated rejection after the fence marked the run timed out is a failure", async () => {
    const sessionID = "ses_oob_round_rejected_after_timeout_status"
    const state = createSessionState("compact")
    state.sessionId = sessionID
    state.compressPermission = "allow"
    const messages = [message("m1", "user", 1, "keep this context")]
    assignMessageRefs(state, messages)
    const runtime = createOutOfBandRuntime()
    let registered: any
    const originalRegister = runtime.register.bind(runtime)
    runtime.register = (run) => {
        originalRegister(run)
        registered = run
    }
    const host: OutOfBandToolHost = {
        config: config({ outOfBandMaxChunks: 1 }),
        logger: logger(),
        runtime,
        loadTarget: async () => ({ state, messages }),
        legacyFor: () => ({ execute: async () => "" }),
    }
    const session = stalledSession({
        async create() {
            return { id: "child-timeout-status" }
        },
        async prompt() {
            // A recorded timeout status proves only that the deadline was
            // reached. This transport rejection is a separate error and must
            // stay a failure instead of masquerading as a timeout partial.
            registered.status = "timeout"
            throw new Error("worker transport failed after the fence")
        },
    })

    const result = await runOutOfBandAgent({
        session: session as any,
        host,
        state,
        messages,
        sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        timeoutMs: 1000,
        cleanupTimeoutMs: 10,
        lock: scriptedLock(async () => true),
        storage: memoryStorage().storage,
        suppressSyntheticNotice: true,
    })

    assert.equal(
        result.stopped,
        "failed",
        "a recorded status alone must not turn an unrelated rejection into a timeout",
    )
    assert.equal(result.rounds, 1)
    assert.equal(result.chunks, 0)
    assert.equal(result.after, result.before)
    assert.equal(result.publication?.kind, "skipped", "a failed round must not publish")
})

test("a wrapped typed deadline rejection is a timeout even after a status update", async () => {
    const sessionID = "ses_oob_round_rejected_wrapped_deadline"
    const state = createSessionState("compact")
    state.sessionId = sessionID
    state.compressPermission = "allow"
    const messages = [message("m1", "user", 1, "keep this context")]
    assignMessageRefs(state, messages)
    const runtime = createOutOfBandRuntime()
    let registered: any
    const originalRegister = runtime.register.bind(runtime)
    runtime.register = (run) => {
        originalRegister(run)
        registered = run
    }
    const host: OutOfBandToolHost = {
        config: config({ outOfBandMaxChunks: 1 }),
        logger: logger(),
        runtime,
        loadTarget: async () => ({ state, messages }),
        legacyFor: () => ({ execute: async () => "" }),
    }
    const session = stalledSession({
        async create() {
            return { id: "child-wrapped-deadline" }
        },
        async prompt() {
            // The transport wraps this run's typed deadline error. The cause
            // is correlated deadline evidence, so it settles as a timeout.
            registered.status = "timeout"
            throw Object.assign(new Error("worker transport wrapped the fence"), {
                cause: new OobDeadlineExceededError(),
            })
        },
    })

    const result = await runOutOfBandAgent({
        session: session as any,
        host,
        state,
        messages,
        sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        timeoutMs: 1000,
        cleanupTimeoutMs: 10,
        lock: scriptedLock(async () => true),
        storage: memoryStorage().storage,
        suppressSyntheticNotice: true,
    })

    assert.equal(result.stopped, "timeout")
    assert.equal(result.rounds, 1)
    assert.equal(result.chunks, 0)
    assert.equal(result.after, result.before)
    assert.equal(result.publication?.kind, "skipped")
})

test("a typed deadline rejection without a fence record is a timeout", async () => {
    const sessionID = "ses_oob_round_rejected_direct_deadline"
    const state = createSessionState("compact")
    state.sessionId = sessionID
    state.compressPermission = "allow"
    const messages = [message("m1", "user", 1, "keep this context")]
    assignMessageRefs(state, messages)
    const runtime = createOutOfBandRuntime()
    const host: OutOfBandToolHost = {
        config: config({ outOfBandMaxChunks: 1 }),
        logger: logger(),
        runtime,
        loadTarget: async () => ({ state, messages }),
        legacyFor: () => ({ execute: async () => "" }),
    }
    const session = stalledSession({
        async create() {
            return { id: "child-typed-deadline" }
        },
        async prompt() {
            // A typed deadline rejection is deadline evidence on its own, even
            // when no fence recorded it on the run.
            throw new OobDeadlineExceededError()
        },
    })

    const result = await runOutOfBandAgent({
        session: session as any,
        host,
        state,
        messages,
        sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        timeoutMs: 1000,
        cleanupTimeoutMs: 10,
        lock: scriptedLock(async () => true),
        storage: memoryStorage().storage,
        suppressSyntheticNotice: true,
    })

    assert.equal(result.stopped, "timeout")
    assert.equal(result.rounds, 1)
    assert.equal(result.chunks, 0)
    assert.equal(result.publication?.kind, "skipped")
})

test("a round rejection with a non-error value reports a failed partial", async () => {
    const sessionID = "ses_oob_round_rejected_non_error"
    const state = createSessionState("compact")
    state.sessionId = sessionID
    state.compressPermission = "allow"
    const messages = [message("m1", "user", 1, "keep this context")]
    assignMessageRefs(state, messages)
    const runtime = createOutOfBandRuntime()
    const host: OutOfBandToolHost = {
        config: config({ outOfBandMaxChunks: 1 }),
        logger: logger(),
        runtime,
        loadTarget: async () => ({ state, messages }),
        legacyFor: () => ({ execute: async () => "" }),
    }
    const session = stalledSession({
        async create() {
            return { id: "child-non-error" }
        },
        async prompt() {
            throw "worker transport failed"
        },
    })

    const result = await runOutOfBandAgent({
        session: session as any,
        host,
        state,
        messages,
        sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        timeoutMs: 1000,
        cleanupTimeoutMs: 10,
        lock: scriptedLock(async () => true),
        storage: memoryStorage().storage,
        suppressSyntheticNotice: true,
    })

    assert.equal(result.stopped, "failed")
    assert.equal(result.rounds, 1)
    assert.equal(result.chunks, 0)
})

test("a successful write whose first post-write reload stalls reports the committed metrics", async () => {
    const sessionID = "ses_oob_write_then_stalled_reload"
    const { state, messages, block } = buildActiveBlockState("old summary ".repeat(60))
    state.sessionId = sessionID
    state.compressPermission = "allow"
    state.modelContextLimit = 100_000
    const storage = memoryStorage()
    const runtime = createOutOfBandRuntime()
    let loads = 0
    const host: OutOfBandToolHost = {
        config: config({ outOfBandMaxChunks: 10 }),
        logger: logger(),
        runtime,
        storage: storage.storage,
        loadTarget: async () => {
            loads += 1
            assignMessageRefs(state, messages)
            // Loads 1-3 are the initial, pre-round, and pre-write loads. The
            // fourth is the first write-capable reload after the commit; stall
            // it so only the pre-await commit snapshot can supply the result.
            if (loads === 4) return new Promise(() => {}) as any
            return { state, messages }
        },
        legacyFor: () => ({ execute: async () => "" }),
    }
    const compress = createOutOfBandTools(host).find((entry) => entry.name === "dcp_oob_compress")!
    let registered: any
    const originalRegister = runtime.register.bind(runtime)
    runtime.register = (run) => {
        originalRegister(run)
        registered = run
        run.blockReads.set(1, block.summary)
    }
    const session = {
        async create() {
            return { id: "child-stalled-reload" }
        },
        async prompt({ sessionID: childSessionID }: { sessionID: string }) {
            await compress.execute(
                {
                    topic: "replacement",
                    startId: "@b1@",
                    endId: "@b1@",
                    summary: "[Compressed conversation section]\nshort",
                },
                { sessionID: childSessionID, messageID: "m2", id: "call-write" } as any,
            )
        },
        async wait() {},
        async context() {
            return []
        },
        async get() {
            return {
                id: "child-stalled-reload",
                agent: "build",
                outcome: "succeeded",
                model: { providerID: "provider", id: "model" },
            }
        },
        async synthetic() {},
        async interrupt() {},
    }
    const baseline = projectContextTokens(state, messages, 0).projectedContextTokens

    const result = await runOutOfBandAgent({
        session: session as any,
        host,
        state,
        messages,
        sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        timeoutMs: 60,
        cleanupTimeoutMs: 10,
        lock: scriptedLock(async () => true),
        storage: storage.storage,
        suppressSyntheticNotice: true,
    })

    assert.equal(result.stopped, "timeout")
    assert.ok(registered.committed, "the commit snapshot must predate the stalled reload")
    assert.equal(result.chunks, 1, "the committed chunk survives the stalled reload")
    assert.ok(registered.committed.tokens < baseline, "the write reduced the projection")
    assert.equal(result.after, registered.committed.tokens)
    assert.equal(result.blocks, registered.committed.blocks)
    assert.equal(result.chunks, registered.committed.chunks)
})

test("an initial projection timeout reports the caller's verified baseline, not zero", async () => {
    const sessionID = "ses_oob_initial_projection_timeout"
    const state = createSessionState("compact")
    state.sessionId = sessionID
    state.compressPermission = "allow"
    const messages = [
        message("m1", "user", 1, "keep this context"),
        message("m2", "assistant", 2, "ack"),
    ]
    const baseline = projectContextTokens(state, messages, 0).projectedContextTokens
    assert.ok(baseline > 0)
    const host: OutOfBandToolHost = {
        config: config({ outOfBandMaxChunks: 1 }),
        logger: logger(),
        runtime: createOutOfBandRuntime(),
        loadTarget: async () => new Promise(() => {}),
        legacyFor: () => ({ execute: async () => "" }),
    }

    const result = await runOutOfBandAgent({
        session: stalledSession() as any,
        host,
        state,
        messages,
        sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        timeoutMs: 15,
        cleanupTimeoutMs: 10,
        lock: scriptedLock(async () => true),
        storage: memoryStorage().storage,
        suppressSyntheticNotice: true,
    })

    assert.equal(result.stopped, "timeout")
    assert.equal(result.before, baseline)
    assert.equal(result.after, result.before)
})

test("one injected monotonic deadline governs an already-expired run", async () => {
    const sessionID = "ses_oob_monotonic_deadline"
    const state = createSessionState("compact")
    state.sessionId = sessionID
    state.compressPermission = "allow"
    let loads = 0
    const host: OutOfBandToolHost = {
        config: config({ outOfBandMaxChunks: 1 }),
        logger: logger(),
        runtime: createOutOfBandRuntime(),
        loadTarget: async () => {
            loads += 1
            return new Promise(() => {})
        },
        legacyFor: () => ({ execute: async () => "" }),
    }

    const result = await runOutOfBandAgent({
        session: stalledSession() as any,
        host,
        state,
        messages: [],
        sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        // A huge timeoutMs must not be consulted once an absolute deadline is
        // supplied; the monotonic clock is already past it.
        timeoutMs: 30 * 60 * 1000,
        deadlineAt: 50,
        now: () => 100,
        cleanupTimeoutMs: 10,
        lock: scriptedLock(async () => true),
        storage: memoryStorage().storage,
        suppressSyntheticNotice: true,
    })

    assert.equal(result.stopped, "timeout")
    assert.equal(loads, 0, "an expired deadline must not start a work load")
})

test("a deadline reached after the initial load starts no worker", async () => {
    const sessionID = "ses_oob_deadline_after_initial_load"
    const state = createSessionState("compact")
    state.sessionId = sessionID
    state.compressPermission = "allow"
    let clock = 0
    let loads = 0
    const target = completingTarget(async () => ({ state, messages: [] }))
    target.host.loadTarget = async () => {
        loads += 1
        clock += 1_000
        return { state, messages: [] }
    }

    const result = await runOutOfBandAgent({
        session: target.session as any,
        host: target.host,
        state,
        messages: [],
        sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        deadlineAt: 500,
        now: () => clock,
        cleanupTimeoutMs: 10,
        lock: scriptedLock(async () => true),
        storage: memoryStorage().storage,
        suppressSyntheticNotice: true,
    })

    assert.equal(result.stopped, "timeout")
    assert.equal(result.rounds, 0)
    assert.equal(loads, 1, "an expired deadline must not start a cleanup validation")
})

test("a fast reload after the deadline starts no worker and saves nothing", async () => {
    const sessionID = "ses_oob_fast_reload_after_deadline"
    const state = createSessionState("compact")
    state.sessionId = sessionID
    state.compressPermission = "allow"
    let clock = 0
    let loads = 0
    let creates = 0
    const storage = memoryStorage()
    const target = completingTarget(async () => ({ state, messages: [] }))
    target.host.loadTarget = async () => {
        loads += 1
        // The pre-round reload returns immediately but the clock jumps past
        // the deadline. Without the recheck the 1ms-floored create race could
        // start a worker after expiry.
        if (loads === 2) clock = 600
        return { state, messages: [] }
    }
    target.session.create = (async () => {
        creates += 1
        return { id: "child-fast-reload" }
    }) as any

    const result = await runOutOfBandAgent({
        session: target.session as any,
        host: target.host,
        state,
        messages: [],
        sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        deadlineAt: 500,
        now: () => clock,
        timeoutMs: 500,
        cleanupTimeoutMs: 10,
        lock: scriptedLock(async () => true),
        storage: storage.storage,
        suppressSyntheticNotice: true,
    })

    assert.equal(result.stopped, "timeout")
    assert.equal(loads, 2, "initial and pre-round loads only")
    assert.equal(creates, 0, "the expired deadline must not start a child")
    assert.equal(storage.writes.length, 0)
})

test("a write-capable load that returns after the deadline is a timeout partial", async () => {
    const sessionID = "ses_oob_write_fence_deadline"
    const state = createSessionState("compact")
    state.sessionId = sessionID
    state.compressPermission = "allow"
    let clock = 0
    let loads = 0
    let creates = 0
    const storage = memoryStorage()
    const target = completingTarget(async () => ({ state, messages: [] }))
    target.host.loadTarget = async (_sessionID, options) => {
        loads += 1
        if (loads === 2)
            clock = 600
            // The ownership fence must reject an expired write-capable load.
        ;(options as { assertOwnership?: () => void })?.assertOwnership?.()
        return { state, messages: [] }
    }
    target.session.create = (async () => {
        creates += 1
        return { id: "child-write-fence" }
    }) as any

    const result = await runOutOfBandAgent({
        session: target.session as any,
        host: target.host,
        state,
        messages: [],
        sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        deadlineAt: 500,
        now: () => clock,
        timeoutMs: 500,
        cleanupTimeoutMs: 10,
        lock: scriptedLock(async () => true),
        storage: storage.storage,
        suppressSyntheticNotice: true,
    })

    assert.equal(result.stopped, "timeout")
    assert.equal(loads, 2)
    assert.equal(creates, 0)
    assert.equal(storage.writes.length, 0)
})

test("an expired deadline keeps a failed outcome failed and saves nothing", async () => {
    const sessionID = "ses_oob_expired_failed_outcome"
    const state = createSessionState("compact")
    state.sessionId = sessionID
    state.compressPermission = "allow"
    let clock = 0
    let loads = 0
    const storage = memoryStorage()
    const target = completingTarget(async () => ({ state, messages: [] }))
    target.host.loadTarget = async () => {
        loads += 1
        clock = 600
        throw new Error("load failed after the deadline")
    }

    const result = await runOutOfBandAgent({
        session: target.session as any,
        host: target.host,
        state,
        messages: [],
        sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        deadlineAt: 500,
        now: () => clock,
        timeoutMs: 500,
        cleanupTimeoutMs: 10,
        lock: scriptedLock(async () => true),
        storage: storage.storage,
        suppressSyntheticNotice: true,
    })

    assert.equal(result.stopped, "failed")
    assert.equal(loads, 1)
    assert.equal(storage.writes.length, 0)
})

test("an expired deadline before publication reports a timeout partial without saving", async () => {
    const sessionID = "ses_oob_expired_before_publication"
    const state = createSessionState("compact")
    state.sessionId = sessionID
    state.compressPermission = "allow"
    let clock = 0
    let loads = 0
    const storage = memoryStorage()
    const target = completingTarget(async () => ({ state, messages: [] }))
    target.host.loadTarget = async () => {
        loads += 1
        // The completed round's cleanup validation is the fourth load. It
        // returns immediately but the clock crosses the publication deadline.
        if (loads === 4) clock = 600
        return { state, messages: [] }
    }

    const result = await runOutOfBandAgent({
        session: target.session as any,
        host: target.host,
        state,
        messages: [],
        sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        deadlineAt: 500,
        now: () => clock,
        timeoutMs: 500,
        cleanupTimeoutMs: 10,
        lock: scriptedLock(async () => true),
        storage: storage.storage,
        suppressSyntheticNotice: true,
    })

    assert.equal(result.stopped, "timeout")
    assert.equal(result.rounds, 1)
    assert.equal(loads, 4, "the cleanup validation still ran before the fence")
    assert.equal(storage.writes.length, 0, "a completed run past the deadline must not publish")
})

test("a failed verification publishes nothing but keeps the committed partial result", async () => {
    const storage = memoryStorage()
    let loads = 0
    const target = completingTarget(async () => ({ state: createSessionState(), messages: [] }))
    target.host.loadTarget = async () => {
        loads += 1
        if (loads === 3) throw new Error("transient projection read failure")
        return { state: target.state, messages: [] }
    }
    // A worker commit that already landed must survive the failed run; only
    // the final cleanup publication is suppressed.
    const register = target.host.runtime.register.bind(target.host.runtime)
    target.host.runtime.register = (run) => {
        register(run)
        run.writes = 1
        run.committed = { tokens: 4_321, blocks: 2, chunks: 1 }
        run.reclaimedTokens = 1_000
    }

    const result = await runOutOfBandAgent({
        session: target.session as any,
        host: target.host,
        state: target.state,
        messages: [],
        sessionID: target.sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        cleanupTimeoutMs: 10,
        lock: scriptedLock(async () => true),
        storage: storage.storage,
        suppressSyntheticNotice: true,
    })

    assert.equal(result.stopped, "failed")
    assert.equal(loads, 4, "the failed run revalidates read-only but never publishes")
    assert.equal(storage.writes.length, 0, "a failed run must not publish final state")
    assert.equal(result.chunks, 1, "the committed chunk count survives the failed run")
    assert.equal(result.after, 4_321, "the committed projection survives the failed run")
})

test("a child whose idle wait hides a failed terminal outcome fails the run", async () => {
    const storage = memoryStorage()
    const target = completingTarget(async () => ({ state: createSessionState(), messages: [] }))
    target.host.loadTarget = async () => ({ state: target.state, messages: [] })
    target.session.context = (async () => [
        {
            id: "report-failed",
            type: "assistant",
            agent: "build",
            time: { created: 5 },
            content: [{ type: "text", text: "DCP-OOB: DONE" }],
        },
    ]) as any
    target.session.get = (async () => ({
        id: "child-completing",
        agent: "build",
        model: { providerID: "provider", id: "model" },
        outcome: "failed",
    })) as any

    const result = await runOutOfBandAgent({
        session: target.session as any,
        host: target.host,
        state: target.state,
        messages: [],
        sessionID: target.sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        cleanupTimeoutMs: 10,
        lock: scriptedLock(async () => true),
        storage: storage.storage,
        suppressSyntheticNotice: true,
    })

    assert.equal(
        result.stopped,
        "failed",
        "an idle wait must not hide a failed child terminal outcome",
    )
    assert.equal(storage.writes.length, 0, "a failed child must not publish success")
})

test("a failed child that omits the control line is not reported as completed", async () => {
    const storage = memoryStorage()
    const target = completingTarget(async () => ({ state: createSessionState(), messages: [] }))
    target.host.loadTarget = async () => ({ state: target.state, messages: [] })
    target.session.context = (async () => [
        {
            id: "report-no-control-line",
            type: "assistant",
            agent: "build",
            time: { created: 6 },
            content: [{ type: "text", text: "I finished the work." }],
        },
    ]) as any
    target.session.get = (async () => ({
        id: "child-completing",
        agent: "build",
        model: { providerID: "provider", id: "model" },
        outcome: "interrupted",
    })) as any

    const result = await runOutOfBandAgent({
        session: target.session as any,
        host: target.host,
        state: target.state,
        messages: [],
        sessionID: target.sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        cleanupTimeoutMs: 10,
        lock: scriptedLock(async () => true),
        storage: storage.storage,
        suppressSyntheticNotice: true,
    })

    assert.equal(
        result.stopped,
        "failed",
        "the missing-control-line fallback must not turn a cancelled child into success",
    )
    assert.equal(storage.writes.length, 0)
})

test("a child record without a terminal outcome fails the run closed", async () => {
    const storage = memoryStorage()
    const target = completingTarget(async () => ({ state: createSessionState(), messages: [] }))
    target.host.loadTarget = async () => ({ state: target.state, messages: [] })
    target.session.context = (async () => [
        {
            id: "report-absent-outcome",
            type: "assistant",
            agent: "build",
            time: { created: 7 },
            content: [{ type: "text", text: "DCP-OOB: DONE" }],
        },
    ]) as any
    target.session.get = (async () => ({
        id: "child-completing",
        agent: "build",
        model: { providerID: "provider", id: "model" },
    })) as any

    const result = await runOutOfBandAgent({
        session: target.session as any,
        host: target.host,
        state: target.state,
        messages: [],
        sessionID: target.sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        cleanupTimeoutMs: 10,
        lock: scriptedLock(async () => true),
        storage: storage.storage,
        suppressSyntheticNotice: true,
    })

    assert.equal(result.stopped, "failed", "an absent terminal outcome must fail closed")
    assert.equal(storage.writes.length, 0)
})

test("a worker report that cannot be read fails the run closed", async () => {
    const storage = memoryStorage()
    const target = completingTarget(async () => ({ state: createSessionState(), messages: [] }))
    target.host.loadTarget = async () => ({ state: target.state, messages: [] })
    target.session.context = (async () => {
        throw new Error("report read failed")
    }) as any
    target.session.get = (async () => ({
        id: "child-completing",
        agent: "build",
        model: { providerID: "provider", id: "model" },
        outcome: "succeeded",
    })) as any

    const result = await runOutOfBandAgent({
        session: target.session as any,
        host: target.host,
        state: target.state,
        messages: [],
        sessionID: target.sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        cleanupTimeoutMs: 10,
        lock: scriptedLock(async () => true),
        storage: storage.storage,
        suppressSyntheticNotice: true,
    })

    assert.equal(result.stopped, "failed", "a missing report must never be treated as DONE")
    assert.equal(storage.writes.length, 0)
})

test("the block replacement tool records a persistence failure on the run", async () => {
    const { state, messages, block } = buildActiveBlockState("old summary ".repeat(60))
    state.sessionId = "ses_oob_block_tool_persist_failure"
    state.compressPermission = "allow"
    const storage = memoryStorage()
    storage.failWrites = true
    const runtime = createOutOfBandRuntime()
    const run = {
        targetSessionID: state.sessionId,
        childSessionID: "child-block-fail",
        runId: "run-block-fail",
        startedAt: Date.now(),
        expiresAt: Date.now() + 60_000,
        directory: "/tmp/project",
        instruction: "test",
        toolCalls: 0,
        writes: 0,
        readTokens: 0,
        maxToolCalls: 10,
        maxWrites: 3,
        maxReadTokens: 1000,
        lastProjectedTokens: 0,
        reclaimedTokens: 0,
        consecutiveNoProgress: 0,
        status: "running",
        initialBlockIds: [block.blockId],
        revision: targetRevision(state, messages),
        blockReads: new Map([[block.blockId, block.summary]]),
        rangeReads: new Map(),
        ownership: {
            runId: "run-block-fail",
            active: true,
            controller: new AbortController(),
        },
    } as any
    runtime.register(run)
    const host: OutOfBandToolHost = {
        config: config({ outOfBandMaxChunks: 3 }),
        logger: logger(),
        runtime,
        storage: storage.storage,
        loadTarget: async () => {
            assignMessageRefs(state, messages)
            return { state, messages }
        },
        legacyFor: () => ({ execute: async () => "" }),
    }
    const tools = createOutOfBandTools(host)
    const compress = tools.find((entry) => entry.name === "dcp_oob_compress")!

    await assert.rejects(
        compress.execute(
            {
                topic: "block replacement",
                startId: "@b1@",
                endId: "@b1@",
                summary: "short replacement",
            },
            { sessionID: "child-block-fail", messageID: "m2", id: "call-block" } as any,
        ),
        /disk full/,
    )
    assert.ok(run.persistenceError instanceof Error)
})

test("a run without any child disposal capability fails closed before creating a child", async () => {
    const target = completingTarget(async () => ({ state: createSessionState(), messages: [] }))
    target.host.loadTarget = (async () => ({ state: target.state, messages: [] })) as any
    ;(target.session as any).interrupt = undefined
    let creates = 0
    target.session.create = (async () => {
        creates += 1
        return { id: "child-should-not-exist" }
    }) as any
    const storage = memoryStorage()
    await assert.rejects(
        runOutOfBandAgent({
            session: target.session as any,
            host: target.host,
            state: target.state,
            messages: [],
            sessionID: target.sessionID,
            directory: "/tmp/project",
            instruction: "compress",
            lock: scriptedLock(async () => true),
            storage: storage.storage,
            suppressSyntheticNotice: true,
        }),
        (error: unknown) => error instanceof OobChildDisposalError,
    )
    assert.equal(creates, 0, "no child may be created without a disposal capability")
    assert.equal(storage.writes.length, 0)
})

test("a failing disposal of an active child fails the run closed", async () => {
    const target = completingTarget(async () => ({ state: createSessionState(), messages: [] }))
    target.host.loadTarget = async () => ({ state: target.state, messages: [] })
    target.session.interrupt = async () => {
        throw new Error("cannot dispose")
    }
    const storage = memoryStorage()
    await assert.rejects(
        runOutOfBandAgent({
            session: target.session as any,
            host: target.host,
            state: target.state,
            messages: [],
            sessionID: target.sessionID,
            directory: "/tmp/project",
            instruction: "compress",
            lock: scriptedLock(async () => true),
            storage: storage.storage,
            suppressSyntheticNotice: true,
        }),
        (error: unknown) => error instanceof OobChildDisposalError,
    )
})

async function runLateChild(created: unknown, onChildSessionRemoved?: (id: string) => void) {
    const sessionID = "ses_oob_late_child_shape"
    const state = createSessionState("compact")
    state.sessionId = sessionID
    state.compressPermission = "allow"
    let releaseCreate: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
        releaseCreate = resolve
    })
    let started: () => void = () => {}
    const createStarted = new Promise<void>((resolve) => {
        started = resolve
    })
    const calls = { removes: 0, revokes: 0 }
    const runtime = createOutOfBandRuntime()
    const originalRevoke = runtime.revoke.bind(runtime)
    runtime.revoke = (childSessionID, status) => {
        calls.revokes += 1
        originalRevoke(childSessionID, status)
    }
    const host: OutOfBandToolHost = {
        config: config({ outOfBandMaxChunks: 1 }),
        logger: logger(),
        runtime,
        loadTarget: async () => ({ state, messages: [] }),
        legacyFor: () => ({ execute: async () => "" }),
    }
    const session = stalledSession({
        async create() {
            started()
            await gate
            return created
        },
    })
    const run = runOutOfBandAgent({
        session: session as any,
        host,
        state,
        messages: [],
        sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        timeoutMs: 10,
        cleanupTimeoutMs: 200,
        lock: scriptedLock(async () => true),
        storage: memoryStorage().storage,
        removeChild: async () => {
            calls.removes += 1
        },
        suppressSyntheticNotice: true,
        onChildSessionRemoved,
    })
    await createStarted
    await new Promise((resolve) => setTimeout(resolve, 20))
    releaseCreate()
    const result = await run
    assert.equal(result.stopped, "timeout")
    return calls
}

test("a late child returned under the data envelope is disposed", async () => {
    const removed: string[] = []
    const calls = await runLateChild({ data: { id: "child-late-envelope" } }, (id) =>
        removed.push(id),
    )
    assert.equal(calls.revokes, 1)
    assert.equal(calls.removes, 1)
    assert.deepEqual(removed, ["child-late-envelope"])
})

test("a late child without an id is ignored", async () => {
    const calls = await runLateChild({})
    assert.equal(calls.revokes, 0)
    assert.equal(calls.removes, 0)
})

test("a late child whose disposal rejects late fails the run closed", async () => {
    // The delayed rejection is the regression: the proactive create
    // continuation must not mark disposal done before the interrupt settles,
    // or the run reports success before this failure is observable.
    const sessionID = "ses_oob_late_disposal_failure"
    const state = createSessionState("compact")
    state.sessionId = sessionID
    state.compressPermission = "allow"
    let releaseCreate: () => void = () => {}
    const createGate = new Promise<void>((resolve) => {
        releaseCreate = resolve
    })
    let resolveCreateStarted: () => void = () => {}
    const createStarted = new Promise<void>((resolve) => {
        resolveCreateStarted = resolve
    })
    let revokes = 0
    const runtime = createOutOfBandRuntime()
    const originalRevoke = runtime.revoke.bind(runtime)
    runtime.revoke = (childSessionID, status) => {
        revokes += 1
        originalRevoke(childSessionID, status)
    }
    const host: OutOfBandToolHost = {
        config: config({ outOfBandMaxChunks: 1 }),
        logger: logger(),
        runtime,
        loadTarget: async () => ({ state, messages: [] }),
        legacyFor: () => ({ execute: async () => "" }),
    }
    const session = stalledSession({
        async create() {
            resolveCreateStarted()
            await createGate
            return { id: "child-late-disposal-failure" }
        },
    })

    const run = runOutOfBandAgent({
        session: session as any,
        host,
        state,
        messages: [],
        sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        timeoutMs: 10,
        cleanupTimeoutMs: 200,
        lock: scriptedLock(async () => true),
        storage: memoryStorage().storage,
        removeChild: async () => {
            await new Promise((resolve) => setTimeout(resolve, 20))
            throw new Error("cannot dispose late child")
        },
        suppressSyntheticNotice: true,
    })

    await createStarted
    await new Promise((resolve) => setTimeout(resolve, 20))
    releaseCreate()
    await assert.rejects(run, (error: unknown) => error instanceof OobChildDisposalError)
    assert.equal(revokes, 1)
})

test("a late child whose disposal never settles fails closed at the cleanup bound", async () => {
    const sessionID = "ses_oob_late_disposal_stall"
    const state = createSessionState("compact")
    state.sessionId = sessionID
    state.compressPermission = "allow"
    let releaseCreate: () => void = () => {}
    const createGate = new Promise<void>((resolve) => {
        releaseCreate = resolve
    })
    let resolveCreateStarted: () => void = () => {}
    const createStarted = new Promise<void>((resolve) => {
        resolveCreateStarted = resolve
    })
    let revokes = 0
    const runtime = createOutOfBandRuntime()
    const originalRevoke = runtime.revoke.bind(runtime)
    runtime.revoke = (childSessionID, status) => {
        revokes += 1
        originalRevoke(childSessionID, status)
    }
    const host: OutOfBandToolHost = {
        config: config({ outOfBandMaxChunks: 1 }),
        logger: logger(),
        runtime,
        loadTarget: async () => ({ state, messages: [] }),
        legacyFor: () => ({ execute: async () => "" }),
    }
    const session = stalledSession({
        async create() {
            resolveCreateStarted()
            await createGate
            return { id: "child-late-disposal-stall" }
        },
    })

    const run = runOutOfBandAgent({
        session: session as any,
        host,
        state,
        messages: [],
        sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        timeoutMs: 10,
        cleanupTimeoutMs: 30,
        lock: scriptedLock(async () => true),
        storage: memoryStorage().storage,
        removeChild: () => new Promise(() => {}),
        suppressSyntheticNotice: true,
    })

    await createStarted
    await new Promise((resolve) => setTimeout(resolve, 20))
    releaseCreate()
    await assert.rejects(run, (error: unknown) => error instanceof OobChildDisposalError)
    assert.equal(revokes, 1)
})

test("prepareSession blocks a compress while manual mode is active", async () => {
    const { prepareSession } = await import("../lib/compress/pipeline")
    const state = createSessionState("compact")
    state.sessionId = "ses_oob_prepare_manual"
    const config = {
        ...commandConfig("allow"),
        manualMode: { enabled: true, automaticStrategies: true },
    }
    await assert.rejects(
        prepareSession(
            {
                client: {
                    session: {
                        messages: async () => ({ data: [] }),
                        get: async () => ({ data: {} }),
                    },
                },
                state,
                logger: logger(),
                config,
                prompts: {
                    reload() {},
                    getRuntimePrompts() {
                        return {}
                    },
                },
            } as any,
            { sessionID: state.sessionId!, ask: async () => {}, metadata: () => {} },
            "manual block",
        ),
        /Manual mode: compress blocked/,
    )
})

test("prepareSession reads persisted state once for cold and warm allowed compressions", async () => {
    const { prepareSession } = await import("../lib/compress/pipeline")
    const sessionID = "ses_oob_prepare_single_read"
    const rawMessages = [message("m1", "user", 1, "first"), message("m2", "assistant", 2, "second")]
    for (const entry of rawMessages) {
        entry.info.sessionID = sessionID
    }
    const storage = memoryStorage()
    const stateFile = join("/mem/oob", `${sessionID}.json`)
    storage.files.set(
        stateFile,
        JSON.stringify({
            manualMode: false,
            prune: {
                tools: {},
                messages: {
                    byMessageId: {},
                    blocksById: {},
                    activeBlockIds: [],
                    activeByAnchorMessageId: {},
                    nextBlockId: 1,
                    nextRunId: 1,
                },
            },
            nudges: {
                contextLimitAnchors: [],
                turnNudgeAnchors: [],
                iterationNudgeAnchors: [],
            },
            stats: { pruneTokenCounter: 0, totalPruneTokens: 0 },
            lastUpdated: "2026-01-01T00:00:00.000Z",
        }),
    )
    const config = prepareSessionConfig(true)
    const makeContext = (state: ReturnType<typeof createSessionState>) =>
        ({
            client: {
                session: {
                    messages: async () => ({ data: rawMessages }),
                    get: async () => ({ data: {} }),
                },
            },
            state,
            logger: logger(),
            config,
            prompts: {
                reload() {},
                getRuntimePrompts() {
                    return {}
                },
            },
            storage: storage.storage,
        }) as any
    const calls = { asks: 0, metadata: 0 }
    const toolCtx = {
        sessionID,
        ask: async () => {
            calls.asks += 1
        },
        metadata: () => {
            calls.metadata += 1
        },
    }

    const cold = createSessionState("compact")
    const coldResult = await prepareSession(makeContext(cold), toolCtx, "cold compress")
    assert.deepEqual(
        coldResult.rawMessages.map((entry) => entry.info.id),
        ["m1", "m2"],
    )
    assert.equal(cold.sessionId, sessionID)
    assert.equal(cold.manualMode, false)
    assert.deepEqual(calls, { asks: 1, metadata: 1 })
    assert.equal(storage.reads.length, 1, "cold baseline and refresh share one read")
    assert.equal(storage.writes.length, 0)

    storage.reads.length = 0
    calls.asks = 0
    calls.metadata = 0
    const warm = createSessionState("compact")
    warm.sessionId = sessionID
    warm.manualMode = false
    await prepareSession(makeContext(warm), toolCtx, "warm compress")
    assert.equal(warm.manualMode, false)
    assert.deepEqual(calls, { asks: 1, metadata: 1 })
    assert.equal(storage.reads.length, 1, "warm refresh performs the single read")
    assert.equal(storage.writes.length, 0)
})

test("prepareSession refuses active manual mode and preserves pending compression without extra reads", async () => {
    const { prepareSession } = await import("../lib/compress/pipeline")
    const sessionID = "ses_oob_prepare_refusal_pending"
    const rawMessages = [message("m1", "user", 1, "hello"), message("m2", "assistant", 2, "done")]
    for (const entry of rawMessages) {
        entry.info.sessionID = sessionID
    }
    const storage = memoryStorage()
    const stateFile = join("/mem/oob", `${sessionID}.json`)
    storage.files.set(
        stateFile,
        JSON.stringify({
            manualMode: true,
            prune: {
                tools: {},
                messages: {
                    byMessageId: {},
                    blocksById: {},
                    activeBlockIds: [],
                    activeByAnchorMessageId: {},
                    nextBlockId: 1,
                    nextRunId: 1,
                },
            },
            nudges: {
                contextLimitAnchors: [],
                turnNudgeAnchors: [],
                iterationNudgeAnchors: [],
            },
            stats: { pruneTokenCounter: 0, totalPruneTokens: 0 },
            lastUpdated: "2026-01-01T00:00:00.000Z",
        }),
    )
    let fetches = 0
    const client = {
        session: {
            messages: async () => {
                fetches += 1
                return { data: rawMessages }
            },
            get: async () => ({ data: {} }),
        },
    }
    const makeContext = (
        state: ReturnType<typeof createSessionState>,
        manualModeEnabled: boolean,
    ) =>
        ({
            client,
            state,
            logger: logger(),
            config: prepareSessionConfig(manualModeEnabled),
            prompts: {
                reload() {},
                getRuntimePrompts() {
                    return {}
                },
            },
            storage: storage.storage,
        }) as any
    const calls = { asks: 0, metadata: 0 }
    const toolCtx = {
        sessionID,
        ask: async () => {
            calls.asks += 1
        },
        metadata: () => {
            calls.metadata += 1
        },
    }

    // A persisted active setting discovered by the cold baseline read refuses
    // after refresh but before ask/processing, with one state read and no write.
    const coldRefused = createSessionState("compact")
    await assert.rejects(
        prepareSession(makeContext(coldRefused, false), toolCtx, "cold refused"),
        /Manual mode: compress blocked/,
    )
    assert.equal(coldRefused.manualMode, "active")
    assert.equal(storage.reads.length, 1)
    assert.equal(storage.writes.length, 0)
    assert.equal(fetches, 1)
    assert.deepEqual(calls, { asks: 0, metadata: 0 })

    // An in-memory active marker refuses before fetching or touching storage.
    storage.reads.length = 0
    fetches = 0
    const warmRefused = createSessionState("compact")
    warmRefused.sessionId = sessionID
    warmRefused.manualMode = "active"
    await assert.rejects(
        prepareSession(makeContext(warmRefused, false), toolCtx, "warm refused"),
        /Manual mode: compress blocked/,
    )
    assert.equal(storage.reads.length, 0)
    assert.equal(storage.writes.length, 0)
    assert.equal(fetches, 0)
    assert.deepEqual(calls, { asks: 0, metadata: 0 })

    // The pending marker stays a refresh no-op and bypasses refusal; it is
    // preserved through preparation with no storage reads or writes.
    storage.reads.length = 0
    fetches = 0
    const pending = createSessionState("compact")
    pending.sessionId = sessionID
    pending.manualMode = "compress-pending"
    const prepared = await prepareSession(makeContext(pending, true), toolCtx, "pending compress")
    assert.equal(prepared.rawMessages.length, 2)
    assert.equal(pending.manualMode, "compress-pending")
    assert.equal(storage.reads.length, 0)
    assert.equal(storage.writes.length, 0)
    assert.equal(fetches, 1)
    assert.deepEqual(calls, { asks: 1, metadata: 1 })
})

test("a worker registration failure still clears the round timer and releases the lock", async () => {
    const target = completingTarget(async () => ({ state: createSessionState(), messages: [] }))
    target.host.loadTarget = async () => ({ state: target.state, messages: [] })
    target.host.runtime.register = () => {
        throw new Error("another run is already active")
    }
    const result = await runOutOfBandAgent({
        session: target.session as any,
        host: target.host,
        state: target.state,
        messages: [],
        sessionID: target.sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        lock: scriptedLock(async () => true),
        storage: memoryStorage().storage,
        suppressSyntheticNotice: true,
    })
    assert.equal(result.stopped, "failed")
    assert.equal(result.rounds, 0)
})

test("a child without an id fails the run without prompting", async () => {
    for (const created of [{}, { data: {} }, { id: "" }]) {
        const target = completingTarget(async () => ({
            state: createSessionState(),
            messages: [],
        }))
        target.host.loadTarget = async () => ({ state: target.state, messages: [] })
        const session = stalledSession({
            async create() {
                return created
            },
        })
        const result = await runOutOfBandAgent({
            session: session as any,
            host: target.host,
            state: target.state,
            messages: [],
            sessionID: target.sessionID,
            directory: "/tmp/project",
            instruction: "compress",
            lock: scriptedLock(async () => true),
            storage: memoryStorage().storage,
            suppressSyntheticNotice: true,
        })
        assert.equal(result.stopped, "failed")
        assert.equal(result.rounds, 0)
    }
})

test("assertRunOwnership rejects a revoked token", () => {
    const ownership: OobRunOwnership = {
        runId: "run-ownership-check",
        active: true,
        controller: new AbortController(),
    }
    assert.doesNotThrow(() => assertRunOwnership({ ownership, now: () => 0 } as any))
    ownership.active = false
    assert.throws(
        () => assertRunOwnership({ ownership, now: () => 0 } as any),
        (error: unknown) => error instanceof OobWriteRevokedError,
    )
})

test("assertRunOwnership treats an expired monotonic deadline as a timeout", () => {
    let clock = 10
    const run: any = {
        ownership: {
            runId: "run-deadline-fence",
            active: true,
            controller: new AbortController(),
        } as OobRunOwnership,
        status: "running",
        deadlineAt: 20,
        now: () => clock,
    }
    assert.doesNotThrow(() => assertRunOwnership(run), "a future deadline is writable")
    clock = 25
    assert.throws(
        () => assertRunOwnership(run),
        (error: unknown) => error instanceof OobDeadlineExceededError,
    )
    assert.equal(run.status, "timeout", "expiry is classified as a timeout")

    const noDeadline: any = {
        ownership: {
            runId: "run-no-deadline",
            active: true,
            controller: new AbortController(),
        } as OobRunOwnership,
        status: "running",
        now: () => 10_000,
    }
    assert.doesNotThrow(() => assertRunOwnership(noDeadline))
})

test("a timed-out round does not await a stalled child report", async () => {
    const sessionID = "ses_oob_stalled_report_timeout"
    const state = createSessionState("compact")
    state.sessionId = sessionID
    state.compressPermission = "allow"
    const calls = { reports: 0, releases: 0 }
    const host: OutOfBandToolHost = {
        config: config({ outOfBandMaxChunks: 1 }),
        logger: logger(),
        runtime: createOutOfBandRuntime(),
        loadTarget: async () => ({ state, messages: [] }),
        legacyFor: () => ({ execute: async () => "" }),
    }
    const session = stalledSession({
        wait() {
            return new Promise(() => {})
        },
        context() {
            calls.reports += 1
            return new Promise(() => {})
        },
        get() {
            calls.reports += 1
            return new Promise(() => {})
        },
    })

    let timer: ReturnType<typeof setTimeout> | undefined
    const guard = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("stalled report stranded the run")), 500)
    })
    try {
        const result = await Promise.race([
            runOutOfBandAgent({
                session: session as any,
                host,
                state,
                messages: [],
                sessionID,
                directory: "/tmp/project",
                instruction: "compress",
                timeoutMs: 15,
                cleanupTimeoutMs: 10,
                lock: scriptedLock(
                    async () => true,
                    () => {
                        calls.releases += 1
                    },
                ),
                storage: memoryStorage().storage,
                suppressSyntheticNotice: true,
            }),
            guard,
        ])
        assert.equal(result.stopped, "timeout")
        assert.equal(result.rounds, 1)
        assert.equal(calls.reports, 0, "report retrieval must be skipped after a timeout")
        assert.equal(calls.releases, 1)
    } finally {
        if (timer) clearTimeout(timer)
    }
})

test("a stalled worker report is bounded by the remaining budget", async () => {
    const sessionID = "ses_oob_stalled_report_live"
    const state = createSessionState("compact")
    state.sessionId = sessionID
    state.compressPermission = "allow"
    const calls = { reports: 0, releases: 0 }
    const host: OutOfBandToolHost = {
        config: config({ outOfBandMaxChunks: 1 }),
        logger: logger(),
        runtime: createOutOfBandRuntime(),
        loadTarget: async () => ({ state, messages: [] }),
        legacyFor: () => ({ execute: async () => "" }),
    }
    const session = stalledSession({
        async wait() {},
        context() {
            calls.reports += 1
            return new Promise(() => {})
        },
        get() {
            calls.reports += 1
            return new Promise(() => {})
        },
    })

    let timer: ReturnType<typeof setTimeout> | undefined
    const guard = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("stalled report stranded the run")), 500)
    })
    try {
        const result = await Promise.race([
            runOutOfBandAgent({
                session: session as any,
                host,
                state,
                messages: [],
                sessionID,
                directory: "/tmp/project",
                instruction: "compress",
                timeoutMs: 40,
                cleanupTimeoutMs: 10,
                lock: scriptedLock(
                    async () => true,
                    () => {
                        calls.releases += 1
                    },
                ),
                storage: memoryStorage().storage,
                suppressSyntheticNotice: true,
            }),
            guard,
        ])
        assert.equal(result.stopped, "timeout", "an unread report must not be reported completed")
        assert.equal(calls.reports, 2)
        assert.equal(calls.releases, 1)
    } finally {
        if (timer) clearTimeout(timer)
    }
})

test("a late child is disposed through the session interrupt fallback", async () => {
    const sessionID = "ses_oob_late_child_no_adapter"
    const state = createSessionState("compact")
    state.sessionId = sessionID
    state.compressPermission = "allow"
    let releaseCreate: () => void = () => {}
    const createGate = new Promise<void>((resolve) => {
        releaseCreate = resolve
    })
    let resolveCreateStarted: () => void = () => {}
    const createStarted = new Promise<void>((resolve) => {
        resolveCreateStarted = resolve
    })
    const host: OutOfBandToolHost = {
        config: config({ outOfBandMaxChunks: 1 }),
        logger: logger(),
        runtime: createOutOfBandRuntime(),
        loadTarget: async () => ({ state, messages: [] }),
        legacyFor: () => ({ execute: async () => "" }),
    }
    let interrupts = 0
    const session = stalledSession({
        async create() {
            resolveCreateStarted()
            await createGate
            return { id: "child-late-no-adapter" }
        },
        async interrupt() {
            interrupts += 1
        },
    })

    const run = runOutOfBandAgent({
        session: session as any,
        host,
        state,
        messages: [],
        sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        timeoutMs: 10,
        cleanupTimeoutMs: 200,
        lock: scriptedLock(async () => true),
        storage: memoryStorage().storage,
        suppressSyntheticNotice: true,
    })

    await createStarted
    await new Promise((resolve) => setTimeout(resolve, 20))
    releaseCreate()
    const result = await run
    assert.equal(result.stopped, "timeout")
    assert.equal(interrupts, 1, "the late child must be disposed via interrupt")
})

test("a stalled cleanup save is cancelled instead of overwriting a later holder", async () => {
    const sessionID = "ses_oob_cleanup_save_cancel"
    const state = createSessionState("compact")
    state.sessionId = sessionID
    state.compressPermission = "allow"
    let cleanupSignal: AbortSignal | undefined
    const calls = { releases: 0 }
    const storage: StorageOptions = {
        baseDir: "/mem/oob",
        throwOnError: true,
        io: {
            existsSync: () => false,
            mkdir: async () => {},
            readFile: async () => "",
            writeFile: (_path, _content, _encoding, options) => {
                cleanupSignal = options?.signal
                return new Promise(() => {})
            },
            readdir: async () => [],
        },
    }
    const host: OutOfBandToolHost = {
        config: config({ outOfBandMaxChunks: 1 }),
        logger: logger(),
        runtime: createOutOfBandRuntime(),
        loadTarget: async () => ({ state, messages: [] }),
        legacyFor: () => ({ execute: async () => "" }),
    }
    const session = stalledSession()

    await assert.rejects(
        runOutOfBandAgent({
            session: session as any,
            host,
            state,
            messages: [],
            sessionID,
            directory: "/tmp/project",
            instruction: "compress",
            cleanupTimeoutMs: 10,
            lock: scriptedLock(
                async () => true,
                () => {
                    calls.releases += 1
                },
            ),
            storage,
            removeChild: async () => {},
            suppressSyntheticNotice: true,
        }),
        (error: unknown) => error instanceof OobPersistenceError,
    )

    assert.equal(calls.releases, 1)
    assert.equal(cleanupSignal?.aborted, true, "the cleanup write must be cancelled")
})

test("a gated write cannot commit after a second real acquisition takes the lock", async () => {
    const { state, messages, block } = buildActiveBlockState("old summary ".repeat(60))
    state.sessionId = "ses_oob_ownership"
    state.compressPermission = "allow"
    const stateFile = join("/mem/ownership", "ses_oob_ownership.json")
    const files = new Map<string, string>()

    // A real injected lock: one holder at a time, and the test can drop the
    // lease to model takeover without calling release on the old handle.
    let current: object | undefined
    const lock: OobSessionLock = {
        directory: "/mem/locks",
        async tryAcquire(sessionID) {
            if (current) throw new Error("already held")
            const token = {}
            current = token
            return {
                sessionID,
                lockPath: `/mem/locks/${sessionID}.lock`,
                metadata: {
                    sessionID,
                    runId: "run-ownership",
                    pid: 1,
                    hostname: "host",
                    startedAt: 1,
                    heartbeatAt: 1,
                },
                isHeld: () => current === token,
                freshFor: () => true,
                leaseRemainingMs: () => Number.MAX_SAFE_INTEGER,
                heartbeat: async () => current === token,
                renew: async () => current === token,
                async release() {
                    if (current === token) current = undefined
                },
            }
        },
    }
    const handleA = await lock.tryAcquire(state.sessionId)
    const controllerA = new AbortController()
    let firstWriteStarted: () => void = () => {}
    const started = new Promise<void>((resolve) => {
        firstWriteStarted = resolve
    })
    let releaseGate: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
        releaseGate = resolve
    })
    let writes = 0
    const storage: StorageOptions = {
        baseDir: "/mem/ownership",
        throwOnError: true,
        signal: controllerA.signal,
        io: {
            existsSync: (path) => files.has(path),
            mkdir: async () => {},
            readFile: async (path) => files.get(path) ?? "",
            writeFile: async (path, content, _encoding, options) => {
                writes += 1
                if (writes === 1) {
                    firstWriteStarted()
                    await Promise.race([
                        gate,
                        new Promise<void>((resolve) => {
                            options?.signal?.addEventListener("abort", () => resolve(), {
                                once: true,
                            })
                        }),
                    ])
                    if (options?.signal?.aborted) {
                        throw new Error("write aborted")
                    }
                }
                files.set(path, content)
            },
            readdir: async () => [...files.keys()],
        },
    }
    const write = applyRecompressedBlock({
        state,
        messages,
        logger: logger(),
        block,
        summary: "short replacement",
        expectedSummary: block.summary,
        storage,
        assertOwnership: () => {
            if (!handleA.isHeld()) throw new OobWriteRevokedError()
        },
    })

    await started
    // The lease is taken over: the second holder acquires through the same
    // injected lock and commits first while A's write is still suspended.
    current = undefined
    const handleB = await lock.tryAcquire(state.sessionId)
    controllerA.abort()
    const stateB = structuredClone(state)
    stateB.prune.messages.blocksById.get(block.blockId)!.summary = "second holder summary"
    await saveSessionState(stateB, logger(), undefined, {
        ...storage,
        signal: undefined,
        assertOwnership: () => {
            if (!handleB.isHeld()) throw new OobWriteRevokedError()
        },
    })
    const secondHolderContent = files.get(stateFile)
    assert.ok(secondHolderContent)

    releaseGate()
    await assert.rejects(write, (error: unknown) => error instanceof OobWriteRevokedError)
    assert.equal(files.get(stateFile), secondHolderContent, "the old write must not overwrite")
    await handleB.release()
})

test("persisting the bypass marker preserves a configured manual default", async () => {
    const storage = memoryStorage()
    const sessionID = "ses_oob_marker_default"
    const state = createSessionState("compact")
    state.sessionId = sessionID
    state.manualMode = "compress-pending"

    await saveSessionState(state, logger(), undefined, storage.storage)
    const path = join("/mem/oob", `${sessionID}.json`)
    const persisted = JSON.parse(storage.files.get(path)!) as { manualMode?: boolean }
    assert.equal(
        "manualMode" in persisted,
        false,
        "no user-authored value exists, so the config default must survive",
    )

    storage.files.set(
        path,
        JSON.stringify({
            manualMode: true,
            prune: {
                tools: {},
                messages: {
                    byMessageId: {},
                    blocksById: {},
                    activeBlockIds: [],
                    activeByAnchorMessageId: {},
                    nextBlockId: 1,
                    nextRunId: 1,
                },
            },
            nudges: { contextLimitAnchors: [] },
            stats: { pruneTokenCounter: 0, totalPruneTokens: 0 },
            lastUpdated: "x",
        }),
    )
    await saveSessionState(state, logger(), undefined, storage.storage)
    const preserved = JSON.parse(storage.files.get(path)!) as { manualMode?: boolean }
    assert.equal(preserved.manualMode, true, "an existing user setting must win over the marker")
    const loaded = await loadSessionState(sessionID, logger(), storage.storage)
    assert.equal(loaded?.manualMode, true)
})

function setupFallbackContext(directory: string) {
    const handlers: Record<string, (input: unknown, context: unknown) => Promise<unknown>> = {}
    const tools = new Map<string, unknown>()
    const commands = new Map<string, unknown>()
    const ctx = {
        location: { directory },
        model: {
            transform: async (callback: (editor: { list(): unknown[] }) => void) => {
                callback({ list: () => [] })
                return { dispose: async () => {} }
            },
        },
        session: {
            hook: async () => ({ dispose: async () => {} }),
            get: async () => ({ id: "ses_default_lock" }),
            context: async () => [],
            create: async () => ({ id: "ses_default_lock_child" }),
            prompt: async () => {},
            wait: async () => {},
            synthetic: async () => {},
            interrupt: async () => {},
        },
        agent: { get: async () => ({ data: {} }) },
        tool: {
            transform: async (
                callback: (editor: { add(entry: { name: string }): void }) => void,
            ) => {
                callback({ add: (entry) => tools.set(entry.name, entry) })
                return { dispose: async () => {} }
            },
        },
        command: {
            transform: async (
                callback: (editor: { add(entry: { name: string }): void }) => void,
            ) => {
                callback({ add: (entry) => commands.set(entry.name, entry) })
                return { dispose: async () => {} }
            },
        },
        rpc: {
            register: async (_definition: unknown, registered: typeof handlers) => {
                Object.assign(handlers, registered)
                return { events: { emit: async () => {} }, dispose: async () => {} }
            },
        },
    }
    return { ctx, handlers, tools, commands }
}

function setupFallbackConfig() {
    const files = new Map<string, string>()
    const dirs = new Set<string>()
    return {
        env: {},
        homeDir: "/mem/setup-home",
        exists: (path: string) => files.has(path) || dirs.has(path),
        stat: () => ({ isDirectory: () => true }),
        mkdir: (path: string) => {
            dirs.add(path)
        },
        readFile: (path: string) => {
            const content = files.get(path)
            if (content === undefined) throw new Error(`ENOENT: ${path}`)
            return content
        },
        writeFile: (path: string, content: string) => {
            files.set(path, content)
        },
        schedule: () => {},
        parseJson: (text: string) => JSON.parse(text),
    }
}

function setupFallbackPrompts() {
    const files = new Map<string, string>()
    const dirs = new Set<string>()
    return {
        fileSystem: {
            existsSync: (path: string) => files.has(path) || dirs.has(path),
            statSync: () => ({ isDirectory: () => true }),
            readFileSync: (path: string) => {
                const content = files.get(path)
                if (content === undefined) throw new Error(`ENOENT: ${path}`)
                return content
            },
            writeFileSync: (path: string, content: string) => {
                files.set(path, content)
            },
            mkdirSync: (path: string) => {
                dirs.add(path)
            },
        },
        environment: { get: () => undefined, homedir: () => "/mem/setup-home" },
    }
}

test("setup resolves its shared lock through the injected factory without acquiring it", async () => {
    // The host supplies no lock instance, so setup resolves the lock through
    // the injected factory seam. Registration may build that lock but must
    // never acquire it, persist state, or write to the logger sink.
    //
    // The zero-write assertion alone is too weak: `logger.info` is not awaited
    // and the fake `writeFile` is only reached after async directory setup, so
    // a write started during registration could land after this test returns.
    // The injected `captureStack` is called synchronously by every log method
    // before its first await (and before the `enabled` guard), so counting it
    // observes a logging attempt immediately. `debug` is false, so the only
    // legitimate attempt is the single "DCP V2 initialized" line at the end of
    // setup; a registration-era log would raise the count.
    const harness = setupFallbackContext("/mem/setup-lock")
    const storage = memoryStorage()
    const logWrites: string[] = []
    const logProbes: string[] = []
    let logAttempts = 0
    let loggerHomeCalls = 0
    let factoryCalls = 0
    let acquisitions = 0
    const fakeLock: OobSessionLock = {
        directory: "/mem/setup-lock",
        tryAcquire: async () => {
            acquisitions += 1
            throw new Error("registration must not acquire the shared lock")
        },
    }
    const cleanup = await setup(harness.ctx as any, {
        storage: storage.storage,
        config: setupFallbackConfig(),
        prompts: setupFallbackPrompts(),
        createLock: () => {
            factoryCalls += 1
            return fakeLock
        },
        logger: {
            env: {},
            homedir: () => {
                loggerHomeCalls += 1
                return "/mem/setup-home"
            },
            existsSync: (path: string) => {
                logProbes.push(path)
                return false
            },
            captureStack: () => {
                logAttempts += 1
                return []
            },
            mkdir: async () => ({}),
            writeFile: async (path: string) => {
                logWrites.push(path)
            },
        },
    })
    try {
        assert.equal(factoryCalls, 1, "setup constructs one lock through the injected factory")
        assert.equal(acquisitions, 0, "registration must not acquire the shared lock")
        assert.equal(
            loggerHomeCalls,
            1,
            "the injected logger is constructed once and the default sink is never resolved",
        )
        assert.equal(
            logAttempts,
            1,
            "registration makes exactly one synchronous log attempt (the single init line)",
        )
        assert.deepEqual(
            logProbes,
            [],
            "the disabled logger must not probe the log directory during registration",
        )
        assert.deepEqual(logWrites, [], "registration must not write a log file")
        assert.ok(harness.handlers.compress, "the compress RPC handler is registered")
        assert.ok(harness.tools.has("compress"), "the compress tool is registered")
        assert.deepEqual(storage.writes, [], "registration must not persist state")
    } finally {
        await cleanup?.()
    }
})

test("a stalled cleanup queue admission is bounded by the operator deadline", async () => {
    // The admission bound fires both for a completed round (downgraded to a
    // timeout partial) and for a failed round (failure is preserved), and in
    // both cases the queued callback must never run.
    const scenarios = [
        { suffix: "completed", failPrompt: false, expected: "timeout" },
        { suffix: "failed", failPrompt: true, expected: "failed" },
    ] as const

    for (const scenario of scenarios) {
        const sessionID = `ses_oob_serialize_deadline_${scenario.suffix}`
        const childSessionID = `child-serialize-deadline-${scenario.suffix}`
        const state = createSessionState("compact")
        state.sessionId = sessionID
        state.compressPermission = "allow"
        state.modelContextLimit = 100_000
        const messages = [message("m1", "user", 1, "hello")]
        assignMessageRefs(state, messages)
        const storage = memoryStorage()
        let loads = 0
        let queued: (() => Promise<void>) | undefined
        let releases = 0
        const host: OutOfBandToolHost = {
            config: config({ outOfBandMaxChunks: 1 }),
            logger: logger(),
            runtime: createOutOfBandRuntime(),
            storage: storage.storage,
            loadTarget: async () => {
                loads += 1
                assignMessageRefs(state, messages)
                return { state, messages }
            },
            legacyFor: () => ({ execute: async () => "compressed" }),
        }
        const session = {
            async create() {
                return { id: childSessionID }
            },
            async prompt() {
                if (scenario.failPrompt) throw new Error("worker failed")
            },
            async wait() {},
            async context() {
                return []
            },
            async get() {
                return {
                    id: childSessionID,
                    agent: "build",
                    outcome: "succeeded",
                    model: { providerID: "provider", id: "model" },
                }
            },
            async synthetic() {},
            async interrupt() {},
        }

        const started = Date.now()
        const clock = 1_000
        const result = await runOutOfBandAgent({
            session: session as any,
            host,
            state,
            messages,
            sessionID,
            directory: "/tmp/project",
            instruction: "compress",
            timeoutMs: 120,
            cleanupTimeoutMs: 20,
            // Pin the wall clock before the deadline so the only thing that can
            // stop the queued callback is the admission bound itself, not a
            // later validation-time expiry check.
            now: () => clock,
            storage: storage.storage,
            suppressSyntheticNotice: true,
            serialize: async (_sessionID, operation) => {
                queued = operation as any
                // The predecessor in the session queue never settles.
                return new Promise<never>(() => {})
            },
            lock: scriptedLock(
                async () => true,
                () => {
                    releases += 1
                },
            ),
        })
        const elapsed = Date.now() - started

        assert.equal(result.stopped, scenario.expected)
        assert.ok(
            elapsed < 1_000,
            `${scenario.suffix}: the deadline must bound queue admission (took ${elapsed}ms)`,
        )
        assert.equal(result.chunks, 0)
        assert.equal(result.after, result.before)
        assert.equal(releases, 1, `${scenario.suffix}: the lock must be released exactly once`)
        assert.deepEqual(storage.writes, [], `${scenario.suffix}: expired admission must not write`)

        const loadsAtReturn = loads
        assert.ok(queued, `${scenario.suffix}: the run must have joined the cleanup queue`)
        await queued()
        assert.equal(
            loads,
            loadsAtReturn,
            `${scenario.suffix}: an expired admission must not read the target`,
        )
        assert.deepEqual(
            storage.writes,
            [],
            `${scenario.suffix}: an expired admission must stay a no-op`,
        )
    }
})

test("a cleanup queue rejection surfaces after the run and releases the lock", async () => {
    const sessionID = "ses_oob_serialize_rejection"
    const state = createSessionState("compact")
    state.sessionId = sessionID
    state.compressPermission = "allow"
    state.modelContextLimit = 100_000
    const messages = [message("m1", "user", 1, "hello")]
    assignMessageRefs(state, messages)
    const storage = memoryStorage()
    let releases = 0
    const host: OutOfBandToolHost = {
        config: config({ outOfBandMaxChunks: 1 }),
        logger: logger(),
        runtime: createOutOfBandRuntime(),
        storage: storage.storage,
        loadTarget: async () => ({ state, messages }),
        legacyFor: () => ({ execute: async () => "compressed" }),
    }
    const session = {
        async create() {
            return { id: "child-serialize-rejection" }
        },
        async prompt() {},
        async wait() {},
        async context() {
            return []
        },
        async get() {
            return {
                id: "child-serialize-rejection",
                agent: "build",
                outcome: "succeeded",
                model: { providerID: "provider", id: "model" },
            }
        },
        async synthetic() {},
        async interrupt() {},
    }

    await assert.rejects(
        runOutOfBandAgent({
            session: session as any,
            host,
            state,
            messages,
            sessionID,
            directory: "/tmp/project",
            instruction: "compress",
            storage: storage.storage,
            suppressSyntheticNotice: true,
            serialize: async () => {
                throw new Error("the cleanup queue failed")
            },
            lock: scriptedLock(
                async () => true,
                () => {
                    releases += 1
                },
            ),
        }),
        /the cleanup queue failed/,
    )

    assert.equal(releases, 1, "the lock must be released exactly once")
    assert.deepEqual(storage.writes, [], "a rejected admission must not write")
})

test("recognizes notices stored in a content array", () => {
    assert.equal(
        isDcpNoticeMessage({
            content: [{ type: "text", text: `${"DCP internal notice"}: hidden` }],
        }),
        true,
    )
})

test("transcript covers missing messages, content arrays, and error states", () => {
    const circular: Record<string, unknown> = {}
    circular.self = circular
    const messages: any[] = [
        undefined,
        message("skip", "user", 1, "DCP internal notice: skipped"),
        {
            info: { id: "m1", role: "assistant", time: { created: 2 }, sessionID: "s" },
            parts: [
                {
                    type: "tool",
                    tool: "write",
                    callID: "call_write",
                    state: {
                        status: "completed",
                        input: circular,
                        content: [{ text: "first chunk" }, { text: "second chunk" }],
                    },
                },
                {
                    type: "tool",
                    tool: "read",
                    callID: "call_read",
                    state: { status: "error", error: circular },
                },
            ],
        },
    ]

    const transcript = buildTranscript(messages, 0, 2)
    assert.match(transcript, /\[tool write\]/)
    assert.match(transcript, /first chunk\nsecond chunk/)
    assert.match(transcript, /\[object Object\]/)
    assert.match(transcript, /\[tool read\]/)
    assert.doesNotMatch(transcript, /skipped/)
})

test("worker prompts omit absent global budget remainders", () => {
    const prompt = buildOutOfBandAgentPrompt({
        targetSessionID: "ses_prompt_budget",
        projectedTokens: 10,
        modelLimit: 0,
        round: 2,
        roundWriteBudget: 3,
        roundReadBudget: 4,
    })
    assert.match(prompt, /This round allows at most 3 successful write\(s\)\./)
    assert.match(prompt, /This round allows at most 4 read tokens\./)
    assert.doesNotMatch(prompt, /whole run has/)
})

test("range selection skips missing ids, notices, compacted, and unreferenced entries", () => {
    const state = createSessionState("compact")
    const messages: any[] = [
        { info: {} },
        message("notice", "user", 1, "DCP internal notice: skip"),
        message("m2", "assistant", 2, "compacted before start"),
        message("m3", "user", 3, "unreferenced"),
        message("m4", "user", 4, "start"),
        message("m5", "user", 5, "compacted after start"),
        message("m6", "user", 6, "tail"),
    ]
    assignMessageRefs(state, messages)
    state.messageIds.byRawId.delete("m3")
    state.prune.messages.byMessageId.set("m2", {
        tokenCount: 1,
        allBlockIds: [1],
        activeBlockIds: [1],
    })
    state.prune.messages.byMessageId.set("m5", {
        tokenCount: 1,
        allBlockIds: [1],
        activeBlockIds: [1],
    })

    const selected = selectOutOfBandRange(state, messages, 0, 7, 1_000_000)
    assert.ok(selected)
    assert.equal(selected.startRef, "@4@")
    assert.equal(selected.endRef, "@4@")

    const chunked = selectOutOfBandRange(state, messages, 4, 7, 1)
    assert.ok(chunked)
    assert.equal(chunked.endRef, "@4@")

    state.prune.messages.byMessageId.delete("m5")
    const overflow = selectOutOfBandRange(state, messages, 4, 7, 1)
    assert.ok(overflow)
    assert.equal(overflow.endRef, "@4@")
})

test("block selection skips too-small, empty, and inactive blocks", () => {
    const state = createSessionState("compact")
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
    state.prune.messages.blocksById.set(1, {
        ...base,
        blockId: 1,
        summaryTokens: 10,
    } as any)
    state.prune.messages.blocksById.set(2, {
        ...base,
        blockId: 2,
        summaryTokens: 50000,
        summary: "",
    } as any)
    state.prune.messages.blocksById.set(3, {
        ...base,
        blockId: 3,
        summaryTokens: 50000,
        effectiveMessageIds: [],
    } as any)
    state.prune.messages.blocksById.set(4, {
        ...base,
        blockId: 4,
        summaryTokens: 50000,
        deactivatedByUser: true,
    } as any)
    assert.equal(selectOutOfBandBlock(state), null)

    state.prune.messages.blocksById.set(5, {
        ...base,
        blockId: 5,
        summaryTokens: 50000,
    } as any)
    assert.equal(selectOutOfBandBlock(state)?.blockId, 5)
})

test("over-limit notices cover disabled and enabled modes and log failures", async () => {
    const sent: string[] = []
    const session = {
        synthetic: async (input: { text: string }) => {
            sent.push(input.text)
        },
    } as any

    await notifyOverLimit({
        session,
        sessionID: "ses_notice_off",
        logger: logger(),
        live: 200,
        limit: 100,
        mode: "off",
    })
    assert.match(sent[0]!, /Out-of-band compression is disabled/)

    await notifyOverLimit({
        session,
        sessionID: "ses_notice_allow",
        logger: logger(),
        live: 200,
        limit: 100,
        mode: "allow",
    })
    assert.match(sent[1]!, /\/dcp-compress --oob/)

    const warnings: Array<{ message: string; data: unknown }> = []
    const failingLogger = {
        ...logger(),
        warn: (message: string, data: unknown) => {
            warnings.push({ message, data })
        },
    }
    await notifyOverLimit({
        session: {
            synthetic: async () => {
                throw new Error("synthetic failed")
            },
        } as any,
        sessionID: "ses_notice_fail",
        logger: failingLogger,
        live: 200,
        limit: 100,
        mode: "allow",
    })
    assert.equal(warnings[0]?.message, "Failed to show DCP out-of-band notice")
    assert.match(String((warnings[0]?.data as { error: string }).error), /synthetic failed/)
})

test("block replacement rejects inactive blocks and summaries that clean to nothing", async () => {
    const inactive = buildActiveBlockState("old summary")
    await assert.rejects(
        applyRecompressedBlock({
            state: inactive.state,
            messages: inactive.messages,
            logger: logger(),
            block: { ...inactive.block, active: false },
            summary: "short",
        }),
        /not active/,
    )

    const empty = buildActiveBlockState("old summary")
    await assert.rejects(
        applyRecompressedBlock({
            state: empty.state,
            messages: empty.messages,
            logger: logger(),
            block: empty.block,
            summary: "   [Compressed conversation section]   ",
        }),
        /empty/,
    )
})

test("block replacement falls back to the block origin and skips duplicate headings", async () => {
    const fallback = buildActiveBlockState("old summary ".repeat(200))
    const replaced = await applyRecompressedBlock({
        state: fallback.state,
        messages: [{ info: {} } as any],
        logger: logger(),
        block: fallback.block,
        summary: "brand new shorter summary",
    })
    assert.equal(
        fallback.state.prune.messages.blocksById.get(replaced.blockId)?.compressMessageId,
        "m2",
    )

    const protectedBody = [
        "old summary ".repeat(500),
        PROTECTED_CONTENT_HEADINGS[0],
        "verbatim user prompt",
        "",
        PROTECTED_CONTENT_HEADINGS[2],
        "protected tool output",
    ].join("\n")
    const duplicate = buildActiveBlockState(protectedBody)
    const result = await applyRecompressedBlock({
        state: duplicate.state,
        messages: duplicate.messages,
        logger: logger(),
        block: duplicate.block,
        summary: `new summary\n\n${PROTECTED_CONTENT_HEADINGS[0]}\nalready present here`,
    })
    const created = duplicate.state.prune.messages.blocksById.get(result.blockId)
    assert.match(created?.summary ?? "", /protected tool output/)
    assert.match(created?.summary ?? "", /already present here/)
})

test("the runtime finds active runs by target and ignores terminal ones", () => {
    const runtime = createOutOfBandRuntime()
    const run = {
        childSessionID: "child-find",
        targetSessionID: "ses_find",
        runId: "run-find",
        status: "running",
    } as OobRun
    runtime.register(run)
    assert.equal(runtime.findActiveForTarget("ses_find"), run)
    assert.equal(runtime.findActiveForTarget("ses_other"), undefined)
    run.status = "failed"
    assert.equal(runtime.findActiveForTarget("ses_find"), undefined)
})

test("an initial load for a foreign session fails closed", async () => {
    const storage = memoryStorage()
    const target = completingTarget(async () => ({
        state: createSessionState("compact"),
        messages: [],
    }))
    await assert.rejects(
        runOutOfBandAgent({
            session: target.session as any,
            host: target.host,
            state: target.state,
            messages: [],
            sessionID: target.sessionID,
            directory: "/tmp/project",
            instruction: "compress",
            lock: scriptedLock(async () => true),
            storage: storage.storage,
            suppressSyntheticNotice: true,
        }),
        (error: unknown) => error instanceof OobPublicationBlockedError,
    )
    assert.equal(storage.writes.length, 0)
})

test("a pre-round reload for a foreign session fails closed", async () => {
    const storage = memoryStorage()
    const wrong = createSessionState("compact")
    let loads = 0
    let live: SessionState | undefined
    const target = completingTarget(async () => {
        loads += 1
        if (loads === 1 && live) {
            return { state: live, messages: [] }
        }
        return { state: wrong, messages: [] }
    })
    live = target.state

    await assert.rejects(
        runOutOfBandAgent({
            session: target.session as any,
            host: target.host,
            state: target.state,
            messages: [],
            sessionID: target.sessionID,
            directory: "/tmp/project",
            instruction: "compress",
            lock: scriptedLock(async () => true),
            storage: storage.storage,
            suppressSyntheticNotice: true,
        }),
        (error: unknown) => error instanceof OobPublicationBlockedError,
    )
    assert.equal(storage.writes.length, 0)
})

test("a foreign session already registered for the target blocks a new run", async () => {
    const storage = memoryStorage()
    let live: SessionState | undefined
    const target = completingTarget(async () => ({
        state: live!,
        messages: [],
    }))
    live = target.state
    target.host.runtime.register({
        childSessionID: "child-existing",
        targetSessionID: target.sessionID,
        runId: "run-existing",
        status: "running",
    } as OobRun)

    const result = await runOutOfBandAgent({
        session: target.session as any,
        host: target.host,
        state: target.state,
        messages: [],
        sessionID: target.sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        lock: scriptedLock(async () => true),
        storage: storage.storage,
        suppressSyntheticNotice: true,
    })
    assert.equal(result.stopped, "failed")
    assert.equal(storage.writes.length, 0)
})

test("a non-integer write budget falls back to the default bound", async () => {
    const storage = memoryStorage()
    let live: SessionState | undefined
    const target = completingTarget(async () => ({
        state: live!,
        messages: [],
    }))
    live = target.state
    target.host.config.compress.outOfBandMaxChunks = 1.5

    const result = await runOutOfBandAgent({
        session: target.session as any,
        host: target.host,
        state: target.state,
        messages: [],
        sessionID: target.sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        lock: scriptedLock(async () => true),
        storage: storage.storage,
        suppressSyntheticNotice: true,
    })
    assert.equal(result.stopped, "completed")
})

test("notice detection treats content-less messages as ordinary", () => {
    assert.equal(isDcpNoticeMessage({}), false)
})

test("transcript handles absent metadata, oversized output, and sparse content", () => {
    const messages: any[] = [
        { info: { id: "m1" } },
        {
            info: { id: "m2", role: "assistant" },
            parts: [
                { type: "tool" },
                {
                    type: "tool",
                    tool: "read",
                    state: { status: "completed", output: "z".repeat(25_000) },
                },
                {
                    type: "tool",
                    state: {
                        status: "completed",
                        content: [{}, { text: "tail chunk" }],
                    },
                },
            ],
        },
    ]

    const transcript = buildTranscript(messages, 0, 1)
    assert.match(transcript, /role="unknown"/)
    assert.match(transcript, /\[tool unknown\]/)
    assert.match(transcript, /\[truncated \d+ characters\]/)
    assert.match(transcript, /tail chunk/)
})

test("target revision tolerates sparse messages and unset state", () => {
    const revision = targetRevision(createSessionState(), [
        { parts: [] } as any,
        { info: { id: "m2" }, parts: undefined } as any,
    ])
    assert.match(revision, /^|2\|m2\|/)
})

test("over-limit notices handle non-error synthetic failures", async () => {
    const warnings: Array<{ data: unknown }> = []
    const failingLogger = {
        ...logger(),
        warn: (_message: string, data: unknown) => {
            warnings.push({ data })
        },
    }
    await notifyOverLimit({
        session: {
            synthetic: async () => {
                throw "synthetic string"
            },
        } as any,
        sessionID: "ses_notice_string_failure",
        logger: failingLogger,
        live: 200,
        limit: 100,
        mode: "allow",
    })
    assert.equal(warnings.length, 1)
    assert.equal((warnings[0]?.data as { error: string }).error, "synthetic string")
})

test("a runner carries the session model variant into the child", async () => {
    const storage = memoryStorage()
    const user = message("u1", "user", 1, "hello")
    user.info.model = { providerID: "provider", modelID: "model", variant: "fast" }
    let createdInput: any
    let live: SessionState | undefined
    const target = completingTarget(async () => ({ state: live!, messages: [user] }))
    live = target.state
    const sessionID = target.sessionID
    target.session.create = (async (input: any) => {
        createdInput = input
        return { id: "child-variant" }
    }) as any

    const result = await runOutOfBandAgent({
        session: target.session as any,
        host: target.host,
        state: target.state,
        messages: [user],
        sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        lock: scriptedLock(async () => true),
        storage: storage.storage,
        suppressSyntheticNotice: true,
    })
    assert.equal(result.stopped, "completed")
    assert.deepEqual(createdInput.model, {
        providerID: "provider",
        id: "model",
        variant: "fast",
    })
})

test("a non-error verification failure reports a failed partial", async () => {
    const storage = memoryStorage()
    let loads = 0
    let live: SessionState | undefined
    const target = completingTarget(async () => {
        loads += 1
        if (loads === 3) {
            throw "plain verification failure"
        }
        return { state: live!, messages: [] }
    })
    live = target.state

    const result = await runOutOfBandAgent({
        session: target.session as any,
        host: target.host,
        state: target.state,
        messages: [],
        sessionID: target.sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        lock: scriptedLock(async () => true),
        storage: storage.storage,
        suppressSyntheticNotice: true,
    })
    assert.equal(result.stopped, "failed")
})

function completedOob(overrides: Partial<OutOfBandResult> = {}): OutOfBandResult {
    return {
        chunks: 2,
        rounds: 1,
        before: 1000,
        after: 100,
        stopped: "completed",
        blocks: 1,
        runId: "run-tool",
        blocksBefore: 0,
        ...overrides,
    }
}

function agentToolContext(sessionID: string): any {
    return {
        sessionID,
        agent: "build",
        messageID: "msg-agent-oob",
        progress: async () => {},
        ask: async () => {},
    }
}

function statefulToolLock() {
    let held = false
    let forced: unknown
    const stats = { acquires: 0, releases: 0 }
    const lock: OobSessionLock = {
        directory: "/locks",
        async tryAcquire(sessionID) {
            stats.acquires += 1
            if (forced) {
                throw forced
            }
            if (held) {
                throw new OobLockedError("held", sessionID, `/locks/${sessionID}.lock`)
            }
            held = true
            return {
                sessionID,
                lockPath: `/locks/${sessionID}.lock`,
                metadata: {
                    sessionID,
                    runId: "run-agent-tool",
                    pid: 1,
                    hostname: "host",
                    startedAt: 1,
                    heartbeatAt: 1,
                },
                isHeld: () => held,
                freshFor: () => true,
                leaseRemainingMs: () => 1_000,
                heartbeat: async () => true,
                renew: async () => true,
                release: async () => {
                    stats.releases += 1
                    held = false
                },
            }
        },
    }
    return {
        lock,
        stats,
        failWith(error: unknown) {
            forced = error
        },
        isHeld: () => held,
    }
}

function agentToolHarness(
    options: {
        overrides?: Record<string, any>
        state?: Record<string, any>
        run?: (input: OutOfBandAgentInput) => Promise<OutOfBandResult>
        lock?: OobSessionLock
        activeRuns?: OobActiveRunRegistry
        serialize?: OobSerialize
        admission?: CompressionAdmissionGuard
        admissionLeaseExpired?: (handle: OobLockHandle) => boolean
        renewAdmissionLease?: (handle: OobLockHandle) => boolean | Promise<boolean>
    } = {},
) {
    const sessionID = "ses_agent_oob"
    const state = createSessionState("compact")
    state.sessionId = sessionID
    state.compressPermission = "allow"
    state.modelContextLimit = 100_000
    Object.assign(state, options.state)
    const messages = [message("m1", "user", 1, "hello"), message("m2", "assistant", 2, "done")]
    assignMessageRefs(state, messages)
    let serialCalls = 0
    let loadCalls = 0
    let admissionChecks = 0
    let renewCalls = 0
    const loadOptionsSeen: Array<Record<string, unknown> | undefined> = []
    const host: AgentOutOfBandToolHost = {
        config: config({ outOfBandTool: true, ...options.overrides }),
        logger: logger(),
        runtime: createOutOfBandRuntime(),
        loadTarget: async (_sessionID, loadOptions) => {
            loadCalls += 1
            loadOptionsSeen.push(loadOptions as unknown as Record<string, unknown>)
            return { state, messages }
        },
        legacyFor: () => ({ execute: async () => "" }),
        lock: options.lock ?? scriptedLock(async () => true),
        activeRuns: options.activeRuns,
        serialize:
            options.serialize ??
            (async (_sessionID, operation) => {
                serialCalls += 1
                return operation()
            }),
        session: {} as any,
        directory: "/tmp/project",
        admission: options.admission,
        admissionLeaseExpired: (handle) => {
            admissionChecks += 1
            return options.admissionLeaseExpired?.(handle) ?? false
        },
        renewAdmissionLease: async (handle) => {
            renewCalls += 1
            return (await options.renewAdmissionLease?.(handle)) ?? true
        },
        run: options.run ?? (async () => completedOob()),
    }
    return {
        host,
        state,
        messages,
        sessionID,
        stats: {
            serialCalls: () => serialCalls,
            loadCalls: () => loadCalls,
            admissionChecks: () => admissionChecks,
            renewCalls: () => renewCalls,
        },
        loadOptionsSeen,
    }
}

test("the agent OOB gate allows only an allowed, enabled run", () => {
    const base = {
        enabled: true,
        permission: "allow" as const,
        mode: "allow" as const,
        subAgent: false,
        allowSubAgents: false,
    }
    function refusal(input: Parameters<typeof resolveAgentOutOfBandTool>[0]): string {
        const decision = resolveAgentOutOfBandTool(input)
        assert.equal(decision.kind, "refuse")
        return decision.kind === "refuse" ? decision.message : ""
    }

    assert.deepEqual(resolveAgentOutOfBandTool(base), { kind: "run" })
    assert.deepEqual(resolveAgentOutOfBandTool({ ...base, mode: "always" }), { kind: "run" })
    assert.deepEqual(resolveAgentOutOfBandTool({ ...base, subAgent: true, allowSubAgents: true }), {
        kind: "run",
    })

    assert.match(refusal({ ...base, enabled: false }), /disabled by configuration/)
    assert.match(refusal({ ...base, permission: "deny" }), /denied by configuration/)
    assert.match(refusal({ ...base, permission: "ask" }), /explicit permission/)
    assert.match(refusal({ ...base, permission: undefined }), /explicit permission/)
    assert.match(refusal({ ...base, mode: "off" }), /turned off/)
    assert.match(refusal({ ...base, mode: "ask" }), /requires user approval/)
    assert.match(refusal({ ...base, subAgent: true, allowSubAgents: false }), /subagent sessions/)
})

test("outOfBandTool config validates as a boolean and merges over the default", () => {
    assert.deepEqual(validateConfigTypes({ compress: { outOfBandTool: true } }), [])
    assert.deepEqual(validateConfigTypes({ compress: { outOfBandTool: false } }), [])
    const errors = validateConfigTypes({ compress: { outOfBandTool: "yes" } })
    assert.equal(errors.length, 1)
    assert.equal(errors[0].key, "compress.outOfBandTool")
    assert.equal(errors[0].expected, "boolean")

    const globalPath = join("/mem/home", ".config", "opencode", "dcp.json")
    const files = new Map<string, string>([
        [globalPath, JSON.stringify({ compress: { outOfBandTool: true } })],
    ])
    const options = {
        env: {},
        homeDir: "/mem/home",
        exists: (path: string) => files.has(path),
        stat: () => ({ isDirectory: () => true }),
        readFile: (path: string) => {
            const content = files.get(path)
            if (content === undefined) throw new Error(`ENOENT: ${path}`)
            return content
        },
        writeFile: () => {},
        mkdir: () => {},
        schedule: () => {},
        parseJson: (text: string) => JSON.parse(text),
    }
    const ctx = { directory: "/mem/project", client: { tui: { showToast: () => {} } } }
    assert.equal(getConfig(ctx, options).compress.outOfBandTool, true)

    files.clear()
    assert.equal(getConfig(ctx, options).compress.outOfBandTool, false)
})

test("compress_oob passes an explicit instruction verbatim and hides secrets from its result", async () => {
    let captured: OutOfBandAgentInput | undefined
    const h = agentToolHarness({
        run: async (input) => {
            captured = input
            // Mirrors the runner's own finally: the no-op handle is invoked
            // while the tool keeps the real release.
            await input.lockHandle!.release()
            return completedOob({
                report: "SECRET-WORKER-REPORT",
                childSessionID: "child-secret",
            })
        },
    })
    h.host.config.experimental = { allowSubAgents: true, customPrompts: false }
    const tool = createAgentOutOfBandTool(h.host)
    const result = (await tool.execute(
        { instruction: "  focus on auth  " },
        agentToolContext(h.sessionID),
    )) as { output: string }

    assert.equal(captured?.instruction, "  focus on auth  ")
    assert.equal(captured?.sessionID, h.sessionID)
    assert.equal(captured?.directory, "/tmp/project")
    assert.equal(captured?.suppressSyntheticNotice, true)
    assert.equal(captured?.serialize, h.host.serialize)
    assert.equal(captured?.lock, h.host.lock)
    assert.equal(captured?.lockHandle?.sessionID, h.sessionID)
    assert.equal(h.stats.serialCalls(), 2)
    assert.equal(h.stats.loadCalls(), 2)
    assert.equal(h.loadOptionsSeen[0]?.readOnly, true)
    assert.equal(
        h.loadOptionsSeen[1]?.alreadySerialized,
        true,
        "the write-capable load must run inside the caller's serial section",
    )
    assert.match(result.output, /runId: run-tool/)
    assert.match(result.output, /chunks: 2/)
    assert.doesNotMatch(result.output, /SECRET-WORKER-REPORT|child-secret|focus on auth/)
})

test("compress_oob defaults the instruction and passes no override when omitted", async () => {
    let captured: OutOfBandAgentInput | undefined
    const h = agentToolHarness({
        run: async (input) => {
            captured = input
            await input.lockHandle!.release()
            return completedOob()
        },
    })
    const tool = createAgentOutOfBandTool(h.host)
    const result = (await tool.execute(null, agentToolContext(h.sessionID))) as {
        output: string
    }
    assert.equal(captured?.instruction, undefined)
    assert.match(result.output, /stopped: completed/)
})

test("compress_oob fails closed when the admission lease expires during the serial wait", async () => {
    const lock = statefulToolLock()
    let serialWaits = 0
    let expired = false
    let runs = 0
    const h = agentToolHarness({
        lock: lock.lock,
        admissionLeaseExpired: () => expired,
        serialize: async (_sessionID, operation) => {
            serialWaits += 1
            // The second section is the write-capable load: the queue wait
            // outlives the lease before that section can start.
            if (serialWaits === 2) {
                expired = true
            }
            return operation()
        },
        run: async () => {
            runs += 1
            return completedOob()
        },
    })
    await assert.rejects(
        createAgentOutOfBandTool(h.host).execute({}, agentToolContext(h.sessionID)),
        /already active for this session/,
    )
    assert.equal(runs, 0)
    assert.equal(h.stats.loadCalls(), 1, "the write-capable load must not run")
    assert.equal(lock.stats.releases, 1)
    assert.equal(lock.isHeld(), false)
})

test("compress_oob renews the admission lease before the load and before the runner", async () => {
    const h = agentToolHarness()
    const result = (await createAgentOutOfBandTool(h.host).execute(
        {},
        agentToolContext(h.sessionID),
    )) as { output: string }
    assert.match(result.output, /runId: run-tool/)
    // One expiry probe after acquisition and one inside the queue, then the
    // strict renewal after the write-capable reload, immediately before the
    // runner starts.
    assert.equal(h.stats.admissionChecks(), 2)
    assert.equal(h.stats.renewCalls(), 3)
})

test("compress_oob releases the lock and starts no run when renewal fails", async () => {
    let runs = 0
    const initial = statefulToolLock()
    const initialHost = agentToolHarness({
        lock: initial.lock,
        renewAdmissionLease: () => false,
        run: async () => {
            runs += 1
            return completedOob()
        },
    })
    await assert.rejects(
        createAgentOutOfBandTool(initialHost.host).execute(
            {},
            agentToolContext(initialHost.sessionID),
        ),
        /already active for this session/,
    )
    assert.equal(initialHost.stats.renewCalls(), 1)
    assert.equal(initialHost.stats.loadCalls(), 1)
    assert.equal(initial.stats.releases, 1)
    assert.equal(initial.isHeld(), false)

    let renews = 0
    const late = statefulToolLock()
    const lateHost = agentToolHarness({
        lock: late.lock,
        renewAdmissionLease: () => {
            renews += 1
            // The post-load renewal is the third one and fails: another
            // process may have taken over while the reload ran.
            return renews < 3
        },
        run: async () => {
            runs += 1
            return completedOob()
        },
    })
    await assert.rejects(
        createAgentOutOfBandTool(lateHost.host).execute({}, agentToolContext(lateHost.sessionID)),
        /already active for this session/,
    )
    assert.equal(runs, 0)
    assert.equal(lateHost.stats.loadCalls(), 2, "the reload happens before the final probe")
    assert.equal(late.stats.releases, 1)
    assert.equal(late.isHeld(), false)
})

test("compress_oob refuses ask, off, denied, and subagent calls without running", async () => {
    for (const mode of ["ask", "off"]) {
        let ran = 0
        const lock = statefulToolLock()
        const h = agentToolHarness({
            overrides: { outOfBand: mode },
            lock: lock.lock,
            run: async () => {
                ran += 1
                return completedOob()
            },
        })
        const output = (
            (await createAgentOutOfBandTool(h.host).execute({}, agentToolContext(h.sessionID))) as {
                output: string
            }
        ).output
        assert.match(output, /\/dcp-compress --oob/)
        assert.equal(ran, 0, `${mode} must not run`)
        assert.equal(lock.stats.acquires, 0)
        assert.equal(h.stats.loadCalls(), 1, `${mode} must stop at the read-only plan`)
    }

    let ran = 0
    const permissionLock = statefulToolLock()
    const busy = agentToolHarness({
        state: { compressPermission: "ask" },
        lock: permissionLock.lock,
        run: async () => {
            ran += 1
            return completedOob()
        },
    })
    const denied = (await createAgentOutOfBandTool(busy.host).execute(
        {},
        agentToolContext(busy.sessionID),
    )) as { output: string }
    assert.match(denied.output, /explicit permission/)
    assert.equal(ran, 0)
    assert.equal(permissionLock.stats.acquires, 0)

    const denyLock = statefulToolLock()
    const deniedHost = agentToolHarness({
        state: { compressPermission: "deny" },
        lock: denyLock.lock,
    })
    const denyOutput = (await createAgentOutOfBandTool(deniedHost.host).execute(
        {},
        agentToolContext(deniedHost.sessionID),
    )) as { output: string }
    assert.match(denyOutput.output, /denied by configuration/)

    const subagentLock = statefulToolLock()
    const subagent = agentToolHarness({
        state: { isSubAgent: true },
        lock: subagentLock.lock,
    })
    const subagentOutput = (await createAgentOutOfBandTool(subagent.host).execute(
        {},
        agentToolContext(subagent.sessionID),
    )) as { output: string }
    assert.match(subagentOutput.output, /subagent sessions/)
    assert.equal(subagentLock.stats.acquires, 0)
})

test("compress_oob fails closed while another run holds the session lock", async () => {
    const lock = statefulToolLock()
    const first = await lock.lock.tryAcquire("ses_agent_oob")
    const h = agentToolHarness({ lock: lock.lock })
    await assert.rejects(
        createAgentOutOfBandTool(h.host).execute({}, agentToolContext(h.sessionID)),
        /already active for this session/,
    )
    await first.release()

    const boom = new Error("lock probe failed")
    const broken = statefulToolLock()
    broken.failWith(boom)
    const brokenHost = agentToolHarness({ lock: broken.lock })
    await assert.rejects(
        createAgentOutOfBandTool(brokenHost.host).execute(
            {},
            agentToolContext(brokenHost.sessionID),
        ),
        (error: unknown) => error === boom,
    )
})

test("a concurrent compress_oob call is refused while the first run completes", async () => {
    const lock = statefulToolLock()
    let runs = 0
    let started: () => void = () => {}
    const startedPromise = new Promise<void>((resolve) => {
        started = resolve
    })
    let finish: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
        finish = resolve
    })
    const h = agentToolHarness({
        lock: lock.lock,
        run: async (input) => {
            runs += 1
            started()
            await gate
            await input.lockHandle!.release()
            return completedOob()
        },
    })
    const tool = createAgentOutOfBandTool(h.host)
    const first = tool.execute({ instruction: "first" }, agentToolContext(h.sessionID))
    await startedPromise

    await assert.rejects(
        tool.execute({ instruction: "second" }, agentToolContext(h.sessionID)),
        /already active for this session/,
    )
    assert.equal(runs, 1)
    finish()
    const result = (await first) as { output: string }
    assert.match(result.output, /runId: run-tool/)
    assert.equal(lock.stats.releases, 1)
    assert.equal(lock.isHeld(), false)
})

test("a failed compress_oob runner still releases the shared lock", async () => {
    const lock = statefulToolLock()
    const h = agentToolHarness({
        lock: lock.lock,
        run: async (input) => {
            await input.lockHandle!.release()
            throw new Error("runner failed")
        },
    })
    await assert.rejects(
        createAgentOutOfBandTool(h.host).execute({}, agentToolContext(h.sessionID)),
        /runner failed/,
    )
    assert.equal(lock.stats.releases, 1)
    assert.equal(lock.isHeld(), false)
})

test("formatAgentOutOfBandResult reports runId and counts but no worker text", () => {
    const output = formatAgentOutOfBandResult(
        completedOob({ report: "secret report", childSessionID: "child-secret" }),
    )
    assert.match(output, /runId: run-tool/)
    assert.match(output, /stopped: completed/)
    assert.match(output, /rounds: 1/)
    assert.match(output, /chunks: 2/)
    assert.match(output, /before: 1000/)
    assert.match(output, /after: 100/)
    assert.match(output, /blocks: 1/)
    assert.doesNotMatch(output, /blocksBefore/)
    assert.doesNotMatch(output, /secret report|child-secret/)

    const unknown = formatAgentOutOfBandResult(completedOob({ runId: undefined }))
    assert.match(unknown, /runId: unknown/)
})

test("compression admission guard is process-shared and retires slots only when owners settle", () => {
    const guard = createCompressionAdmissionGuard()
    const otherGuard = createCompressionAdmissionGuard()
    const first = guard.tryEnter("ses_admission_a")
    assert.ok(first)
    assert.equal(first.sessionID, "ses_admission_a")
    assert.equal(guard.tryEnter("ses_admission_a"), undefined, "the same session is discarded")
    assert.equal(
        otherGuard.tryEnter("ses_admission_a"),
        undefined,
        "a replacement setup must share the process admission slot",
    )
    assert.equal(
        otherGuard.tryEnterInBandTool("ses_admission_a"),
        undefined,
        "an active tool admission is not a prompt reservation",
    )
    const other = guard.tryEnter("ses_admission_b")
    assert.ok(other, "a different session remains independent")

    first.release()
    const again = guard.tryEnter("ses_admission_a")
    assert.ok(again, "release must admit the next compression")
    first.release()
    assert.equal(
        guard.tryEnter("ses_admission_a"),
        undefined,
        "a stale idempotent release must not free a later holder's admission",
    )
    again.release()

    const reserved = guard.tryEnter("ses_admission_prompt")
    assert.ok(reserved)
    reserved.retainForPrompt()
    assert.equal(
        otherGuard.tryEnter("ses_admission_prompt"),
        undefined,
        "a prompt reservation rejects every non-tool entry point",
    )
    const handedOff = otherGuard.tryEnterInBandTool("ses_admission_prompt")
    assert.ok(handedOff, "the corresponding in-band tool claims the prompt reservation")
    handedOff.retainForPrompt()
    reserved.retainForPrompt()
    reserved.cancelPromptRetention()
    reserved.release()
    assert.equal(
        guard.tryEnter("ses_admission_prompt"),
        undefined,
        "the old reservation token must not free the handed-off tool slot",
    )
    handedOff.release()
    const afterHandoff = guard.tryEnter("ses_admission_prompt")
    assert.ok(afterHandoff, "the tool's release retires the shared slot")
    afterHandoff.release()

    const promptOnly = guard.tryEnter("ses_admission_prompt_release")
    assert.ok(promptOnly)
    promptOnly.retainForPrompt()
    promptOnly.release()
    const afterPromptRelease = guard.tryEnter("ses_admission_prompt_release")
    assert.ok(afterPromptRelease, "a failed or cancelled prompt releases its reservation")
    afterPromptRelease.release()

    const cancelledPrompt = guard.tryEnter("ses_admission_prompt_cancel")
    assert.ok(cancelledPrompt)
    cancelledPrompt.retainForPrompt()
    cancelledPrompt.cancelPromptRetention()
    assert.equal(
        otherGuard.tryEnterInBandTool("ses_admission_prompt_cancel"),
        undefined,
        "a cancelled prompt cannot hand its slot off to a tool",
    )
    cancelledPrompt.cancelPromptRetention()
    cancelledPrompt.release()
    const afterCancelledPrompt = guard.tryEnter("ses_admission_prompt_cancel")
    assert.ok(afterCancelledPrompt, "the slot retires when the command cleanup releases it")
    afterCancelledPrompt.release()

    const freshTool = otherGuard.tryEnterInBandTool("ses_admission_tool")
    assert.ok(freshTool, "the in-band tool without an active slot claims normally")
    freshTool.release()
    other.release()
})

test("compress_oob rejects immediately when the shared admission is held", async () => {
    const guard = createCompressionAdmissionGuard()
    const held = guard.tryEnter("ses_agent_oob")
    assert.ok(held)
    const lock = statefulToolLock()
    let runs = 0
    const h = agentToolHarness({
        lock: lock.lock,
        admission: guard,
        run: async () => {
            runs += 1
            return completedOob()
        },
    })
    const tool = createAgentOutOfBandTool(h.host)
    await assert.rejects(tool.execute({}, agentToolContext(h.sessionID)), (error: unknown) => {
        assert.ok(error instanceof CompressionInProgressError)
        assert.equal(error.code, "COMPRESSION_IN_PROGRESS")
        assert.equal(error.sessionID, h.sessionID)
        assert.equal(error.message, COMPRESSION_ALREADY_ACTIVE_MESSAGE)
        return true
    })
    assert.equal(runs, 0, "the discarded request must not run")
    assert.equal(h.stats.serialCalls(), 0, "the discarded request must not queue on serial")
    assert.equal(h.stats.loadCalls(), 0, "the discarded request must not load")
    assert.equal(lock.stats.acquires, 0, "the discarded request must not touch the lock")

    held.release()
    const result = (await tool.execute({}, agentToolContext(h.sessionID))) as { output: string }
    assert.match(result.output, /runId: run-tool/)
    assert.equal(runs, 1, "a release must admit the next compression")
    assert.equal(lock.stats.acquires, 1)
})

function activeRunRegistryHarness(initial: Map<string, string> = new Map()) {
    const files = initial
    const dirs = new Set<string>()
    const calls = { mkdir: 0, read: 0, write: 0, unlink: 0 }
    let failRead: unknown
    let failUnlink: unknown
    const fileSystem: OobActiveRunRegistryFileSystem = {
        mkdir: async (path, options) => {
            calls.mkdir += 1
            if (options?.recursive) dirs.add(path)
        },
        readFile: async (path) => {
            calls.read += 1
            if (failRead !== undefined) throw failRead
            const content = files.get(path)
            if (content === undefined) {
                const error = new Error(`ENOENT: ${path}`) as Error & { code?: string }
                error.code = "ENOENT"
                throw error
            }
            return content
        },
        writeFile: async (path, data) => {
            calls.write += 1
            files.set(path, data)
        },
        unlink: async (path) => {
            calls.unlink += 1
            if (failUnlink !== undefined) throw failUnlink
            if (!files.has(path)) {
                const error = new Error(`ENOENT: ${path}`) as Error & { code?: string }
                error.code = "ENOENT"
                throw error
            }
            files.delete(path)
        },
    }
    const registry = createOobActiveRunRegistry({ directory: "/mem/runs", fileSystem })
    return {
        registry,
        files,
        dirs,
        calls,
        setFailRead(error: unknown) {
            failRead = error
        },
        setFailUnlink(error: unknown) {
            failUnlink = error
        },
    }
}

test("active run registry persists encoded records, validates them, and releases only its own run", async () => {
    const harness = activeRunRegistryHarness()
    const target = "ses/oob active"
    assert.equal(await harness.registry.read(target), undefined, "absent record is not active")
    assert.equal(harness.calls.read, 1)

    await harness.registry.write({
        sessionID: target,
        runId: "run-1",
        childSessionID: "child-1",
    })
    assert.equal(harness.calls.mkdir, 1)
    assert.equal(harness.dirs.has("/mem/runs"), true)
    const path = "/mem/runs/ses%2Foob%20active.active.json"
    assert.equal(
        harness.files.get(path),
        JSON.stringify({ sessionID: target, runId: "run-1", childSessionID: "child-1" }),
    )
    assert.deepEqual(await harness.registry.read(target), {
        sessionID: target,
        runId: "run-1",
        childSessionID: "child-1",
    })

    await harness.registry.write({ sessionID: target, runId: "run-2" })
    assert.deepEqual(await harness.registry.read(target), {
        sessionID: target,
        runId: "run-2",
    })

    await harness.registry.release(target, "run-1")
    assert.equal(harness.calls.unlink, 0, "a mismatched run must not remove another record")
    await harness.registry.release(target, "run-2")
    assert.equal(harness.calls.unlink, 1)
    assert.equal(harness.files.has(path), false)
    await harness.registry.release(target, "run-2")

    await harness.registry.write({ sessionID: target, runId: "run-3" })
    const enoent = Object.assign(new Error("missing"), { code: "ENOENT" })
    harness.setFailUnlink(enoent)
    await harness.registry.release(target, "run-3")
    harness.setFailUnlink(new Error("unlink denied"))
    await assert.rejects(harness.registry.release(target, "run-3"), /unlink denied/)
})

test("active run registry treats invalid records and read failures as fail-closed activity", async () => {
    const target = "ses_invalid_record"
    const path = "/mem/runs/ses_invalid_record.active.json"
    const invalidPayloads = [
        "not json",
        "null",
        "[]",
        "{}",
        JSON.stringify({ sessionID: "other", runId: "run-1" }),
        JSON.stringify({ sessionID: target, runId: 1 }),
        JSON.stringify({ sessionID: target, runId: "run-1", childSessionID: 1 }),
        JSON.stringify({ sessionID: target, runId: "run-1", childSessionID: null }),
    ]
    for (const payload of invalidPayloads) {
        const harness = activeRunRegistryHarness(new Map([[path, payload]]))
        await assert.rejects(
            harness.registry.read(target),
            (error: unknown) => error instanceof OobActiveRunRegistryError,
        )
        assert.equal(await hasActiveOobRun(harness.registry, target), true)
    }

    const failing = activeRunRegistryHarness()
    failing.setFailRead(new Error("EACCES"))
    await assert.rejects(failing.registry.read(target), /EACCES/)
    assert.equal(await hasActiveOobRun(failing.registry, target), true)

    const valid = activeRunRegistryHarness(
        new Map([[path, JSON.stringify({ sessionID: target, runId: "run-1" })]]),
    )
    assert.equal(await hasActiveOobRun(valid.registry, target), true)
    assert.equal(await hasActiveOobRun(undefined, target), false)
    assert.equal(await hasActiveOobRun(valid.registry, "ses_absent"), false)
})

test("node active run registry file system adapter forwards every operation", async () => {
    const calls: Array<{ name: string; args: unknown[] }> = []
    const nodeIo: OobActiveRunRegistryNodeFileSystem = {
        mkdir: async (...args) => {
            calls.push({ name: "mkdir", args })
        },
        readFile: async (...args) => {
            calls.push({ name: "readFile", args })
            return "content"
        },
        writeFile: async (...args) => {
            calls.push({ name: "writeFile", args })
        },
        unlink: async (...args) => {
            calls.push({ name: "unlink", args })
        },
    }
    const adapter = createNodeOobActiveRunRegistryFileSystem(nodeIo)
    await adapter.mkdir("/mem/runs", { recursive: true })
    assert.equal(await adapter.readFile("/mem/runs/a", "utf8"), "content")
    await adapter.writeFile("/mem/runs/a", "data", "utf8")
    await adapter.unlink("/mem/runs/a")
    assert.deepEqual(calls, [
        { name: "mkdir", args: ["/mem/runs", { recursive: true }] },
        { name: "readFile", args: ["/mem/runs/a", "utf8"] },
        { name: "writeFile", args: ["/mem/runs/a", "data", "utf8"] },
        { name: "unlink", args: ["/mem/runs/a"] },
    ])
})

test("memory active run registry keeps records in memory and releases only its own run", async () => {
    const registry = createMemoryOobActiveRunRegistry({ directory: "/mem/memory-runs" })
    assert.equal(registry.directory, "/mem/memory-runs")
    const target = "ses_memory_run"
    assert.equal(await registry.read(target), undefined)
    await registry.write({ sessionID: target, runId: "run-1" })
    assert.deepEqual(await registry.read(target), { sessionID: target, runId: "run-1" })
    const snapshot = await registry.read(target)
    snapshot!.runId = "mutated"
    assert.equal((await registry.read(target))?.runId, "run-1", "reads must return copies")
    await registry.write({ sessionID: target, runId: "run-1", childSessionID: "child-1" })
    assert.deepEqual(await registry.read(target), {
        sessionID: target,
        runId: "run-1",
        childSessionID: "child-1",
    })
    await registry.release(target, "other-run")
    assert.equal((await registry.read(target))?.runId, "run-1")
    await registry.release(target, "run-1")
    assert.equal(await registry.read(target), undefined)
    await registry.release(target, "run-1")
})

test("activeOobRunError names the persisted record path for manual reclaim", async () => {
    const sessionID = "ses/blocked active"
    const recordPath = activeRunRecordPath("/mem/runs", sessionID)
    assert.equal(recordPath, "/mem/runs/ses%2Fblocked%20active.active.json")
    assert.equal(await activeOobRunError(undefined, sessionID), undefined)
    const harness = activeRunRegistryHarness()
    assert.equal(await activeOobRunError(harness.registry, sessionID), undefined)
    await harness.registry.write({
        sessionID,
        runId: "orphan-run",
        childSessionID: "orphan-child",
    })
    const error = await activeOobRunError(harness.registry, sessionID)
    assert.ok(error instanceof CompressionInProgressError)
    assert.equal(error.activeRunPath, recordPath)
    assert.ok(error.message.includes(recordPath))
    assert.match(error.message, /still has an unreleased active run record/)
    assert.match(error.message, /remove that record and the session lock file/)
})

test("compress_oob rejects a persisted active record before admission, load, or lock", async () => {
    const registry = activeRunRegistryHarness()
    const h = agentToolHarness()
    const sessionID = h.sessionID
    await registry.registry.write({
        sessionID,
        runId: "orphan-run",
        childSessionID: "orphan-child",
    })
    const lock = statefulToolLock()
    let runs = 0
    const toolHost = agentToolHarness({
        lock: lock.lock,
        activeRuns: registry.registry,
        run: async () => {
            runs += 1
            return completedOob()
        },
    })
    const tool = createAgentOutOfBandTool(toolHost.host)
    await assert.rejects(
        tool.execute({}, agentToolContext(toolHost.sessionID)),
        (error: unknown) => {
            assert.ok(error instanceof CompressionInProgressError)
            assert.equal(error.activeRunPath, activeRunRecordPath("/mem/runs", sessionID))
            assert.ok(error.message.includes("/mem/runs/"))
            return true
        },
    )
    assert.equal(toolHost.stats.serialCalls(), 0)
    assert.equal(toolHost.stats.loadCalls(), 0)
    assert.equal(lock.stats.acquires, 0)
    assert.equal(runs, 0)
})

test("runOutOfBandAgent rejects a persisted orphan record before lock, load, or child", async () => {
    const sessionID = "ses_oob_restart_orphan"
    const state = createSessionState("compact")
    state.sessionId = sessionID
    state.compressPermission = "allow"
    const registry = activeRunRegistryHarness()
    await registry.registry.write({
        sessionID,
        runId: "orphan-run",
        childSessionID: "orphan-child",
    })
    const calls = { loads: 0, creates: 0, interrupts: 0 }
    const host: OutOfBandToolHost = {
        config: config({ outOfBandMaxChunks: 1 }),
        logger: logger(),
        runtime: createOutOfBandRuntime(),
        loadTarget: async () => {
            calls.loads += 1
            return { state, messages: [] }
        },
        legacyFor: () => ({ execute: async () => "" }),
    }
    const session = stalledSession({
        async create() {
            calls.creates += 1
            return { id: "child-new" }
        },
        async interrupt() {
            calls.interrupts += 1
        },
    })
    const lock = scriptedLock(
        async () => true,
        () => {
            throw new Error("lock must not be released")
        },
    )
    let acquired = 0
    const countingLock: OobSessionLock = {
        directory: lock.directory,
        tryAcquire: async (id) => {
            acquired += 1
            return lock.tryAcquire(id)
        },
    }
    await assert.rejects(
        runOutOfBandAgent({
            session: session as any,
            host,
            state,
            messages: [],
            sessionID,
            directory: "/tmp/project",
            instruction: "compress",
            lock: countingLock,
            activeRuns: registry.registry,
            storage: memoryStorage().storage,
            suppressSyntheticNotice: true,
        }),
        (error: unknown) => {
            assert.ok(error instanceof CompressionInProgressError)
            assert.equal(error.activeRunPath, activeRunRecordPath("/mem/runs", sessionID))
            assert.ok(error.message.includes(activeRunRecordPath("/mem/runs", sessionID)))
            return true
        },
    )
    assert.equal(acquired, 0)
    assert.equal(calls.loads, 0)
    assert.equal(calls.creates, 0)
    assert.equal(calls.interrupts, 0)
})

test("runOutOfBandAgent re-checks the registry after loading before child creation", async () => {
    const sessionID = "ses_oob_registry_race"
    const state = createSessionState("compact")
    state.sessionId = sessionID
    state.compressPermission = "allow"
    let reads = 0
    const registry: OobActiveRunRegistry = {
        directory: "/mem/runs",
        read: async () => {
            reads += 1
            if (reads === 1) return undefined
            return { sessionID, runId: "raced-run", childSessionID: "raced-child" }
        },
        write: async () => {},
        release: async () => {},
    }
    let creates = 0
    const host: OutOfBandToolHost = {
        config: config({ outOfBandMaxChunks: 1 }),
        logger: logger(),
        runtime: createOutOfBandRuntime(),
        loadTarget: async () => ({ state, messages: [] }),
        legacyFor: () => ({ execute: async () => "" }),
    }
    const session = stalledSession({
        async create() {
            creates += 1
            return { id: "child-new" }
        },
    })
    const result = await runOutOfBandAgent({
        session: session as any,
        host,
        state,
        messages: [],
        sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        lock: scriptedLock(async () => true),
        activeRuns: registry,
        storage: memoryStorage().storage,
        suppressSyntheticNotice: true,
    })
    assert.equal(result.stopped, "failed")
    assert.equal(reads, 2)
    assert.equal(creates, 0)
})

test("runOutOfBandAgent persists the active run and child identity, then releases it", async () => {
    const harness = agentLockTarget()
    const writes: OobActiveRunRecord[] = []
    const releases: Array<{ sessionID: string; runId: string }> = []
    let reads = 0
    const registry: OobActiveRunRegistry = {
        directory: "/mem/runs",
        read: async () => {
            reads += 1
            return undefined
        },
        write: async (record) => {
            writes.push(record)
        },
        release: async (sessionID, runId) => {
            releases.push({ sessionID, runId })
        },
    }
    harness.host.activeRuns = registry
    const run = runOutOfBandAgent({
        session: harness.session as any,
        host: harness.host,
        state: harness.state,
        messages: harness.messages,
        sessionID: harness.sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        lock: scriptedLock(async () => true),
        storage: harness.storage,
        suppressSyntheticNotice: true,
    })
    await harness.firstPrompt
    assert.equal(writes.length, 2, "the record must exist before the child is prompted")
    assert.equal(writes[0].sessionID, harness.sessionID)
    assert.equal(writes[0].childSessionID, undefined)
    assert.equal(writes[1].childSessionID, "child-lock-1")
    assert.match(writes[0].runId, /^oob-/)
    harness.resolveWait()
    const result = await run
    assert.equal(result.stopped, "completed")
    assert.equal(reads, 2)
    assert.equal(writes[0].runId, writes[1].runId)
    assert.deepEqual(releases, [{ sessionID: harness.sessionID, runId: writes[0].runId }])
})

test("runOutOfBandAgent logs a registry release failure without changing the result", async () => {
    const harness = agentLockTarget()
    const warnings: string[] = []
    harness.host.logger = {
        ...logger(),
        warn: (message: string) => {
            warnings.push(message)
        },
    }
    harness.host.activeRuns = {
        directory: "/mem/runs",
        read: async () => undefined,
        write: async () => {},
        release: async () => {
            throw new Error("release boom")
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
        lock: scriptedLock(async () => true),
        storage: harness.storage,
        suppressSyntheticNotice: true,
    })
    await harness.firstPrompt
    harness.resolveWait()
    const result = await run
    assert.equal(result.stopped, "completed")
    assert.ok(warnings.includes("Failed to release the out-of-band active run record"))
})

test("runOutOfBandAgent retains the registry record when child disposal fails", async () => {
    const harness = agentLockTarget()
    let releases = 0
    harness.host.activeRuns = {
        directory: "/mem/runs",
        read: async () => undefined,
        write: async () => {},
        release: async () => {
            releases += 1
        },
    }
    ;(harness.session as any).interrupt = async () => {
        throw new Error("interrupt failed")
    }
    const run = runOutOfBandAgent({
        session: harness.session as any,
        host: harness.host,
        state: harness.state,
        messages: harness.messages,
        sessionID: harness.sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        lock: scriptedLock(async () => true),
        storage: harness.storage,
        suppressSyntheticNotice: true,
    })
    await harness.firstPrompt
    harness.resolveWait()
    await assert.rejects(run, (error: unknown) => error instanceof OobChildDisposalError)
    assert.equal(releases, 0, "an undisposed child must keep the target fail-closed")
})
