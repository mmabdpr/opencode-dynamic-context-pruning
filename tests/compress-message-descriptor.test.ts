import assert from "node:assert/strict"
import test from "node:test"
import type { PluginConfig } from "../lib/config"
import { createCompressMessageDescriptor } from "../lib/compress/message"
import {
    allocateBlockId,
    allocateRunId,
    applyCompressionState,
    attachCompressionDuration,
    selectCompressionClock,
    trimOptionalInstruction,
    wrapCompressedSummary,
} from "../lib/compress/state"
import { messageFormat } from "../lib/prompts/extensions/tool"
import { COMPRESS_MESSAGE } from "../lib/prompts/compress-message"
import {
    createSessionState,
    type StorageIo,
    type StorageOptions,
    type WithParts,
} from "../lib/state"

/**
 * Unit-only coverage for the neutral message-mode tool executor.
 *
 * Every external edge is injected: persistence goes through an in-memory
 * StorageIo, prompts and logging are plain fakes, and the session fetch is a
 * callback. The suite must never touch the real filesystem, XDG directories,
 * the home directory, or the prompt store.
 */

function buildConfig(): PluginConfig {
    return {
        enabled: true,
        autoUpdate: false,
        debug: false,
        pruneNotification: "off",
        pruneNotificationType: "chat",
        commands: {
            enabled: true,
            protectedTools: [],
        },
        manualMode: {
            enabled: false,
            automaticStrategies: true,
        },
        turnProtection: {
            enabled: false,
            turns: 4,
        },
        experimental: {
            allowSubAgents: false,
            customPrompts: false,
        },
        protectedFilePatterns: [],
        compress: {
            mode: "message",
            permission: "allow",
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

function textPart(messageID: string, sessionID: string, id: string, text: string) {
    return {
        id,
        messageID,
        sessionID,
        type: "text" as const,
        text,
    }
}

function buildMessages(sessionID: string): WithParts[] {
    return [
        {
            info: {
                id: "msg-user-1",
                role: "user",
                sessionID,
                agent: "assistant",
                model: {
                    providerID: "anthropic",
                    modelID: "claude-test",
                },
                time: { created: 1 },
            } as WithParts["info"],
            parts: [textPart("msg-user-1", sessionID, "part-1", "Investigate the issue")],
        },
        {
            info: {
                id: "msg-assistant-1",
                role: "assistant",
                sessionID,
                agent: "assistant",
                time: { created: 2 },
            } as WithParts["info"],
            parts: [textPart("msg-assistant-1", sessionID, "part-2", "I mapped the code path")],
        },
        {
            info: {
                id: "msg-assistant-2",
                role: "assistant",
                sessionID,
                agent: "assistant",
                time: { created: 3 },
            } as WithParts["info"],
            parts: [
                textPart("msg-assistant-2", sessionID, "part-3", "I also ran a task tool"),
                {
                    id: "call-task-1-part",
                    messageID: "msg-assistant-2",
                    sessionID,
                    type: "tool" as const,
                    tool: "task",
                    callID: "call-task-1",
                    state: {
                        status: "completed" as const,
                        input: { description: "demo" },
                        output: "task output body",
                        title: "demo",
                        metadata: {},
                        time: { start: 1, end: 2 },
                    },
                },
            ],
        },
    ]
}

interface MemoryStorage {
    storage: StorageOptions
    files: Map<string, string>
    dirs: Set<string>
    reads: string[]
    writes: string[]
}

const FIXED_NOW = 1_700_000_000_000

function memoryStorage(overrides: Partial<StorageOptions> = {}): MemoryStorage {
    const files = new Map<string, string>()
    const dirs = new Set<string>()
    const reads: string[] = []
    const writes: string[] = []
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
            reads.push(path)
            return content
        },
        writeFile: async (path, content) => {
            writes.push(path)
            files.set(path, content)
        },
        readdir: async (path) =>
            [...files.keys()]
                .filter((file) => file.startsWith(`${path}/`))
                .map((file) => file.slice(path.length + 1)),
    }
    return {
        storage: {
            baseDir: "/mem/dcp-message",
            io,
            now: () => FIXED_NOW,
            ...overrides,
        },
        files,
        dirs,
        reads,
        writes,
    }
}

function fakePrompts(compressMessage: string | undefined = "Fake message prompt\n") {
    const calls = { reload: 0, runtime: 0 }
    const prompts = {
        reload() {
            calls.reload += 1
        },
        getRuntimePrompts() {
            calls.runtime += 1
            return { compressMessage, compressRange: "" }
        },
    }
    return { prompts: prompts as any, calls }
}

function fakeLogger() {
    const entries: Array<{ level: string; message: string; extra?: unknown }> = []
    const logger = {
        info(message: string, extra?: unknown) {
            entries.push({ level: "info", message, extra })
        },
        debug(message: string, extra?: unknown) {
            entries.push({ level: "debug", message, extra })
        },
        warn(message: string, extra?: unknown) {
            entries.push({ level: "warn", message, extra })
        },
        error(message: string, extra?: unknown) {
            entries.push({ level: "error", message, extra })
        },
        async saveContext() {},
    }
    return { logger: logger as any, entries }
}

interface HarnessOptions {
    compressMessage?: string
    /** Environment seam for the storage root; XDG_DATA_HOME is resolved from it. */
    env?: NodeJS.ProcessEnv
    /** Home directory seam used when XDG_DATA_HOME is absent. */
    homedir?: () => string
}

function createHarness(sessionID: string, options: HarnessOptions = {}) {
    const rawMessages = buildMessages(sessionID)
    const state = createSessionState()
    const rootOverrides =
        options.env || options.homedir
            ? { baseDir: undefined, env: options.env, homedir: options.homedir }
            : {}
    const memory = memoryStorage(rootOverrides)
    const prompts = fakePrompts(options.compressMessage)
    const logger = fakeLogger()
    const progress: unknown[] = []
    const asked: unknown[] = []
    const fetchCalls: string[] = []

    const ctx = {
        client: {
            session: {
                get: async () => ({ data: { parentID: null } }),
                messages: async () => ({ data: rawMessages }),
            },
        },
        state,
        logger: logger.logger,
        config: buildConfig(),
        prompts: prompts.prompts,
        fetchSessionMessages: async (id: string) => {
            fetchCalls.push(id)
            return rawMessages
        },
        storage: memory.storage,
        now: () => FIXED_NOW,
    } as any

    const descriptor = createCompressMessageDescriptor(ctx)
    const execute = (
        content: Array<{ messageId: string; topic: string; summary: string }>,
        topic: string,
    ) =>
        descriptor.execute(
            { topic, content },
            {
                id: "call-compress-message",
                sessionID,
                agent: "build",
                messageID: "msg-compress-message",
                progress: async (update: unknown) => {
                    progress.push(update)
                },
                ask: async (input: unknown) => {
                    asked.push(input)
                },
            },
        )

    return {
        descriptor,
        execute,
        state,
        memory,
        prompts,
        logger,
        progress,
        asked,
        fetchCalls,
        sessionID,
    }
}

test("message descriptor executes a batch through injected prompts, progress and storage", async () => {
    const h = createHarness("ses_message_descriptor_batch")

    assert.equal(h.descriptor.name, "compress")
    assert.equal(
        h.descriptor.description,
        `Fake message prompt\n${messageFormat(h.state.idFormat)}`,
    )
    assert.match(h.descriptor.description, /\n\nTHE FORMAT OF COMPRESS/)
    assert.equal(h.prompts.calls.reload, 1)
    assert.equal(h.prompts.calls.runtime, 1)
    assert.equal(
        h.descriptor.input.safeParse({
            topic: "Batch stale notes",
            content: [
                {
                    messageId: "m0002",
                    topic: "Code path note",
                    summary: "Captured the assistant's code-path findings.",
                },
            ],
        }).success,
        true,
    )

    const result = await h.execute(
        [
            {
                messageId: "m0002",
                topic: "Code path note",
                summary: "Captured the assistant's code-path findings.",
            },
            {
                messageId: "m0003",
                topic: "Task output note",
                summary: "Captured the assistant's task-backed follow-up.",
            },
        ],
        "Batch stale notes",
    )

    assert.deepEqual(result, {
        content: "Compressed 2 messages into [Compressed conversation section].",
    })
    assert.deepEqual(h.fetchCalls, [h.sessionID])
    assert.deepEqual(h.progress, [{ title: "Compress Message: Batch stale notes" }])
    assert.deepEqual(h.asked, [
        {
            permission: "compress",
            patterns: ["*"],
            always: ["*"],
            metadata: {},
        },
    ])
    assert.equal(h.logger.entries.filter((entry) => entry.level === "error").length, 0)

    const blocks = [...h.state.prune.messages.blocksById.values()].sort(
        (left, right) => left.blockId - right.blockId,
    )
    assert.equal(blocks.length, 2)
    assert.deepEqual(
        blocks.map((block) => block.startId),
        ["m0002", "m0003"],
    )
    for (const block of blocks) {
        assert.equal(block.runId, 1)
        assert.equal(block.mode, "message")
        assert.equal(block.batchTopic, "Batch stale notes")
        assert.equal(block.compressMessageId, "msg-compress-message")
        assert.equal(block.createdAt, FIXED_NOW)
        // The tool context `id` is persisted as the compression call ID.
        assert.equal(block.compressCallId, "call-compress-message")
    }
    assert.match(blocks[1]?.summary ?? "", /Tool: task/)
    assert.match(blocks[1]?.summary ?? "", /task output body/)

    const statePath = `/mem/dcp-message/${h.sessionID}.json`
    assert.deepEqual(h.memory.writes, [statePath])
    const persisted = JSON.parse(h.memory.files.get(statePath) ?? "")
    assert.equal(persisted.prune.messages.nextBlockId, 3)
    assert.equal(persisted.prune.messages.nextRunId, 2)
    assert.deepEqual(Object.keys(persisted.prune.messages.blocksById), ["1", "2"])
    assert.deepEqual(persisted.prune.messages.activeBlockIds, [1, 2])
    assert.equal(persisted.lastUpdated, new Date(FIXED_NOW).toISOString())
    // Both serialized blocks must retain the call ID; dropping it in
    // persistence must fail this assertion.
    assert.equal(persisted.prune.messages.blocksById["1"].compressCallId, "call-compress-message")
    assert.equal(persisted.prune.messages.blocksById["2"].compressCallId, "call-compress-message")
})

test("message descriptor persists under the injected XDG data home", async () => {
    // Production storage resolution reads XDG_DATA_HOME; inject it instead of
    // mutating process.env so the real boundary is exercised in-process.
    const h = createHarness("ses_message_descriptor_xdg_home", {
        env: { XDG_DATA_HOME: "/mem/xdg-data" },
        homedir: () => {
            throw new Error("home must not be read when XDG_DATA_HOME is set")
        },
    })

    await h.execute(
        [
            {
                messageId: "m0002",
                topic: "XDG root",
                summary: "Captured the injected XDG storage root behavior.",
            },
        ],
        "XDG root",
    )

    const statePath = `/mem/xdg-data/opencode/storage/plugin/dcp/${h.sessionID}.json`
    assert.deepEqual(h.memory.writes, [statePath])
    const persisted = JSON.parse(h.memory.files.get(statePath) ?? "")
    assert.equal(persisted.prune.messages.blocksById["1"].compressCallId, "call-compress-message")
    assert.equal(persisted.lastUpdated, new Date(FIXED_NOW).toISOString())
})

test("message descriptor falls back to the injected home directory", async () => {
    const h = createHarness("ses_message_descriptor_home_fallback", {
        env: {},
        homedir: () => "/mem/fake-home",
    })

    await h.execute(
        [
            {
                messageId: "m0002",
                topic: "Home root",
                summary: "Captured the injected home-directory fallback behavior.",
            },
        ],
        "Home root",
    )

    const statePath = `/mem/fake-home/.local/share/opencode/storage/plugin/dcp/${h.sessionID}.json`
    assert.deepEqual(h.memory.writes, [statePath])
    const persisted = JSON.parse(h.memory.files.get(statePath) ?? "")
    assert.equal(persisted.prune.messages.blocksById["1"].compressCallId, "call-compress-message")
    assert.equal(persisted.lastUpdated, new Date(FIXED_NOW).toISOString())
})

test("descriptor treats a blank runtime instruction as absent without trimming text", () => {
    const trimmed = createHarness("ses_message_descriptor_trimmed_instruction", {
        compressMessage: "   ",
    })
    assert.equal(trimmed.descriptor.description, messageFormat(trimmed.state.idFormat))
    assert.match(trimmed.descriptor.description, /^\nTHE FORMAT OF COMPRESS/)

    assert.equal(trimOptionalInstruction(undefined), undefined)
    assert.equal(trimOptionalInstruction("   "), undefined)
    assert.equal(trimOptionalInstruction("  keep this  "), "  keep this  ")
})

test("default bundled message prompt keeps its blank separator before the format", () => {
    const h = createHarness("ses_message_descriptor_bundled_prompt", {
        compressMessage: COMPRESS_MESSAGE,
    })

    assert.equal(h.descriptor.description, `${COMPRESS_MESSAGE}${messageFormat(h.state.idFormat)}`)
    assert.match(h.descriptor.description, /\n\nTHE FORMAT OF COMPRESS/)
})

test("message descriptor reports skipped issues alongside a processed batch", async () => {
    const h = createHarness("ses_message_descriptor_partial_skip")

    const result = await h.execute(
        [
            {
                messageId: "m0002",
                topic: "Code path note",
                summary: "Captured the assistant's code-path findings.",
            },
            {
                messageId: "b1",
                topic: "Invalid target",
                summary: "Should be skipped.",
            },
        ],
        "Partially skipped notes",
    )

    assert.deepEqual(result, {
        content:
            "Compressed 1 message into [Compressed conversation section].\n" +
            "Skipped 1 issue:\n" +
            "- messageId b1 is invalid here. Block IDs like bN are not allowed; use an injected mNNNN message ID instead.",
    })
    assert.equal(h.state.prune.messages.blocksById.size, 1)
    assert.equal(h.memory.writes.length, 1)
})

test("message descriptor rejects a batch with no resolvable plans", async () => {
    const h = createHarness("ses_message_descriptor_no_plan")

    await assert.rejects(
        h.execute(
            [
                {
                    messageId: "b1",
                    topic: "Invalid target",
                    summary: "Should not be accepted.",
                },
            ],
            "Nothing to compress",
        ),
        /Unable to compress any messages\. Found 1 issue:\n- messageId b1 is invalid here\. Block IDs like bN are not allowed; use an injected mNNNN message ID instead\./,
    )

    assert.equal(h.state.prune.messages.blocksById.size, 0)
    assert.equal(h.memory.writes.length, 0)
})

test("compression-state primitives normalize counters, durations and empty summaries", () => {
    const state = createSessionState()
    state.prune.messages.nextBlockId = 0
    state.prune.messages.nextRunId = 1.5

    assert.equal(allocateBlockId(state), 1)
    assert.equal(state.prune.messages.nextBlockId, 2)
    assert.equal(allocateRunId(state), 1)
    assert.equal(state.prune.messages.nextRunId, 2)

    state.prune.messages.nextBlockId = 4
    assert.equal(allocateBlockId(state), 4)
    assert.equal(state.prune.messages.nextBlockId, 5)

    assert.equal(attachCompressionDuration(state.prune.messages, "message", "call", Number.NaN), 0)
    state.prune.messages.blocksById.set(9, {
        blockId: 9,
        compressMessageId: "message",
        compressCallId: "call",
        durationMs: 0,
    } as any)
    state.prune.messages.blocksById.set(10, {
        blockId: 10,
        compressMessageId: "other-message",
        compressCallId: "other-call",
        durationMs: 0,
    } as any)
    assert.equal(attachCompressionDuration(state.prune.messages, "message", "call", 42), 1)
    assert.equal(state.prune.messages.blocksById.get(9)!.durationMs, 42)
    // Selecting a clock must never invoke the fallback eagerly: a throwing
    // fallback proves the injected clock path and the default-selection path
    // both return the function without reading it.
    const throwingFallback = () => {
        throw new Error("fallback clock must not be read")
    }
    assert.equal(selectCompressionClock(undefined, throwingFallback), throwingFallback)
    const selected = selectCompressionClock(() => 42, throwingFallback)
    assert.equal(selected(), 42)
    const emptySummary = wrapCompressedSummary(3, "   ")
    assert.match(emptySummary, /^\[Compressed conversation section\]\n/)
    assert.doesNotMatch(emptySummary, /undefined/)
})

test("compression-state apply handles consumed blocks, gaps and fixed clocks", () => {
    const state = createSessionState()
    const messages = state.prune.messages
    const baseBlock = {
        active: true,
        deactivatedByUser: false,
        compressedTokens: 0,
        summaryTokens: 1,
        durationMs: 0,
        mode: "range",
        topic: "old",
        batchTopic: "old",
        startId: "m0001",
        endId: "m0001",
        compressMessageId: "msg-old",
        compressCallId: "call-old",
        includedBlockIds: [],
        consumedBlockIds: [],
        parentBlockIds: [],
        directMessageIds: [],
        directToolIds: [],
        createdAt: 1,
        summary: "old",
    }
    messages.blocksById.set(1, {
        ...baseBlock,
        blockId: 1,
        anchorMessageId: "msg-a",
        effectiveMessageIds: ["msg-a", "msg-b", "msg-ghost"],
        effectiveToolIds: ["tool-a"],
    } as any)
    messages.blocksById.set(4, {
        ...baseBlock,
        blockId: 4,
        anchorMessageId: "msg-x",
        effectiveMessageIds: [],
        effectiveToolIds: [],
    } as any)
    messages.blocksById.set(3, {
        ...baseBlock,
        blockId: 3,
        active: false,
        anchorMessageId: "msg-a",
        effectiveMessageIds: [],
        effectiveToolIds: [],
    } as any)
    messages.blocksById.set(6, {
        ...baseBlock,
        blockId: 6,
        anchorMessageId: "msg-other",
        effectiveMessageIds: [],
        effectiveToolIds: [],
    } as any)
    messages.byMessageId.set("msg-a", {
        tokenCount: 10,
        allBlockIds: [1, 2],
        activeBlockIds: [1, 2],
    })
    messages.byMessageId.set("msg-b", {
        tokenCount: 5,
        allBlockIds: [],
        activeBlockIds: [],
    })
    messages.activeBlockIds.add(1)
    messages.activeBlockIds.add(3)
    messages.activeBlockIds.add(42)
    messages.activeByAnchorMessageId.set("msg-a", 1)
    messages.activeByAnchorMessageId.set("msg-x", 42)
    messages.activeByAnchorMessageId.set("msg-other", 6)

    const selection = {
        startReference: { kind: "message", rawIndex: 0 },
        endReference: { kind: "message", rawIndex: 1 },
        messageIds: ["msg-a"],
        messageTokenById: new Map([["msg-a", 10]]),
        toolIds: ["tool-a"],
        requiredBlockIds: [1],
    }

    const result = applyCompressionState(
        state,
        {
            topic: "new",
            batchTopic: "batch",
            startId: "m0001",
            endId: "m0002",
            mode: "range",
            runId: 2,
            compressMessageId: "msg-new",
            compressCallId: "call-new",
            summaryTokens: 7,
            now: () => FIXED_NOW,
        },
        selection as any,
        "msg-a",
        2,
        "summary",
        [1, 4, 6, 99],
    )

    const block = messages.blocksById.get(2)!
    assert.equal(block.createdAt, FIXED_NOW)
    assert.deepEqual(block.consumedBlockIds, [1, 4, 6, 99])
    assert.equal(messages.blocksById.get(1)!.active, false)
    assert.equal(messages.blocksById.get(1)!.deactivatedAt, FIXED_NOW)
    assert.deepEqual(messages.blocksById.get(1)!.parentBlockIds, [2])
    assert.equal(messages.activeByAnchorMessageId.get("msg-a"), 2)
    assert.equal(messages.activeByAnchorMessageId.has("msg-x"), true)
    assert.equal(messages.activeByAnchorMessageId.has("msg-other"), false)
    assert.equal(messages.activeBlockIds.has(42), true)
    assert.deepEqual(messages.byMessageId.get("msg-a")!.activeBlockIds, [2])
    assert.deepEqual(messages.byMessageId.get("msg-b")!.allBlockIds, [2])
    assert.deepEqual(messages.byMessageId.get("msg-b")!.activeBlockIds, [2])
    assert.ok(result.newlyCompressedMessageIds.includes("msg-b"))
    assert.equal(result.newlyCompressedMessageIds.includes("msg-a"), false)

    const second = applyCompressionState(
        state,
        {
            topic: "newer",
            batchTopic: "batch",
            startId: "m0001",
            endId: "m0002",
            mode: "range",
            runId: 3,
            compressMessageId: "msg-newer",
            compressCallId: "call-newer",
            summaryTokens: 7,
            now: () => FIXED_NOW,
        },
        { ...selection, messageIds: ["msg-a", "msg-new"] } as any,
        "msg-a",
        2,
        "summary",
        [],
    )
    assert.equal(second.compressedTokens, 0)
    assert.equal(messages.blocksById.get(2)!.createdAt, FIXED_NOW)
    assert.deepEqual(messages.byMessageId.get("msg-a")!.allBlockIds, [1, 2])

    applyCompressionState(
        state,
        {
            topic: "third",
            batchTopic: "batch",
            startId: "m0001",
            endId: "m0002",
            mode: "range",
            runId: 4,
            compressMessageId: "msg-third",
            compressCallId: "call-third",
            summaryTokens: 7,
            now: () => FIXED_NOW,
        },
        {
            ...selection,
            messageIds: ["msg-new"],
            messageTokenById: new Map(),
        } as any,
        "msg-a",
        5,
        "summary",
        [],
    )
    assert.equal(messages.blocksById.get(5)!.createdAt, FIXED_NOW)
    assert.deepEqual(messages.byMessageId.get("msg-new")!.allBlockIds, [2, 5])
    assert.deepEqual(messages.byMessageId.get("msg-new")!.activeBlockIds, [2, 5])
})
