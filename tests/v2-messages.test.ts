import assert from "node:assert/strict"
import test from "node:test"
import type { Message } from "@opencode/ai/schema/messages"
import { history, project } from "../lib/v2/messages"
import { findLastCompactionTimestamp } from "../lib/state/utils"
import { createSessionState, type CompressionBlock } from "../lib/state"
import { assignMessageRefs } from "../lib/message-ids"
import { injectMessageIds, prune } from "../lib/messages"
import type { PluginConfig } from "../lib/config"
import { Logger } from "../lib/logger"

const session = {
    id: "ses_test",
    agent: "build",
    model: { id: "test", providerID: "test" },
} as Parameters<typeof project>[2]
const config = {
    compress: { mode: "range", permission: "allow", protectUserMessages: false },
} as PluginConfig
const logger = new Logger(false)
function transcript(): Message[] {
    return [
        {
            role: "system",
            content: [{ type: "compaction", provider: "test", encrypted: "opaque-checkpoint" }],
        },
        {
            id: "msg_user",
            role: "user",
            content: [
                { type: "media", mediaType: "image/png", data: new Uint8Array([0, 255]) },
                { type: "text", text: "Inspect this", cache: { type: "ephemeral" } },
            ],
        },
        {
            id: "msg_assistant",
            role: "assistant",
            metadata: { host: true },
            content: [
                {
                    type: "reasoning",
                    text: "Reasoning",
                    encrypted: "signed-reasoning",
                    providerMetadata: { test: { signature: "original" } },
                },
                {
                    type: "tool-call",
                    id: "call_one",
                    name: "read",
                    input: { path: "one" },
                    providerMetadata: { test: { itemId: "fc_original" } },
                },
                { type: "tool-call", id: "call_two", name: "read", input: { path: "two" } },
            ],
        },
        {
            role: "tool",
            content: [
                {
                    type: "tool-result",
                    id: "call_one",
                    name: "read",
                    result: { type: "text", value: "Original output" },
                    providerMetadata: { test: { replay: true } },
                },
                {
                    type: "tool-result",
                    id: "call_two",
                    name: "read",
                    result: {
                        type: "content",
                        value: [
                            { type: "file", uri: "data:image/png;base64,AA==", mime: "image/png" },
                        ],
                    },
                },
            ],
        },
        { id: "msg_latest", role: "user", content: [{ type: "text", text: "Continue" }] },
    ] as Message[]
}

function entries(messages: Message[]) {
    return messages
        .filter((message) => message.id)
        .map((message) => ({
            id: message.id,
            type: message.role,
            time: { created: 1 },
            agent: "build",
            model: session.model,
            content: [],
            text: "",
        })) as Parameters<typeof project>[1]
}

test("V2 projection preserves all native content without edits", () => {
    const messages = transcript()
    assert.deepEqual(project(messages, entries(messages), session).restore(), messages)
})

test("V2 ID injection preserves signatures, media and tool pairing", () => {
    const native = transcript()
    const view = project(native, entries(native), session)
    const state = createSessionState("compact")
    assignMessageRefs(state, view.messages)
    injectMessageIds(state, config, view.messages, new Map())
    const restored = view.restore()
    assert.deepEqual(restored[0], native[0])
    assert.equal(restored[1]!.content[0], native[1]!.content[0])
    assert.equal(restored[2]!.content[0], native[2]!.content[0])
    assert.equal(restored[3]!.content[1], native[3]!.content[1])
    assert.match(JSON.stringify(restored[3]!.content[0]), /@2@/)
    assert.doesNotMatch(JSON.stringify(restored), /dcp-message-id|m0002/)
    assert.ok(!JSON.stringify(native).includes("@2@"), "native input must not be mutated")
})

test("V2 tool pruning replaces only marked results", () => {
    const native = transcript()
    const view = project(native, entries(native), session)
    const state = createSessionState("compact")
    state.prune.tools.set("call_one", 100)
    prune(state, logger, config, view.messages)
    const restored = view.restore()
    assert.match(JSON.stringify(restored[3]!.content[0]), /Output removed/)
    assert.equal(restored[3]!.content[1], native[3]!.content[1])
    assert.deepEqual(restored[2], native[2])
})

