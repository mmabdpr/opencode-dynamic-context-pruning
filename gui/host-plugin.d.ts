// Minimal type contract for the OpenCode Desktop experimental GUI plugin APIs.
// Mirrors the relevant published host declarations so this experimental GUI
// part can type-check without upgrading the V2 plugin host dependency used by
// the rest of the package.

declare global {
    type UiNode = unknown
}

export interface PanelProps {
    sessionId: string
    directory: string
    width: number
    height: number
    active?: boolean
    placement?: string
}

export interface Session {
    id: string
    serverId: string
    directory: string
    agent?: string
}

export interface Signal<T extends unknown[]> {
    Connect(callback: (...args: T) => void): unknown
}

export interface ScriptSignal<T extends unknown[] = []> extends Signal<T> {
    Fire(...args: T): void
    Version(): number
}

export interface View {
    readonly dark: boolean
    readonly reducedMotion: boolean
    Memo(
        key: string,
        version: string | number | boolean | null | undefined,
        build: () => UiNode | null | undefined,
    ): UiNode | null
}

export interface ServerResponse<T> {
    ok: boolean
    status: number
    json?: T
    text?: string
    error?: string
}

export interface ServerRequestOptions {
    server?: string
    directory?: string
    headers?: Record<string, string>
    timeout?: number
}

export interface SessionService {
    Get(sessionId: string): Session | null | undefined
    Routed(): Session | null
    readonly RoutedChanged: Signal<[Session | undefined]>
}

export interface ServerService {
    IsLive(): boolean
    readonly Connected: Signal<[boolean]>
    RpcAsync<T = unknown, TInput = unknown>(
        rpcId: string,
        method: string,
        input?: TInput,
        options?: ServerRequestOptions,
    ): Promise<ServerResponse<T>>
}

export interface LayoutService {
    OpenPanel(panelId: string, options?: unknown): void
}

export interface SystemService {
    Now(): number
}

export interface PanelSpec {
    id: string
    title: string
    description?: string
    render(view: View, props: PanelProps): UiNode | null | undefined
    onFocus?(props: PanelProps): void
}

export interface CommandSpec {
    id: string
    title: string
    description?: string
    slash?: { name: string; arguments?: string }
    requiresSession?: boolean
    run(input?: unknown): unknown
}

export interface WindowContext {
    CreateSignal<T extends unknown[] = []>(): ScriptSignal<T>
    GetService(name: "Sessions"): SessionService
    GetService(name: "Server"): ServerService
    GetService(name: "Layout"): LayoutService
    GetService(name: "System"): SystemService
    AddPanel(spec: PanelSpec): unknown
    AddCommand(spec: CommandSpec): unknown
}

export interface PluginHalf {
    readonly pluginId?: string
}

export interface PluginLibrary {
    defineWindow(setup: (ctx: WindowContext) => void): PluginHalf
}

declare const plugin: PluginLibrary
export default plugin
