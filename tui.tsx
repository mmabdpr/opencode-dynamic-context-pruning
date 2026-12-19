import type { Plugin } from "@opencode/plugin/tui"
import { setup } from "./lib/v2/tui"
import type { SetupOptions } from "./lib/v2/tui"
import {
    createHostConsoleAdapter,
    DEFAULT_HOST_CONSOLE_LEVEL,
    guardHostDiagnostics,
} from "./gui/host-console"
import type { HostDiagnosticPort } from "./gui/host-console"

/**
 * Wrap the TUI setup so diagnostics use the same owned host-console port as the
 * Desktop GUI. The wrapper forwards the setup seams unit tests inject, reports
 * metadata-only lifecycle records, and rethrows any failure unchanged:
 * diagnostics are a side channel, never a product result. The injected port is
 * guarded so a non-conforming implementation cannot break setup either.
 *
 * Lifecycle policy:
 * - `started`/`completed` are `info`; `failed` is `error` with a fixed reason.
 * - The wired default level is `warn`, so successful setup stays off the
 *   console and only failures surface, matching the adapter's quiet-on-success
 *   policy.
 * - `lib/v2/tui.tsx` returns early when DCP or its commands are disabled. The
 *   wrapper cannot distinguish that path from a wired setup without resolving
 *   config twice or changing the setup contract, so both report
 *   `started` -> `completed`. Treat `completed` as "setup returned without
 *   throwing", not as proof that a panel command was registered.
 */
export function createTuiPlugin(
    setupImpl: typeof setup = setup,
    diagnostics: HostDiagnosticPort = createHostConsoleAdapter({
        level: DEFAULT_HOST_CONSOLE_LEVEL,
        console: globalThis.console,
    }),
): Plugin.Definition {
    const port = guardHostDiagnostics(diagnostics)
    return {
        id: "opencode-dcp",
        async setup(ctx: Plugin.Context, seams?: SetupOptions) {
            port.emit("info", "dcp.tui.setup", { outcome: "started" })
            try {
                const cleanup = await setupImpl(ctx, seams)
                port.emit("info", "dcp.tui.setup", { outcome: "completed" })
                return cleanup
            } catch (error) {
                port.emit("error", "dcp.tui.setup", {
                    outcome: "failed",
                    reason: "internal",
                })
                throw error
            }
        },
    }
}

export default createTuiPlugin()