test("V2 compression removes the assistant and its ID-less results together", () => {
    const native = transcript()
    const view = project(native, entries(native), session)
    const state = createSessionState("compact")
    state.prune.messages.byMessageId.set("msg_assistant", {
        tokenCount: 100,
        allBlockIds: [1],
        activeBlockIds: [1],
    })
    prune(state, logger, config, view.messages)
    const restored = view.restore()
    assert.deepEqual(restored, [native[0], native[1], native[4]])
})

test("V2 leaves non-durable plugin messages and checkpoint tool results intact", () => {
    const native = transcript()
    const view = project(native, [], session)
    assert.equal(view.messages.length, 0, "unselectable messages must not receive DCP IDs")
    assert.deepEqual(view.restore(), native)
})

test("V2 inserts summaries after native checkpoints without an ordinary user message", () => {
    const native = transcript().filter((message) => message.role !== "user")
    const view = project(native, entries(native), session)
    const state = createSessionState("compact")
    state.prune.messages.byMessageId.set("msg_assistant", {
        tokenCount: 100,
        allBlockIds: [1],
        activeBlockIds: [1],
    })
    state.prune.messages.activeByAnchorMessageId.set("msg_assistant", 1)
    state.prune.messages.blocksById.set(1, {
        blockId: 1,
        active: true,
        anchorMessageId: "msg_assistant",
        summary: "CHECKPOINT_SUMMARY",
    } as CompressionBlock)
    prune(state, logger, config, view.messages, view.summaryBase)
    const restored = view.restore()
    assert.equal(restored.length, 2)
    assert.deepEqual(restored[0], native[0])
    assert.deepEqual(restored[1]?.content, [{ type: "text", text: "CHECKPOINT_SUMMARY" }])
})

test("V2 compression keeps results paired when tool call IDs are reused", () => {
    const call = (input: string) => ({
        type: "tool-call",
        id: "bash:0",
        name: "bash",
        input: { command: input },
    })
    const result = (value: string) => ({
        role: "tool",
        content: [
            { type: "tool-result", id: "bash:0", name: "bash", result: { type: "text", value } },
        ],
    })
    const native = [
        { id: "msg_user", role: "user", content: [{ type: "text", text: "Run both" }] },
        { id: "msg_first", role: "assistant", content: [call("echo one")] },
        result("one"),
        { id: "msg_second", role: "assistant", content: [call("echo two")] },
        result("two"),
        { id: "msg_latest", role: "user", content: [{ type: "text", text: "Continue" }] },
    ] as Message[]
    const view = project(native, entries(native), session)
    const outputs = view.messages.flatMap((message) =>
        message.parts.flatMap((part) => (part.type === "tool" ? [(part.state as any).output] : [])),
    )
    assert.deepEqual(outputs, ["one", "two"])

    const state = createSessionState("compact")
    state.prune.messages.byMessageId.set("msg_first", {
        tokenCount: 100,
        allBlockIds: [1],
        activeBlockIds: [1],
    })
    prune(state, logger, config, view.messages)
    assert.deepEqual(view.restore(), [native[0], native[3], native[4], native[5]])
})

test("completed V2 compaction entries count as native compaction", () => {
    const entries = [
        { id: "cmp_one", type: "compaction", status: "completed", time: { created: 5 } },
        { id: "msg_user", type: "user", text: "Continue", time: { created: 6 } },
    ] as unknown as Parameters<typeof history>[0]
    assert.equal(findLastCompactionTimestamp(history(entries, session)), 5)
})

