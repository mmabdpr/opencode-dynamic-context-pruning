/** @jsxImportSource @opentui/solid */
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
    const client = ctx.client.rpc(rpc)
    const options = () => ({ location: ctx.location ?? ctx.data.location.default() })
    const api: ViewApi = {
        renderer: ctx.renderer,
        theme: {
            get current() {
                return panelTheme(ctx.theme)
            },
        },
        ui: { dialog: { clear: () => ctx.ui.dialog.clear() } },
    }
    function show(render: Parameters<typeof ctx.ui.dialog.show>[0]) {
        ctx.ui.dialog.set({ size: "xlarge" })
        ctx.ui.dialog.show(render)
    }
    // Do not probe RPC during setup: the server may still be registering the plugin,
    // and OpenCode does not retry a failed TUI setup for the life of the process.
    async function open(page: "panel" | "context" | "stats" = "panel") {
        const route = ctx.ui.router.current()
        if (route.type !== "session") {
            show(() => (
                <StatusDialog
                    api={api}
                    title="DCP"
                    eyebrow="No session"
                    message="Open a session first."
                />
            ))
            return
        }
        const sessionID = route.sessionID
        try {
            const status = (await client.status({}, options())) as StatusResult
            if (!status.enabled) {
                show(() => (
                    <StatusDialog
                        api={api}
                        title="DCP"
                        eyebrow="Disabled"
                        message="DCP is disabled in configuration."
                    />
                ))
                return
            }
            const data = (await client.snapshot({ sessionID }, options())) as SnapshotResult
            const back = () => {
                void open()
            }
            if (page === "context")
                show(() => <ContextDialog api={api} breakdown={data.context} onBack={back} />)
            else if (page === "stats")
                show(() => <StatsDialog api={api} report={data.stats} onBack={back} />)
            else
                show(() => (
                    <PanelDialog
                        api={api}
                        manualMode={data.manualMode}
                        canCompress={data.canCompress}
                        blockedReason={data.blockedReason}
                        version={status.version}
                        commit={status.commit}
                        onContext={() => {
                            void open("context")
                        }}
                        onStats={() => {
                            void open("stats")
                        }}
                        onManual={(enabled) => {
                            void client
                                .manual({ sessionID, enabled }, options())
                                .then(back)
                                .catch(error)
                        }}
                    />
                ))
        } catch (cause) {
            error(cause)
        }
    }
    function error(cause: unknown) {
        const message =
            cause instanceof Error
                ? cause.message
                : typeof cause === "object" && cause && "message" in cause
                  ? String(cause.message)
                  : String(cause)
        show(() => <StatusDialog api={api} title="DCP" eyebrow="DCP Error" message={message} />)
    }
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
                                error(cause)
                            }
                        },
                    },
                ],
            }))
            return null
        },
    })
}
