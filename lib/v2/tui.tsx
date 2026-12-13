/** @jsxImportSource @opentui/solid */
import type { JSX } from "@opentui/solid"
import type { Plugin } from "@opencode/plugin/tui"
import { getConfig, type ConfigOptions } from "../config"
import { ContextDialog, PanelDialog, StatsDialog, StatusDialog } from "../tui/dialogs"
import type { ViewApi, StatsReport } from "../tui/types"
import type { analyzeContextTokens } from "../commands/context"
import { rpc } from "./rpc"
import { panelTheme } from "./theme"

/** Overrides for the config side effects; unit tests inject a fake filesystem. */
export interface SetupOptions {
    config?: ConfigOptions
}

/** Results are portable JSON Schema, so the client returns untyped payloads. */
type StatusResult = { enabled: boolean; version: string; commit: string }
type SnapshotResult = {
    manualMode: boolean
    canCompress: boolean
    blockedReason?: string
    context: ReturnType<typeof analyzeContextTokens>
    stats: StatsReport
}

type StatusProps = Parameters<typeof StatusDialog>[0]
type ContextProps = Parameters<typeof ContextDialog>[0]
type StatsProps = Parameters<typeof StatsDialog>[0]
type PanelProps = Parameters<typeof PanelDialog>[0]

/**
 * A pure description of the dialog the host should mount. Keeping the view as
 * data lets the TUI entry stay a thin adapter: every branch can be unit tested
 * without a renderer, terminal, or live server.
 */
export type DialogView =
    | { kind: "status"; props: StatusProps }
    | { kind: "context"; props: ContextProps }
    | { kind: "stats"; props: StatsProps }
    | { kind: "panel"; props: PanelProps }

export type DialogPage = "panel" | "context" | "stats"

export interface DialogComponents {
    status: typeof StatusDialog
    context: typeof ContextDialog
    stats: typeof StatsDialog
    panel: typeof PanelDialog
}

const defaultComponents: DialogComponents = {
    status: StatusDialog,
    context: ContextDialog,
    stats: StatsDialog,
    panel: PanelDialog,
}

/**
 * Turn a dialog view into the element the TUI host mounts. Rendering through
 * JSX rather than calling the component keeps Solid's `createComponent`
 * mounting semantics (owner and untrack scoping) on the production path.
 */
export function renderView(view: DialogView, components: DialogComponents): JSX.Element {
    switch (view.kind) {
        case "status":
            return <components.status {...view.props} />
        case "context":
            return <components.context {...view.props} />
        case "stats":
            return <components.stats {...view.props} />
        case "panel":
            return <components.panel {...view.props} />
    }
}

/** Build the render API handed to dialog components. */
export function createViewApi(input: {
    renderer: ViewApi["renderer"]
    theme: Plugin.Context["theme"]
    clear: () => void
}): ViewApi {
    return {
        renderer: input.renderer,
        theme: {
            get current() {
                return panelTheme(input.theme)
            },
        },
        ui: { dialog: { clear: () => input.clear() } },
    }
}

/** The dialog shown before any session is open or when RPC fails. */
export function statusView(api: ViewApi, eyebrow: string, message: string): DialogView {
    return { kind: "status", props: { api, title: "DCP", eyebrow, message } }
}

/** Normalize an unknown rejection into the message shown in the error dialog. */
export function errorMessage(cause: unknown): string {
    if (cause instanceof Error) return cause.message
    if (typeof cause === "object" && cause && "message" in cause) {
        return String(cause.message)
    }
    return String(cause)
}

export function errorView(api: ViewApi, cause: unknown): DialogView {
    return statusView(api, "DCP Error", errorMessage(cause))
}

/** Select the dialog for a page from the already-fetched status and snapshot. */
export function pageView(
    page: DialogPage,
    input: {
        api: ViewApi
        snapshot: SnapshotResult
        status: StatusResult
        onBack: () => void
        onContext: () => void
        onStats: () => void
        onManual: (enabled: boolean) => void
    },
): DialogView {
    const { api, snapshot } = input
    if (page === "context") {
        return {
            kind: "context",
            props: { api, breakdown: snapshot.context, onBack: input.onBack },
        }
    }
    if (page === "stats") {
        return { kind: "stats", props: { api, report: snapshot.stats, onBack: input.onBack } }
    }
    return {
        kind: "panel",
        props: {
            api,
            manualMode: snapshot.manualMode,
            canCompress: snapshot.canCompress,
            blockedReason: snapshot.blockedReason,
            version: input.status.version,
            commit: input.status.commit,
            onContext: input.onContext,
            onStats: input.onStats,
            onManual: input.onManual,
        },
    }
}

