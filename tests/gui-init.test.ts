import test from "node:test"
import assert from "node:assert/strict"
import { registerHooks } from "node:module"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import type { DcpSnapshot } from "../gui/rpc.ts"
import { AGENT_WARNING_TEXT } from "../gui/model.ts"

interface TestSession {
    id: string
    serverId: string
    directory: string
    agent?: string
}

interface TestNode {
    kind: string
    props: Record<string, unknown>
    content?: unknown
    children: TestNode[]
}

function createFakeUi(): { ui: unknown; nodes: TestNode[] } {
    const nodes: TestNode[] = []
    const make = (
        kind: string,
        props: Record<string, unknown> = {},
        content?: unknown,
        children: TestNode[] = [],
    ): TestNode => {
        const node: TestNode = { kind, props, content, children }
        nodes.push(node)
        return node
    }
    const ui = {
        col: (props: Record<string, unknown>, children: TestNode[] = []) =>
            make("col", props, undefined, children),
        row: (props: Record<string, unknown>, children: TestNode[] = []) =>
            make("row", props, undefined, children),
        box: (props: Record<string, unknown>, children: TestNode[] = []) =>
            make("box", props, undefined, children),
        text: (content: string | number, props: Record<string, unknown> = {}) =>
            make("text", props, content),
        badge: (props: Record<string, unknown>) => make("badge", props, props.text),
        button: (props: Record<string, unknown>) => make("button", props, props.text),
        switch: (props: Record<string, unknown>) => make("switch", props),
        field: (props: Record<string, unknown>) => make("field", props),
        progressBar: (props: Record<string, unknown>) => make("progressBar", props),
        collapsible: (props: Record<string, unknown>, children: TestNode[] = []) =>
            make("collapsible", props, undefined, children),
    }
    return { ui, nodes }
}

function flatten(root: TestNode): TestNode[] {
    const list: TestNode[] = []
    const walk = (node: TestNode): void => {
        for (const child of node.children) {
            list.push(child)
            walk(child)
        }
    }
    walk(root)
    return list
}

function texts(root: TestNode): string[] {
    return flatten(root)
        .filter((node) => node.kind === "text")
        .map((node) => String(node.content ?? ""))
}

function findKind(root: TestNode, kind: string): TestNode[] {
    return flatten(root).filter((node) => node.kind === kind)
}

function findKey(root: TestNode, key: string): TestNode | undefined {
    return flatten(root).find((node) => node.props.key === key)
}

function snapshotJson(overrides: Partial<DcpSnapshot> = {}): DcpSnapshot {
    return {
        manualMode: false,
        canCompress: true,
        context: {
            system: 100,
            user: 200,
            assistant: 300,
            tools: 400,
            summaries: 500,
            toolCount: 6,
            toolsInContextCount: 4,
            prunedTokens: 700,
            prunedToolCount: 2,
            prunedMessageCount: 1,
            total: 999,
            reportedTotal: 1200,
            liveTotal: 1500,
            systemKnown: true,
            reportedFresh: true,
        },
        stats: {
            sessionTokens: 700,
            sessionSummaryTokens: 500,
            sessionDurationMs: 2500,
            sessionTools: 2,
            sessionMessages: 1,
            allTime: {
                totalTokens: 9000,
                totalTools: 18,
                totalMessages: 7,
                sessionCount: 3,
            },
        },
        ...overrides,
    }
}

function createSignal<T extends unknown[]>(): {
    signal: {
        Connect: (callback: (...args: T) => void) => unknown
        Fire: (...args: T) => void
        Version: () => number
    }
    callbacks: Array<(...args: T) => void>
    fires: () => number
} {
    const callbacks: Array<(...args: T) => void> = []
    let version = 0
    let fireCount = 0
    return {
        signal: {
            Connect: (callback) => {
                callbacks.push(callback)
                return {}
            },
            Fire: (...args) => {
                fireCount++
                version++
                for (const callback of callbacks) {
                    callback(...args)
                }
            },
            Version: () => version,
        },
        callbacks,
        fires: () => fireCount,
    }
}

interface QueuedResponse {
    ok: boolean
    status: number
    json?: unknown
    text?: string
    error?: string
}

async function flush(): Promise<void> {
    for (let index = 0; index < 25; index++) {
        await Promise.resolve()
    }
}

const fakeUi = createFakeUi()
const globals = globalThis as unknown as {
    __dcpGuiTestPlugin?: unknown
    __dcpGuiTestUi?: unknown
}
globals.__dcpGuiTestUi = fakeUi.ui

