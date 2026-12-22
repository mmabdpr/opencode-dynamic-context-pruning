import assert from "node:assert/strict"
import { join } from "node:path"
import test from "node:test"
import {
    analyzeContextTokens,
    formatContextMessage,
    getReportedContextTotal,
    handleContextCommand,
    type TokenBreakdown,
} from "../lib/commands/context"
import {
    getActiveCompressionTargets,
    getRecompressibleCompressionTargets,
    resolveCompressionTarget,
} from "../lib/commands/compression-targets"
import { handleDecompressCommand } from "../lib/commands/decompress"
import { formatHelpMessage, handleHelpCommand } from "../lib/commands/help"
import {
    applyPendingManualTrigger,
    handleManualToggleCommand,
    handleManualTriggerCommand,
} from "../lib/commands/manual"
import { handleRecompressCommand } from "../lib/commands/recompress"
import {
    buildStatsReport,
    captureSessionStats,
    formatStatsMessage,
    handleStatsCommand,
    mergeStatsReport,
} from "../lib/commands/stats"
import { handleSweepCommand } from "../lib/commands/sweep"
import type { PluginConfig } from "../lib/config"
import { Logger } from "../lib/logger"
import {
    createSessionState,
    type CompressionBlock,
    type SessionState,
    type WithParts,
} from "../lib/state"
import type { StorageIo, StorageOptions } from "../lib/state/persistence"
import { countTokens } from "../lib/token-utils"

const logger = new Logger(false)

interface MemoryStorage {
    options: StorageOptions
    files: Map<string, string>
    dirs: Set<string>
    setFailWrites(value: boolean): void
}

function memoryStorage(baseDir: string): MemoryStorage {
    const files = new Map<string, string>()
    const dirs = new Set<string>()
    let failWrites = false
    const io: StorageIo = {
        existsSync: (path) => files.has(path) || dirs.has(path),
        mkdir: async (path) => {
            dirs.add(path)
        },
        readFile: async (path) => {
            const content = files.get(path)
            if (content === undefined) {
                throw new Error(`ENOENT: ${path}`)
            }
            return content
        },
        writeFile: async (path, content) => {
            if (failWrites) {
                throw new Error("EIO: simulated write failure")
            }
            files.set(path, content)
        },
        readdir: async (path) =>
            [...files.keys()]
                .filter((file) => file.startsWith(`${path}/`))
                .map((file) => file.slice(path.length + 1)),
    }
    return {
        options: { baseDir, io },
        files,
        dirs,
        setFailWrites(value) {
            failWrites = value
        },
    }
}

function atomicMemoryStorage(baseDir: string): MemoryStorage {
    const storage = memoryStorage(baseDir)
    const io = storage.options.io as StorageIo
    io.renameSync = (from, to) => {
        const content = storage.files.get(from)
        if (content === undefined) {
            throw new Error(`ENOENT: ${from}`)
        }
        storage.files.set(to, content)
        storage.files.delete(from)
    }
    io.unlink = async (path) => {
        storage.files.delete(path)
    }
    let nextGuardIno = 1
    io.acquirePublicationGuard = async (path) => ({ path, dev: 1, ino: nextGuardIno++ })
    io.releasePublicationGuard = async () => {}
    return storage
}

function fakeClient(): { client: any; sent: string[]; sentInputs: any[] } {
    const sent: string[] = []
    const sentInputs: any[] = []
    return {
        sent,
        sentInputs,
        client: {
            session: {
                prompt: async (input: any) => {
                    sent.push(input?.body?.parts?.[0]?.text ?? "")
                    sentInputs.push(input)
                },
            },
        },
    }
}

function buildConfig(
    options: {
        mode?: "range" | "message"
        permission?: "allow" | "ask" | "deny"
        protectedTools?: string[]
        protectedFilePatterns?: string[]
        turnProtection?: boolean
    } = {},
): PluginConfig {
    return {
        enabled: true,
        autoUpdate: false,
        debug: false,
        pruneNotification: "off",
        pruneNotificationType: "chat",
        commands: {
            enabled: true,
            protectedTools: options.protectedTools ?? [],
        },
        manualMode: {
            enabled: false,
            automaticStrategies: true,
        },
        turnProtection: {
            enabled: options.turnProtection ?? false,
            turns: 4,
        },
        experimental: {
            allowSubAgents: false,
            customPrompts: false,
        },
        protectedFilePatterns: options.protectedFilePatterns ?? [],
        compress: {
            mode: options.mode ?? "range",
            permission: options.permission ?? "allow",
            showCompression: false,
            maxContextLimit: 150000,
            minContextLimit: 50000,
            nudgeFrequency: 5,
            iterationNudgeThreshold: 15,
            nudgeForce: "soft",
            protectedTools: ["task"],
            protectTags: false,
            protectUserMessages: false,
            summaryBuffer: false,
            outOfBand: "off",
            outOfBandChunkTokens: 1,
            outOfBandMaxChunks: 1,
            outOfBandTool: false,
        },
        strategies: {
            deduplication: {
                enabled: true,
                protectedTools: [],
            },
            purgeErrors: {
                enabled: true,
                turns: 4,
                protectedTools: [],
            },
        },
    }
}

function userMessage(id: string, sessionID: string, parts: any[], created = 1): WithParts {
    return {
        info: {
            id,
            sessionID,
            role: "user",
            time: { created },
            agent: "build",
            model: { providerID: "provider", modelID: "model" },
        } as any,
        parts,
    }
}

function assistantMessage(
    id: string,
    sessionID: string,
    parts: any[],
    tokens: Record<string, any> = {},
    created = 2,
    summary?: boolean,
): WithParts {
    return {
        info: {
            id,
            sessionID,
            role: "assistant",
            time: { created },
            modelID: "model",
            providerID: "provider",
            agent: "build",
            summary,
            tokens: {
                input: 0,
                output: 0,
                reasoning: 0,
                cache: { read: 0, write: 0 },
                ...tokens,
            },
        } as any,
        parts,
    }
}

function textPart(
    messageID: string,
    sessionID: string,
    id: string,
    text: string,
    extra: Record<string, any> = {},
): any {
    return { id, messageID, sessionID, type: "text", text, ...extra }
}

function toolPart(
    messageID: string,
    sessionID: string,
    callID: string,
    tool: string,
    state: Record<string, any>,
): any {
    return { id: `${callID}-part`, messageID, sessionID, type: "tool", callID, tool, state }
}

function completedState(input: any, output: string): Record<string, any> {
    return {
        status: "completed",
        input,
        output,
        title: "tool",
        metadata: {},
        time: { start: 0, end: 1 },
    }
}

function errorState(input: any, error: any): Record<string, any> {
    return { status: "error", input, error, time: { start: 0, end: 1 } }
}

function makeBlock(overrides: Partial<CompressionBlock> & { blockId: number }): CompressionBlock {
    const blockId = overrides.blockId
    return {
        runId: blockId,
        active: true,
        deactivatedByUser: false,
        compressedTokens: 10,
        summaryTokens: 5,
        durationMs: 100,
        mode: "range",
        topic: `topic-${blockId}`,
        batchTopic: `batch-${blockId}`,
        startId: "m0001",
        endId: "m0001",
        anchorMessageId: `msg-anchor-${blockId}`,
        compressMessageId: `msg-origin-${blockId}`,
        includedBlockIds: [],
        consumedBlockIds: [],
        parentBlockIds: [],
        directMessageIds: [],
        directToolIds: [],
        effectiveMessageIds: [],
        effectiveToolIds: [],
        createdAt: blockId,
        summary: `summary-${blockId}`,
        ...overrides,
        blockId,
    }
}

function addBlock(state: SessionState, block: CompressionBlock): CompressionBlock {
    state.prune.messages.blocksById.set(block.blockId, block)
    if (block.active) {
        state.prune.messages.activeBlockIds.add(block.blockId)
    }
    return block
}

function setPrunedMessage(
    state: SessionState,
    messageId: string,
    blockIds: number[],
    tokenCount = 100,
): void {
    state.prune.messages.byMessageId.set(messageId, {
        tokenCount,
        allBlockIds: [...blockIds],
        activeBlockIds: [...blockIds],
    })
}

// ---------------------------------------------------------------------------
// compression-targets
// ---------------------------------------------------------------------------

test("compression targets: recompressible range blocks require an available origin", () => {
    const state = createSessionState()
    const available = makeBlock({ blockId: 1, deactivatedByUser: true, active: false })
    const activeRange = makeBlock({ blockId: 2, active: true })
    const missingOrigin = makeBlock({
        blockId: 3,
        deactivatedByUser: true,
        active: false,
        compressMessageId: "msg-missing-origin",
    })
    addBlock(state, available)
    addBlock(state, activeRange)
    addBlock(state, missingOrigin)

    const targets = getRecompressibleCompressionTargets(
        state.prune.messages,
        new Set(["msg-origin-1", "msg-origin-2"]),
    )

    assert.deepEqual(
        targets.map((target) => target.displayId),
        [1],
    )
    assert.equal(targets[0]?.grouped, false)
    assert.equal(targets[0]?.topic, "topic-1")
})

