import { registerHooks } from "node:module"
import { fileURLToPath, pathToFileURL } from "node:url"
import type { PanelController } from "../../../gui/controller.ts"
import { buildPanelViewModel } from "../../../gui/model.ts"
import type { PanelViewModel } from "../../../gui/model.ts"
import type { ServerResponseLike } from "../../../gui/rpc.ts"
import { FIXED_CLOCK, type LayerASession } from "./fixtures.ts"
import { createFakeUi, toTreeJson } from "./tree.ts"
import type { LayerANode, LayerATreeNode } from "./tree.ts"

interface ScriptConnection {
    readonly Connected: boolean
    Disconnect(): void
}

interface ScriptSignal<T extends unknown[] = []> {
    Connect(callback: (...args: T) => void): ScriptConnection
    Once(callback: (...args: T) => void): ScriptConnection
    Wait(): Promise<T extends [] ? void : T extends [infer Single] ? Single : T>
    Fire(...args: T): void
    Version(): number
}

interface HostEditorLike {
    Text(): string
    readonly Changed: ScriptSignal<[string]>
}

export interface LayerAEditor extends HostEditorLike {
    setText(text: string): void
}

interface PanelPropsLike {
    sessionId: string
    directory: string
    active: boolean
    placement: "side" | "mobile"
    width: number
    height: number
}

interface PanelViewLike {
    readonly dark: boolean
    readonly reducedMotion: boolean
    Memo(
        key: string,
        version: unknown,
        build: () => LayerANode | null | undefined,
    ): LayerANode | null | undefined
    Handler<T extends (...args: never[]) => unknown>(callback: T): T
}

export interface LayerAPanel {
    id: string
    title: string
    description?: string
    render(view: PanelViewLike, props: PanelPropsLike): LayerANode | null | undefined
    onFocus?(props: PanelPropsLike): void
}

export interface LayerACommand {
    id: string
    title: string
    description?: string
    slash?: { name: string }
    requiresSession?: boolean
    run(input?: unknown): unknown
}

interface HostContextLike {
    GetService(name: "Sessions"): unknown
    GetService(name: "Server"): unknown
    GetService(name: "Layout"): unknown
    GetService(name: "System"): unknown
    CreateSignal(): ScriptSignal<[]>
    CreateEditor(initial?: string): HostEditorLike
    AddPanel(spec: LayerAPanel): unknown
    AddCommand(spec: LayerACommand): unknown
}

interface InitModule {
    setupWindow(ctx: unknown): { controller: PanelController }
}

type DiagnosticLevel = "debug" | "info" | "warn" | "error"

export interface HostDiagnosticEntry {
    readonly level: DiagnosticLevel
    readonly text: string
    readonly args: readonly unknown[]
}

export interface RpcCallRecord {
    id: number
    rpcId: string
    method: string
    input: unknown
    options: unknown
    responded: boolean
}

export interface PendingRpc extends RpcCallRecord {
    respond(response: ServerResponseLike<unknown>): void
    reject(error?: Error): void
}

export interface HostRenderOptions {
    width: number
    sessionId?: string
    directory?: string
    height?: number
    active?: boolean
    placement?: "side" | "mobile"
}

export interface HostRenderResult {
    width: number
    node: LayerANode
    json: LayerATreeNode
    view: PanelViewModel
    version: unknown
}

export interface LayerAHost {
    setup(): void
    readonly controller: PanelController
    readonly panel: LayerAPanel
    readonly command: LayerACommand
    readonly editors: {
        readonly instruction: LayerAEditor
        readonly timeout: LayerAEditor
        readonly count: number
    }
    readonly layout: { readonly openPanelCalls: readonly { panelId: string; options: unknown }[] }
    readonly diagnostics: readonly HostDiagnosticEntry[]
    readonly clock: { readonly now: number }
    readonly sessions: {
        getKnown(): LayerASession | null
        setKnown(session: LayerASession | null): void
        getRouted(): LayerASession | null
        setRoutedSilently(session: LayerASession | null): void
        route(session: LayerASession | null): void
        readonly getCalls: readonly string[]
        readonly routedCalls: number
    }
    readonly server: {
        connect(connected: boolean): void
        setLive(live: boolean): void
        isLive(): boolean
    }
    readonly rpc: {
        readonly calls: readonly RpcCallRecord[]
        next(method?: string): Promise<PendingRpc>
        pending(): RpcCallRecord[]
    }
    render(options: HostRenderOptions): HostRenderResult
    focus(options?: { sessionId?: string; directory?: string; width?: number }): void
    waitFor(predicate: () => boolean, description?: string): Promise<void>
}