let capturedSetup: ((ctx: unknown) => void) | null = null
globals.__dcpGuiTestPlugin = {
    defineWindow(setup: (ctx: unknown) => void) {
        capturedSetup = setup
        return { kind: "half", setup }
    },
}

registerHooks({
    resolve(specifier, context, nextResolve) {
        if (specifier === "@opencode/plugin") {
            return { url: "virtual:dcp-plugin", shortCircuit: true }
        }
        if (specifier === "@opencode/ui") {
            return { url: "virtual:dcp-ui", shortCircuit: true }
        }
        return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
        if (url === "virtual:dcp-plugin") {
            return {
                format: "module",
                source: "export default globalThis.__dcpGuiTestPlugin",
                shortCircuit: true,
            }
        }
        if (url === "virtual:dcp-ui") {
            return {
                format: "module",
                source: "export default globalThis.__dcpGuiTestUi",
                shortCircuit: true,
            }
        }
        return nextLoad(url, context)
    },
})

const initModule = await import(pathToFileURL(resolve("gui/init.ts")).href)
const pluginHalf = initModule.default as { kind: string; setup: (ctx: unknown) => void }

interface CapturedPanel {
    id: string
    title: string
    description?: string
    render: (
        view: {
            Memo: (
                key: string,
                version: string | number | boolean | null | undefined,
                build: () => TestNode | null | undefined,
            ) => TestNode | null
        },
        props: { sessionId: string; directory: string; width: number; height: number },
    ) => TestNode | null | undefined
    onFocus: (props: {
        sessionId: string
        directory: string
        width: number
        height: number
    }) => void
}

interface CapturedCommand {
    id: string
    title: string
    description?: string
    slash?: { name: string }
    requiresSession?: boolean
    run: (input?: unknown) => unknown
}

