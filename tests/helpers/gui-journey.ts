import { registerHooks } from "node:module"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import type { PanelController } from "../../gui/controller.ts"
import { buildPanelViewModel } from "../../gui/model.ts"
import type { PanelViewModel } from "../../gui/model.ts"
import type { DcpSnapshot } from "../../gui/rpc.ts"

export interface JourneySession {
    id: string
    serverId: string
    directory: string
    agent?: string
}

export interface JourneyNode {
    kind: string
    props: Record<string, unknown>
    content?: unknown
    children: JourneyNode[]
}

export interface JourneyCapture {
    width: number
    step: string
    view: PanelViewModel
    tree: JourneyNode
    texts: string[]
    version: string | number | boolean | null | undefined
}

interface QueuedResponse {
    ok: boolean
    status: number
    json?: unknown
    text?: string
    error?: string
}

interface CapturedPanel {
    id: string
    title: string
    description?: string
    render: (
        view: {
            Memo: (
                key: string,
                version: string | number | boolean | null | undefined,
                build: () => JourneyNode | null | undefined,
            ) => JourneyNode | null
        },
        props: { sessionId: string; directory: string; width: number; height: number },
    ) => JourneyNode | null | undefined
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

export function createFakeUi(): { ui: unknown; nodes: JourneyNode[] } {
    const nodes: JourneyNode[] = []
    const make = (
        kind: string,
        props: Record<string, unknown> = {},
        content?: unknown,
        children: JourneyNode[] = [],
    ): JourneyNode => {
        const node: JourneyNode = { kind, props, content, children }
        nodes.push(node)
        return node
    }
    const ui = {
        col: (props: Record<string, unknown>, children: JourneyNode[] = []) =>
            make("col", props, undefined, children),
        row: (props: Record<string, unknown>, children: JourneyNode[] = []) =>
            make("row", props, undefined, children),
        box: (props: Record<string, unknown>, children: JourneyNode[] = []) =>
            make("box", props, undefined, children),
        text: (content: string | number, props: Record<string, unknown> = {}) =>
            make("text", props, content),
        badge: (props: Record<string, unknown>) => make("badge", props, props.text),
        button: (props: Record<string, unknown>) => make("button", props, props.text),
        switch: (props: Record<string, unknown>) => make("switch", props),
        field: (props: Record<string, unknown>) => make("field", props),
        progressBar: (props: Record<string, unknown>) => make("progressBar", props),
        collapsible: (props: Record<string, unknown>, children: JourneyNode[] = []) =>
            make("collapsible", props, undefined, children),
    }
    return { ui, nodes }
}

export function flatten(root: JourneyNode): JourneyNode[] {
    const list: JourneyNode[] = []
    const walk = (node: JourneyNode): void => {
        for (const child of node.children) {
            list.push(child)
            walk(child)
        }
    }
    walk(root)
    return list
}

export function treeTexts(root: JourneyNode): string[] {
    return flatten(root)
        .filter((node) => node.kind === "text")
        .map((node) => String(node.content ?? ""))
}

export function findKey(root: JourneyNode, key: string): JourneyNode | undefined {
    return flatten(root).find((node) => node.props.key === key)
}

export function findKind(root: JourneyNode, kind: string): JourneyNode[] {
    return flatten(root).filter((node) => node.kind === kind)
}

/** A JSON-safe tree: handlers and opaque host objects become stable labels. */
export function treeJson(root: JourneyNode): unknown {
    const props: Record<string, unknown> = {}
    for (const key of Object.keys(root.props).sort()) {
        const value = root.props[key]
        if (value === null || ["string", "number", "boolean"].includes(typeof value)) {
            props[key] = value
        } else if (typeof value === "function") {
            props[key] = "<handler>"
        } else if (typeof value === "object") {
            props[key] = "<object>"
        } else {
            props[key] = String(value)
        }
    }
    const result: Record<string, unknown> = { kind: root.kind, props }
    if (root.content !== undefined) {
        result.content = root.content
    }
    if (root.children.length > 0) {
        result.children = root.children.map((child) => treeJson(child))
    }
    return result
}

export function snapshotFixture(overrides: Partial<DcpSnapshot> = {}): DcpSnapshot {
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
} {
    const callbacks: Array<(...args: T) => void> = []
    let version = 0
    return {
        signal: {
            Connect: (callback) => {
                callbacks.push(callback)
                return {}
            },
            Fire: (...args) => {
                version++
                for (const callback of callbacks) {
                    callback(...args)
                }
            },
            Version: () => version,
        },
        callbacks,
    }
}

export async function flush(): Promise<void> {
    for (let index = 0; index < 25; index++) {
        await Promise.resolve()
    }
}

const fakeUi = createFakeUi()
const globals = globalThis as unknown as {
    __dcpGuiJourneyPlugin?: unknown
    __dcpGuiJourneyUi?: unknown
}
globals.__dcpGuiJourneyUi = fakeUi.ui

let capturedSetup: ((ctx: unknown) => void) | null = null
globals.__dcpGuiJourneyPlugin = {
    defineWindow(setup: (ctx: unknown) => void) {
        capturedSetup = setup
        return { kind: "half", setup }
    },
}

registerHooks({
    resolve(specifier, context, nextResolve) {
        if (specifier === "@opencode/plugin") {
            return { url: "virtual:dcp-journey-plugin", shortCircuit: true }
        }
        if (specifier === "@opencode/ui") {
            return { url: "virtual:dcp-journey-ui", shortCircuit: true }
        }
        return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
        if (url === "virtual:dcp-journey-plugin") {
            return {
                format: "module",
                source: "export default globalThis.__dcpGuiJourneyPlugin",
                shortCircuit: true,
            }
        }
        if (url === "virtual:dcp-journey-ui") {
            return {
                format: "module",
                source: "export default globalThis.__dcpGuiJourneyUi",
                shortCircuit: true,
            }
        }
        return nextLoad(url, context)
    },
})

interface InitModule {
    default: { kind: string; setup: (ctx: unknown) => void }
    setupWindow: (ctx: unknown) => { controller: PanelController }
}

const initModule = (await import(pathToFileURL(resolve("gui/init.ts")).href)) as InitModule

export const pluginHalf = initModule.default
export const setupWindow = initModule.setupWindow

export interface JourneyHarness {
    setup(): void
    controller(): PanelController
    panel(): CapturedPanel
    command(): CapturedCommand
    sessions: {
        getResult: JourneySession | null | undefined
        routedResult: JourneySession | null
        getCalls: string[]
        routedCalls: number
        routeCallbacks: Array<(session: JourneySession | undefined) => void>
        connectedCallbacks: Array<(connected: boolean) => void>
        route(session: JourneySession | undefined): void
        connect(connected: boolean): void
    }
    server: {
        calls: Array<{ rpcId: string; method: string; input: unknown; options: unknown }>
        queue(method: string, response: QueuedResponse): void
        queueStatus(enabled?: boolean): void
        queueSnapshot(overrides?: Partial<DcpSnapshot>): void
        methods(): string[]
    }
    layout: { openCalls: string[] }
    render(sessionId?: string, directory?: string, width?: number): JourneyCapture
    capture(step: string, width: number, sessionId?: string, directory?: string): JourneyCapture
}

export function createJourneyHarness(): JourneyHarness {
    const panels: CapturedPanel[] = []
    const commands: CapturedCommand[] = []
    const updates = createSignal<[]>()
    const connected = createSignal<[boolean]>()
    const routeCallbacks: Array<(session: JourneySession | undefined) => void> = []
    const queues = new Map<string, QueuedResponse[]>()
    const serverCalls: Array<{
        rpcId: string
        method: string
        input: unknown
        options: unknown
    }> = []
    const state = {
        getResult: null as JourneySession | null | undefined,
        routedResult: null as JourneySession | null,
        getCalls: [] as string[],
        routedCalls: 0,
    }
    const layout = { openCalls: [] as string[] }
    const services = {
        Sessions: {
            Get: (sessionId: string) => {
                state.getCalls.push(sessionId)
                return state.getResult
            },
            Routed: () => {
                state.routedCalls++
                return state.routedResult
            },
            RoutedChanged: {
                Connect: (callback: (session: JourneySession | undefined) => void) => {
                    routeCallbacks.push(callback)
                    return {}
                },
            },
        },
        Server: {
            IsLive: () => true,
            Connected: connected.signal,
            RpcAsync: async <T, _TInput>(
                rpcId: string,
                method: string,
                input?: unknown,
                options?: unknown,
            ): Promise<T> => {
                serverCalls.push({ rpcId, method, input, options })
                const response = queues.get(method)?.shift()
                if (!response) {
                    throw new Error(`unexpected rpc ${method}`)
                }
                return response as unknown as T
            },
        },
        Layout: {
            OpenPanel: (panelId: string) => {
                layout.openCalls.push(panelId)
            },
        },
        System: {
            Now: () => 1_700_000_000_000,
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
        GetService: (name: string) => (services as Record<string, unknown>)[name],
        CreateSignal: () => updates.signal,
        CreateEditor: (initial = "") => (initial === "240" ? editors.timeout : editors.instruction),
        AddPanel: (spec: CapturedPanel) => {
            panels.push(spec)
            return {}
        },
        AddCommand: (spec: CapturedCommand) => {
            commands.push(spec)
            return {}
        },
    }
    let runtime: { controller: PanelController } | null = null

    const setup = (): void => {
        runtime = setupWindow(ctx)
    }

    const render = (sessionId = "ses_a", directory = "/work/a", width = 320): JourneyCapture => {
        assertRuntime()
        const panel = panels[0]
        if (!panel) {
            throw new Error("panel was not registered")
        }
        let capturedKey = ""
        let capturedVersion: string | number | boolean | null | undefined
        let capturedNode: JourneyNode | null = null
        const view = {
            Memo: (
                key: string,
                version: string | number | boolean | null | undefined,
                build: () => JourneyNode | null | undefined,
            ): JourneyNode | null => {
                capturedKey = key
                capturedVersion = version
                const built = build()
                capturedNode = built ?? null
                return capturedNode
            },
        }
        const returned = panel.render(view, { sessionId, directory, width, height: 600 })
        if (!returned) {
            throw new Error("panel returned no node")
        }
        if (capturedKey !== "dcp-panel") {
            throw new Error(`unexpected memo key ${capturedKey}`)
        }
        return {
            width,
            step: "",
            view: buildPanelViewModel(runtime!.controller.getState()),
            tree: returned,
            texts: treeTexts(returned),
            version: capturedVersion,
        }
    }

    const assertRuntime = (): void => {
        if (runtime === null) {
            throw new Error("setup() must run before rendering")
        }
    }

    return {
        setup,
        controller: () => {
            assertRuntime()
            return runtime!.controller
        },
        panel: () => {
            const panel = panels[0]
            if (!panel) {
                throw new Error("panel was not registered")
            }
            return panel
        },
        command: () => {
            const command = commands[0]
            if (!command) {
                throw new Error("command was not registered")
            }
            return command
        },
        sessions: {
            get getResult() {
                return state.getResult
            },
            set getResult(value) {
                state.getResult = value
            },
            get routedResult() {
                return state.routedResult
            },
            set routedResult(value) {
                state.routedResult = value
            },
            get getCalls() {
                return state.getCalls
            },
            get routedCalls() {
                return state.routedCalls
            },
            routeCallbacks,
            connectedCallbacks: connected.callbacks,
            route: (session) => {
                state.routedResult = session ?? null
                for (const callback of routeCallbacks) {
                    callback(session)
                }
            },
            connect: (value) => {
                connected.signal.Fire(value)
            },
        },
        server: {
            calls: serverCalls,
            queue: (method, response) => {
                const list = queues.get(method) ?? []
                list.push(response)
                queues.set(method, list)
            },
            queueStatus: (enabled = true) => {
                const list = queues.get("status") ?? []
                list.push({
                    ok: true,
                    status: 200,
                    json: { output: { enabled, version: "4.0.0", commit: "4f87ac8" } },
                })
                queues.set("status", list)
            },
            queueSnapshot: (overrides = {}) => {
                const list = queues.get("snapshot") ?? []
                list.push({ ok: true, status: 200, json: { output: snapshotFixture(overrides) } })
                queues.set("snapshot", list)
            },
            methods: () => serverCalls.map((call) => call.method),
        },
        layout,
        render,
        capture: (step, width, sessionId, directory) => ({
            ...render(sessionId, directory, width),
            step,
        }),
    }
}
