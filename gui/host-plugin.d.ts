// OpenCode Desktop GUI host contract for this experimental plugin part.
//
// Contract: 1.22. Only the surface gui/init.ts and the panel renderer use is
// declared, transcribed on 2026-12-18 from the host's generated declarations:
//   https://opencode.ai/docs/build/plugins/gui
//   https://raw.githubusercontent.com/anomalyco/opencode/dev/packages/desktop/crates/opencode-plugin-spec/docs/api.md
//   https://raw.githubusercontent.com/anomalyco/opencode/dev/packages/desktop/plugins/opencode.d.ts
//   https://raw.githubusercontent.com/anomalyco/opencode/dev/packages/desktop/plugins/types/ui.d.ts
// tests/gui-host-contract.test.ts keeps this file, gui/host-ui.d.ts, and the
// factories/props/payloads the panel actually uses consistent. No @opencode/ui
// typings package is installed locally; README records the remaining caveat.

declare global {
    /** An element a `ui.*` constructor built. Opaque: the host owns it. */
    interface UiNode {
        readonly __opencodeBrand: "UiNode"
    }

    /** A memo's version. The host rebuilds the memo only when it changes. */
    type MemoVersion = string | number | boolean | null | undefined

    /** A theme color by meaning. The host resolves it for the current theme. */
    type SemanticToken =
        | "bg-base"
        | "bg-weak"
        | "bg-strong"
        | "surface-1"
        | "surface-2"
        | "surface-3"
        | "surface-4"
        | "surface-hover"
        | "surface-press"
        | "surface-selected"
        | "surface-inverse"
        | "text-strong"
        | "text-base"
        | "text-weak"
        | "text-weaker"
        | "text-muted"
        | "text-faint"
        | "text-chrome"
        | "text-on-accent"
        | "text-interactive"
        | "icon-strong"
        | "icon-base"
        | "icon-weak"
        | "icon-weaker"
        | "icon-on-accent"
        | "border-strong"
        | "border-base"
        | "border-weak"
        | "border-focus"
        | "accent"
        | "accent-hover"
        | "accent-subtle"
        | "status-success"
        | "status-warning"
        | "status-danger"
        | "status-info"
        | "status-success-bg"
        | "status-warning-bg"
        | "status-danger-bg"
        | "status-info-bg"
        | "status-danger-strong"
        | "avatar-orange"
        | "avatar-yellow"
        | "avatar-cyan"
        | "avatar-green"
        | "avatar-red"
        | "avatar-pink"
        | "avatar-blue"
        | "avatar-purple"
        | "avatar-text"
        | "avatar-ring"
        | "markdown-heading"
        | "markdown-strong"
        | "markdown-emph"
        | "markdown-quote"
        | "markdown-code"

    /** A literal `#RRGGBB` or `#RRGGBBAA` color string. Prefer a semantic token. */
    type HexColor = `#${string}`

    /** A semantic token, or a literal hex color. */
    type Color = SemanticToken | HexColor

    /** A length in logical points, `"full"`, or a percentage string. */
    type UiSize = number | "full" | `${number}%`

    /** How a stack places its children across its axis. */
    type UiAlign = "start" | "center" | "end" | "stretch"

    /** How a stack places its children along its axis. */
    type UiJustify = "start" | "center" | "end" | "between"

    /** A text weight. */
    type FontWeight = "regular" | "medium" | "semibold" | "bold" | number

    /** An element's accessibility role. */
    type Role =
        | "none"
        | "group"
        | "region"
        | "button"
        | "link"
        | "switch"
        | "checkbox"
        | "radio"
        | "tab"
        | "list"
        | "listitem"
        | "heading"
        | "img"
        | "status"
        | "timer"
        | "alert"

    /** What a `UiEvent` reports. */
    type UiEventKind =
        | "press"
        | "middle-press"
        | "hover"
        | "submit"
        | "change"
        | "select"
        | "visible-rows"
        | "pointer-down"
        | "pointer-move"
        | "pointer-up"
        | "scroll"
        | "key-down"
        | "key-up"
        | "drag"
        | "link"

    /** What a handler receives. */
    interface UiEvent {
        kind: UiEventKind
        key?: string
        entered?: boolean
        text?: string
        /** A `change` event: the new state. `ui.switch` reports its checked state here. */
        checked?: boolean
        path?: string
        value?: string
        first?: number
        last?: number
        shift?: boolean
        alt?: boolean
        mod?: boolean
        /** Next open state for `ui.collapsible` `onToggle`. */
        open?: boolean
        /** Next expanded state for `ui.tree` `onToggle`. */
        expanded?: boolean
        /** Node identifier for `ui.tree` `onSelect` and `onToggle`. */
        id?: string
    }

    /** An event handler function passed to an `on*` property. */
    type UiHandler = (event: UiEvent) => void

    /** One connection to a signal. */
    interface Connection {
        readonly Connected: boolean
        Disconnect(): void
    }

    /** An event source. */
    interface Signal<T extends unknown[] = []> {
        Connect(callback: (...args: T) => void): Connection
        Once(callback: (...args: T) => void): Connection
        Wait(): Promise<T extends [] ? void : T extends [infer Single] ? Single : T>
    }

    /** A signal a plugin fires itself. Its version counts fires. */
    interface ScriptSignal<T extends unknown[] = []> extends Signal<T> {
        Fire(...args: T): void
        Version(): number
    }

    /** A text editor owned by the host and bound to a `ui.field` (from `ctx.CreateEditor`). */
    interface Editor {
        /** The field's text. */
        Text(): string
        /** Fires with the new text after each edit. */
        readonly Changed: Signal<[string]>
    }

    /** A contribution a plugin added. The host withdraws it when the half goes away. */
    interface Contribution {
        Withdraw(): void
        Refresh(): void
    }

    /** What a render callback receives first. Render callbacks must be synchronous. */
    interface View {
        readonly dark: boolean
        readonly reducedMotion: boolean
        Memo(
            key: string,
            version: MemoVersion,
            build: () => UiNode | null | undefined,
        ): UiNode | null
        Handler(callback: UiHandler): UiHandler
    }

    /** What `plugin.defineWindow` returns. Export it from the entry module. */
    interface PluginHalf {
        readonly __opencodeBrand: "PluginHalf"
    }

    /** Fields shared by every `ui.*` node. */
    interface UiLayoutProps {
        key?: string
        w?: UiSize
        h?: UiSize
        pad?: number
        /** The accessible name. */
        label?: string
        /** Extra main-axis size weight. `0` keeps the intrinsic size. */
        grow?: number
        /** Whether the element may shrink below its intrinsic size. Defaults to false. */
        shrink?: boolean
        /** Minimum width in points. `0` lets a child shrink to its parent. */
        minW?: number
        /** Maximum width in points. */
        maxW?: number
        /** Minimum height in points. */
        minH?: number
        /** Maximum height in points. */
        maxH?: number
    }

    /** A container's props: `ui.box`, `ui.row` and `ui.col`. */
    interface UiBoxProps extends UiLayoutProps {
        gap?: number
        align?: UiAlign
        justify?: UiJustify
        /** Children wrap onto more lines. */
        wrap?: boolean
        fill?: Color
        border?: Color
        /** Border width. Defaults to 1 when `border` is set. */
        borderWidth?: number
        /** Corner radius. */
        radius?: number
        /** Clips children to the box and lets them scroll vertically. */
        scrollY?: boolean
    }

    /** `ui.text` props. */
    interface UiTextProps extends UiLayoutProps {
        /** Font size in points. Defaults to 13. */
        size?: number
        weight?: FontWeight
        /** Text color. Defaults to `text-base`. */
        color?: Color
        /** The code font. */
        mono?: boolean
        /** Tabular figures for columns of numbers. */
        tabular?: boolean
        /** Long text wraps onto more lines. */
        wrap?: boolean
        /** Keeps the text on one line even when `wrap` is not set. */
        noWrap?: boolean
        /** Cuts the text short with an ellipsis where it has no room. */
        truncate?: boolean
        /** Clamps wrapped text to at most this many lines. */
        maxLines?: number
    }

    /** A button's look, as the app's own buttons. */
    type ButtonVariant =
        | "neutral"
        | "contrast"
        | "primary"
        | "ghost"
        | "ghost-muted"
        | "outline"
        | "danger"
        | "submit"

    /** A control's size. */
    type ControlSize = "small" | "normal" | "large"

    /** `ui.button` props: the app's own button. */
    interface UiButtonProps extends UiLayoutProps {
        /** The visible label. Also the accessible name unless `label` is set. */
        text?: string
        variant?: ButtonVariant
        size?: ControlSize
        disabled?: boolean
        onPress?: UiHandler
    }

    /** `ui.switch` props: the app's own switch. */
    interface UiSwitchProps extends UiLayoutProps {
        /** On. */
        checked: boolean
        disabled?: boolean
        /** Runs with the new state in `event.checked`. */
        onChange?: UiHandler
    }

    /** `ui.field` props: the app's own text field bound to a host editor. */
    interface UiFieldProps extends UiLayoutProps {
        /** The field's content, from `ctx.CreateEditor`. */
        editor: Editor
        /** Shows while the field is empty. */
        placeholder?: string
        /** Takes no typing. */
        disabled?: boolean
        /** Drawn as invalid. */
        invalid?: boolean
    }

    /** `ui.badge` props: Desktop's compact badge. */
    interface UiBadgeProps extends UiLayoutProps {
        /** Its label, on one line; cut short where it has no room. */
        text: string
        variant?: "neutral" | "accent" | "subtle" | "warning" | "danger" | "success"
    }

    /** `ui.progressBar` props: themed linear progress track. */
    interface UiProgressBarProps extends UiLayoutProps {
        /** Current progress value in `0..=max`. */
        value?: number
        /** Maximum progress value. Defaults to 100. */
        max?: number
        /** Fill color tone. Defaults to `accent`. */
        tone?: "accent" | "success" | "warning" | "danger" | "neutral"
        /** Track height in points (2..=32). Defaults to 6. */
        height?: number
        indeterminate?: boolean
    }

    /** `ui.collapsible` props: expandable disclosure section. */
    interface UiCollapsibleProps extends UiLayoutProps {
        /** Header title text. */
        title: string
        /** Whether the body is expanded. */
        open: boolean
        /** Runs when toggled, with `{ open }`. */
        onToggle?: UiHandler
    }

    /** A session as the app holds it. */
    interface Session {
        id: string
        /** The key of the server that owns it: a `ServerInfo.key`, `local` for the app's own server. */
        serverId: string
        /** Its workspace folder. */
        directory: string
        /** Its title. */
        title: string
        /** The parent session of a subagent's session. */
        parentId?: string
        /** The agent it runs with, such as `build`. */
        agent?: string
        /** A turn is running. */
        busy: boolean
        /** Changes whenever anything here does: put it in a memo's version. */
        version: number
        /** Changes when its newest messages do. */
        messagesVersion: number
        /** What it cost in USD, its subagents' sessions included. */
        cost: number
    }

    /** A response from a server request (`Server.RequestAsync`/`Server.RpcAsync`). */
    interface ServerResponse<T = any> {
        /** A 2xx status. */
        ok: boolean
        /** The HTTP status. 0 when nothing answered. */
        status: number
        /** The body as JSON, when it is JSON. */
        json?: T
        /** The body as text. */
        text: string
        /** Why it failed. */
        error?: string
    }

    /** Per-request options for `Server` methods. */
    interface ServerRequestOptions {
        /** Target server key (`ServerInfo.key`, `local` for the app's own server). */
        server?: string
        /** Optional workspace directory scope sent as the request location. */
        directory?: string
        /** Optional extra HTTP request headers. */
        headers?: Record<string, string>
        /** Optional request timeout in seconds, clamped to 1..300. */
        timeout?: number
    }

    /** The sessions the app holds. Window and app halves. */
    interface SessionsService {
        /** A session by id. Pass `server` to read from another connected server. */
        Get(sessionId: string, server?: string): Session | null
        /** The session this window shows. */
        Routed(): Session | null
        /** Fires as this window routes another session, or none. */
        readonly RoutedChanged: Signal<[Session | undefined]>
    }

    /** The OpenCode server this window works with. Window and app halves. */
    interface ServerService {
        /** The window works with a live server rather than an offline fixture. */
        IsLive(): boolean
        /** Calls a server plugin RPC method (`POST /api/rpc/<rpcId>/<method>`). Requires `server-rpc`. */
        RpcAsync<T = any, TInput = any>(
            rpcId: string,
            method: string,
            input?: TInput,
            options?: ServerRequestOptions,
        ): Promise<ServerResponse<T>>
        /** Fires as its event connection goes up or down. */
        readonly Connected: Signal<[boolean]>
    }

    /** How `Layout.OpenPanel` places or activates a panel tab. */
    type OpenPanelMode = "open" | "preview" | "append" | "select"

    /** Options for `Layout.OpenPanel`. */
    interface OpenPanelOptions {
        /** The session. Defaults to the routed session. */
        sessionId?: string
        /** The tab of an instance panel. */
        instance?: string
        /** Opens the tab without selecting it or switching the narrow-screen view. */
        background?: boolean
        /** How the side region opens. */
        transition?: "default" | "none"
        /** How to place or activate the panel tab. */
        mode?: OpenPanelMode
        /** Optional physical pane preference when opening a closed panel tab. */
        pane?: "side" | "split" | "bottom"
    }

    /** This window's layout service. Window half. */
    interface LayoutService {
        /** Opens or selects one of this plugin's panels. */
        OpenPanel(panelId: string, options?: OpenPanelOptions): void
    }

    /** This machine's clock and system helpers. Window and app halves. */
    interface SystemService {
        /** The wall clock in milliseconds since the Unix epoch. */
        Now(): number
    }

    /** What a panel's render receives. */
    interface PanelProps {
        /** The routed session. */
        sessionId: string
        /** Its workspace folder. */
        directory: string
        /** The tab is selected. */
        active: boolean
        /** Where it renders. */
        placement: "side" | "mobile"
        /** The pane's width in points. */
        width: number
        /** The pane's height in points. */
        height: number
    }

    /** A panel: tabs in a session's side region. */
    interface PanelSpec {
        /** Its id within the plugin. */
        id: string
        /** Its tab and launcher title. */
        title: string
        /** The launcher card's second line. */
        description?: string
        /** Draws a tab's content. */
        render: (view: View, props: PanelProps) => UiNode | null | undefined
        /** Runs as the tab becomes selected. */
        onFocus?: (props: PanelProps) => void
    }

    /** The slash form of a command. */
    interface CommandSlash {
        /** The name after the slash, such as `open` for `/open`. */
        name: string
        /** Whether the text after the name goes to `run`. */
        arguments?: boolean
    }

    /** A command in the palette, with an optional keybind and slash command. */
    interface CommandSpec {
        /** Its id within the plugin. */
        id: string
        /** The palette label. */
        title: string
        /** The palette's second line. */
        description?: string
        /** Also offers it as a slash command. */
        slash?: CommandSlash
        /** Offered only while a session is open. */
        requiresSession?: boolean
        /** Runs it. `input` is the slash command's arguments. */
        run: (input?: string) => any
    }

    /** What a `plugin.defineWindow` setup receives. */
    interface WindowContext {
        CreateSignal<T extends unknown[] = []>(): ScriptSignal<T>
        /** A text editor to bind to a `ui.field`. */
        CreateEditor(initial?: string): Editor
        GetService(name: "Sessions"): SessionsService
        GetService(name: "Server"): ServerService
        GetService(name: "Layout"): LayoutService
        GetService(name: "System"): SystemService
        AddPanel(spec: PanelSpec): Contribution
        AddCommand(spec: CommandSpec): Contribution
    }

    /** `require("@opencode/plugin")`: defines a plugin's halves. */
    interface PluginLibrary {
        /** The contract version the host implements, such as `"1.22"`. */
        readonly contract: string
        /** Defines the window half: `setup` runs once per window. */
        defineWindow<TOptions = Record<string, unknown>>(
            setup: (ctx: WindowContext) => void,
        ): PluginHalf
    }
}

declare const plugin: PluginLibrary
export default plugin