function createFixture(): {
    setup: () => void
    panel: () => CapturedPanel
    command: () => CapturedCommand
    sessions: {
        getResult: TestSession | null | undefined
        routedResult: TestSession | null
        getCalls: string[]
        routedCalls: number
        routeCallbacks: Array<(session: TestSession | undefined) => void>
        connectedCallbacks: Array<(connected: boolean) => void>
    }
    server: {
        live: boolean
        calls: Array<{
            rpcId: string
            method: string
            input: unknown
            options: unknown
        }>
        queue: (method: string, response: QueuedResponse) => void
        connected: ReturnType<typeof createSignal<[boolean]>>
    }
    layout: { openCalls: string[]; toggleCalls: string[] }
    system: { now: number; calls: number }
    updates: ReturnType<typeof createSignal<[]>>
    editors: {
        instruction: {
            Text: () => string
            Changed: { Connect: (callback: (text: string) => void) => unknown }
            SetText: (text: string) => void
        }
        timeout: {
            Text: () => string
            Changed: { Connect: (callback: (text: string) => void) => unknown }
            SetText: (text: string) => void
        }
    }
    serviceCalls: string[]
    render: (
        sessionId?: string,
        directory?: string,
        width?: number,
    ) => {
        version: string | number | boolean | null | undefined
        key: string
        node: TestNode
        texts: string[]
    }
} {
    const panelSpecs: CapturedPanel[] = []
    const commandSpecs: CapturedCommand[] = []
    const serviceCalls: string[] = []
    const updates = createSignal<[]>()
    const connected = createSignal<[boolean]>()
    const routeCallbacks: Array<(session: TestSession | undefined) => void> = []
    const queues = new Map<string, QueuedResponse[]>()
    const serverCalls: Array<{
        rpcId: string
        method: string
        input: unknown
        options: unknown
    }> = []
    const state = {
        live: true,
        getResult: null as TestSession | null | undefined,
        routedResult: null as TestSession | null,
        getCalls: [] as string[],
        routedCalls: 0,
        routeCallbacks,
        connectedCallbacks: connected.callbacks,
        server: {
            live: true,
            calls: serverCalls,
            queue: (method: string, response: QueuedResponse) => {
                const list = queues.get(method) ?? []
                list.push(response)
                queues.set(method, list)
            },
            connected,
        },
        layout: { openCalls: [] as string[], toggleCalls: [] as string[] },
        system: { now: 123456, calls: 0 },
        updates,
        serviceCalls,
        sessions: {
            getResult: null as TestSession | null | undefined,
            routedResult: null as TestSession | null,
            getCalls: [] as string[],
            routedCalls: 0,
            routeCallbacks,
            connectedCallbacks: connected.callbacks,
        },
    }
    const rpcAsync = async (
        rpcId: string,
        method: string,
        input?: unknown,
        options?: unknown,
    ): Promise<QueuedResponse> => {
        serverCalls.push({ rpcId, method, input, options })
        const response = queues.get(method)?.shift()
        if (!response) {
            throw new Error(`unexpected rpc ${method}`)
        }
        return response
    }
    const services = {
        Sessions: {
            Get: (sessionId: string) => {
                state.sessions.getCalls.push(sessionId)
                return state.sessions.getResult
            },
            Routed: () => {
                state.sessions.routedCalls++
                return state.sessions.routedResult
            },
            RoutedChanged: {
                Connect: (callback: (session: TestSession | undefined) => void) => {
                    routeCallbacks.push(callback)
                    return {}
                },
            },
        },
        Server: {
            IsLive: () => state.live,
            Connected: connected.signal,
            RpcAsync: async <T, _TInput>(
                rpcId: string,
                method: string,
                input?: unknown,
                options?: unknown,
            ): Promise<T> => (await rpcAsync(rpcId, method, input, options)) as unknown as T,
        },
        Layout: {
            OpenPanel: (panelId: string) => {
                state.layout.openCalls.push(panelId)
            },
            TogglePanel: (panelId: string) => {
                state.layout.toggleCalls.push(panelId)
            },
        },
        System: {
            Now: () => {
                state.system.calls++
                return state.system.now
            },
        },
    }
    const editorFor = (initial: string) => {
        const changed = createSignal<[string]>()
        let text = initial
        return {
            Text: () => text,
            Changed: changed.signal,
            SetText: (next: string) => {
                text = next
                changed.signal.Fire(next)
            },
        }
    }
    const editors = {
        instruction: editorFor(""),
        timeout: editorFor("240"),
    }
    const ctx = {
        GetService: (name: string) => {
            serviceCalls.push(name)
            return (services as Record<string, unknown>)[name]
        },
        CreateSignal: () => updates.signal,
        CreateEditor: (initial = "") => (initial === "240" ? editors.timeout : editors.instruction),
        AddPanel: (spec: CapturedPanel) => {
            panelSpecs.push(spec)
            return {}
        },
        AddCommand: (spec: CapturedCommand) => {
            commandSpecs.push(spec)
            return {}
        },
    }
    const setup = (): void => {
        assert.ok(capturedSetup)
        capturedSetup!(ctx)
    }
    const render = (sessionId = "ses_abc", directory = "/work/project", width = 320) => {
        const panel = panelSpecs[0]
        assert.ok(panel)
        let capturedKey = ""
        let capturedVersion: string | number | boolean | null | undefined
        let capturedNode: TestNode | null = null
        const view = {
            Memo: (
                key: string,
                version: string | number | boolean | null | undefined,
                build: () => TestNode | null | undefined,
            ): TestNode | null => {
                capturedKey = key
                capturedVersion = version
                const built = build()
                capturedNode = built ?? null
                return capturedNode
            },
        }
        const returned = panel.render(view, {
            sessionId,
            directory,
            width,
            height: 600,
        })
        assert.ok(returned)
        return {
            version: capturedVersion,
            key: capturedKey,
            node: returned as TestNode,
            texts: texts(returned as TestNode),
        }
    }
    return {
        setup,
        panel: () => {
            const panel = panelSpecs[0]
            assert.ok(panel)
            return panel
        },
        command: () => {
            const command = commandSpecs[0]
            assert.ok(command)
            return command
        },
        sessions: state.sessions,
        server: state.server,
        layout: state.layout,
        system: state.system,
        updates,
        editors,
        serviceCalls,
        render,
    }
}

test("defineWindow registers panel and command descriptions with host services", () => {
    assert.equal(pluginHalf.kind, "half")
    const fixture = createFixture()
    fixture.setup()

    assert.deepEqual(fixture.serviceCalls, ["Sessions", "Server", "Layout", "System"])
    const panel = fixture.panel()
    assert.equal(panel.id, "main")
    assert.equal(panel.title, "DCP")
    assert.equal(panel.description, "Dynamic context pruning stats and controls")
    assert.equal(typeof panel.render, "function")
    assert.equal(typeof panel.onFocus, "function")

    const command = fixture.command()
    assert.equal(command.id, "open")
    assert.equal(command.title, "DCP: Open panel")
    assert.equal(command.description, "Open the DCP side panel")
    assert.deepEqual(command.slash, { name: "dcp-panel" })
    assert.equal(command.requiresSession, true)
    command.run()
    assert.deepEqual(fixture.layout.openCalls, ["main"])
    assert.deepEqual(fixture.layout.toggleCalls, [])
})