test("compression targets: grouped message runs appear once and fall back to topic", () => {
    const state = createSessionState()
    const first = makeBlock({
        blockId: 4,
        runId: 40,
        mode: "message",
        deactivatedByUser: true,
        active: false,
        batchTopic: "",
        topic: "fallback topic",
        createdAt: 4,
    })
    const second = makeBlock({
        blockId: 5,
        runId: 40,
        mode: "message",
        deactivatedByUser: true,
        active: false,
        batchTopic: "",
        topic: "fallback topic",
        createdAt: 5,
    })
    const activeGroup = makeBlock({
        blockId: 6,
        runId: 41,
        mode: "message",
        active: true,
        createdAt: 6,
    })
    addBlock(state, first)
    addBlock(state, second)
    addBlock(state, activeGroup)

    const targets = getRecompressibleCompressionTargets(
        state.prune.messages,
        new Set(["msg-origin-4", "msg-origin-5", "msg-origin-6"]),
    )

    assert.equal(targets.length, 1)
    assert.equal(targets[0]?.displayId, 4)
    assert.equal(targets[0]?.grouped, true)
    assert.equal(targets[0]?.topic, "fallback topic")
    assert.equal(targets[0]?.blocks.length, 2)
})

test("compression targets: message groups without user deactivation are excluded", () => {
    const state = createSessionState()
    addBlock(state, makeBlock({ blockId: 7, runId: 70, mode: "message", active: true }))
    addBlock(state, makeBlock({ blockId: 8, runId: 70, mode: "message", active: true }))

    const targets = getRecompressibleCompressionTargets(
        state.prune.messages,
        new Set(["msg-origin-7", "msg-origin-8"]),
    )

    assert.equal(targets.length, 0)
})

test("compression targets: resolve range, grouped message, and missing blocks", () => {
    const state = createSessionState()
    const range = addBlock(state, makeBlock({ blockId: 10 }))
    addBlock(
        state,
        makeBlock({ blockId: 11, runId: 111, mode: "message", active: true, createdAt: 11 }),
    )
    addBlock(
        state,
        makeBlock({ blockId: 12, runId: 111, mode: "message", active: true, createdAt: 12 }),
    )

    const resolvedRange = resolveCompressionTarget(state.prune.messages, 10)
    assert.equal(resolvedRange?.displayId, range.blockId)
    assert.equal(resolvedRange?.grouped, false)

    const resolvedMessage = resolveCompressionTarget(state.prune.messages, 12)
    assert.equal(resolvedMessage?.displayId, 11)
    assert.equal(resolvedMessage?.grouped, true)
    assert.equal(resolvedMessage?.blocks.length, 2)

    assert.equal(resolveCompressionTarget(state.prune.messages, 999), null)
})

test("compression targets: active targets are empty for an empty state", () => {
    const state = createSessionState()
    assert.deepEqual(getActiveCompressionTargets(state.prune.messages), [])
})

// ---------------------------------------------------------------------------
// context
// ---------------------------------------------------------------------------

function buildRichContext(): { state: SessionState; messages: WithParts[]; sessionID: string } {
    const sessionID = "ses_context_rich"
    const state = createSessionState()
    state.sessionId = sessionID
    state.systemPromptTokens = 42
    state.stats.totalPruneTokens = 123

    const toolsMessage = assistantMessage(
        "m3",
        sessionID,
        [
            textPart("m3", sessionID, "p-text", "assistant text"),
            toolPart(
                "m3",
                sessionID,
                "t-string",
                "bash",
                completedState("raw-string", "string output"),
            ),
            toolPart(
                "m3",
                sessionID,
                "t-pruned",
                "bash",
                completedState({ command: "secret" }, "pruned output"),
            ),
            toolPart(
                "m3",
                sessionID,
                "t-question",
                "question",
                completedState({ questions: [{ text: "q" }] }, "answer"),
            ),
            toolPart(
                "m3",
                sessionID,
                "t-question-empty",
                "question",
                completedState({ text: "no questions" }, "answer"),
            ),
            toolPart(
                "m3",
                sessionID,
                "t-edit",
                "edit",
                completedState({ filePath: "a.ts" }, "edited"),
            ),
            toolPart(
                "m3",
                sessionID,
                "t-write",
                "write",
                completedState({ filePath: "b.ts" }, "written"),
            ),
            toolPart("m3", sessionID, "t-pending", "bash", {
                status: "pending",
                input: { pending: true },
                raw: "",
            }),
            toolPart("m3", sessionID, "t-no-input", "bash", { status: "running", time: {} }),
            toolPart(
                "m3",
                sessionID,
                "t-error-pruned",
                "bash",
                errorState({ command: "x", count: 2 }, { detail: "boom" }),
            ),
            toolPart("m3", sessionID, "t-error-string", "bash", errorState("raw", "plain")),
        ],
        { output: 5 },
        3,
    )

    const prunedMessage = assistantMessage(
        "m4-pruned",
        sessionID,
        [
            toolPart(
                "m4-pruned",
                sessionID,
                "t-compacted-part",
                "bash",
                completedState({ command: "hidden" }, "hidden output"),
            ),
        ],
        {},
        4,
    )

    const summaryOne = assistantMessage("msg_dcp_summary_1", sessionID, [], {}, 5, true)
    ;(summaryOne as any).parts = undefined
    const summaryTwo = assistantMessage(
        "msg_dcp_summary_2",
        sessionID,
        [textPart("msg_dcp_summary_2", sessionID, "p-summary-2", undefined as any)],
        {},
        6,
        true,
    )
    const summaryThree = assistantMessage(
        "msg_dcp_summary_3",
        sessionID,
        [textPart("msg_dcp_summary_3", sessionID, "p-summary-3", "condensed summary")],
        {},
        7,
        true,
    )

    for (const id of [
        "t-pruned",
        "t-question",
        "t-question-empty",
        "t-edit",
        "t-write",
        "t-error-pruned",
        "t-error-string",
    ]) {
        state.prune.tools.set(id, 10)
    }

    addBlock(state, makeBlock({ blockId: 1, active: true, createdAt: 100, summaryTokens: 50 }))
    addBlock(
        state,
        makeBlock({
            blockId: 2,
            active: false,
            createdAt: 200,
            summaryTokens: 75,
        }),
    )
    // One block ID with no matching block exercises the createdAt fallback.
    state.prune.messages.activeBlockIds.add(999)
    setPrunedMessage(state, "m4-pruned", [1])
    setPrunedMessage(state, "ghost-message", [1])

    const messages: WithParts[] = [
        userMessage("m1", sessionID, [textPart("m1", sessionID, "p1", "")], 1),
        assistantMessage("m2", sessionID, [], { input: 10 }, 2),
        toolsMessage,
        prunedMessage,
        summaryOne,
        summaryTwo,
        summaryThree,
        userMessage("m6", sessionID, [textPart("m6", sessionID, "p6", "hello")], 201),
        assistantMessage(
            "m5",
            sessionID,
            [textPart("m5", sessionID, "p5", "")],
            { cache: { read: 0, write: 1 } },
            200,
        ),
    ]
    ;(messages[1] as any).parts = undefined

    return { state, messages, sessionID }
}

test("context: analyzeContextTokens reports live, reported, and pruned totals", () => {
    const { state, messages } = buildRichContext()
    const breakdown = analyzeContextTokens(state, messages)

    assert.equal(breakdown.systemKnown, true)
    assert.equal(breakdown.system, 42)
    assert.equal(breakdown.reportedTotal, 1)
    assert.equal(breakdown.reportedFresh, true)
    assert.equal(breakdown.prunedTokens, 123)
    assert.equal(breakdown.prunedMessageCount, 1)
    assert.ok(breakdown.prunedToolCount >= 7)
    assert.ok(breakdown.toolCount >= 10)
    assert.ok(breakdown.toolsInContextCount >= 1)
    assert.ok(breakdown.summaries > 0)
    assert.equal(
        breakdown.liveTotal,
        breakdown.system +
            breakdown.user +
            breakdown.assistant +
            breakdown.tools +
            breakdown.summaries,
    )
})

test("context: analyzeContextTokens handles empty sessions", () => {
    const state = createSessionState()
    const breakdown = analyzeContextTokens(state, [])

    assert.equal(breakdown.systemKnown, false)
    assert.equal(breakdown.system, 0)
    assert.equal(breakdown.reportedTotal, 0)
    assert.equal(breakdown.liveTotal, 0)
    assert.equal(breakdown.reportedFresh, false)
    assert.equal(breakdown.toolCount, 0)
    assert.equal(breakdown.prunedToolCount, 0)
    assert.equal(breakdown.prunedMessageCount, 0)
})

