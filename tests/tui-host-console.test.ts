import test from "node:test"
import assert from "node:assert/strict"
import type { Plugin } from "@opencode/plugin/tui"
import { createTuiPlugin } from "../tui"
import { setup } from "../lib/v2/tui"
import type { SetupOptions } from "../lib/v2/tui"
import type { ConfigOptions } from "../lib/config"
import { createHostConsoleAdapter, DEFAULT_HOST_CONSOLE_LEVEL } from "../gui/host-console"
import type {
    HostConsoleLike,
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

interface RecordedConsoleCall {
    level: HostDiagnosticLevel
    data: unknown[]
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

function fakeConsole(): { host: HostConsoleLike; calls: RecordedConsoleCall[] } {
    const calls: RecordedConsoleCall[] = []
    const record =
        (level: HostDiagnosticLevel) =>
        (...data: unknown[]): void => {
            calls.push({ level, data })
        }
    return {
        host: {
            debug: record("debug"),
            info: record("info"),
            warn: record("warn"),
            error: record("error"),
        },
        calls,
    }
}

function contextWithSlot(registered: string[]): Plugin.Context {
    return {
        location: { directory: "/mem/project" },
        ui: {
            slot: () => {
                registered.push("slot")
            },
        },
    } as unknown as Plugin.Context
}

/** Config seam with an in-memory global config file and no project config. */
function configSeam(data: Record<string, unknown>): ConfigOptions {
    const globalConfig = "/mem/home/.config/opencode/dcp.jsonc"
    return {
        env: {},
        homeDir: "/mem/home",
        exists: (path) => path === globalConfig,
        readFile: (path) => {
            assert.equal(path, globalConfig)
            return JSON.stringify(data)
        },
        writeFile: () => {},
        mkdir: () => {},
        schedule: () => {},
        parseJson: (text: string) => JSON.parse(text),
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

test("setup disabled by config still reports the collapsed started and completed", async () => {
    const { port, calls } = recordDiagnostics()
    const registered: string[] = []
    const plugin = createTuiPlugin(setup, port)
    const run = plugin.setup as (ctx: Plugin.Context, options?: SetupOptions) => Promise<void>

    await run(contextWithSlot(registered), { config: configSeam({ enabled: false }) })

    assert.deepEqual(registered, [])
    assert.deepEqual(calls, [
        { level: "info", event: "dcp.tui.setup", fields: { outcome: "started" } },
        { level: "info", event: "dcp.tui.setup", fields: { outcome: "completed" } },
    ])
})

test("successful setup at the wired default level writes nothing to the host console", async () => {
    const { host, calls } = fakeConsole()
    const diagnostics = createHostConsoleAdapter({
        level: DEFAULT_HOST_CONSOLE_LEVEL,
        console: host,
    })
    const plugin = createTuiPlugin(async () => {}, diagnostics)

    await plugin.setup({} as Plugin.Context)

    assert.equal(DEFAULT_HOST_CONSOLE_LEVEL, "warn")
    assert.deepEqual(calls, [])
})

test("a failed setup at the wired default level surfaces only one error line", async () => {
    const { host, calls } = fakeConsole()
    const diagnostics = createHostConsoleAdapter({
        level: DEFAULT_HOST_CONSOLE_LEVEL,
        console: host,
    })
    const cause = new Error("prompt secret")
    const plugin = createTuiPlugin(async () => {
        throw cause
    }, diagnostics)

    await assert.rejects(
        async () => {
            await plugin.setup({} as Plugin.Context)
        },
        (error: unknown) => error === cause,
    )

    assert.deepEqual(calls, [
        {
            level: "error",
            data: ['[dcp] error dcp.tui.setup {"outcome":"failed","reason":"internal"}'],
        },
    ])
})

test("a non-conforming throwing port cannot break TUI setup", async () => {
    let ran = 0
    const plugin = createTuiPlugin(
        async () => {
            ran += 1
        },
        {
            enabled: true,
            emit() {
                throw new Error("port unavailable")
            },
        },
    )

    await plugin.setup({} as Plugin.Context)

    assert.equal(ran, 1)
})