test("panel onFocus resolves the session from Get without borrowing the routed session", async () => {
    const fixture = createFixture()
    fixture.setup()
    const session: TestSession = {
        id: "ses_abc",
        serverId: "srv-a",
        directory: "/work/project",
        agent: "build",
    }
    fixture.sessions.getResult = session

    const idle = fixture.render()
    assert.equal(idle.key, "dcp-panel")
    assert.ok(texts(idle.node).includes("Select a session to see DCP stats."))

    fixture.server.queue("status", {
        ok: true,
        status: 200,
        json: { output: { enabled: true, version: "4.0.0", commit: "4f87ac8" } },
    })
    fixture.server.queue("snapshot", { ok: true, status: 200, json: { output: snapshotJson() } })
    fixture.panel().onFocus({
        sessionId: "ses_abc",
        directory: "/work/project",
        width: 320,
        height: 600,
    })
    await flush()
    assert.deepEqual(fixture.sessions.getCalls, ["ses_abc"])
    assert.ok(fixture.sessions.routedCalls > 0)
    assert.equal(fixture.server.calls.length, 2)
    assert.deepEqual(fixture.server.calls[0], {
        rpcId: "dcp",
        method: "status",
        input: {},
        options: { server: "srv-a", directory: "/work/project" },
    })
    assert.deepEqual(fixture.server.calls[1], {
        rpcId: "dcp",
        method: "snapshot",
        input: { sessionID: "ses_abc" },
        options: { server: "srv-a", directory: "/work/project" },
    })

    const ready = fixture.render()
    assert.ok(texts(ready.node).includes("~1,500 tokens · current estimate"))
    assert.ok(ready.version !== idle.version)
    assert.equal(ready.key, "dcp-panel")

    const routedElsewhere: TestSession = {
        id: "ses_routed",
        serverId: "srv-r",
        directory: "/work/r",
        agent: "build",
    }
    fixture.sessions.getResult = null
    fixture.sessions.routedResult = routedElsewhere
    fixture.server.queue("status", {
        ok: true,
        status: 200,
        json: { output: { enabled: true, version: "4.0.0", commit: "4f87ac8" } },
    })
    fixture.server.queue("snapshot", { ok: true, status: 200, json: { output: snapshotJson() } })
    fixture.panel().onFocus({
        sessionId: "ses_missing",
        directory: "/work/missing",
        width: 320,
        height: 600,
    })
    await flush()
    assert.ok(fixture.sessions.routedCalls > 0, "the panel checks the routed session")
    assert.equal(
        (fixture.server.calls[2]?.options as { server?: string } | undefined)?.server,
        "local",
        "a panel never borrows another session",
    )
    assert.ok(fixture.sessions.getCalls.includes("ses_missing"))
    assert.deepEqual(fixture.server.calls[2], {
        rpcId: "dcp",
        method: "status",
        input: {},
        options: { server: "local", directory: "/work/missing" },
    })
    assert.deepEqual(fixture.server.calls[3], {
        rpcId: "dcp",
        method: "snapshot",
        input: { sessionID: "ses_missing" },
        options: { server: "local", directory: "/work/missing" },
    })
    const synthetic = fixture.render("ses_missing", "/work/missing")
    assert.ok(texts(synthetic.node).includes("This session"))
    assert.ok(texts(synthetic.node).includes(AGENT_WARNING_TEXT))
})

test("panel onFocus keeps the agent of its own routed session", async () => {
    const fixture = createFixture()
    fixture.setup()
    const routed: TestSession = {
        id: "ses_own",
        serverId: "srv-own",
        directory: "/work/own",
        agent: "build",
    }
    fixture.sessions.getResult = null
    fixture.sessions.routedResult = routed
    fixture.server.queue("status", {
        ok: true,
        status: 200,
        json: { output: { enabled: true, version: "4.0.0", commit: "4f87ac8" } },
    })
    fixture.server.queue("snapshot", { ok: true, status: 200, json: { output: snapshotJson() } })
    fixture.panel().onFocus({
        sessionId: "ses_own",
        directory: "/work/own",
        width: 480,
        height: 700,
    })
    await flush()
    assert.deepEqual(fixture.sessions.getCalls, [])
    assert.equal(fixture.sessions.routedCalls, 1)
    assert.deepEqual(fixture.server.calls[0]?.options, {
        server: "srv-own",
        directory: "/work/own",
    })
    const view = fixture.render("ses_own", "/work/own")
    assert.equal(texts(view.node).includes(AGENT_WARNING_TEXT), false)
})