type Route = ReturnType<Plugin.Context["ui"]["router"]["current"]>

/**
 * The TUI-facing capabilities the page flow needs. Injecting them keeps the
 * flow itself pure enough to test with fake hosts.
 */
export interface DialogHost {
    api: ViewApi
    route: () => Route
    status: () => Promise<StatusResult>
    snapshot: (sessionID: string) => Promise<SnapshotResult>
    manual: (sessionID: string, enabled: boolean) => Promise<unknown>
    show: (view: DialogView) => void
    report: (cause: unknown) => void
}

/** Adapt a live plugin context into the injected dialog host. */
export function createHost(ctx: Plugin.Context): DialogHost {
    const client = ctx.client.rpc(rpc)
    const options = () => ({ location: ctx.location ?? ctx.data.location.default() })
    const api = createViewApi({
        renderer: ctx.renderer,
        theme: ctx.theme,
        clear: () => ctx.ui.dialog.clear(),
    })
    const show = (view: DialogView) => {
        ctx.ui.dialog.set({ size: "xlarge" })
        ctx.ui.dialog.show(renderView.bind(undefined, view, defaultComponents))
    }
    return {
        api,
        route: () => ctx.ui.router.current(),
        status: async () => (await client.status({}, options())) as StatusResult,
        snapshot: async (sessionID) =>
            (await client.snapshot({ sessionID }, options())) as SnapshotResult,
        manual: (sessionID, enabled) => client.manual({ sessionID, enabled }, options()),
        show,
        report: (cause) => show(errorView(api, cause)),
    }
}

/** Load the requested page and hand the resulting view to the host. */
export async function openPage(page: DialogPage, host: DialogHost): Promise<void> {
    const route = host.route()
    if (route.type !== "session") {
        host.show(statusView(host.api, "No session", "Open a session first."))
        return
    }
    const sessionID = route.sessionID
    try {
        const status = await host.status()
        if (!status.enabled) {
            host.show(statusView(host.api, "Disabled", "DCP is disabled in configuration."))
            return
        }
        const snapshot = await host.snapshot(sessionID)
        const back = () => void openPage("panel", host)
        host.show(
            pageView(page, {
                api: host.api,
                snapshot,
                status,
                onBack: back,
                onContext: () => void openPage("context", host),
                onStats: () => void openPage("stats", host),
                onManual: (enabled) => {
                    void host.manual(sessionID, enabled).then(back).catch(host.report)
                },
            }),
        )
    } catch (cause) {
        host.report(cause)
    }
}

export async function setup(ctx: Plugin.Context, seams: SetupOptions = {}) {
    const config = getConfig(
        {
            directory: (ctx.location ?? ctx.data.location.default()).directory,
            client: { tui: { showToast: (input) => ctx.ui.toast.show(input.body) } },
        },
        seams.config,
    )
    // The V1 TUI entry returned before registering anything when DCP or its
    // commands were disabled. Keep that gate here: the server does not
    // register the "dcp" command when commands are off, so a palette or slash
    // entry would only fail with an error dialog.
    if (!config.enabled || !config.commands.enabled) return
    const host = createHost(ctx)
    const open = () => openPage("panel", host)
    ctx.ui.slot({
        append: "app",
        render() {
            ctx.keymap.layer(() => ({
                mode: "global",
                commands: [
                    {
                        id: "dcp.panel",
                        title: "DCP",
                        description: "Open DCP panel",
                        group: "DCP",
                        palette: true,
                        slash: { name: "dcp", arguments: true },
                        run: async (input) => {
                            if (!input?.trim()) return open()
                            const route = ctx.ui.router.current()
                            if (route.type !== "session") return open()
                            try {
                                await ctx.client.session.command({
                                    sessionID: route.sessionID,
                                    name: "dcp",
                                    text: input,
                                })
                            } catch (cause) {
                                host.report(cause)
                            }
                        },
                    },
                ],
            }))
            return null
        },
    })
}