const MAX_WAIT_NOTIFICATIONS = 10_000

function createSignal<T extends unknown[] = []>(onFire?: () => void): ScriptSignal<T> {
    let version = 0
    const listeners = new Set<(...args: T) => void>()
    const waiters: Array<(value: unknown) => void> = []
    const signal: ScriptSignal<T> = {
        Connect(callback) {
            listeners.add(callback)
            return {
                Connected: true,
                Disconnect() {
                    listeners.delete(callback)
                },
            }
        },
        Once(callback) {
            const connection = signal.Connect((...args) => {
                connection.Disconnect()
                callback(...args)
            })
            return connection
        },
        Wait() {
            return new Promise((resolve) => {
                waiters.push(resolve as (value: unknown) => void)
            }) as Promise<T extends [] ? void : T extends [infer Single] ? Single : T>
        },
        Fire(...args) {
            version += 1
            for (const listener of [...listeners]) listener(...args)
            for (const resolve of waiters.splice(0)) {
                resolve(args.length === 1 ? args[0] : undefined)
            }
            onFire?.()
        },
        Version: () => version,
    }
    return signal
}

interface InternalRpc {
    record: RpcCallRecord
    claimed: boolean
    resolve: (response: ServerResponseLike<unknown>) => void
    reject: (error: Error) => void
}

const fakeUi = createFakeUi()
const globals = globalThis as unknown as {
    __dcpLayerAPlugin?: unknown
    __dcpLayerAUi?: unknown
}
globals.__dcpLayerAUi = fakeUi.ui
const pluginHalf = { __opencodeBrand: "PluginHalf", kind: "window" }
let definedWindowSetup: ((ctx: unknown) => unknown) | null = null
globals.__dcpLayerAPlugin = {
    defineWindow(setup: (ctx: unknown) => unknown) {
        definedWindowSetup = setup
        return pluginHalf
    },
}

registerHooks({
    resolve(specifier, context, nextResolve) {
        if (specifier === "@opencode/plugin") {
            return { url: "virtual:dcp-layer-a-plugin", shortCircuit: true }
        }
        if (specifier === "@opencode/ui") {
            return { url: "virtual:dcp-layer-a-ui", shortCircuit: true }
        }
        return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
        if (url === "virtual:dcp-layer-a-plugin") {
            return {
                format: "module",
                source: "export default globalThis.__dcpLayerAPlugin",
                shortCircuit: true,
            }
        }
        if (url === "virtual:dcp-layer-a-ui") {
            return {
                format: "module",
                source: "export default globalThis.__dcpLayerAUi",
                shortCircuit: true,
            }
        }
        return nextLoad(url, context)
    },
})

const initUrl = pathToFileURL(fileURLToPath(new URL("../../../gui/init.ts", import.meta.url))).href
const initModule = (await import(initUrl)) as InitModule

export const layerAPluginHalf = pluginHalf