test("render recovers the agent when the host session arrives for the same target", async () => {
    const fixture = createFixture()
    fixture.setup()
    fixture.sessions.getResult = null
    fixture.sessions.routedResult = null
    fixture.server.queue("status", {
        ok: true,
        status: 200,
        json: { output: { enabled: true, version: "4.0.0", commit: "4f87ac8" } },
    })
    fixture.server.queue("snapshot", { ok: true, status: 200, json: { output: snapshotJson() } })
    fixture.panel().onFocus({
        sessionId: "ses_own",
        directory: "/work/own",
        width: 480,
        height: 700,
    })
    await flush()
    assert.ok(texts(fixture.render("ses_own", "/work/own").node).includes(AGENT_WARNING_TEXT))

    fixture.sessions.routedResult = {
        id: "ses_own",
        serverId: "srv-own",
        directory: "/work/own",
        agent: "build",
    }
    fixture.server.queue("status", {
        ok: true,
        status: 200,
        json: { output: { enabled: true, version: "4.0.0", commit: "4f87ac8" } },
    })
    fixture.server.queue("snapshot", { ok: true, status: 200, json: { output: snapshotJson() } })
    fixture.render("ses_own", "/work/own")
    await flush()
    assert.equal(
        texts(fixture.render("ses_own", "/work/own").node).includes(AGENT_WARNING_TEXT),
        false,
    )
    assert.equal(fixture.server.calls.length, 4)
})

test("render with a new session id uses its own routed session when Get is empty", async () => {
    const fixture = createFixture()
    fixture.setup()
    const routed: TestSession = {
        id: "ses_b",
        serverId: "srv-b",
        directory: "/work/b",
        agent: "build",
    }
    fixture.sessions.getResult = null
    fixture.sessions.routedResult = routed
    fixture.server.queue("status", {
        ok: true,
        status: 200,
        json: { output: { enabled: true, version: "4.0.0", commit: "4f87ac8" } },
    })
    fixture.server.queue("snapshot", { ok: true, status: 200, json: { output: snapshotJson() } })

    fixture.render("ses_a", "/work/a")
    fixture.render("ses_b", "/work/b")
    await flush()
    assert.deepEqual(fixture.server.calls[0]?.options, {
        server: "srv-b",
        directory: "/work/b",
    })
    assert.equal(texts(fixture.render("ses_b", "/work/b").node).includes(AGENT_WARNING_TEXT), false)
})

test("render with a new session id activates the host session without a focus event", async () => {
    const fixture = createFixture()
    fixture.setup()
    const session: TestSession = {
        id: "ses_b",
        serverId: "srv-b",
        directory: "/work/b",
        agent: "build",
    }
    fixture.sessions.getResult = session
    fixture.server.queue("status", {
        ok: true,
        status: 200,
        json: { output: { enabled: true, version: "4.0.0", commit: "4f87ac8" } },
    })
    fixture.server.queue("snapshot", { ok: true, status: 200, json: { output: snapshotJson() } })

    fixture.render("ses_a", "/work/a")
    assert.equal(fixture.server.calls.length, 0, "the first render waits for focus or routing")
    fixture.render("ses_b", "/work/b")
    await flush()
    assert.ok(fixture.sessions.getCalls.includes("ses_b"))
    assert.deepEqual(fixture.server.calls[0]?.options, {
        server: "srv-b",
        directory: "/work/b",
    })
    assert.equal(fixture.server.calls[1]?.method, "snapshot")
    assert.ok(texts(fixture.render("ses_b", "/work/b").node).includes("This session"))
    assert.ok(fixture.sessions.routedCalls > 0)
})

