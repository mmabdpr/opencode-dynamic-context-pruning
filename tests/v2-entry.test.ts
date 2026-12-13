import assert from "node:assert/strict"
import test from "node:test"
import type { Plugin } from "@opencode/plugin"
import opencodeDcp, { createV2Plugin } from "../index"
import type { ConfigOptions } from "../lib/config"
import type { LoggerDependencies } from "../lib/logger"
import type { PromptStoreOptions } from "../lib/prompts/store"
import type { SetupOptions } from "../lib/v2"

/**
 * Entry-level contract suite. Everything the V2 setup touches is injected, so
 * registration and dispose run in-process without filesystem, network, or
 * environment access.
 */

const DIRECTORY = "/mem/project"

function configSeam(): ConfigOptions {
    return {
        env: {},
        homeDir: "/mem/home",
        exists: () => false,
        writeFile: () => {},
        mkdir: () => {},
        readFile: () => "",
    }
}

function loggerSeam(): LoggerDependencies {
    return {
        env: {},
        homedir: () => "/mem/home",
        existsSync: () => false,
        mkdir: async () => ({}),
        writeFile: async () => ({}),
        now: () => new Date(0),
        captureStack: () => [],
    }
}

function promptSeam(): PromptStoreOptions {
    return {
        fileSystem: {
            existsSync: () => false,
            statSync: () => ({ isDirectory: () => false }),
            readFileSync: () => "",
            writeFileSync: () => {},
            mkdirSync: () => ({}),
        },
        environment: {
            get: () => undefined,
            homedir: () => "/mem/home",
        },
    }
}

function pluginHarness() {
    const hooks: string[] = []
    const tools: string[] = []
    const commands: string[] = []
    const handlers: Record<string, unknown> = {}

    const ctx = {
        location: { directory: DIRECTORY },
        rpc: {
            register: async (_definition: unknown, registered: Record<string, unknown>) => {
                Object.assign(handlers, registered)
                return {
                    events: { emit: async () => {} },
                    dispose: async () => {},
                }
            },
        },
        model: {
            transform: async (callback: (editor: { list(): unknown[] }) => void) => {
                callback({ list: () => [] })
                return { dispose: async () => {} }
            },
        },
        session: {
            hook: async (name: string) => {
                hooks.push(name)
                return { dispose: async () => {} }
            },
        },
        tool: {
            transform: async (
                callback: (editor: { add(entry: { name: string }): void }) => void,
            ) => {
                callback({ add: (entry) => tools.push(entry.name) })
                return { dispose: async () => {} }
            },
        },
        command: {
            transform: async (
                callback: (editor: { add(entry: { name: string }): void }) => void,
            ) => {
                callback({ add: (entry) => commands.push(entry.name) })
                return { dispose: async () => {} }
            },
        },
    }

    return { ctx, hooks, tools, commands, handlers }
}

function setupOptions(): SetupOptions {
    return {
        config: configSeam(),
        logger: loggerSeam(),
        prompts: promptSeam(),
    }
}

test("the default export is a V2 plugin definition, not the legacy V1 module", () => {
    assert.equal(opencodeDcp.id, "opencode-dcp")
    assert.equal(typeof opencodeDcp.setup, "function")
    assert.equal("server" in opencodeDcp, false, "the V1 server must not be surfaced")
})

test("entry setup registers the V2 hooks, tools and commands", async () => {
    const h = pluginHarness()
    const plugin = createV2Plugin({ options: setupOptions() })

    const cleanup = await plugin.setup(h.ctx as unknown as Plugin.Context)

    assert.deepEqual(h.hooks, ["http.response", "experimental.ws.receive", "context", "compaction"])
    assert.deepEqual(h.tools, ["compress", "dcp_oob_overview", "dcp_oob_read", "dcp_oob_compress"])
    assert.deepEqual(h.commands, ["dcp", "dcp-compress"])
    assert.deepEqual(Object.keys(h.handlers).sort(), ["compress", "manual", "snapshot", "status"])

    assert.equal(typeof cleanup, "function")
    await cleanup?.()
})

test("dispose runs the returned cleanup exactly once", async () => {
    let runs = 0
    const plugin = createV2Plugin({
        setup: () => () => {
            runs += 1
        },
    })

    const cleanup = await plugin.setup({} as Plugin.Context)

    assert.equal(typeof cleanup, "function")
    await cleanup?.()
    await cleanup?.()
    await cleanup?.()

    assert.equal(runs, 1)
})

test("a disabled setup returns no cleanup and dispose stays a no-op", async () => {
    let runs = 0
    const plugin = createV2Plugin({
        setup: () => {
            runs += 1
        },
    })

    const cleanup = await plugin.setup({} as Plugin.Context)

    assert.equal(runs, 1)
    assert.equal(typeof cleanup, "function")
    await cleanup?.()
    await cleanup?.()
    assert.equal(runs, 1)
})
