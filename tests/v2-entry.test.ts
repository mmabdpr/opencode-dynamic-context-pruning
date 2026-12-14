import assert from "node:assert/strict"
import test from "node:test"
import type { Plugin } from "@opencode/plugin"
import opencodeDcp, { createV2Plugin } from "../index"
import type { OobSessionLock } from "../lib/compress/oob-lock"
import { getV2CommandHost } from "../lib/v2/command-host"
import type { ConfigOptions } from "../lib/config"
import type { LoggerDependencies } from "../lib/logger"
import type { PromptStoreOptions } from "../lib/prompts/store"
import type { SetupOptions } from "../lib/v2"
import { resolveOobLock } from "../lib/v2"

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

function lockSeam(): OobSessionLock {
    return {
        directory: "/mem/locks",
        tryAcquire: async () => {
            throw new Error("lock seam: registration tests must not acquire the lock")
        },
    }
}

function pluginHarness(options: { directory?: string; fail?: "command" | "rpc" } = {}) {
    const directory = options.directory ?? DIRECTORY
    const hooks: string[] = []
    const tools: string[] = []
    const commands: string[] = []
    const handlers: Record<string, unknown> = {}

    const ctx = {
        location: { directory },
        rpc: {
            register: async (_definition: unknown, registered: Record<string, unknown>) => {
                if (options.fail === "rpc") {
                    throw new Error("rpc registration rejected")
                }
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
                if (options.fail === "command") {
                    throw new Error("command transform rejected")
                }
                callback({ add: (entry) => commands.push(entry.name) })
                return { dispose: async () => {} }
            },
        },
    }

    return { ctx, hooks, tools, commands, handlers }
}

function setupOptions(overrides: Partial<SetupOptions> = {}): SetupOptions {
    return {
        config: configSeam(),
        logger: loggerSeam(),
        prompts: promptSeam(),
        lock: lockSeam(),
        ...overrides,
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
    assert.ok(getV2CommandHost(DIRECTORY)?.runOutOfBand, "setup must publish the command host")

    assert.equal(typeof cleanup, "function")
    await (cleanup as any)?.()
    assert.equal(
        getV2CommandHost(DIRECTORY),
        undefined,
        "cleanup must clear the published command host",
    )
})

test("setup builds the default lock through the injected factory", async () => {
    const directory = "/mem/project-lock-factory"
    const h = pluginHarness({ directory })
    let constructions = 0
    const cleanup = await createV2Plugin({
        options: setupOptions({
            lock: undefined,
            createLock: () => {
                constructions += 1
                return lockSeam()
            },
        }),
    }).setup(h.ctx as unknown as Plugin.Context)
    try {
        assert.equal(constructions, 1, "the injected factory constructs the lock exactly once")
        assert.ok(getV2CommandHost(directory)?.runOutOfBand)
    } finally {
        await (cleanup as any)?.()
    }
    assert.equal(getV2CommandHost(directory), undefined)
})

test("lock resolution prefers an injected lock, then a factory, then the default", () => {
    const injected = lockSeam()
    const fromFactory = lockSeam()
    const fromDefault = lockSeam()
    let defaultCalls = 0
    const createDefaultLock = () => {
        defaultCalls += 1
        return fromDefault
    }

    assert.equal(
        resolveOobLock({ lock: injected, createLock: () => fromFactory }, createDefaultLock),
        injected,
        "an injected lock wins and no factory runs",
    )
    assert.equal(defaultCalls, 0, "an injected lock must not evaluate the default factory")

    assert.equal(
        resolveOobLock({ createLock: () => fromFactory }, createDefaultLock),
        fromFactory,
        "the injected factory wins over the default",
    )
    assert.equal(defaultCalls, 0, "an injected factory must not evaluate the default factory")

    assert.equal(
        resolveOobLock({}, createDefaultLock),
        fromDefault,
        "the default factory is used only when nothing is injected",
    )
    assert.equal(defaultCalls, 1)
})

test("a late registration rejection leaves no command host behind", async () => {
    for (const fail of ["command", "rpc"] as const) {
        const directory = `/mem/project-${fail}`
        const h = pluginHarness({ directory, fail })
        const plugin = createV2Plugin({ options: setupOptions() })

        await assert.rejects(
            async () => {
                await plugin.setup(h.ctx as unknown as Plugin.Context)
            },
            new RegExp(`${fail}.*rejected`),
        )
        assert.equal(
            getV2CommandHost(directory),
            undefined,
            `a rejected ${fail} registration must not leave a command host`,
        )

        // The failed attempt must not poison the directory either: a later
        // successful setup publishes the host and its cleanup clears it.
        const retry = pluginHarness({ directory })
        const cleanup = await createV2Plugin({ options: setupOptions() }).setup(
            retry.ctx as unknown as Plugin.Context,
        )
        assert.ok(getV2CommandHost(directory)?.runOutOfBand)
        await (cleanup as any)?.()
        assert.equal(getV2CommandHost(directory), undefined)
    }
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
    await (cleanup as any)?.()
    await (cleanup as any)?.()
    await (cleanup as any)?.()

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
    await (cleanup as any)?.()
    await (cleanup as any)?.()
    assert.equal(runs, 1)
})