test("routed changes activate, handle missing agents and clear sessions", async () => {
    const fixture = createFixture()
    fixture.setup()
    const routed = fixture.sessions.routeCallbacks[0]
    assert.ok(routed)

    const sessionB: TestSession = {
        id: "ses_b",
        serverId: "srv-b",
        directory: "/work/b",
        agent: "build",
    }
    fixture.server.queue("status", {
        ok: true,
        status: 200,
        json: { output: { enabled: true, version: "4.0.0", commit: "4f87ac8" } },
    })
    fixture.server.queue("snapshot", { ok: true, status: 200, json: { output: snapshotJson() } })
    routed(sessionB)
    await flush()
    assert.deepEqual(fixture.server.calls[0]?.options, {
        server: "srv-b",
        directory: "/work/b",
    })
    assert.equal(fixture.server.calls[1]?.method, "snapshot")
    assert.ok(texts(fixture.render("ses_b", "/work/b").node).includes("This session"))

    const noAgent: TestSession = {
        id: "ses_no_agent",
        serverId: "srv-c",
        directory: "/work/c",
    }
    fixture.server.queue("status", {
        ok: true,
        status: 200,
        json: { output: { enabled: true, version: "4.0.0", commit: "4f87ac8" } },
    })
    fixture.server.queue("snapshot", {
        ok: true,
        status: 200,
        json: {
            output: snapshotJson({
                context: { ...snapshotJson().context, liveTotal: 1200 },
            }),
        },
    })
    routed(noAgent)
    await flush()
    assert.equal(fixture.server.calls.length, 4)
    assert.deepEqual(fixture.server.calls[2]?.options, {
        server: "srv-c",
        directory: "/work/c",
    })
    assert.deepEqual(fixture.server.calls[3]?.input, { sessionID: "ses_no_agent" })
    const agentlessView = fixture.render("ses_no_agent", "/work/c")
    const agentlessTexts = texts(agentlessView.node)
    assert.ok(agentlessTexts.includes("This session"))
    assert.ok(agentlessTexts.includes(AGENT_WARNING_TEXT))
    assert.equal(agentlessTexts.includes("Select an agent to see DCP stats"), false)
    assert.equal(findKind(agentlessView.node, "switch")[0]?.props.disabled, true)
    assert.equal(findKind(agentlessView.node, "button")[0]?.props.disabled, false)

    routed(undefined)
    await flush()
    assert.ok(
        texts(fixture.render("ses_none", "/work/none").node).includes(
            "Open a session to see DCP stats.",
        ),
    )
})

test("connected changes drive offline and reconnect refresh through the controller", async () => {
    const fixture = createFixture()
    fixture.setup()
    const session: TestSession = {
        id: "ses_conn",
        serverId: "srv-a",
        directory: "/work/a",
        agent: "build",
    }
    const connected = fixture.sessions.connectedCallbacks[0]
    assert.ok(connected)

    connected(false)
    await flush()
    assert.equal(fixture.server.calls.length, 0)

    fixture.sessions.getResult = session
    fixture.server.queue("status", {
        ok: true,
        status: 200,
        json: { output: { enabled: true, version: "4.0.0", commit: "4f87ac8" } },
    })
    fixture.server.queue("snapshot", { ok: true, status: 200, json: { output: snapshotJson() } })
    fixture.panel().onFocus({
        sessionId: "ses_conn",
        directory: "/work/a",
        width: 320,
        height: 600,
    })
    await flush()
    assert.ok(texts(fixture.render("ses_conn", "/work/a").node).includes("This session"))

    connected(false)
    await flush()
    assert.ok(
        texts(fixture.render("ses_conn", "/work/a").node).includes("OpenCode server is offline."),
    )

    fixture.server.queue("status", {
        ok: true,
        status: 200,
        json: { output: { enabled: true, version: "4.0.0", commit: "4f87ac8" } },
    })
    fixture.server.queue("snapshot", {
        ok: true,
        status: 200,
        json: { output: snapshotJson({ manualMode: true }) },
    })
    connected(true)
    await flush()
    assert.ok(texts(fixture.render("ses_conn", "/work/a").node).includes("On"))
})