export function createLayerAHost(options: { now?: number } = {}): LayerAHost {
    const now = options.now ?? FIXED_CLOCK
    if (!Number.isFinite(now)) throw new Error(`invalid fixed clock: ${String(now)}`)

    const monitors = new Set<() => void>()
    const notify = (): void => {
        const current = [...monitors]
        monitors.clear()
        for (const resolve of current) resolve()
    }
    const waitFor = async (predicate: () => boolean, description = "condition"): Promise<void> => {
        for (let count = 0; count < MAX_WAIT_NOTIFICATIONS; count += 1) {
            if (predicate()) return
            await new Promise<void>((resolve) => {
                monitors.add(resolve)
            })
        }
        if (predicate()) return
        throw new Error(
            `Layer A predicate wait did not settle after ${MAX_WAIT_NOTIFICATIONS} notifications: ${description}`,
        )
    }

    const panels: LayerAPanel[] = []
    const commands: LayerACommand[] = []
    const createdEditors: LayerAEditor[] = []
    const layoutCalls: { panelId: string; options: unknown }[] = []
    const diagnostics: HostDiagnosticEntry[] = []
    const internalCalls: InternalRpc[] = []
    let nextCallId = 1
    let runtime: { controller: PanelController } | null = null
    let setupComplete = false

    let getResult: LayerASession | null = null
    let routedResult: LayerASession | null = null
    let getCalls: string[] = []
    let routedCalls = 0
    let live = true
    let connected = true

    const routedChanged = createSignal<[LayerASession | undefined]>(notify)
    const connectedSignal = createSignal<[boolean]>(notify)

    const sessionsService = {
        Get(sessionId: string): LayerASession | null {
            getCalls = [...getCalls, sessionId]
            return getResult
        },
        Routed(): LayerASession | null {
            routedCalls += 1
            return routedResult
        },
        RoutedChanged: routedChanged,
    }

    const serverService = {
        IsLive: () => live,
        RpcAsync<T, TInput>(
            rpcId: string,
            method: string,
            input?: TInput,
            rpcOptions?: unknown,
        ): Promise<ServerResponseLike<T>> {
            return new Promise<ServerResponseLike<T>>((resolve, reject) => {
                const record: RpcCallRecord = {
                    id: nextCallId,
                    rpcId,
                    method,
                    input,
                    options: rpcOptions,
                    responded: false,
                }
                nextCallId += 1
                internalCalls.push({
                    record,
                    claimed: false,
                    resolve: (response) => resolve(response as ServerResponseLike<T>),
                    reject,
                })
                notify()
            })
        },
        Connected: connectedSignal,
    }

    const layoutService = {
        OpenPanel(panelId: string, openOptions?: unknown): unknown {
            layoutCalls.push({ panelId, options: openOptions })
            return {}
        },
    }

    const systemService = { Now: () => now }

    const services = {
        Sessions: sessionsService,
        Server: serverService,
        Layout: layoutService,
        System: systemService,
    }

    const makeEditor = (initial: string): LayerAEditor => {
        let text = initial
        const changed = createSignal<[string]>(notify)
        return {
            Text: () => text,
            Changed: changed,
            setText(next: string) {
                text = next
                changed.Fire(next)
            },
        }
    }

    const ctx: HostContextLike = {
        GetService(name) {
            if (!(name in services)) throw new Error(`unknown host service ${name}`)
            return services[name]
        },
        CreateSignal: () => createSignal<[]>(notify),
        CreateEditor(initial = "") {
            const editor = makeEditor(initial)
            createdEditors.push(editor)
            return editor
        },
        AddPanel(spec) {
            panels.push(spec)
            return { Withdraw() {}, Refresh() {} }
        },
        AddCommand(spec) {
            commands.push(spec)
            return { Withdraw() {}, Refresh() {} }
        },
    }

    const requireRuntime = (): { controller: PanelController } => {
        if (runtime === null) throw new Error("host.setup() must run before access")
        return runtime
    }
    const requirePanel = (): LayerAPanel => {
        const panel = panels[0]
        if (panel === undefined) throw new Error("GUI registered no panel")
        return panel
    }
    const requireCommand = (): LayerACommand => {
        const command = commands[0]
        if (command === undefined) throw new Error("GUI registered no command")
        return command
    }
    const requireEditor = (index: number, name: string): LayerAEditor => {
        const editor = createdEditors[index]
        if (editor === undefined) throw new Error(`GUI created no ${name} editor`)
        return editor
    }

    const setup = (): void => {
        if (setupComplete) throw new Error("host.setup() must run once per host")
        setupComplete = true
        if (definedWindowSetup === null)
            throw new Error("@opencode/plugin defineWindow was not called")
        const originalConsole = globalThis.console
        const makeConsole =
            (level: DiagnosticLevel) =>
            (...args: unknown[]): void => {
                diagnostics.push({ level, text: args.map(String).join(" "), args })
            }
        const recordingConsole = {
            debug: makeConsole("debug"),
            info: makeConsole("info"),
            warn: makeConsole("warn"),
            error: makeConsole("error"),
        }
        try {
            ;(globalThis as unknown as { console: unknown }).console = recordingConsole
            runtime = initModule.setupWindow(ctx)
        } finally {
            ;(globalThis as unknown as { console: unknown }).console = originalConsole
        }
    }

    const wrapPending = (internal: InternalRpc): PendingRpc => {
        const record = internal.record
        return {
            id: record.id,
            rpcId: record.rpcId,
            method: record.method,
            input: record.input,
            options: record.options,
            get responded() {
                return record.responded
            },
            respond(response) {
                if (record.responded) {
                    throw new Error(`RPC ${record.method} #${record.id} already responded`)
                }
                record.responded = true
                internal.resolve(response)
                queueMicrotask(notify)
            },
            reject(error = new Error(`RPC ${record.method} rejected`)) {
                if (record.responded) {
                    throw new Error(`RPC ${record.method} #${record.id} already responded`)
                }
                record.responded = true
                internal.reject(error)
                queueMicrotask(notify)
            },
        }
    }

    const next = async (method?: string): Promise<PendingRpc> => {
        for (;;) {
            const found = internalCalls.find(
                (call) => !call.claimed && (method === undefined || call.record.method === method),
            )
            if (found !== undefined) {
                found.claimed = true
                return wrapPending(found)
            }
            await waitFor(
                () =>
                    internalCalls.some(
                        (call) =>
                            !call.claimed &&
                            (method === undefined || call.record.method === method),
                    ),
                `RPC ${method ?? "any"}`,
            )
        }
    }

    const render = (renderOptions: HostRenderOptions): HostRenderResult => {
        const host = requireRuntime()
        const panel = requirePanel()
        const props: PanelPropsLike = {
            sessionId: renderOptions.sessionId ?? "ses_a",
            directory: renderOptions.directory ?? "/work/a",
            width: renderOptions.width,
            height: renderOptions.height ?? 800,
            active: renderOptions.active ?? true,
            placement: renderOptions.placement ?? "side",
        }
        let memoKey = ""
        let memoVersion: unknown
        let builtNode: LayerANode | null | undefined
        const view: PanelViewLike = {
            dark: false,
            reducedMotion: false,
            Memo(key, version, build) {
                memoKey = key
                memoVersion = version
                builtNode = build()
                return builtNode
            },
            Handler(callback) {
                return callback
            },
        }
        panel.render(view, props)
        if (memoKey !== "dcp-panel") throw new Error(`unexpected panel memo key ${memoKey}`)
        if (builtNode == null) throw new Error("panel render returned no node")
        const node = builtNode
        return {
            width: props.width,
            node,
            json: toTreeJson(node),
            view: buildPanelViewModel(host.controller.getState()),
            version: memoVersion,
        }
    }

    const focus = (
        focusOptions: { sessionId?: string; directory?: string; width?: number } = {},
    ): void => {
        const panel = requirePanel()
        if (panel.onFocus === undefined) throw new Error("panel registered no onFocus")
        panel.onFocus({
            sessionId: focusOptions.sessionId ?? "ses_a",
            directory: focusOptions.directory ?? "/work/a",
            width: focusOptions.width ?? 768,
            height: 800,
            active: true,
            placement: "side",
        })
    }

    return {
        setup,
        get controller() {
            return requireRuntime().controller
        },
        get panel() {
            return requirePanel()
        },
        get command() {
            return requireCommand()
        },
        editors: {
            get instruction() {
                return requireEditor(0, "instruction")
            },
            get timeout() {
                return requireEditor(1, "timeout")
            },
            get count() {
                return createdEditors.length
            },
        },
        layout: {
            get openPanelCalls() {
                return layoutCalls
            },
        },
        get diagnostics() {
            return diagnostics
        },
        clock: { now },
        sessions: {
            getKnown: () => getResult,
            setKnown(session) {
                getResult = session
                notify()
            },
            getRouted: () => routedResult,
            setRoutedSilently(session) {
                routedResult = session
                notify()
            },
            route(session) {
                routedResult = session
                routedChanged.Fire(session ?? undefined)
            },
            get getCalls() {
                return getCalls
            },
            get routedCalls() {
                return routedCalls
            },
        },
        server: {
            connect(value) {
                if (connected === value) return
                connected = value
                connectedSignal.Fire(value)
            },
            setLive(value) {
                live = value
            },
            isLive: () => live,
        },
        rpc: {
            get calls() {
                return internalCalls.map((call) => call.record)
            },
            next,
            pending: () =>
                internalCalls.filter((call) => !call.record.responded).map((call) => call.record),
        },
        render,
        focus,
        waitFor,
    }
}