test("context: analyzeContextTokens ignores assistants without token usage", () => {
    const state = createSessionState()
    const messages = [
        assistantMessage("a1", "ses", [textPart("a1", "ses", "p", "no tokens")], {}, 1),
    ]
    const breakdown = analyzeContextTokens(state, messages)
    assert.equal(breakdown.reportedTotal, 0)
    assert.equal(breakdown.reportedFresh, false)
})

test("context: analyzeContextTokens matches reported-total helper across partial and multi-assistant histories", () => {
    const state = createSessionState()
    const sessionID = "ses_context_totals"
    state.systemPromptTokens = 10

    const zeroMessages = [
        userMessage("u0", sessionID, [textPart("u0", sessionID, "p0", "hello")], 1),
        assistantMessage("a0", sessionID, [], {}, 2),
    ]
    assert.equal(getReportedContextTotal(zeroMessages), 0)
    assert.equal(analyzeContextTokens(state, zeroMessages).reportedTotal, 0)

    const partial = assistantMessage(
        "a-partial",
        sessionID,
        [textPart("a-partial", sessionID, "p-partial", "partial reply")],
        { output: 7 },
        10,
    )
    const newest = assistantMessage(
        "a-newest",
        sessionID,
        [textPart("a-newest", sessionID, "p-newest", "newest reply")],
        { output: 4, reasoning: 3, cache: { read: 5, write: 6 } },
        20,
    )
    const messages = [
        userMessage("u1", sessionID, [textPart("u1", sessionID, "p1", "question")], 1),
        partial,
        newest,
        assistantMessage(
            "a-zero-later",
            sessionID,
            [textPart("a-zero-later", sessionID, "p-zero", "zero later")],
            {},
            30,
        ),
    ]

    assert.equal(getReportedContextTotal([partial]), 7)
    assert.equal(getReportedContextTotal(messages), 18)
    const breakdown = analyzeContextTokens(state, messages)
    assert.equal(breakdown.reportedTotal, 18)
    assert.equal(breakdown.total, 18)
    assert.equal(breakdown.reportedFresh, true)
})

test("context: analyzeContextTokens keeps active summary anchors and ignores protected ignored user text", () => {
    const state = createSessionState()
    const sessionID = "ses_context_summaries"
    state.systemPromptTokens = 10
    addBlock(state, makeBlock({ blockId: 1, active: true, summaryTokens: 4, createdAt: 100 }))
    addBlock(state, makeBlock({ blockId: 2, active: true, summaryTokens: 6, createdAt: 200 }))
    addBlock(state, makeBlock({ blockId: 3, active: false, summaryTokens: 50, createdAt: 300 }))

    const messages = [
        userMessage("u1", sessionID, [textPart("u1", sessionID, "p-visible", "visible query")], 1),
        userMessage(
            "u2",
            sessionID,
            [textPart("u2", sessionID, "p-ignored", "hidden query", { ignored: true })],
            2,
        ),
        assistantMessage(
            "a1",
            sessionID,
            [textPart("a1", sessionID, "p-answer", "answer")],
            { output: 3 },
            150,
        ),
    ]
    const breakdown = analyzeContextTokens(state, messages)

    assert.equal(breakdown.summaries, 10)
    assert.equal(breakdown.user, countTokens("visible query"))
    assert.equal(breakdown.assistant, countTokens("answer"))
    assert.equal(breakdown.reportedTotal, 3)
    assert.equal(breakdown.reportedFresh, false)
})

test("context: analyzeContextTokens counts injected summary text only", () => {
    const state = createSessionState()
    const sessionID = "ses_injected_summary"
    const summary = assistantMessage(
        "msg_dcp_summary_parity",
        sessionID,
        [
            textPart("msg_dcp_summary_parity", sessionID, "p-one", "line one"),
            toolPart(
                "msg_dcp_summary_parity",
                sessionID,
                "call-summary",
                "bash",
                completedState("cmd", "tool output"),
            ),
            textPart("msg_dcp_summary_parity", sessionID, "p-two", "line two"),
        ],
        {},
        1,
        true,
    )

    const breakdown = analyzeContextTokens(state, [summary])
    assert.equal(breakdown.summaries, countTokens("line one\nline two"))
})

function makeBreakdown(overrides: Partial<TokenBreakdown>): TokenBreakdown {
    return {
        system: 0,
        user: 0,
        assistant: 0,
        tools: 0,
        summaries: 0,
        toolCount: 0,
        toolsInContextCount: 0,
        prunedTokens: 0,
        prunedToolCount: 0,
        prunedMessageCount: 0,
        total: 0,
        reportedTotal: 0,
        liveTotal: 0,
        systemKnown: true,
        reportedFresh: true,
        ...overrides,
    }
}

test("context: formatContextMessage renders summary and pruning sections", () => {
    const breakdown = makeBreakdown({
        system: 10,
        user: 20,
        assistant: 5,
        tools: 15,
        summaries: 50,
        toolsInContextCount: 1,
        prunedTokens: 100,
        prunedToolCount: 2,
        prunedMessageCount: 3,
        reportedTotal: 200,
        liveTotal: 100,
        systemKnown: true,
        reportedFresh: false,
    })
    const message = formatContextMessage(breakdown)

    assert.match(message, /DCP Context Analysis/)
    assert.match(message, /Summaries/)
    assert.match(message, /stale after compression/)
    assert.match(message, /Pruned:\s+2 tools, 3 messages/)
    assert.match(message, /Without DCP:/)
})

test("context: formatContextMessage handles empty, unknown, and zero-prune sessions", () => {
    const emptyMessage = formatContextMessage(
        makeBreakdown({ systemKnown: false, reportedFresh: true }),
    )
    assert.match(emptyMessage, /System \(unknown\)/)
    assert.match(emptyMessage, /System baseline: unknown/)
    assert.doesNotMatch(emptyMessage, /Summaries/)
    assert.doesNotMatch(emptyMessage, /Pruned:/)

    const prunedOnlyTokens = formatContextMessage(
        makeBreakdown({
            prunedTokens: 5,
            reportedFresh: false,
        }),
    )
    assert.match(prunedOnlyTokens, /Pruned:\s+\(~5 tokens\)/)
})

test("context: handleContextCommand sends the formatted analysis", async () => {
    const { state, messages, sessionID } = buildRichContext()
    const { client, sent } = fakeClient()

    await handleContextCommand({ client, state, logger, sessionId: sessionID, messages })

    assert.equal(sent.length, 1)
    assert.match(sent[0] || "", /DCP Context Analysis/)
})

// ---------------------------------------------------------------------------
// help
// ---------------------------------------------------------------------------

test("help: formats visible commands for manual mode and permissions", () => {
    const state = createSessionState()
    const allowMessage = formatHelpMessage(state, buildConfig({ permission: "allow" }))
    assert.match(allowMessage, /Manual mode:\s+OFF/)
    assert.ok(allowMessage.includes("\n  /dcp-compress [--oob [instruction]]"))

    state.manualMode = "active"
    state.compressPermission = "deny"
    const denyMessage = formatHelpMessage(state, buildConfig({ permission: "allow" }))
    assert.match(denyMessage, /Manual mode:\s+ON/)
    assert.ok(!denyMessage.includes("\n  /dcp-compress [--oob [instruction]]"))
})

test("help: handleHelpCommand sends the help text", async () => {
    const { client, sent } = fakeClient()
    const state = createSessionState()
    const messages = [userMessage("u1", "ses", [textPart("u1", "ses", "p", "hi")])]

    await handleHelpCommand({
        client,
        state,
        config: buildConfig(),
        logger,
        sessionId: "ses",
        messages,
    })

    assert.equal(sent.length, 1)
    assert.match(sent[0] || "", /DCP Commands/)
})

// ---------------------------------------------------------------------------
// manual
// ---------------------------------------------------------------------------

test("manual: toggle command persists every mode transition", async () => {
    const storage = memoryStorage("/virtual/manual")
    const { client, sent } = fakeClient()
    const sessionId = "ses_manual"

    const state = createSessionState()
    state.sessionId = sessionId
    const ctx = {
        client,
        state,
        config: buildConfig(),
        logger,
        sessionId,
        messages: [],
        storage: storage.options,
    }

    await handleManualToggleCommand(ctx, "on")
    assert.equal(state.manualMode, "active")
    assert.match(sent.pop() || "", /Manual mode is now ON/)

    await handleManualToggleCommand(ctx, "off")
    assert.equal(state.manualMode, false)
    assert.match(sent.pop() || "", /Manual mode is now OFF/)

    await handleManualToggleCommand(ctx)
    assert.equal(state.manualMode, "active")
    assert.match(sent.pop() || "", /Manual mode is now ON/)

    await handleManualToggleCommand(ctx)
    assert.equal(state.manualMode, false)
    assert.match(sent.pop() || "", /Manual mode is now OFF/)

    const persisted = JSON.parse(storage.files.get("/virtual/manual/ses_manual.json") || "{}")
    assert.equal(persisted.manualMode, false)
})

