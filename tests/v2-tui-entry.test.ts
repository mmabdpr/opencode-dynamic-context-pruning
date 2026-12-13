import assert from "node:assert/strict"
import test from "node:test"
import type { Plugin } from "@opencode/plugin/tui"
import entry from "../tui"
import type { ConfigOptions } from "../lib/config"

/**
 * Entry-level contract suite. The fake TUI context registers the slot and
 * keymap layer the V2 host would, so the entry can be exercised without a
 * renderer, terminal, or live server.
 */

type DialogCall = { kind: "set"; value: unknown } | { kind: "show"; render: () => unknown }

const GLOBAL_CONFIG = "/mem/home/.config/opencode/dcp.jsonc"

function configSeam(data?: Record<string, unknown>): ConfigOptions {
    const content = data === undefined ? undefined : JSON.stringify(data)
    return {
        env: {},
        homeDir: "/mem/home",
        exists: (path) => content !== undefined && path === GLOBAL_CONFIG,
        readFile: (path) => {
            assert.equal(path, GLOBAL_CONFIG)
            return content ?? ""
        },
        writeFile: () => {},
        mkdir: () => {},
    }
}

function createHarness() {
    const calls = {
        status: [] as Array<{ input: unknown; options: unknown }>,
        snapshot: [] as Array<{ input: unknown; options: unknown }>,
        dialogs: [] as DialogCall[],
        toasts: [] as unknown[],
    }
    let slot: any
    let layer: any

    const ctx = {
        client: {
            rpc: (definition: { id: string }) => {
                assert.equal(definition.id, "dcp")
                return {
                    status: async (input: unknown, options: unknown) => {
                        calls.status.push({ input, options })
                        return { enabled: true, version: "3.2.2", commit: "abc1234" }
                    },
                    snapshot: async (input: unknown, options: unknown) => {
                        calls.snapshot.push({ input, options })
                        return {
                            manualMode: false,
                            canCompress: true,
                            blockedReason: undefined,
                            context: {},
                            stats: {},
                        }
                    },
                    manual: async () => ({}),
                }
            },
            session: { command: async () => {} },
        },
        data: { location: { default: () => ({ directory: "/tmp/dcp-v2-tui-entry" }) } },
        renderer: {},
        theme: {},
        ui: {
            dialog: {
                clear: () => {},
                set: (value: unknown) => {
                    calls.dialogs.push({ kind: "set", value })
                },
                show: (render: () => unknown) => {
                    calls.dialogs.push({ kind: "show", render })
                },
            },
            router: {
                current: () => ({ type: "session", sessionID: "ses_entry" }),
            },
            toast: {
                show: (value: unknown) => {
                    calls.toasts.push(value)
                },
            },
            slot: (claim: any) => {
                slot = claim
                return () => {}
            },
        },
        keymap: {
            layer: (factory: () => { commands: any[] }) => {
                layer = factory()
            },
        },
    }

    return { ctx, calls, slot: () => slot, layer: () => layer }
}

async function boot(config: ConfigOptions = configSeam()) {
    const harness = createHarness()
    const setup = entry.setup as (
        ctx: Plugin.Context,
        options: { config: ConfigOptions },
    ) => Promise<void>
    await setup(harness.ctx as unknown as Plugin.Context, { config })
    return harness
}

test("the TUI entry is a V2 TUI plugin definition", () => {
    assert.equal(entry.id, "opencode-dcp")
    assert.equal(typeof entry.setup, "function")
    assert.equal("tui" in entry, false, "the V1 TUI module must not be surfaced")
})

test("the V2 entry setup registers the app slot and the DCP keymap command", async () => {
    const harness = await boot()

    assert.equal(harness.slot().append, "app")
    assert.equal(harness.slot().render(), null)
    assert.equal(harness.layer().mode, "global")

    const [command] = harness.layer().commands
    assert.equal(command.id, "dcp.panel")
    assert.equal(command.title, "DCP")
    assert.equal(command.description, "Open DCP panel")
    assert.equal(command.group, "DCP")
    assert.equal(command.palette, true)
    assert.deepEqual(command.slash, { name: "dcp", arguments: true })
    assert.equal(typeof command.run, "function")
})

test("a disabled DCP config registers no slot, palette, or slash command", async () => {
    const harness = await boot(configSeam({ enabled: false }))

    assert.equal(harness.slot(), undefined)
    assert.equal(harness.layer(), undefined)
})

test("disabled commands register no slot, palette, or slash command", async () => {
    const harness = await boot(configSeam({ commands: { enabled: false } }))

    assert.equal(harness.slot(), undefined)
    assert.equal(harness.layer(), undefined)
})

test("the registered handler opens the panel through the V2 TUI context", async () => {
    const harness = await boot()
    harness.slot().render()

    await harness.layer().commands[0].run()

    assert.deepEqual(harness.calls.status, [
        { input: {}, options: { location: { directory: "/tmp/dcp-v2-tui-entry" } } },
    ])
    assert.deepEqual(harness.calls.snapshot, [
        {
            input: { sessionID: "ses_entry" },
            options: { location: { directory: "/tmp/dcp-v2-tui-entry" } },
        },
    ])
    assert.deepEqual(
        harness.calls.dialogs.map((call) => call.kind),
        ["set", "show"],
    )
    assert.deepEqual(harness.calls.dialogs[0], { kind: "set", value: { size: "xlarge" } })
    const shown = harness.calls.dialogs[1]
    assert.equal(shown.kind, "show")
    assert.equal(typeof shown.render, "function")
})
