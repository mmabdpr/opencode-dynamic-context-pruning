// Must stay first: redirects plugin storage to a throwaway directory before any
// module can resolve the real XDG data path.
import "./helpers/isolate-data-home"
import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import type { PluginConfig } from "../lib/config"
import {
    createChatMessageTransformHandler,
    createCommandExecuteHandler,
    createEventHandler,
    createHostCommandClient,
    createSystemPromptHandler,
    createTextCompleteHandler,
    requireManualTriggerPrompt,
} from "../lib/hooks"
import { Logger } from "../lib/logger"
import { createSessionState, type SessionState, type WithParts } from "../lib/state"

function buildConfig(overrides: any = {}): PluginConfig {
    return {
        enabled: true,
        autoUpdate: false,
        debug: false,
        pruneNotification: "off",
        pruneNotificationType: "chat",
        commands: {
            enabled: true,
            protectedTools: [],
            ...(overrides.commands ?? {}),
        },
        manualMode: {
            enabled: false,
            automaticStrategies: true,
            ...(overrides.manualMode ?? {}),
        },
        turnProtection: {
            enabled: false,
            turns: 4,
        },
        experimental: {
            allowSubAgents: false,
            customPrompts: false,
            ...(overrides.experimental ?? {}),
        },
        protectedFilePatterns: [],
        compress: {
            mode: "message",
            permission: "allow",
            showCompression: false,
            summaryBuffer: false,
            maxContextLimit: 150000,
            minContextLimit: 50000,
            nudgeFrequency: 5,
            iterationNudgeThreshold: 15,
            nudgeForce: "soft",
            protectedTools: ["task"],
            protectTags: false,
            protectUserMessages: false,
            outOfBand: "off",
            outOfBandChunkTokens: 1000,
            outOfBandMaxChunks: 10,
            ...(overrides.compress ?? {}),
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

function buildPromptStore() {
    return {
        reload() {},
        getRuntimePrompts() {
            return {
                system: "DCP-RUNTIME-PROMPT",
                manualExtension: "DCP-MANUAL-PROMPT",
                subagentExtension: "DCP-SUBAGENT-PROMPT",
            }
        },
    } as any
}

function buildMessage(id: string, role: "user" | "assistant", text: string): WithParts {
    return {
        info: {
            id,
            role,
            sessionID: "session-1",
            agent: "assistant",
            time: { created: 1 },
        } as WithParts["info"],
        parts: [
            {
                id: `${id}-part`,
                messageID: id,
                sessionID: "session-1",
                type: "text",
                text,
            },
        ],
    }
}

function createClient(overrides: any = {}) {
    const calls = { messages: [] as any[], gets: [] as any[], prompts: [] as any[] }
    const client: any = {
        session: {
            messages: async (input: any) => {
                calls.messages.push(input)
                return overrides.messagesResponse ?? { data: [] }
            },
            get: async (input: any) => {
                calls.gets.push(input)
                return { data: { parentID: null } }
            },
            prompt: async (input: any) => {
                calls.prompts.push(input)
                return {}
            },
            ...(overrides.session ?? {}),
        },
    }
    return { client, calls }
}

function sessionState(sessionId = "session-1"): SessionState {
    const state = createSessionState()
    state.sessionId = sessionId
    return state
}

test("system prompt handler caches the model limit and pushes into an empty system array", async () => {
    const state = sessionState()
    state.isSubAgent = true
    state.manualMode = "active"
    const handler = createSystemPromptHandler(
        state,
        new Logger(false),
        buildConfig({ experimental: { allowSubAgents: true } }),
        buildPromptStore(),
    )
    const output = { system: [] as string[] }

    await handler(
        {
            sessionID: "session-1",
            model: { limit: { context: 123456 } },
        } as any,
        output,
    )

    assert.equal(state.modelContextLimit, 123456)
    assert.equal(output.system.length, 1)
    assert.match(output.system[0]!, /DCP-RUNTIME-PROMPT/)
    assert.match(output.system[0]!, /DCP-MANUAL-PROMPT/)
    assert.match(output.system[0]!, /DCP-SUBAGENT-PROMPT/)
})

test("system prompt handler skips a subagent when subagents are not allowed", async () => {
    const state = sessionState()
    state.isSubAgent = true
    const handler = createSystemPromptHandler(
        state,
        new Logger(false),
        buildConfig(),
        buildPromptStore(),
    )
    const output = { system: ["base system"] }

    await handler({ sessionID: "session-1" } as any, output)

    assert.deepEqual(output.system, ["base system"])
})

test("system prompt handler tolerates empty and non-string primary prompts", async () => {
    const state = sessionState()
    const handler = createSystemPromptHandler(
        state,
        new Logger(false),
        buildConfig(),
        buildPromptStore(),
    )

    const empty = { system: [""] }
    await handler({ sessionID: "session-1" } as any, empty)
    assert.match(empty.system[0]!, /DCP-RUNTIME-PROMPT/)

    const nonString = { system: [7 as any] }
    await handler({ sessionID: "session-1" } as any, nonString)
    assert.match(String(nonString.system[0]), /DCP-RUNTIME-PROMPT/)
})

test("system prompt handler honours a matching session permission override", async () => {
    const state = sessionState()
    state.compressPermission = "deny"
    const handler = createSystemPromptHandler(
        state,
        new Logger(false),
        buildConfig(),
        buildPromptStore(),
    )
    const output = { system: ["base system"] }

    await handler({ sessionID: "session-1", model: { limit: { context: 0 } } } as any, output)

    assert.deepEqual(output.system, ["base system"])
})

test("chat transform runs the full pipeline and saves context for an active session", async () => {
    const state = sessionState()
    const logger = new Logger(false)
    const handler = createChatMessageTransformHandler(
        createClient().client,
        state,
        logger,
        buildConfig(),
        buildPromptStore(),
        { global: undefined, agents: {} },
    )
    const output = {
        messages: [buildMessage("assistant-1", "assistant", "alpha <dcp>beta</dcp> omega")],
    }

    await handler({}, output)

    assert.equal(output.messages.length, 1)
    assert.match((output.messages[0]!.parts[0] as any).text, /^alpha  omega/)
})

test("chat transform returns early for subagents when subagents are not allowed", async () => {
    const state = sessionState()
    state.isSubAgent = true
    const handler = createChatMessageTransformHandler(
        createClient().client,
        state,
        new Logger(false),
        buildConfig(),
        buildPromptStore(),
        { global: undefined, agents: {} },
    )
    const output = { messages: [] as WithParts[] }

    await handler({}, output)

    assert.deepEqual(output.messages, [])
})

test("chat transform handles a non-array messages payload without crashing", async () => {
    const state = sessionState()
    state.systemPromptTokens = 1
    const { client, calls } = createClient()
    const handler = createChatMessageTransformHandler(
        client,
        state,
        new Logger(false),
        buildConfig(),
        buildPromptStore(),
        { global: undefined, agents: {} },
    )
    const messagesLike: any = {
        length: 0,
        findIndex: () => -1,
        findLast: () => undefined,
        filter: () => [],
        slice: () => [],
        some: () => false,
        map: () => [],
        forEach: () => {},
        [Symbol.iterator]: function* () {},
    }
    const output: any = { messages: messagesLike }

    await handler({}, output)

    assert.equal(output.messages, messagesLike)
    assert.equal(calls.prompts.length, 0)
    assert.equal(state.manualMode, false)
})

test("command execute returns without work when commands are disabled", async () => {
    const { client, calls } = createClient()
    const handler = createCommandExecuteHandler(
        client,
        sessionState(),
        new Logger(false),
        buildConfig({ commands: { enabled: false } }),
        "/tmp",
        { global: undefined, agents: {} },
    )
    const output = { parts: [] as any[] }

    await handler({ command: "dcp", sessionID: "session-1", arguments: "context" }, output)

    assert.equal(calls.messages.length, 0)
    assert.deepEqual(output.parts, [])
})

test("command execute ignores non-DCP commands", async () => {
    const { client, calls } = createClient()
    const handler = createCommandExecuteHandler(
        client,
        sessionState(),
        new Logger(false),
        buildConfig(),
        "/tmp",
        { global: undefined, agents: {} },
    )
    const output = { parts: [] as any[] }

    await handler({ command: "other", sessionID: "session-1", arguments: "" }, output)

    assert.equal(calls.messages.length, 0)
    assert.deepEqual(output.parts, [])
})

test("command execute routes output through host.sendMessage when provided", async () => {
    const { client } = createClient()
    const sent: any[] = []
    const handler = createCommandExecuteHandler(
        client,
        sessionState(),
        new Logger(false),
        buildConfig(),
        "/tmp",
        { global: undefined, agents: {} },
        {
            sendMessage: async (input) => {
                sent.push(input)
            },
        },
    )
    const output = { parts: [] as any[] }

    await handler({ command: "dcp", sessionID: "session-1", arguments: "context" }, output)

    assert.equal(sent.length, 1)
    assert.equal(sent[0].sessionID, "session-1")
    assert.equal(sent[0].description, "DCP command output")
    assert.ok(sent[0].text.length > 0)
})

test("host command client joins text parts and forwards the prompt session id", async () => {
    const sent: any[] = []
    const displayClient = createHostCommandClient({ session: { marker: true } }, async (input) => {
        sent.push(input)
    })
    assert.equal(displayClient.session.marker, true)

    await displayClient.session.prompt({
        path: { id: "session-9" },
        body: { parts: [{ text: "first" }, { text: "second" }] },
    })

    assert.deepEqual(sent, [
        {
            sessionID: "session-9",
            text: "first\nsecond",
            description: "DCP command output",
        },
    ])
})

test("host command client skips an empty prompt instead of sending a blank message", async () => {
    const sent: any[] = []
    const displayClient = createHostCommandClient({ session: {} }, async (input) => {
        sent.push(input)
    })

    await displayClient.session.prompt({
        path: { id: "session-1" },
        body: { parts: [{ text: "" }] },
    })

    assert.deepEqual(sent, [])
})

test("command execute accepts a raw message array response", async () => {
    const { client, calls } = createClient({ messagesResponse: [] })
    const handler = createCommandExecuteHandler(
        client,
        sessionState(),
        new Logger(false),
        buildConfig(),
        "/tmp",
        { global: undefined, agents: {} },
    )

    await handler({ command: "dcp", sessionID: "session-1", arguments: "context" }, { parts: [] })

    assert.equal(calls.messages.length, 1)
    assert.equal(calls.prompts.length, 1)
})

test("command execute dispatches every subcommand", async () => {
    const cases: Array<[string, string]> = [
        ["context", "context"],
        ["stats", "stats"],
        ["sweep", "sweep"],
        ["manual", "manual off"],
        ["decompress", "decompress"],
        ["recompress", "recompress"],
        ["help", "help"],
        ["", ""],
        ["unknown", "unknown"],
    ]

    const responses = new Map<string, string>()

    for (const [command, args] of cases) {
        const { client, calls } = createClient()
        const handler = createCommandExecuteHandler(
            client,
            sessionState(),
            new Logger(false),
            buildConfig(),
            "/tmp",
            { global: undefined, agents: {} },
        )

        await handler({ command: "dcp", sessionID: "session-1", arguments: args }, { parts: [] })

        assert.equal(calls.prompts.length, 1, `expected one prompt for ${command}`)
        responses.set(command, calls.prompts[0]?.body?.parts?.[0]?.text ?? "")
    }

    // Help, an empty argument, and an unknown subcommand all render the same
    // help text; every real subcommand must answer with its own text.
    const help = responses.get("help") ?? ""
    assert.ok(help.length > 0)
    assert.equal(responses.get(""), help)
    assert.equal(responses.get("unknown"), help)

    const own = cases
        .map(([command]) => command)
        .filter((command) => command !== "help" && command !== "" && command !== "unknown")
    const ownTexts = own.map((command) => responses.get(command) ?? "")
    for (const text of ownTexts) {
        assert.ok(text.length > 0, "every subcommand must answer")
        assert.notEqual(text, help)
    }
    assert.equal(new Set(ownTexts).size, ownTexts.length)

    // The manual subcommand persists the toggled mode, so this also proves the
    // file landed in the isolated temporary data home rather than the user's.
    const stored = join(process.env.XDG_DATA_HOME!, "opencode", "storage", "plugin", "dcp")
    assert.equal(existsSync(join(stored, "session-1.json")), true)
    assert.equal(stored.includes("dcp-test-home-"), true)
})

test("command execute returns when the effective permission is deny", async () => {
    const { client, calls } = createClient()
    const handler = createCommandExecuteHandler(
        client,
        sessionState(),
        new Logger(false),
        buildConfig({ compress: { permission: "deny" } }),
        "/tmp",
        { global: undefined, agents: {} },
    )
    const output = { parts: [] as any[] }

    await handler({ command: "dcp", sessionID: "session-1", arguments: "context" }, output)

    assert.equal(calls.prompts.length, 0)
    assert.deepEqual(output.parts, [])
})

test("manual trigger prompt resolver returns the command prompt", () => {
    assert.equal(requireManualTriggerPrompt("compress now"), "compress now")
})

test("manual trigger prompt resolver rejects a missing prompt", () => {
    assert.throws(() => requireManualTriggerPrompt(null), /__DCP_MANUAL_TRIGGER_BLOCKED__/)
})

test("command execute prepares a manual compress trigger for dcp-compress", async () => {
    const state = sessionState()
    const { client } = createClient()
    const handler = createCommandExecuteHandler(
        client,
        state,
        new Logger(false),
        buildConfig(),
        "/tmp",
        { global: undefined, agents: {} },
    )

    const empty = { parts: [] as any[] }
    await handler({ command: "dcp-compress", sessionID: "session-1", arguments: "" }, empty)
    assert.equal(empty.parts[0]?.text, "/dcp-compress")
    assert.equal(state.manualMode, "compress-pending")
    assert.equal(state.pendingManualTrigger?.prompt.includes("compress triggered manually"), true)

    state.manualMode = false
    state.pendingManualTrigger = null
    const focused = { parts: [] as any[] }
    await handler(
        { command: "dcp-compress", sessionID: "session-1", arguments: "keep the API" },
        focused,
    )
    assert.equal(focused.parts[0]?.text, "/dcp-compress keep the API")
    assert.equal(state.pendingManualTrigger?.prompt.includes("keep the API"), true)
})

test("command execute prepares a manual compress trigger for dcp compress", async () => {
    const state = sessionState()
    const { client } = createClient()
    const handler = createCommandExecuteHandler(
        client,
        state,
        new Logger(false),
        buildConfig(),
        "/tmp",
        { global: undefined, agents: {} },
    )

    const focused = { parts: [] as any[] }
    await handler(
        { command: "dcp", sessionID: "session-1", arguments: "COMPRESS keep the API" },
        focused,
    )
    assert.equal(focused.parts[0]?.text, "/dcp COMPRESS keep the API")
    assert.equal(state.manualMode, "compress-pending")
})

test("command execute falls back to the subcommand when raw arguments are empty", async () => {
    const state = sessionState()
    const { client } = createClient()
    const handler = createCommandExecuteHandler(
        client,
        state,
        new Logger(false),
        buildConfig(),
        "/tmp",
        { global: undefined, agents: {} },
    )
    let first = true
    const argumentsShim = {
        trim: () => {
            const value = first ? "compress" : ""
            first = false
            return value
        },
    }
    const output = { parts: [] as any[] }

    await handler(
        { command: "dcp", sessionID: "session-1", arguments: argumentsShim as any },
        output,
    )

    assert.equal(output.parts[0]?.text, "/dcp compress")
    assert.equal(state.manualMode, "compress-pending")
})

test("command execute notifies instead of running out-of-band compression over the limit", async () => {
    const state = sessionState()
    const { client } = createClient({
        messagesResponse: {
            data: [buildMessage("user-1", "user", "a fairly long user message to spend tokens")],
        },
    })
    const notifications: any[] = []
    const handler = createCommandExecuteHandler(
        client,
        state,
        new Logger(false),
        buildConfig({ compress: { outOfBand: "ask", permission: "allow" } }),
        "/tmp",
        { global: undefined, agents: {} },
        {
            modelLimit: 1,
            notifyOverLimit: async (input) => {
                notifications.push(input)
            },
        },
    )
    const output = { parts: [] as any[] }

    await handler({ command: "dcp", sessionID: "session-1", arguments: "compress" }, output)

    assert.equal(notifications.length, 1)
    assert.equal(output.parts.length, 1)
    assert.match(output.parts[0].text, /compression was not started/)
})

test("command execute runs out-of-band compression when requested", async () => {
    const state = sessionState()
    const { client } = createClient()
    const runs: any[] = []
    const handler = createCommandExecuteHandler(
        client,
        state,
        new Logger(false),
        buildConfig({
            compress: { outOfBand: "off", permission: "allow", mode: "range" },
        }),
        "/tmp",
        { global: undefined, agents: {} },
        {
            modelLimit: 0,
            runOutOfBand: async (input) => {
                runs.push(input)
                return undefined
            },
        },
    )
    const output = { parts: [] as any[] }

    await handler(
        { command: "dcp", sessionID: "session-1", arguments: "compress --oob focus here" },
        output,
    )

    assert.equal(runs.length, 1)
    assert.equal(runs[0].instruction, "focus here")
    assert.match(output.parts[0].text, /compression request ignored/)
})

test("command execute reports a running out-of-band request when always is configured", async () => {
    const state = sessionState()
    const { client } = createClient()
    const handler = createCommandExecuteHandler(
        client,
        state,
        new Logger(false),
        buildConfig({
            compress: { outOfBand: "always", permission: "allow", mode: "range" },
        }),
        "/tmp",
        { global: undefined, agents: {} },
        {
            runOutOfBand: async () => ({
                chunks: 0,
                rounds: 0,
                before: 0,
                after: 0,
                stopped: "completed",
                blocks: 0,
            }),
        },
    )
    const output = { parts: [] as any[] }

    await handler({ command: "dcp", sessionID: "session-1", arguments: "compress" }, output)

    assert.match(output.parts[0].text, /out-of-band compression is running/)
})

test("command execute rejects out-of-band compression without allow permission", async () => {
    const { client } = createClient()
    const handler = createCommandExecuteHandler(
        client,
        sessionState(),
        new Logger(false),
        buildConfig({ compress: { outOfBand: "always", permission: "ask", mode: "range" } }),
        "/tmp",
        { global: undefined, agents: {} },
        { runOutOfBand: async () => undefined },
    )

    await assert.rejects(
        handler({ command: "dcp", sessionID: "session-1", arguments: "compress" }, { parts: [] }),
        /requires compress permission "allow"/,
    )
})

test("command execute rejects out-of-band compression outside range mode", async () => {
    const { client } = createClient()
    const handler = createCommandExecuteHandler(
        client,
        sessionState(),
        new Logger(false),
        buildConfig({ compress: { outOfBand: "always", permission: "allow", mode: "message" } }),
        "/tmp",
        { global: undefined, agents: {} },
        { runOutOfBand: async () => undefined },
    )

    await assert.rejects(
        handler({ command: "dcp", sessionID: "session-1", arguments: "compress" }, { parts: [] }),
        /requires compress\.mode = "range"/,
    )
})

test("command execute rejects out-of-band compression without a runner", async () => {
    const { client } = createClient()
    const handler = createCommandExecuteHandler(
        client,
        sessionState(),
        new Logger(false),
        buildConfig({ compress: { outOfBand: "always", permission: "allow", mode: "range" } }),
        "/tmp",
        { global: undefined, agents: {} },
    )

    await assert.rejects(
        handler({ command: "dcp", sessionID: "session-1", arguments: "compress" }, { parts: [] }),
        /Out-of-band compression is not available/,
    )
})

test("text complete strips hallucinated metadata tags", async () => {
    const output = { text: "alpha <dcp>beta</dcp> omega" }
    await createTextCompleteHandler()(
        { sessionID: "session-1", messageID: "message-1", partID: "part-1" },
        output,
    )
    assert.equal(output.text, "alpha  omega")
})

test("test storage is isolated to a temporary data directory", () => {
    const dataHome = process.env.XDG_DATA_HOME ?? ""
    assert.equal(dataHome.includes("dcp-test-home-"), true)
    assert.equal(dataHome.includes(join(homedir(), ".local", "share")), false)
})

test("event handler ignores unrelated events and parts", async () => {
    const state = sessionState()
    const handler = createEventHandler(state, new Logger(false))

    await handler({ event: { type: "session.updated", properties: { time: 1 } } })
    await handler({
        event: {
            type: "message.part.updated",
            properties: { part: { type: "text", text: "hi" } },
        },
    })
    await handler({
        event: {
            type: "message.part.updated",
            properties: { part: { type: "tool", tool: "read", callID: "c", messageID: "m" } },
        },
    })

    assert.equal(state.compressionTiming.startsByCallId.size, 0)
    assert.equal(state.compressionTiming.pendingByCallId.size, 0)
})

test("event handler ignores malformed compression parts", async () => {
    const state = sessionState()
    const handler = createEventHandler(state, new Logger(false))

    await handler({
        event: {
            type: "message.part.updated",
            properties: {
                part: {
                    type: "tool",
                    tool: "compress",
                    state: { status: "pending" },
                },
            },
        },
    })

    await handler({
        event: {
            type: "message.part.updated",
            properties: {
                part: {
                    type: "tool",
                    tool: "compress",
                    state: { status: "completed" },
                },
            },
        },
    })

    assert.equal(state.compressionTiming.startsByCallId.size, 0)
})

test("event handler records one start per pending compression call", async () => {
    const state = sessionState()
    const handler = createEventHandler(state, new Logger(false))
    const event = {
        type: "message.part.updated",
        properties: {
            time: 100,
            part: {
                type: "tool",
                tool: "compress",
                callID: "call-1",
                messageID: "message-1",
                state: { status: "pending" },
            },
        },
    }

    await handler({ event })
    await handler({ event })

    assert.equal(state.compressionTiming.startsByCallId.get("message-1:call-1"), 100)
})

test("event handler ignores a completed compression without a resolvable duration", async () => {
    const state = sessionState()
    const handler = createEventHandler(state, new Logger(false))

    await handler({
        event: {
            type: "message.part.updated",
            properties: {
                part: {
                    type: "tool",
                    tool: "compress",
                    callID: "call-1",
                    messageID: "message-1",
                    state: { status: "completed" },
                },
            },
        },
    })

    assert.equal(state.compressionTiming.pendingByCallId.size, 0)
})

test("event handler queues a duration when no matching block exists yet", async () => {
    const state = sessionState()
    const handler = createEventHandler(state, new Logger(false))

    await handler({
        event: {
            type: "message.part.updated",
            properties: {
                time: 100,
                part: {
                    type: "tool",
                    tool: "compress",
                    callID: "call-1",
                    messageID: "message-1",
                    state: { status: "pending" },
                },
            },
        },
    })
    await handler({
        event: {
            type: "message.part.updated",
            properties: {
                time: 150,
                part: {
                    type: "tool",
                    tool: "compress",
                    callID: "call-1",
                    messageID: "message-1",
                    state: { status: "completed" },
                },
            },
        },
    })

    assert.equal(state.compressionTiming.pendingByCallId.get("message-1:call-1")?.durationMs, 50)
})

test("event handler clears a pending start for non-completed terminal states", async () => {
    const state = sessionState()
    const handler = createEventHandler(state, new Logger(false))

    await handler({
        event: {
            type: "message.part.updated",
            properties: {
                part: {
                    type: "tool",
                    tool: "compress",
                    callID: "call-1",
                    messageID: "message-1",
                    state: { status: "pending" },
                },
            },
        },
    })
    await handler({
        event: {
            type: "message.part.updated",
            properties: {
                part: {
                    type: "tool",
                    tool: "compress",
                    callID: "call-1",
                    messageID: "message-1",
                    state: { status: "error" },
                },
            },
        },
    })

    assert.equal(state.compressionTiming.startsByCallId.size, 0)
})

test("event handler ignores non-string ids on terminal states", async () => {
    const state = sessionState()
    state.compressionTiming.startsByCallId.set("message-1:call-1", 1)
    const handler = createEventHandler(state, new Logger(false))

    await handler({
        event: {
            type: "message.part.updated",
            properties: {
                part: {
                    type: "tool",
                    tool: "compress",
                    callID: 1,
                    messageID: "message-1",
                    state: { status: "error" },
                },
            },
        },
    })

    assert.equal(state.compressionTiming.startsByCallId.size, 1)
})