test("manual: a corrupt stored record surfaces a user-visible save refusal", async () => {
    const storage = atomicMemoryStorage("/virtual/manual_corrupt")
    const { client, sent } = fakeClient()
    const sessionId = "ses_manual_corrupt"
    const file = join("/virtual/manual_corrupt", `${sessionId}.json`)
    storage.files.set(file, "{ not json")

    const state = createSessionState()
    state.sessionId = sessionId
    const ctx = {
        client,
        state,
        config: buildConfig(),
        logger,
        sessionId,
        messages: [],
        storage: storage.options,
    }

    await handleManualToggleCommand(ctx, "on")

    assert.equal(sent.length, 1)
    assert.match(sent[0] || "", /Manual mode could not be saved/)
    assert.equal(storage.files.get(file), "{ not json")
})

test("manual: a non-publication save failure still propagates", async () => {
    const storage = atomicMemoryStorage("/virtual/manual_rename_failure")
    const io = storage.options.io as StorageIo
    io.renameSync = () => {
        throw new Error("EXDEV")
    }
    const { client, sent } = fakeClient()
    const sessionId = "ses_manual_rename_failure"

    const state = createSessionState()
    state.sessionId = sessionId
    const ctx = {
        client,
        state,
        config: buildConfig(),
        logger,
        sessionId,
        messages: [],
        storage: storage.options,
    }

    await assert.rejects(handleManualToggleCommand(ctx, "on"), /EXDEV/)
    assert.equal(sent.length, 0)
})

test("manual: trigger prompt includes block guidance and trimmed focus", async () => {
    const state = createSessionState()
    state.sessionId = "ses_manual_trigger"
    addBlock(state, makeBlock({ blockId: 3 }))
    const ctx = {
        client: fakeClient().client,
        state,
        config: buildConfig({ mode: "range" }),
        logger,
        sessionId: "ses_manual_trigger",
        messages: [],
    }

    const withGuidance = await handleManualTriggerCommand(ctx, "compress")
    assert.match(withGuidance || "", /Compressed block context/)
    assert.match(withGuidance || "", /Active compressed blocks in this session: 1 \(b3\)/)
    assert.doesNotMatch(withGuidance || "", /Additional user focus/)

    const withFocus = await handleManualTriggerCommand(ctx, "compress", "  inspect cache  ")
    assert.match(withFocus || "", /Additional user focus:\ninspect cache/)

    const messageMode = await handleManualTriggerCommand(
        { ...ctx, config: buildConfig({ mode: "message" }) },
        "compress",
        "   ",
    )
    assert.doesNotMatch(messageMode || "", /Compressed block context/)
    assert.doesNotMatch(messageMode || "", /Additional user focus/)
})

test("manual: applyPendingManualTrigger respects sessions and skips ignored parts", () => {
    const state = createSessionState()
    // No pending trigger: no-op.
    applyPendingManualTrigger(state, [], logger)

    // Missing session id clears the trigger.
    state.pendingManualTrigger = { sessionId: "ses", prompt: "prompt" }
    applyPendingManualTrigger(state, [], logger)
    assert.equal(state.pendingManualTrigger, null)

    // Session mismatch clears the trigger.
    state.sessionId = "other"
    state.pendingManualTrigger = { sessionId: "ses", prompt: "prompt" }
    applyPendingManualTrigger(state, [], logger)
    assert.equal(state.pendingManualTrigger, null)

    // A matching session with no messages clears the trigger after the loop.
    state.sessionId = "ses"
    state.pendingManualTrigger = { sessionId: "ses", prompt: "prompt" }
    applyPendingManualTrigger(state, [], logger)
    assert.equal(state.pendingManualTrigger, null)

    // Matching session with no eligible user message clears the trigger.
    state.sessionId = "ses"
    state.pendingManualTrigger = { sessionId: "ses", prompt: "prompt" }
    applyPendingManualTrigger(
        state,
        [assistantMessage("a1", "ses", [textPart("a1", "ses", "p", "assistant")])],
        logger,
    )
    assert.equal(state.pendingManualTrigger, null)

    // A user message with no parts is ignored, so the inner loop never runs.
    state.pendingManualTrigger = { sessionId: "ses", prompt: "prompt" }
    applyPendingManualTrigger(state, [userMessage("u-empty", "ses", [])], logger)
    assert.equal(state.pendingManualTrigger, null)

    // A user message whose parts are all non-text also clears the trigger.
    state.pendingManualTrigger = { sessionId: "ses", prompt: "prompt" }
    applyPendingManualTrigger(
        state,
        [
            userMessage("u-tool", "ses", [
                toolPart("u-tool", "ses", "call", "bash", completedState({}, "out")),
            ]),
        ],
        logger,
    )
    assert.equal(state.pendingManualTrigger, null)

    // The last user message is ignored, so the previous user message is used.
    const targetPart = textPart("u1", "ses", "target", "original")
    state.pendingManualTrigger = { sessionId: "ses", prompt: "replaced" }
    applyPendingManualTrigger(
        state,
        [
            userMessage("u1", "ses", [targetPart]),
            userMessage("u2", "ses", [
                textPart("u2", "ses", "ignored", "ignored", { ignored: true }),
            ]),
        ],
        logger,
    )
    assert.equal(targetPart.text, "replaced")
    assert.equal(state.pendingManualTrigger, null)

    // Non-text, synthetic, and ignored text parts are skipped before the valid one.
    const validPart = textPart("u3", "ses", "valid", "before")
    state.pendingManualTrigger = { sessionId: "ses", prompt: "after" }
    applyPendingManualTrigger(
        state,
        [
            userMessage("u3", "ses", [
                toolPart("u3", "ses", "call", "bash", completedState({}, "out")),
                textPart("u3", "ses", "synthetic", "synthetic", { synthetic: true }),
                textPart("u3", "ses", "ignored-text", "ignored", { ignored: true }),
                validPart,
            ]),
        ],
        logger,
    )
    assert.equal(validPart.text, "after")
    assert.equal(state.pendingManualTrigger, null)
})

// ---------------------------------------------------------------------------
// decompress
// ---------------------------------------------------------------------------

function decompressContext(
    state: SessionState,
    sessionID: string,
    messages: WithParts[],
    args: string[],
    storage: MemoryStorage,
) {
    const { client, sent } = fakeClient()
    return {
        sent,
        run: () =>
            handleDecompressCommand({
                client,
                state,
                logger,
                sessionId: sessionID,
                messages,
                args,
                storage: storage.options,
            }),
    }
}

test("decompress: argument validation and empty listings", async () => {
    const sessionID = "ses_decompress_args"
    const state = createSessionState()
    state.sessionId = sessionID
    const storage = memoryStorage("/virtual/decompress-args")
    const messages = [userMessage("u1", sessionID, [textPart("u1", sessionID, "p", "hi")])]

    const tooMany = decompressContext(state, sessionID, messages, ["1", "2"], storage)
    await tooMany.run()
    assert.match(tooMany.sent.pop() || "", /Invalid arguments/)

    const empty = decompressContext(state, sessionID, messages, [], storage)
    await empty.run()
    assert.match(empty.sent.pop() || "", /No compressions are available to restore/)

    const invalid = decompressContext(state, sessionID, messages, ["nope"], storage)
    await invalid.run()
    assert.match(invalid.sent.pop() || "", /Please enter a compression number/)

    const missing = decompressContext(state, sessionID, messages, ["99"], storage)
    await missing.run()
    assert.match(missing.sent.pop() || "", /Compression 99 does not exist/)
})

