import assert from "node:assert/strict"
import { join } from "node:path"
import test from "node:test"
import { Logger } from "../lib/logger"
import {
    assignMessageRefs,
    formatBlockRef,
    formatMessageIdTag,
    formatMessageRef,
    parseBlockRef,
    parseBoundaryId,
    parseMessageRef,
} from "../lib/message-ids"
import { checkSession, createSessionState, type WithParts } from "../lib/state"
import type { StorageIo, StorageOptions } from "../lib/state/persistence"

interface MemoryStorage {
    options: StorageOptions
    files: Map<string, string>
}

/**
 * In-memory storage seam so session-state saves triggered by `checkSession`
 * are recorded by the test instead of falling through to the real data home.
 */
function memoryStorage(baseDir: string): MemoryStorage {
    const files = new Map<string, string>()
    const dirs = new Set<string>()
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
            files.set(path, content)
        },
        readdir: async (path) =>
            [...files.keys()]
                .filter((file) => file.startsWith(`${path}/`))
                .map((file) => file.slice(path.length + 1)),
    }
    return { options: { baseDir, io }, files }
}

function flushAsyncWrites(): Promise<void> {
    return new Promise((resolve) => setImmediate(resolve))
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

function buildCompactedMessages(
    sessionID: string,
    summaryInfo: Record<string, unknown> = { finish: "stop" },
): WithParts[] {
    return [
        {
            info: {
                id: "msg-assistant-summary",
                role: "assistant",
                sessionID,
                agent: "assistant",
                summary: true,
                time: { created: 2 },
                ...summaryInfo,
            } as WithParts["info"],
            parts: [
                textPart(
                    "msg-assistant-summary",
                    sessionID,
                    "msg-assistant-summary-part",
                    "Compaction summary",
                ),
            ],
        },
        {
            info: {
                id: "msg-user-follow-up",
                role: "user",
                sessionID,
                agent: "assistant",
                model: {
                    providerID: "anthropic",
                    modelID: "claude-test",
                },
                time: { created: 3 },
            } as WithParts["info"],
            parts: [
                textPart(
                    "msg-user-follow-up",
                    sessionID,
                    "msg-user-follow-up-part",
                    "Continue after compaction",
                ),
            ],
        },
    ]
}

test("checkSession resets message id aliases after native compaction", async () => {
    const sessionID = `ses_message_ids_after_compaction_${Date.now()}`
    const messages = buildCompactedMessages(sessionID)
    const state = createSessionState()
    const logger = new Logger(false)
    const storage = memoryStorage("/virtual/message-ids")

    state.sessionId = sessionID
    state.messageIds.byRawId.set("old-message-9998", "m9998")
    state.messageIds.byRawId.set("old-message-9999", "m9999")
    state.messageIds.byRef.set("m9998", "old-message-9998")
    state.messageIds.byRef.set("m9999", "old-message-9999")
    state.messageIds.nextRef = 9999

    await checkSession({} as any, state, logger, messages, false, storage.options)
    await flushAsyncWrites()

    assert.equal(state.lastCompaction, 2)
    assert.equal(state.messageIds.byRawId.size, 0)
    assert.equal(state.messageIds.byRef.size, 0)
    assert.equal(state.messageIds.nextRef, 1)
    // The compaction save must go through the injected writer, never the real data home.
    assert.ok(storage.files.has(join("/virtual/message-ids", `${sessionID}.json`)))

    const assigned = assignMessageRefs(state, messages)

    assert.equal(assigned, 2)
    assert.equal(state.messageIds.byRawId.get("msg-assistant-summary"), "m0001")
    assert.equal(state.messageIds.byRawId.get("msg-user-follow-up"), "m0002")
    assert.equal(state.messageIds.byRef.get("m0001"), "msg-assistant-summary")
    assert.equal(state.messageIds.byRef.get("m0002"), "msg-user-follow-up")
    assert.equal(state.messageIds.nextRef, 3)
})

test("checkSession ignores failed native compaction summaries", async () => {
    const failedSummaries = [{}, { finish: "error", error: { name: "UnknownError" } }]
    for (const summaryInfo of failedSummaries) {
        const sessionID = `ses_message_ids_failed_compaction_${Date.now()}`
        const messages = buildCompactedMessages(sessionID, summaryInfo)
        const state = createSessionState()
        const logger = new Logger(false)
        const storage = memoryStorage(`/virtual/message-ids-failed-${Date.now()}`)

        state.sessionId = sessionID
        state.messageIds.byRawId.set("old-message", "m0001")
        state.messageIds.byRef.set("m0001", "old-message")
        state.messageIds.nextRef = 2

        await checkSession({} as any, state, logger, messages, false, storage.options)
        await flushAsyncWrites()

        assert.equal(state.lastCompaction, 0)
        assert.equal(state.messageIds.byRef.get("m0001"), "old-message")
        assert.equal(state.messageIds.nextRef, 2)
        // Failed compaction summaries must not trigger a persisted save.
        assert.equal(storage.files.size, 0)
    }
})

test("message and block refs validate bounds and formats", () => {
    assert.equal(formatMessageRef(1), "m0001")
    assert.equal(formatMessageRef(9999), "m9999")
    assert.equal(formatMessageRef(1, "compact"), "@1@")
    assert.throws(() => formatMessageRef(0), /out of bounds/)
    assert.throws(() => formatMessageRef(1.5), /out of bounds/)
    assert.throws(() => formatMessageRef(10000), /out of bounds/)

    assert.equal(formatBlockRef(1), "b1")
    assert.equal(formatBlockRef(2, "compact"), "@b2@")
    assert.throws(() => formatBlockRef(0), /Invalid block ID/)
    assert.throws(() => formatBlockRef(1.5), /Invalid block ID/)
})

test("parseMessageRef accepts both formats and rejects out-of-range refs", () => {
    assert.equal(parseMessageRef("m0001"), 1)
    assert.equal(parseMessageRef(" M9999 "), 9999)
    assert.equal(parseMessageRef("m0000"), null)
    assert.equal(parseMessageRef("nope"), null)

    assert.equal(parseMessageRef("@4@", "compact"), 4)
    assert.equal(parseMessageRef("@0@", "compact"), null)
    assert.equal(parseMessageRef("@99999999999999999999@", "compact"), null)
    assert.equal(parseMessageRef("m0001", "compact"), null)
})

test("parseBlockRef accepts both formats", () => {
    assert.equal(parseBlockRef("b1"), 1)
    assert.equal(parseBlockRef(" B12 "), 12)
    assert.equal(parseBlockRef("b0"), null)
    assert.equal(parseBlockRef("nope"), null)
    assert.equal(parseBlockRef("@b3@", "compact"), 3)
    assert.equal(parseBlockRef("@b0@", "compact"), null)
    assert.equal(parseBlockRef("@b99999999999999999999@", "compact"), null)
})

test("parseBoundaryId distinguishes message and block refs", () => {
    assert.deepEqual(parseBoundaryId("m0002"), {
        kind: "message",
        ref: "m0002",
        index: 2,
    })
    assert.deepEqual(parseBoundaryId("b7"), {
        kind: "compressed-block",
        ref: "b7",
        blockId: 7,
    })
    assert.deepEqual(parseBoundaryId("@3@", "compact"), {
        kind: "message",
        ref: "@3@",
        index: 3,
    })
    assert.deepEqual(parseBoundaryId("@b8@", "compact"), {
        kind: "compressed-block",
        ref: "@b8@",
        blockId: 8,
    })
    assert.equal(parseBoundaryId("nope"), null)
})

test("formatMessageIdTag renders XML and compact tags", () => {
    assert.equal(formatMessageIdTag("m0001"), "\n<dcp-message-id>m0001</dcp-message-id>")
    assert.equal(
        formatMessageIdTag("m0001", { b: "2", a: `x&"<>`, empty: "", bad: 1 as any, "  ": "y" }),
        '\n<dcp-message-id a="x&amp;&quot;&lt;&gt;" b="2">m0001</dcp-message-id>',
    )
    assert.equal(formatMessageIdTag("@1@", undefined, "compact"), "\n@1@")
    assert.equal(formatMessageIdTag("@1@", { priority: "high" }, "compact"), "\n@1@ [high]")
    assert.equal(formatMessageIdTag("BLOCKED", undefined, "compact"), "\n@blocked@")
})

test("assignMessageRefs skips ignored messages and subagent prompts", () => {
    const sessionID = "ses_message_ids_skip"
    const state = createSessionState()
    state.sessionId = sessionID
    state.isSubAgent = true

    const messages: WithParts[] = [
        {
            info: {
                id: "ignored-user",
                role: "user",
                sessionID,
                time: { created: 1 },
            } as WithParts["info"],
            parts: [],
        },
        {
            info: {
                id: "subagent-prompt",
                role: "user",
                sessionID,
                time: { created: 2 },
            } as WithParts["info"],
            parts: [textPart("subagent-prompt", sessionID, "part-1", "prompt")],
        },
        {
            info: {
                id: "subagent-second",
                role: "user",
                sessionID,
                time: { created: 3 },
            } as WithParts["info"],
            parts: [textPart("subagent-second", sessionID, "part-2", "second")],
        },
    ]

    assert.equal(assignMessageRefs(state, messages), 1)
    assert.equal(state.messageIds.byRawId.has("ignored-user"), false)
    assert.equal(state.messageIds.byRawId.has("subagent-prompt"), false)
    assert.equal(state.messageIds.byRawId.get("subagent-second"), "m0001")
})

test("assignMessageRefs skips empty ids and repairs mismatched refs", () => {
    const sessionID = "ses_message_ids_repair"
    const state = createSessionState()
    state.sessionId = sessionID
    state.messageIds.byRawId.set("existing", "m0001")
    state.messageIds.byRef.set("m0001", "someone-else")

    const messages: WithParts[] = [
        {
            info: { id: "", role: "user", sessionID } as WithParts["info"],
            parts: [textPart("", sessionID, "part-empty", "empty id")],
        },
        {
            info: { id: "existing", role: "user", sessionID } as WithParts["info"],
            parts: [textPart("existing", sessionID, "part-existing", "existing")],
        },
    ]

    assert.equal(assignMessageRefs(state, messages), 0)
    assert.equal(state.messageIds.byRef.get("m0001"), "existing")
})

test("assignMessageRefs restarts from a non-integer nextRef", () => {
    const sessionID = "ses_message_ids_next_ref"
    const state = createSessionState()
    state.sessionId = sessionID
    state.messageIds.nextRef = Number.NaN

    const messages: WithParts[] = [
        {
            info: {
                id: "new-message",
                role: "user",
                sessionID,
                time: { created: 1 },
            } as WithParts["info"],
            parts: [textPart("new-message", sessionID, "part-new", "new")],
        },
    ]

    assert.equal(assignMessageRefs(state, messages), 1)
    assert.equal(state.messageIds.byRawId.get("new-message"), "m0001")
})

test("assignMessageRefs allocates compact refs when configured", () => {
    const sessionID = "ses_message_ids_compact"
    const state = createSessionState("compact")
    state.sessionId = sessionID

    const messages: WithParts[] = [
        {
            info: {
                id: "compact-message",
                role: "user",
                sessionID,
                time: { created: 1 },
            } as WithParts["info"],
            parts: [textPart("compact-message", sessionID, "part-compact", "compact")],
        },
    ]

    assert.equal(assignMessageRefs(state, messages), 1)
    assert.equal(state.messageIds.byRawId.get("compact-message"), "@1@")
    assert.equal(state.messageIds.nextRef, 2)
})

test("assignMessageRefs throws when the XML alias space is exhausted", () => {
    const sessionID = "ses_message_ids_capacity"
    const state = createSessionState()
    state.sessionId = sessionID
    state.messageIds.nextRef = 9999
    state.messageIds.byRef.set("m9999", "taken")

    const messages: WithParts[] = [
        {
            info: { id: "overflow", role: "user", sessionID } as WithParts["info"],
            parts: [textPart("overflow", sessionID, "part-overflow", "overflow")],
        },
    ]

    assert.throws(() => assignMessageRefs(state, messages), /alias capacity exceeded/)
    assert.equal(state.messageIds.byRawId.has("overflow"), false)
})