test("rendered actions refresh, toggle manual mode after verification and toggle all-time stats", async () => {
    const fixture = createFixture()
    fixture.setup()
    const session: TestSession = {
        id: "ses_act",
        serverId: "srv-a",
        directory: "/work/a",
        agent: "build",
    }
    fixture.sessions.getResult = session
    fixture.server.queue("status", {
        ok: true,
        status: 200,
        json: { output: { enabled: true, version: "4.0.0", commit: "4f87ac8" } },
    })
    fixture.server.queue("snapshot", { ok: true, status: 200, json: { output: snapshotJson() } })
    fixture.panel().onFocus({
        sessionId: "ses_act",
        directory: "/work/a",
        width: 320,
        height: 600,
    })
    await flush()

    const before = fixture.render("ses_act", "/work/a")
    const refreshButton = findKind(before.node, "button")[0]
    assert.ok(refreshButton)
    fixture.server.queue("status", {
        ok: true,
        status: 200,
        json: { output: { enabled: true, version: "4.0.0", commit: "4f87ac8" } },
    })
    fixture.server.queue("snapshot", { ok: true, status: 200, json: { output: snapshotJson() } })
    const firesBeforeRefresh = fixture.updates.fires()
    ;(refreshButton.props.onPress as () => void)()
    await flush()
    assert.ok(fixture.updates.fires() > firesBeforeRefresh)
    const afterRefresh = fixture.render("ses_act", "/work/a")
    assert.ok(afterRefresh.version !== before.version)

    const toggle = findKind(afterRefresh.node, "switch")[0]
    assert.ok(toggle)
    fixture.server.queue("manual", { ok: true, status: 200, json: { output: {} } })
    fixture.server.queue("snapshot", {
        ok: true,
        status: 200,
        json: { output: snapshotJson({ manualMode: true, canCompress: false }) },
    })
    ;(toggle.props.onChange as (event: { checked?: boolean }) => void)({ checked: true })
    await flush()
    assert.equal(fixture.system.calls > 0, true)

    const afterManual = fixture.render("ses_act", "/work/a")
    const manualSwitch = findKind(afterManual.node, "switch")[0]
    assert.equal(manualSwitch?.props.checked, true)
    assert.equal(manualSwitch?.props.disabled, false)
    assert.ok(texts(afterManual.node).includes("On"))

    const allTime = findKind(afterManual.node, "collapsible")[0]
    assert.ok(allTime)
    ;(allTime.props.onToggle as (event: { open?: boolean }) => void)({ open: true })
    const afterToggle = fixture.render("ses_act", "/work/a")
    assert.equal(findKind(afterToggle.node, "collapsible")[0]?.props.open, true)
    assert.ok(findKey(afterToggle.node, "all-time"))
})

test("editor inputs drive preview, confirm and a bounded out-of-band run", async () => {
    const fixture = createFixture()
    fixture.setup()
    const session: TestSession = {
        id: "ses_oob",
        serverId: "srv-a",
        directory: "/work/oob",
        agent: "build",
    }
    fixture.sessions.getResult = session
    fixture.server.queue("status", {
        ok: true,
        status: 200,
        json: { output: { enabled: true, version: "4.0.0", commit: "4f87ac8" } },
    })
    fixture.server.queue("snapshot", { ok: true, status: 200, json: { output: snapshotJson() } })
    fixture.panel().onFocus({
        sessionId: "ses_oob",
        directory: "/work/oob",
        width: 320,
        height: 600,
    })
    await flush()

    const firesBeforeTyping = fixture.updates.fires()
    fixture.editors.instruction.SetText("  keep notes  ")
    fixture.editors.timeout.SetText("120")
    assert.ok(fixture.updates.fires() > firesBeforeTyping)

    const fields = findKind(fixture.render("ses_oob", "/work/oob").node, "field")
    assert.equal(fields.length, 2)
    assert.strictEqual(fields[0]?.props.editor, fixture.editors.instruction)
    assert.strictEqual(fields[1]?.props.editor, fixture.editors.timeout)

    fixture.server.queue("compress", {
        ok: true,
        status: 200,
        json: {
            output: {
                sessionID: "ses_oob",
                dryRun: true,
                plan: {
                    sessionID: "ses_oob",
                    instruction: "keep notes",
                    timeoutMinutes: 2,
                    permission: "allow",
                    before: 12000,
                },
            },
        },
    })
    const beforePreview = fixture.render("ses_oob", "/work/oob")
    ;(findKey(beforePreview.node, "oob-preview")?.props.onPress as () => void)()
    await flush()

    const compressCalls = fixture.server.calls.filter((call) => call.method === "compress")
    assert.equal(compressCalls.length, 1)
    assert.deepEqual(compressCalls[0]?.input, {
        sessionID: "ses_oob",
        instruction: "keep notes",
        timeoutMinutes: 2,
        dryRun: true,
    })

    const previewed = fixture.render("ses_oob", "/work/oob")
    const previewTexts = texts(previewed.node)
    assert.ok(previewTexts.includes("Resolved instruction: keep notes"))
    assert.ok(previewTexts.includes("Timeout: 2m 0s"))
    assert.ok(previewTexts.includes("Projected context before: ~12,000"))
    ;(findKey(previewed.node, "oob-run")?.props.onPress as () => void)()
    const confirming = fixture.render("ses_oob", "/work/oob")
    assert.equal(findKey(confirming.node, "oob-confirm")?.props.text, "Confirm run")
    ;(findKey(confirming.node, "oob-confirm-back")?.props.onPress as () => void)()
    const backed = fixture.render("ses_oob", "/work/oob")
    assert.equal(findKey(backed.node, "oob-confirm") === undefined, true)
    ;(findKey(backed.node, "oob-run")?.props.onPress as () => void)()
    fixture.server.queue("compress", {
        ok: true,
        status: 200,
        json: {
            output: {
                sessionID: "ses_oob",
                dryRun: false,
                stopped: "completed",
                chunks: 2,
                rounds: 1,
                before: 12000,
                after: 8000,
            },
        },
    })
    fixture.server.queue("status", {
        ok: true,
        status: 200,
        json: { output: { enabled: true, version: "4.0.0", commit: "4f87ac8" } },
    })
    fixture.server.queue("snapshot", { ok: true, status: 200, json: { output: snapshotJson() } })
    ;(
        findKey(fixture.render("ses_oob", "/work/oob").node, "oob-confirm")?.props
            .onPress as () => void
    )()
    await flush()

    const runCalls = fixture.server.calls.filter((call) => call.method === "compress")
    assert.deepEqual(runCalls.at(-1)?.input, {
        sessionID: "ses_oob",
        instruction: "keep notes",
        timeoutMinutes: 2,
        dryRun: false,
    })
    assert.deepEqual(
        fixture.server.calls.slice(-2).map((call) => call.method),
        ["status", "snapshot"],
    )
    const done = texts(fixture.render("ses_oob", "/work/oob").node)
    assert.ok(done.includes("Last out-of-band result"))
    assert.ok(done.includes("Completed"))
    assert.ok(done.includes("−4,000 tokens"))
})