test("decompress: lists active targets including blank topics", async () => {
    const sessionID = "ses_decompress_list"
    const state = createSessionState()
    state.sessionId = sessionID
    const storage = memoryStorage("/virtual/decompress-list")
    const messages = [userMessage("u1", sessionID, [textPart("u1", sessionID, "p", "hi")])]

    addBlock(
        state,
        makeBlock({
            blockId: 1,
            topic: "   ",
            compressMessageId: "u1",
            active: true,
        }),
    )
    addBlock(
        state,
        makeBlock({
            blockId: 2,
            runId: 20,
            mode: "message",
            batchTopic: "Batch topic",
            compressMessageId: "u1",
            active: true,
            createdAt: 2,
        }),
    )
    addBlock(
        state,
        makeBlock({
            blockId: 3,
            runId: 20,
            mode: "message",
            batchTopic: "Batch topic",
            compressMessageId: "u1",
            active: true,
            createdAt: 3,
        }),
    )

    const listing = decompressContext(state, sessionID, messages, [], storage)
    await listing.run()
    const text = listing.sent.pop() || ""
    assert.match(text, /Available compressions:/)
    assert.match(text, /\(no topic\)/)
    assert.match(text, /Compression #20 - 2 messages - Batch topic/)
})

test("decompress: reports inactive and nested targets", async () => {
    const sessionID = "ses_decompress_inactive"
    const state = createSessionState()
    state.sessionId = sessionID
    const storage = memoryStorage("/virtual/decompress-inactive")
    const messages = [
        userMessage("u1", sessionID, [textPart("u1", sessionID, "p", "hi")]),
        userMessage("origin-1", sessionID, [textPart("origin-1", sessionID, "p1", "origin")]),
        userMessage("origin-2", sessionID, [textPart("origin-2", sessionID, "p2", "origin")]),
    ]

    addBlock(
        state,
        makeBlock({
            blockId: 1,
            compressMessageId: "origin-1",
            active: true,
        }),
    )
    const nested = addBlock(
        state,
        makeBlock({
            blockId: 2,
            compressMessageId: "origin-2",
            deactivatedByUser: true,
            active: false,
            parentBlockIds: [1],
        }),
    )
    addBlock(
        state,
        makeBlock({
            blockId: 3,
            compressMessageId: "origin-2",
            deactivatedByUser: true,
            active: false,
        }),
    )

    const inactive = decompressContext(state, sessionID, messages, ["3"], storage)
    await inactive.run()
    assert.match(inactive.sent.pop() || "", /Compression 3 is not active/)

    const parentActive = decompressContext(state, sessionID, messages, ["2"], storage)
    await parentActive.run()
    assert.match(
        parentActive.sent.pop() || "",
        /Compression 2 is inside compression 1\. Restore compression 1 first\./,
    )

    const restoreParent = decompressContext(state, sessionID, messages, ["1"], storage)
    await restoreParent.run()
    assert.match(restoreParent.sent.pop() || "", /Restored compression 1\./)
    assert.equal(nested.active, false)
})

test("decompress: walks malformed and chained parent references", async () => {
    const sessionID = "ses_decompress_parents"
    const state = createSessionState()
    state.sessionId = sessionID
    const storage = memoryStorage("/virtual/decompress-parents")
    const messages = [
        userMessage("u1", sessionID, [textPart("u1", sessionID, "p", "hi")]),
        userMessage("origin-base", sessionID, [textPart("origin-base", sessionID, "p0", "origin")]),
        userMessage("origin-target", sessionID, [
            textPart("origin-target", sessionID, "p1", "origin"),
        ]),
    ]
    addBlock(
        state,
        makeBlock({
            blockId: 60,
            compressMessageId: "missing-origin",
            parentBlockIds: [60],
            active: false,
            createdAt: 60,
        }),
    )
    addBlock(
        state,
        makeBlock({
            blockId: 70,
            compressMessageId: "missing-origin",
            parentBlockIds: [80],
            active: false,
            createdAt: 70,
        }),
    )
    addBlock(
        state,
        makeBlock({
            blockId: 80,
            compressMessageId: "origin-base",
            active: true,
            createdAt: 80,
        }),
    )
    const target = addBlock(
        state,
        makeBlock({
            blockId: 90,
            compressMessageId: "origin-target",
            deactivatedByUser: true,
            active: false,
            parentBlockIds: [undefined as any, 50, 50, 60, 70],
            createdAt: 90,
        }),
    )

    const ctx = decompressContext(state, sessionID, messages, ["90"], storage)
    await ctx.run()

    assert.match(
        ctx.sent.pop() || "",
        /Compression 90 is inside compression 80\. Restore compression 80 first\./,
    )
    assert.equal(target.active, false)
})

test("decompress: restores an active range and reports token savings", async () => {
    const sessionID = "ses_decompress_success"
    const state = createSessionState()
    state.sessionId = sessionID
    state.stats.totalPruneTokens = 50
    const storage = memoryStorage("/virtual/decompress-success")
    const messages = [
        userMessage("u1", sessionID, [textPart("u1", sessionID, "p", "hi")]),
        userMessage("origin-1", sessionID, [textPart("origin-1", sessionID, "p1", "origin")]),
        userMessage("target-msg", sessionID, [
            textPart("target-msg", sessionID, "p2", "compressed"),
        ]),
    ]
    addBlock(state, makeBlock({ blockId: 1, compressMessageId: "origin-1" }))
    setPrunedMessage(state, "target-msg", [1], 20)

    const success = decompressContext(state, sessionID, messages, ["b1"], storage)
    await success.run()

    const text = success.sent.pop() || ""
    assert.match(text, /Restored compression 1\./)
    assert.match(text, /Restored 1 message\(s\)/)
    assert.equal(state.prune.messages.blocksById.get(1)?.deactivatedByUser, true)
    assert.equal(state.prune.messages.blocksById.get(1)?.active, false)
    assert.equal(state.stats.totalPruneTokens, 30)
    assert.ok(storage.files.has("/virtual/decompress-success/ses_decompress_success.json"))
    assert.equal(state.prune.messages.byMessageId.get("target-msg")?.activeBlockIds.length, 0)
})

test("decompress: numeric and compact refs parse, with no messages restored", async () => {
    const sessionID = "ses_decompress_empty_restore"
    const state = createSessionState()
    state.sessionId = sessionID
    const storage = memoryStorage("/virtual/decompress-empty")
    const messages = [
        userMessage("u1", sessionID, [textPart("u1", sessionID, "p", "hi")]),
        userMessage("origin-2", sessionID, [textPart("origin-2", sessionID, "p2", "origin")]),
    ]
    addBlock(state, makeBlock({ blockId: 2, compressMessageId: "origin-2" }))

    const numeric = decompressContext(state, sessionID, messages, ["2"], storage)
    await numeric.run()
    assert.match(numeric.sent.pop() || "", /No messages were restored\./)
})

test("decompress: reactivates nested blocks and reports them", async () => {
    const sessionID = "ses_decompress_nested"
    const state = createSessionState()
    state.sessionId = sessionID
    state.stats.totalPruneTokens = 30
    const storage = memoryStorage("/virtual/decompress-nested")
    const messages = [
        userMessage("u1", sessionID, [textPart("u1", sessionID, "p", "hi")]),
        userMessage("origin-1", sessionID, [textPart("origin-1", sessionID, "p1", "ancestor")]),
        userMessage("origin-2", sessionID, [textPart("origin-2", sessionID, "p2", "parent")]),
    ]
    const ancestor = addBlock(
        state,
        makeBlock({ blockId: 1, compressMessageId: "origin-1", createdAt: 1 }),
    )
    addBlock(
        state,
        makeBlock({
            blockId: 2,
            compressMessageId: "origin-2",
            consumedBlockIds: [1],
            createdAt: 2,
        }),
    )
    setPrunedMessage(state, "origin-1", [1], 10)

    const nested = decompressContext(state, sessionID, messages, ["@b2@"], storage)
    await nested.run()

    const text = nested.sent.pop() || ""
    assert.match(text, /Also restored nested compression\(s\): 1\./)
    assert.equal(ancestor.active, true)
})

// ---------------------------------------------------------------------------
// recompress
// ---------------------------------------------------------------------------

function recompressContext(
    state: SessionState,
    sessionID: string,
    messages: WithParts[],
    args: string[],
    storage: MemoryStorage,
) {
    const { client, sent } = fakeClient()
    return {
        sent,
        run: () =>
            handleRecompressCommand({
                client,
                state,
                logger,
                sessionId: sessionID,
                messages,
                args,
                storage: storage.options,
            }),
    }
}

test("recompress: argument validation, empty listing, and missing targets", async () => {
    const sessionID = "ses_recompress_args"
    const state = createSessionState()
    state.sessionId = sessionID
    const storage = memoryStorage("/virtual/recompress-args")
    const messages = [userMessage("u1", sessionID, [textPart("u1", sessionID, "p", "hi")])]

    const tooMany = recompressContext(state, sessionID, messages, ["1", "2"], storage)
    await tooMany.run()
    assert.match(tooMany.sent.pop() || "", /Invalid arguments/)

    const empty = recompressContext(state, sessionID, messages, [], storage)
    await empty.run()
    assert.match(empty.sent.pop() || "", /No user-decompressed blocks are available to re-compress/)

    const invalid = recompressContext(state, sessionID, messages, ["nope"], storage)
    await invalid.run()
    assert.match(invalid.sent.pop() || "", /Please enter a compression number/)

    const missing = recompressContext(state, sessionID, messages, ["99"], storage)
    await missing.run()
    assert.match(missing.sent.pop() || "", /Compression 99 does not exist/)
})

test("recompress: rejects missing origins and non-user-decompressed targets", async () => {
    const sessionID = "ses_recompress_reject"
    const state = createSessionState()
    state.sessionId = sessionID
    const storage = memoryStorage("/virtual/recompress-reject")
    const messages = [userMessage("u1", sessionID, [textPart("u1", sessionID, "p", "hi")])]

    addBlock(
        state,
        makeBlock({
            blockId: 1,
            compressMessageId: "missing-origin",
            deactivatedByUser: true,
            active: false,
        }),
    )
    addBlock(state, makeBlock({ blockId: 2, compressMessageId: "u1", active: true }))
    addBlock(
        state,
        makeBlock({
            blockId: 3,
            compressMessageId: "u1",
            deactivatedByUser: false,
            active: true,
            consumedBlockIds: [],
        }),
    )
    // Block 4 consumes block 3, which leaves block 3 inactive without a user
    // deactivation.
    addBlock(
        state,
        makeBlock({
            blockId: 4,
            compressMessageId: "u1",
            consumedBlockIds: [3],
            active: true,
            createdAt: 4,
        }),
    )

    const missingOrigin = recompressContext(state, sessionID, messages, ["1"], storage)
    await missingOrigin.run()
    assert.match(missingOrigin.sent.pop() || "", /origin message is no longer in this session/)

    const alreadyActive = recompressContext(state, sessionID, messages, ["2"], storage)
    await alreadyActive.run()
    assert.match(alreadyActive.sent.pop() || "", /Compression 2 is already active/)

    const notDecompressed = recompressContext(state, sessionID, messages, ["3"], storage)
    await notDecompressed.run()
    assert.match(notDecompressed.sent.pop() || "", /Compression 3 is not user-decompressed/)
})

test("recompress: lists available compressed targets", async () => {
    const sessionID = "ses_recompress_list"
    const state = createSessionState()
    state.sessionId = sessionID
    const storage = memoryStorage("/virtual/recompress-list")
    const messages = [
        userMessage("u1", sessionID, [textPart("u1", sessionID, "p", "hi")]),
        userMessage("origin-1", sessionID, [textPart("origin-1", sessionID, "p1", "origin")]),
        userMessage("origin-2", sessionID, [textPart("origin-2", sessionID, "p2", "origin")]),
    ]
    addBlock(
        state,
        makeBlock({
            blockId: 1,
            compressMessageId: "origin-1",
            deactivatedByUser: true,
            active: false,
            topic: "   ",
        }),
    )
    addBlock(
        state,
        makeBlock({
            blockId: 2,
            runId: 20,
            mode: "message",
            compressMessageId: "origin-2",
            deactivatedByUser: true,
            active: false,
            batchTopic: "Batch topic",
            createdAt: 2,
        }),
    )

    const listing = recompressContext(state, sessionID, messages, [], storage)
    await listing.run()
    const text = listing.sent.pop() || ""
    assert.match(text, /Available user-decompressed compressions:/)
    assert.match(text, /\(no topic\)/)
    assert.match(text, /Compression #20 - 1 messages - Batch topic/)
})

test("recompress: re-applies an active range and reports token savings", async () => {
    const sessionID = "ses_recompress_success"
    const state = createSessionState()
    state.sessionId = sessionID
    const storage = memoryStorage("/virtual/recompress-success")
    const messages = [
        userMessage("u1", sessionID, [textPart("u1", sessionID, "p", "hi")]),
        userMessage("origin-1", sessionID, [textPart("origin-1", sessionID, "p1", "origin")]),
        userMessage("target-msg", sessionID, [
            textPart("target-msg", sessionID, "p2", "compressed"),
        ]),
    ]
    const block = addBlock(
        state,
        makeBlock({
            blockId: 1,
            compressMessageId: "origin-1",
            deactivatedByUser: true,
            active: false,
        }),
    )
    setPrunedMessage(state, "target-msg", [1], 20)
    state.prune.messages.byMessageId.get("target-msg")!.activeBlockIds = []

    const success = recompressContext(state, sessionID, messages, ["b1"], storage)
    await success.run()

    const text = success.sent.pop() || ""
    assert.match(text, /Re-applied compression 1\./)
    assert.match(text, /Re-compressed 1 message\(s\)/)
    assert.equal(block.deactivatedByUser, false)
    assert.equal(block.active, true)
    assert.equal(state.stats.totalPruneTokens, 20)
    assert.ok(storage.files.has("/virtual/recompress-success/ses_recompress_success.json"))
})

test("recompress: reports no messages and nested deactivations", async () => {
    const sessionID = "ses_recompress_nested"
    const state = createSessionState()
    state.sessionId = sessionID
    const storage = memoryStorage("/virtual/recompress-nested")
    const messages = [
        userMessage("u1", sessionID, [textPart("u1", sessionID, "p", "hi")]),
        userMessage("origin-1", sessionID, [textPart("origin-1", sessionID, "p1", "ancestor")]),
        userMessage("origin-2", sessionID, [textPart("origin-2", sessionID, "p2", "parent")]),
    ]
    addBlock(state, makeBlock({ blockId: 1, compressMessageId: "origin-1", createdAt: 1 }))
    addBlock(
        state,
        makeBlock({
            blockId: 2,
            compressMessageId: "origin-2",
            consumedBlockIds: [1],
            deactivatedByUser: true,
            active: false,
            createdAt: 2,
        }),
    )
    setPrunedMessage(state, "origin-1", [1], 10)

    const nested = recompressContext(state, sessionID, messages, ["2"], storage)
    await nested.run()

    const text = nested.sent.pop() || ""
    assert.match(text, /Also re-compressed nested compression\(s\): 1\./)
    assert.match(text, /No messages were re-compressed\./)
})

// ---------------------------------------------------------------------------
// stats
// ---------------------------------------------------------------------------

const EMPTY_ALL_TIME = { totalTokens: 0, totalTools: 0, totalMessages: 0, sessionCount: 0 }

test("stats: formats ratios and time units", () => {
    const zero = formatStatsMessage(0, 0, 0, 0, 0, EMPTY_ALL_TIME)
    assert.match(zero, /Ratio:\s+0:1/)
    assert.match(zero, /Time:\s+0 ms/)

    const infinite = formatStatsMessage(1000, 0, 1, 2, 500, EMPTY_ALL_TIME)
    assert.match(infinite, /Ratio:\s+∞:1/)
    assert.match(infinite, /500 ms/)

    const ratio = formatStatsMessage(1000, 500, 1, 2, 1500, EMPTY_ALL_TIME)
    assert.match(ratio, /Ratio:\s+2:1/)
    assert.match(ratio, /1\.5 s/)

    const minutes = formatStatsMessage(1000, 500, 1, 2, 65_000, EMPTY_ALL_TIME)
    assert.match(minutes, /1m 5s/)

    const hours = formatStatsMessage(1000, 500, 1, 2, 3_700_000, EMPTY_ALL_TIME)
    assert.match(hours, /1h 1m 40s/)
})

test("stats: buildStatsReport aggregates active blocks, tools, and messages", async () => {
    const state = createSessionState()
    state.stats.totalPruneTokens = 42
    state.prune.tools.set("tool-a", 5)
    addBlock(
        state,
        makeBlock({
            blockId: 1,
            active: true,
            summaryTokens: 7,
            durationMs: 100,
            effectiveToolIds: ["tool-in-block"],
        }),
    )
    addBlock(
        state,
        makeBlock({
            blockId: 2,
            active: false,
            summaryTokens: 3,
            durationMs: 300,
            effectiveToolIds: ["ignored-tool"],
        }),
    )
    state.prune.messages.activeBlockIds.clear()
    state.prune.messages.activeBlockIds.add(1)
    setPrunedMessage(state, "m1", [1])
    setPrunedMessage(state, "m2", [])

    const storage = memoryStorage("/virtual/stats-report")
    storage.dirs.add("/virtual/stats-report")
    const report = await buildStatsReport(state, logger, storage.options)

    assert.equal(report.sessionTokens, 42)
    assert.equal(report.sessionSummaryTokens, 7)
    assert.equal(report.sessionTools, 2)
    assert.equal(report.sessionMessages, 1)
    assert.equal(report.sessionDurationMs, 100)
    assert.deepEqual(report.allTime, EMPTY_ALL_TIME)
})

test("stats: duration reducer matches legacy targets for mixed modes and edge cases", async () => {
    const state = createSessionState()
    const messages = state.prune.messages

    addBlock(state, makeBlock({ blockId: 1, durationMs: 0.1 }))
    addBlock(state, makeBlock({ blockId: 3, durationMs: 0.3 }))
    addBlock(state, makeBlock({ blockId: 2, durationMs: 0.2 }))
    addBlock(state, makeBlock({ blockId: 4, durationMs: -50 }))
    addBlock(state, makeBlock({ blockId: 5, durationMs: 0 }))
    addBlock(state, makeBlock({ blockId: 6, active: false, durationMs: 500 }))
    messages.blocksById.set(7, makeBlock({ blockId: 7, active: true, durationMs: 900 }))
    addBlock(state, makeBlock({ blockId: 11, runId: 20, mode: "message", durationMs: 40 }))
    addBlock(state, makeBlock({ blockId: 9, runId: 20, mode: "message", durationMs: 225 }))
    addBlock(state, makeBlock({ blockId: 13, runId: 21, mode: "message", durationMs: -10 }))
    addBlock(state, makeBlock({ blockId: 12, runId: 21, mode: "message", durationMs: -20 }))
    addBlock(
        state,
        makeBlock({
            blockId: 14,
            runId: 22,
            mode: "range",
            durationMs: 30,
            parentBlockIds: [6, 7],
            consumedBlockIds: [999],
            includedBlockIds: [5],
        }),
    )

    // Reference active ids out of display-ID order, plus an inactive id and a
    // missing id. Block 7 is active but unreferenced and only linked naturally.
    messages.activeBlockIds.clear()
    for (const id of [14, 13, 12, 11, 9, 6, 5, 4, 3, 2, 1, 999]) {
        messages.activeBlockIds.add(id)
    }

    const legacyDurationMs = getActiveCompressionTargets(messages).reduce(
        (total, target) => total + target.durationMs,
        0,
    )
    const storage = memoryStorage("/virtual/stats-duration")
    storage.dirs.add("/virtual/stats-duration")
    const report = await buildStatsReport(state, logger, storage.options)

    assert.equal(report.sessionDurationMs, legacyDurationMs)
    assert.equal(report.sessionDurationMs, 255.6)
})

test("stats: duration sums scalar entries in legacy display-ID order", async () => {
    const state = createSessionState()
    const messages = state.prune.messages
    addBlock(state, makeBlock({ blockId: 1, durationMs: 1e16 }))
    addBlock(state, makeBlock({ blockId: 2, durationMs: 1 }))
    addBlock(state, makeBlock({ blockId: 3, durationMs: 1 }))
    messages.activeBlockIds.clear()
    messages.activeBlockIds.add(3)
    messages.activeBlockIds.add(2)
    messages.activeBlockIds.add(1)

    const legacyDurationMs = getActiveCompressionTargets(messages).reduce(
        (total, target) => total + target.durationMs,
        0,
    )
    const storage = memoryStorage("/virtual/stats-order")
    storage.dirs.add("/virtual/stats-order")
    const report = await buildStatsReport(state, logger, storage.options)

    assert.equal(legacyDurationMs, 1e16)
    assert.equal(report.sessionDurationMs, legacyDurationMs)
})

test("stats: duration groups 200k message runs without argument-spread limits", async () => {
    const state = createSessionState()
    const messages = state.prune.messages
    addBlock(state, makeBlock({ blockId: 1, durationMs: 5 }))

    // 200,000 entries exceed V8's argument-spread limit, so a regressed
    // `entries.push(...messageRuns.values())` throws RangeError.
    const runCount = 200_000
    const template = makeBlock({
        blockId: 0,
        runId: 0,
        mode: "message",
        durationMs: 1,
    })
    for (let index = 0; index < runCount; index++) {
        const blockId = 10 + index
        const runId = 1_000_000 + index
        const block: CompressionBlock = {
            ...template,
            blockId,
            runId,
            createdAt: blockId,
        }
        messages.blocksById.set(blockId, block)
        messages.activeBlockIds.add(blockId)
    }

    // A second, larger-duration block in one run must group by maximum, not
    // accumulate both entries.
    const boostedBlockId = 10 + runCount
    const boostedBlock: CompressionBlock = {
        ...template,
        blockId: boostedBlockId,
        runId: 1_000_000,
        durationMs: 100,
        createdAt: boostedBlockId,
    }
    messages.blocksById.set(boostedBlockId, boostedBlock)
    messages.activeBlockIds.add(boostedBlockId)

    const storage = memoryStorage("/virtual/stats-large-runs")
    storage.dirs.add("/virtual/stats-large-runs")
    const report = await buildStatsReport(state, logger, storage.options)

    assert.equal(report.sessionDurationMs, 5 + (runCount - 1) + 100)
    assert.equal(report.sessionDurationMs, 200_104)
})

test("stats: handleStatsCommand renders persisted all-time totals", async () => {
    const state = createSessionState()
    state.sessionId = "ses_stats"
    state.stats.totalPruneTokens = 12
    const storage = memoryStorage("/virtual/stats-handler")
    storage.dirs.add("/virtual/stats-handler")
    storage.files.set(
        "/virtual/stats-handler/other.json",
        JSON.stringify({
            stats: { totalPruneTokens: 9, pruneTokenCounter: 0 },
            prune: {
                tools: { t1: 1, t2: 2 },
                messages: {
                    byMessageId: {
                        m1: { tokenCount: 1, allBlockIds: [1], activeBlockIds: [1] },
                    },
                },
            },
        }),
    )
    const { client, sent } = fakeClient()

    await handleStatsCommand({
        client,
        state,
        logger,
        sessionId: "ses_stats",
        messages: [],
        storage: storage.options,
    })

    const text = sent.pop() || ""
    assert.match(text, /DCP Statistics/)
    assert.match(text, /Tokens saved:\s+~9/)
    assert.match(text, /Tools pruned:\s+2/)
    assert.match(text, /Messages pruned:\s+1/)
    assert.match(text, /Sessions:\s+1/)
})

function statsFixtureState(): SessionState {
    const state = createSessionState()
    state.sessionId = "ses_stats"
    state.stats.totalPruneTokens = 12
    state.prune.tools.set("tool-a", 1)
    addBlock(
        state,
        makeBlock({
            blockId: 1,
            active: true,
            summaryTokens: 5,
            durationMs: 50,
            effectiveToolIds: ["tool-b"],
        }),
    )
    state.prune.messages.activeBlockIds.clear()
    state.prune.messages.activeBlockIds.add(1)
    setPrunedMessage(state, "m1", [1])
    setPrunedMessage(state, "m2", [])
    return state
}

function seedStatsFixtureStorage(storage: MemoryStorage, baseDir: string) {
    storage.dirs.add(baseDir)
    storage.files.set(
        `${baseDir}/other.json`,
        JSON.stringify({
            stats: { totalPruneTokens: 9, pruneTokenCounter: 0 },
            prune: {
                tools: { p1: 1, p2: 2 },
                messages: {
                    byMessageId: {
                        m1: { tokenCount: 1, allBlockIds: [1], activeBlockIds: [1] },
                    },
                },
            },
        }),
    )
}

test("stats: captureSessionStats and mergeStatsReport preserve buildStatsReport shape", async () => {
    const state = statsFixtureState()
    const storage = memoryStorage("/virtual/stats-parity")
    seedStatsFixtureStorage(storage, "/virtual/stats-parity")

    const baseline = await buildStatsReport(state, logger, storage.options)
    const summary = captureSessionStats(state)
    state.stats.totalPruneTokens = 999
    state.prune.tools.clear()
    state.prune.messages.blocksById.get(1)!.active = false
    state.prune.messages.byMessageId.get("m1")!.activeBlockIds = []

    const merged = mergeStatsReport(summary, baseline.allTime)

    assert.deepEqual(merged, baseline)
    assert.deepEqual(Object.keys(merged), [
        "sessionTokens",
        "sessionSummaryTokens",
        "sessionTools",
        "sessionMessages",
        "sessionDurationMs",
        "allTime",
    ])
    assert.equal(summary.sessionTokens, 12)
    assert.equal(summary.sessionTools, 2)
    assert.equal(summary.sessionMessages, 1)
})

test("stats: deferred handleStatsCommand scans after serial work with captured values and same text", async () => {
    const state = statsFixtureState()
    const storage = memoryStorage("/virtual/stats-deferred")
    seedStatsFixtureStorage(storage, "/virtual/stats-deferred")
    const io = storage.options.io!
    const readdir = io.readdir!
    let scanStarted = false
    let releaseScan!: () => void
    const scanGate = new Promise<void>((resolve) => {
        releaseScan = resolve
    })
    io.readdir = async (path) => {
        scanStarted = true
        await scanGate
        return readdir(path)
    }
    const deferredClient = fakeClient()
    let deferredTask: (() => Promise<void>) | undefined
    const deferredUser = userMessage("u1", "ses_stats", [
        textPart("u1", "ses_stats", "p1", "hello"),
    ])
    ;(deferredUser.info as any).agent = "plan"
    ;(deferredUser.info as any).model = {
        providerID: "provider-original",
        modelID: "model-original",
        variant: "high",
    }
    const messages = [deferredUser]

    await handleStatsCommand({
        client: deferredClient.client,
        state,
        logger,
        sessionId: "ses_stats",
        messages,
        storage: storage.options,
        deferAfterSerial: (task) => {
            deferredTask = task
        },
    })

    assert.ok(deferredTask)
    assert.equal(scanStarted, false)
    assert.equal(deferredClient.sent.length, 0)

    // Mutating live state and messages after capture must not alter the deferred report.
    state.stats.totalPruneTokens = 999
    state.prune.tools.clear()
    state.prune.messages.blocksById.get(1)!.active = false
    state.prune.messages.byMessageId.get("m1")!.activeBlockIds = []
    messages.length = 0

    const baselineState = statsFixtureState()
    const baselineStorage = memoryStorage("/virtual/stats-baseline")
    seedStatsFixtureStorage(baselineStorage, "/virtual/stats-baseline")
    const baselineClient = fakeClient()
    await handleStatsCommand({
        client: baselineClient.client,
        state: baselineState,
        logger,
        sessionId: "ses_stats",
        messages: [],
        storage: baselineStorage.options,
    })
    const baselineText = baselineClient.sent.pop() || ""
    assert.match(baselineText, /Tokens in\|out:\s+~12 tokens \| ~5 tokens/)
    assert.match(baselineText, /Messages:\s+1/)
    assert.match(baselineText, /Tools:\s+2/)

    const running = deferredTask()
    assert.equal(scanStarted, true)
    await Promise.resolve()
    assert.equal(deferredClient.sent.length, 0)
    releaseScan()
    await running

    assert.equal(deferredClient.sent.length, 1)
    assert.equal(deferredClient.sent.pop(), baselineText)
    assert.equal(deferredClient.sentInputs.length, 1)
    const deferredInput = deferredClient.sentInputs[0]
    assert.equal(deferredInput.path.id, "ses_stats")
    assert.equal(deferredInput.body.agent, "plan")
    assert.deepEqual(deferredInput.body.model, {
        providerID: "provider-original",
        modelID: "model-original",
    })
    assert.equal(deferredInput.body.variant, "high")
})

// ---------------------------------------------------------------------------
// sweep
// ---------------------------------------------------------------------------

function sweepState(sessionID: string): SessionState {
    const state = createSessionState()
    state.sessionId = sessionID
    return state
}

function sweepContext(
    state: SessionState,
    sessionID: string,
    messages: WithParts[],
    args: string[],
    config: PluginConfig,
    storage: MemoryStorage,
    workingDirectory = "/work",
) {
    const { client, sent } = fakeClient()
    return {
        sent,
        run: () =>
            handleSweepCommand({
                client,
                state,
                config,
                logger,
                sessionId: sessionID,
                messages,
                args,
                workingDirectory,
                storage: storage.options,
            }),
    }
}

test("sweep: reports when no user message exists", async () => {
    const sessionID = "ses_sweep_no_user"
    const state = sweepState(sessionID)
    const storage = memoryStorage("/virtual/sweep-no-user")
    const messages = [
        assistantMessage(
            "a1",
            sessionID,
            [toolPart("a1", sessionID, "call-1", "bash", completedState({}, "out"))],
            {},
            1,
        ),
    ]

    const ctx = sweepContext(state, sessionID, messages, [], buildConfig(), storage)
    await ctx.run()

    assert.match(ctx.sent.pop() || "", /Nothing swept: no user message found/)
})

test("sweep: last-n mode sweeps the newest tools and persists state", async () => {
    const sessionID = "ses_sweep_last_n"
    const state = sweepState(sessionID)
    const storage = memoryStorage("/virtual/sweep-last-n")
    const messages = [
        userMessage("u1", sessionID, [textPart("u1", sessionID, "p", "hi")], 1),
        assistantMessage(
            "a1",
            sessionID,
            [
                toolPart(
                    "a1",
                    sessionID,
                    "call-1",
                    "bash",
                    completedState({ command: "ls" }, "out"),
                ),
                toolPart(
                    "a1",
                    sessionID,
                    "call-2",
                    "read",
                    completedState({ filePath: "/a.ts" }, "out"),
                ),
                toolPart(
                    "a1",
                    sessionID,
                    "call-3",
                    "grep",
                    completedState({ pattern: "x" }, "out"),
                ),
            ],
            { output: 1 },
            2,
        ),
    ]

    const ctx = sweepContext(state, sessionID, messages, ["2"], buildConfig(), storage)
    await ctx.run()

    const text = ctx.sent.pop() || ""
    assert.match(text, /Swept the last 2 tool\(s\)\./)
    assert.match(text, /Tokens saved: ~/)
    assert.deepEqual([...state.prune.tools.keys()].sort(), ["call-2", "call-3"])
    assert.ok(state.stats.totalPruneTokens > 0)
    assert.equal(state.stats.pruneTokenCounter, 0)
    assert.ok(storage.files.has("/virtual/sweep-last-n/ses_sweep_last_n.json"))
})

test("sweep: since-user mode skips compacted and malformed messages", async () => {
    const sessionID = "ses_sweep_since_user"
    const state = sweepState(sessionID)
    state.lastCompaction = 10
    const storage = memoryStorage("/virtual/sweep-since-user")
    const messages = [
        userMessage("u1", sessionID, [textPart("u1", sessionID, "p", "hi")], 20),
        assistantMessage(
            "a-compacted",
            sessionID,
            [toolPart("a-compacted", sessionID, "call-old", "bash", completedState({}, "out"))],
            {},
            5,
        ),
        (() => {
            const message = assistantMessage("a-no-parts", sessionID, [], {}, 21)
            ;(message as any).parts = undefined
            return message
        })(),
        assistantMessage(
            "a-live",
            sessionID,
            [
                toolPart("a-live", sessionID, "call-live", "bash", completedState({}, "out")),
                toolPart("a-live", sessionID, "call-nameless", "", completedState({}, "out")),
                { id: "step", messageID: "a-live", sessionID, type: "step-start" },
            ],
            {},
            22,
        ),
        // Ignored user messages are not selected as the last user message.
        userMessage(
            "u-ignored",
            sessionID,
            [textPart("u-ignored", sessionID, "p-ignored", "ignored", { ignored: true })],
            23,
        ),
    ]

    const ctx = sweepContext(state, sessionID, messages, [], buildConfig(), storage)
    await ctx.run()

    const text = ctx.sent.pop() || ""
    assert.match(text, /Swept 1 tool\(s\) since the previous user message/)
    assert.deepEqual([...state.prune.tools.keys()], ["call-live"])
})

test("sweep: non-positive and non-numeric arguments use since-user mode", async () => {
    const sessionID = "ses_sweep_invalid_args"
    const messages = [
        userMessage("u1", sessionID, [textPart("u1", sessionID, "p", "hi")], 1),
        assistantMessage(
            "a1",
            sessionID,
            [toolPart("a1", sessionID, "call-1", "bash", completedState({}, "out"))],
            {},
            2,
        ),
    ]

    for (const arg of ["abc", "0"]) {
        const freshState = sweepState(sessionID)
        const freshStorage = memoryStorage(`/virtual/sweep-invalid-args-${arg}`)
        const ctx = sweepContext(
            freshState,
            sessionID,
            messages,
            [arg],
            buildConfig(),
            freshStorage,
        )
        await ctx.run()
        assert.match(ctx.sent.pop() || "", /Swept 1 tool\(s\) since the previous user message/)
    }
})

test("sweep: reports empty results for both modes and protected tools", async () => {
    const sessionID = "ses_sweep_empty"
    const state = sweepState(sessionID)
    const storage = memoryStorage("/virtual/sweep-empty")
    const messages = [
        userMessage("u1", sessionID, [textPart("u1", sessionID, "p", "hi")], 1),
        assistantMessage(
            "a1",
            sessionID,
            [
                toolPart("a1", sessionID, "call-task", "task", completedState({}, "out")),
                toolPart("a1", sessionID, "call-bash", "bash", completedState({}, "out")),
                toolPart(
                    "a1",
                    sessionID,
                    "call-env",
                    "read",
                    completedState({ filePath: "/secret.env" }, "out"),
                ),
            ],
            {},
            2,
        ),
    ]

    const sinceUser = sweepContext(
        state,
        sessionID,
        [userMessage("u2", sessionID, [textPart("u2", sessionID, "p", "hi")], 3)],
        [],
        buildConfig(),
        storage,
    )
    await sinceUser.run()
    assert.match(sinceUser.sent.pop() || "", /No tools found since the previous user message/)

    const protectedConfig = buildConfig({
        protectedTools: ["task"],
        protectedFilePatterns: ["**/*.env"],
    })
    const protectedSweep = sweepContext(state, sessionID, messages, [], protectedConfig, storage)
    await protectedSweep.run()
    const protectedText = protectedSweep.sent.pop() || ""
    assert.match(protectedText, /Swept 1 tool\(s\) since the previous user message\./)
    assert.match(protectedText, /\(2 protected tool\(s\) skipped\)/)

    const lastN = sweepContext(state, sessionID, messages, ["5"], protectedConfig, storage)
    await lastN.run()
    assert.match(lastN.sent.pop() || "", /No tools found to sweep\./)
})

test("sweep: tolerates tools without cached parameters", async () => {
    const sessionID = "ses_sweep_no_cache"
    const state = sweepState(sessionID)
    state.currentTurn = 0
    const storage = memoryStorage("/virtual/sweep-no-cache")
    const messages = [
        userMessage("u1", sessionID, [textPart("u1", sessionID, "p", "hi")], 1),
        assistantMessage(
            "a1",
            sessionID,
            [toolPart("a1", sessionID, "call-uncached", "bash", completedState({}, "out"))],
            {},
            2,
        ),
    ]

    const ctx = sweepContext(
        state,
        sessionID,
        messages,
        [],
        buildConfig({ turnProtection: true }),
        storage,
    )
    await ctx.run()

    assert.match(ctx.sent.pop() || "", /Swept 1 tool\(s\)/)
    assert.equal(state.prune.tools.get("call-uncached"), 0)
})
