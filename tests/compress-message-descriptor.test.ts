import assert from "node:assert/strict"
import test from "node:test"
import type { PluginConfig } from "../lib/config"
import { createCompressMessageDescriptor } from "../lib/compress/message"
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

function memoryStorage(baseDir = "/mem/dcp-message"): MemoryStorage {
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
    return { storage: { baseDir, io }, files, dirs, reads, writes }
}

function fakePrompts() {
    const calls = { reload: 0, runtime: 0 }
    const prompts = {
        reload() {
            calls.reload += 1
        },
        getRuntimePrompts() {
            calls.runtime += 1
            return { compressMessage: "Fake message prompt", compressRange: "" }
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

function createHarness(sessionID: string) {
    const rawMessages = buildMessages(sessionID)
    const state = createSessionState()
    const memory = memoryStorage()
    const prompts = fakePrompts()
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
    assert.match(h.descriptor.description, /^Fake message prompt/)
    assert.match(h.descriptor.description, /THE FORMAT OF COMPRESS/)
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