test("V2 history projects assistant tool parts with cloned inputs and outputs", () => {
    const assistant = {
        id: "msg_assistant_tools",
        type: "assistant",
        time: { created: 10 },
        agent: "build",
        model: { id: "test", providerID: "test", variant: "high" },
        tokens: { input: 3, output: 4, reasoning: 1, cache: { read: 2, write: 1 } },
        content: [
            { type: "text", text: "Let me check" },
            {
                type: "tool",
                id: "call_text",
                name: "read",
                state: {
                    status: "completed",
                    input: { path: "a" },
                    content: [{ type: "text", text: "single output" }],
                    metadata: { marker: true },
                },
            },
            {
                type: "tool",
                id: "call_parts",
                name: "read",
                state: {
                    status: "completed",
                    input: { path: "b" },
                    content: [
                        { type: "text", text: "one" },
                        { type: "text", text: "two" },
                    ],
                },
            },
            {
                type: "tool",
                id: "call_running",
                name: "read",
                state: { status: "running", input: { path: "c" } },
            },
        ],
    }
    const [message] = history([assistant] as unknown as Parameters<typeof history>[0], session)
    assert.equal(message?.info.id, "msg_assistant_tools")
    assert.equal(message?.info.role, "assistant")
    assert.equal(message?.info.modelID, "test")
    assert.equal((message?.info as any).model.variant, "high")
    assert.deepEqual(message?.info.tokens, assistant.tokens)
    const parts = message!.parts as unknown as Array<Record<string, unknown>>
    assert.equal(parts[0]?.type, "step-start")
    assert.equal(parts[1]?.type, "text")
    assert.equal(parts[1]?.text, "Let me check")
    assert.deepEqual(parts[2]?.state, {
        status: "completed",
        input: { path: "a" },
        content: [{ type: "text", text: "single output" }],
        metadata: { marker: true },
        output: "single output",
    })
    assert.deepEqual((parts[3]?.state as { output: unknown }).output, [
        { type: "text", text: "one" },
        { type: "text", text: "two" },
    ])
    assert.equal("output" in (parts[4]?.state as object), false)
})

test("V2 history renders skills, synthetic, location, and shell entries", () => {
    const entries = [
        {
            id: "msg_skills",
            type: "user",
            time: { created: 1 },
            text: "hello",
            skills: [{ name: "one", text: "skill body" }, { name: "two" }],
        },
        { id: "msg_synthetic", type: "synthetic", time: { created: 2 }, text: "synthetic text" },
        { id: "msg_skill", type: "skill", time: { created: 3 }, text: "skill text" },
        {
            id: "msg_location",
            type: "location-switched",
            time: { created: 4 },
            location: { directory: "/work/new" },
        },
        {
            id: "msg_shell",
            type: "shell",
            time: { created: 5 },
            command: "echo hi",
            status: "exited",
            output: { output: "hi", cursor: 1, size: 2, truncated: false },
        },
        {
            id: "msg_background",
            type: "shell",
            time: { created: 6 },
            command: "sleep 5",
            status: "running",
            metadata: { background: true },
        },
        {
            id: "msg_shell_empty",
            type: "shell",
            time: { created: 7 },
            command: "true",
            status: "exited",
        },
        { id: "msg_compaction", type: "compaction", status: "running", time: { created: 8 } },
    ] as unknown as Parameters<typeof history>[0]
    const messages = history(entries, session)
    assert.deepEqual(
        messages.map((message) => [message.info.id, (message.parts[0] as { text?: string }).text]),
        [
            ["msg_skills", "skill body\n\nhello"],
            ["msg_synthetic", "synthetic text"],
            ["msg_skill", "skill text"],
            ["msg_location", "The working directory has been changed to /work/new."],
            [
                "msg_shell",
                "The following shell command was executed by the user:\n\nCommand:\necho hi\n\nOutput:\nhi",
            ],
            [
                "msg_shell_empty",
                "The following shell command was executed by the user:\n\nCommand:\ntrue\n\nOutput:\n",
            ],
        ],
    )
})