test("switching targets keeps the visible editors and controller inputs in sync", async () => {
    const fixture = createFixture()
    fixture.setup()
    const first: TestSession = {
        id: "ses_one",
        serverId: "srv-a",
        directory: "/work/one",
        agent: "build",
    }
    fixture.sessions.getResult = first
    fixture.server.queue("status", {
        ok: true,
        status: 200,
        json: { output: { enabled: true, version: "4.0.0", commit: "4f87ac8" } },
    })
    fixture.server.queue("snapshot", { ok: true, status: 200, json: { output: snapshotJson() } })
    fixture.panel().onFocus({
        sessionId: "ses_one",
        directory: "/work/one",
        width: 320,
        height: 600,
    })
    await flush()

    fixture.editors.instruction.SetText("  displayed instruction  ")
    fixture.editors.timeout.SetText("90")

    const second: TestSession = {
        id: "ses_two",
        serverId: "srv-b",
        directory: "/work/two",
        agent: "build",
    }
    fixture.sessions.getResult = second
    fixture.server.queue("status", {
        ok: true,
        status: 200,
        json: { output: { enabled: true, version: "4.0.0", commit: "4f87ac8" } },
    })
    fixture.server.queue("snapshot", { ok: true, status: 200, json: { output: snapshotJson() } })
    fixture.panel().onFocus({
        sessionId: "ses_two",
        directory: "/work/two",
        width: 320,
        height: 600,
    })
    await flush()

    fixture.server.queue("compress", {
        ok: true,
        status: 200,
        json: {
            output: {
                sessionID: "ses_two",
                dryRun: true,
                plan: {
                    sessionID: "ses_two",
                    instruction: "displayed instruction",
                    timeoutMinutes: 1.5,
                    permission: "allow",
                    before: 12000,
                },
            },
        },
    })
    const view = fixture.render("ses_two", "/work/two")
    ;(findKey(view.node, "oob-preview")?.props.onPress as () => void)()
    await flush()

    assert.deepEqual(
        fixture.server.calls.filter((call) => call.method === "compress").at(-1)?.input,
        {
            sessionID: "ses_two",
            instruction: "displayed instruction",
            timeoutMinutes: 1.5,
            dryRun: true,
        },
    )
})
