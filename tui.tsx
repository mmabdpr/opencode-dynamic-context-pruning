import type { Plugin } from "@opencode/plugin/tui"
import { setup } from "./lib/v2/tui"
import type { SetupOptions } from "./lib/v2/tui"
import { createHostConsoleAdapter, DEFAULT_HOST_CONSOLE_LEVEL } from "./gui/host-console"
import type { HostDiagnosticPort } from "./gui/host-console"

/**
 * Wrap the TUI setup so diagnostics use the same owned host-console port as the
 * Desktop GUI. The wrapper forwards the setup seams unit tests inject, reports
 * metadata-only lifecycle records, and rethrows any failure unchanged:
 * diagnostics are a side channel, never a product result.
 */
export function createTuiPlugin(
    setupImpl: typeof setup = setup,
    diagnostics: HostDiagnosticPort = createHostConsoleAdapter({
        level: DEFAULT_HOST_CONSOLE_LEVEL,
        console: globalThis.console,
    }),
): Plugin.Definition {
    return {
        id: "opencode-dcp",
        async setup(ctx: Plugin.Context, seams?: SetupOptions) {
            diagnostics.emit("info", "dcp.tui.setup", { outcome: "started" })
            try {
                const cleanup = await setupImpl(ctx, seams)
                diagnostics.emit("info", "dcp.tui.setup", { outcome: "completed" })
                return cleanup
            } catch (error) {
                diagnostics.emit("error", "dcp.tui.setup", {
                    outcome: "failed",
                    reason: "internal",
                })
                throw error
            }
        },
    }
}

export default createTuiPlugin()
