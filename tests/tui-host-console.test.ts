import test from "node:test"
import assert from "node:assert/strict"
import type { Plugin } from "@opencode/plugin/tui"
import { createTuiPlugin } from "../tui"
import type { SetupOptions } from "../lib/v2/tui"
import type {
    HostDiagnosticEvent,
    HostDiagnosticFields,
    HostDiagnosticLevel,
    HostDiagnosticPort,
} from "../gui/host-console"

interface RecordedDiagnostic {
    level: HostDiagnosticLevel
    event: HostDiagnosticEvent
    fields?: HostDiagnosticFields
}

function recordDiagnostics(): {
    port: HostDiagnosticPort
    calls: RecordedDiagnostic[]
} {
    const calls: RecordedDiagnostic[] = []
    return {
        port: {
            enabled: true,
            emit(level, event, fields) {
                calls.push({ level, event, fields })
            },
        },
        calls,
    }
}

test("a successful TUI setup reports started and completed with forwarded seams", async () => {
    const { port, calls } = recordDiagnostics()
    const seen: Array<{ context: Plugin.Context; seams: SetupOptions | undefined }> = []
    const seams: SetupOptions = {}
    const plugin = createTuiPlugin(async (context, options) => {
        seen.push({ context, seams: options })
    }, port)
    const context = { client: { rpc: () => ({}) } } as unknown as Plugin.Context

    await (plugin.setup as (ctx: Plugin.Context, options?: SetupOptions) => Promise<void>)(
        context,
        seams,
    )

    assert.equal(plugin.id, "opencode-dcp")
    assert.deepEqual(seen, [{ context, seams }])
    assert.deepEqual(calls, [
        { level: "info", event: "dcp.tui.setup", fields: { outcome: "started" } },
        { level: "info", event: "dcp.tui.setup", fields: { outcome: "completed" } },
    ])
})

test("a failed TUI setup reports a redacted error and rethrows the cause", async () => {
    const { port, calls } = recordDiagnostics()
    const cause = new Error("prompt secret /work/private-project")
    const plugin = createTuiPlugin(async () => {
        throw cause
    }, port)

    await assert.rejects(
        async () => {
            await plugin.setup({} as Plugin.Context)
        },
        (error: unknown) => error === cause,
    )

    assert.deepEqual(calls, [
        { level: "info", event: "dcp.tui.setup", fields: { outcome: "started" } },
        {
            level: "error",
            event: "dcp.tui.setup",
            fields: { outcome: "failed", reason: "internal" },
        },
    ])
    assert.equal(JSON.stringify(calls).includes("secret"), false)
    assert.equal(JSON.stringify(calls).includes("private-project"), false)
})