test("V2 projection pairs results, exposes running tools, and keeps durable metadata", () => {
    const native = [
        {
            id: "msg_media_user",
            role: "user",
            content: [
                { type: "media", mediaType: "image/png", data: "data:image/png;base64,AA==" },
                { type: "text", text: "Inspect" },
            ],
        },
        {
            id: "msg_orphan",
            role: "tool",
            content: [
                {
                    type: "tool-result",
                    id: "ghost",
                    name: "read",
                    result: { type: "text", value: "orphan" },
                },
            ],
        },
        {
            id: "msg_assistant_tools",
            role: "assistant",
            content: [
                { type: "tool-call", id: "call_done", name: "read", input: { path: "a" } },
                { type: "tool-call", id: "call_running", name: "read", input: { path: "c" } },
                { type: "tool-call", id: "call_error", name: "read", input: { path: "e" } },
            ],
        },
        {
            id: "msg_untracked_tools",
            role: "assistant",
            content: [
                { type: "tool-call", id: "call_untracked", name: "read", input: { path: "u" } },
            ],
        },
        {
            id: "msg_results",
            role: "tool",
            content: [
                {
                    type: "tool-result",
                    id: "call_done",
                    name: "read",
                    result: { type: "text", value: "done" },
                },
                {
                    type: "tool-result",
                    id: "call_error",
                    name: "read",
                    result: { type: "error", value: "boom" },
                },
                {
                    type: "tool-result",
                    id: "call_untracked",
                    name: "read",
                    result: { type: "text", value: "untracked" },
                },
            ],
        },
        { id: "msg_latest", role: "user", content: [{ type: "text", text: "Continue" }] },
    ] as Message[]
    const historyEntries = [
        { id: "msg_media_user", type: "user", time: { created: 1 }, text: "Inspect" },
        {
            id: "msg_assistant_tools",
            type: "assistant",
            time: { created: 2 },
            agent: "build",
            model: { id: "test", providerID: "test" },
            content: [
                {
                    type: "tool",
                    id: "call_done",
                    name: "read",
                    state: {
                        status: "completed",
                        input: { path: "a" },
                        content: [{ type: "text", text: "done" }],
                        metadata: { source: "durable" },
                    },
                },
            ],
        },
        { id: "msg_latest", type: "user", time: { created: 3 }, text: "Continue" },
    ] as unknown as Parameters<typeof project>[1]
    const view = project(native, historyEntries, session)
    const user = view.messages.find((message) => message.info.id === "msg_media_user")!
    assert.equal((user.parts[0] as { type?: string }).type, "file")
    assert.equal((user.parts[0] as { url?: string }).url, "data:image/png;base64,AA==")
    const assistant = view.messages.find((message) => message.info.id === "msg_assistant_tools")!
    const tools = assistant.parts.filter((part) => part.type === "tool") as Array<{
        tool: string
        state: {
            status: string
            error?: string
            output?: unknown
            metadata?: unknown
        }
    }>
    assert.deepEqual(
        tools.map((tool) => [
            tool.tool,
            tool.state.status,
            tool.state.error,
            tool.state.output,
            tool.state.metadata,
        ]),
        [
            ["read", "completed", undefined, "done", { source: "durable" }],
            ["read", "running", undefined, undefined, {}],
            ["read", "error", "boom", undefined, {}],
        ],
    )
    assert.deepEqual(view.restore(), native)
})

test("V2 restore emits injected text parts that have no native link", () => {
    const native = [
        {
            id: "msg_media_user",
            role: "user",
            content: [
                { type: "media", mediaType: "image/png", data: "data:image/png;base64,AA==" },
            ],
        },
        { id: "msg_latest", role: "user", content: [{ type: "text", text: "Continue" }] },
    ] as Message[]
    const view = project(native, entries(native), session)
    const state = createSessionState("compact")
    assignMessageRefs(state, view.messages)
    injectMessageIds(state, config, view.messages, new Map())
    const injected = view.messages
        .find((message) => message.info.id === "msg_media_user")!
        .parts.find((part) => part.type === "text")
    assert.ok(injected, "a user message without text receives a synthetic ID part")
    const restored = view.restore()
    const user = restored.find((message) => message.id === "msg_media_user")!
    assert.equal(user.content.length, 2)
    assert.equal(user.content[0]?.type, "media")
    assert.deepEqual(user.content[1], { type: "text", text: (injected as { text: string }).text })
})
