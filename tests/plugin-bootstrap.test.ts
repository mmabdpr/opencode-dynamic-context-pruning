import assert from "node:assert/strict"
import test, { mock } from "node:test"
import opencodeDcp, { createServer } from "../index"
import type { PluginConfig } from "../lib/config"
import { setCommandStorageDefault } from "../lib/hooks"
import { Logger } from "../lib/logger"
import { PromptStore } from "../lib/prompts/store"
import type { StorageIo, StorageOptions } from "../lib/state"

/**
 * Bootstrap wiring regression suite. Every host edge (config, logger, prompt
 * store, secure mode, client auth, update check) is injected so these tests
 * never read the environment, the filesystem, the network or the real clock.
 */

function buildConfig(overrides: Partial<PluginConfig> = {}): PluginConfig {
    const config: PluginConfig = {
        enabled: true,
        debug: false,
        pruneNotification: "off",
        pruneNotificationType: "chat",
        commands: {
            enabled: true,
            protectedTools: [],
        },
        manualMode: {
            enabled: false,
            automaticStrategies: true,
        },
        turnProtection: {
            enabled: false,
            turns: 4,
        },
        experimental: {
            allowSubAgents: true,
            customPrompts: false,
        },
        protectedFilePatterns: [],
        compress: {
            mode: "message",
            permission: "allow",
            showCompression: false,
            maxContextLimit: 150000,
            minContextLimit: 50000,
            nudgeFrequency: 5,
            iterationNudgeThreshold: 15,
            nudgeForce: "soft",
            protectedTools: [],
            protectTags: false,
            protectUserMessages: false,
        },
        autoUpdate: true,
        strategies: {
            deduplication: {
                enabled: true,
                protectedTools: [],
            },
            purgeErrors: {
                enabled: true,
                turns: 4,
                protectedTools: [],
            },
        },
    }
    return { ...config, ...overrides }
}

function fakeLogger(events: string[] = []) {
    const entries: Array<{ level: string; message: string; extra?: unknown }> = []
    const constructedWith: boolean[] = []
    class FakeLogger {
        constructor(public enabled: boolean) {
            constructedWith.push(enabled)
        }
        info(message: string, extra?: unknown) {
            events.push(`info:${message}`)
            entries.push({ level: "info", message, extra })
        }
        debug(message: string, extra?: unknown) {
            events.push(`debug:${message}`)
            entries.push({ level: "debug", message, extra })
        }
        warn(message: string, extra?: unknown) {
            events.push(`warn:${message}`)
            entries.push({ level: "warn", message, extra })
        }
        error(message: string, extra?: unknown) {
            events.push(`error:${message}`)
            entries.push({ level: "error", message, extra })
        }
        async saveContext() {}
    }
    return { LoggerClass: FakeLogger as unknown as typeof Logger, entries, constructedWith }
}

function fakePromptStore() {
    const constructed: Array<{ directory: string; customPrompts: boolean }> = []
    class FakePromptStore {
        constructor(_logger: unknown, directory: string, customPrompts: boolean) {
            constructed.push({ directory, customPrompts })
        }
        reload() {}
        getRuntimePrompts() {
            return {
                system: "system",
                compressRange: "Range instruction",
                compressMessage: "Message instruction",
                contextLimitNudge: "",
                turnNudge: "",
                iterationNudge: "",
                manualExtension: "",
                subagentExtension: "",
            }
        }
    }
    return { PromptStoreClass: FakePromptStore as unknown as typeof PromptStore, constructed }
}

function fakeContext() {
    const client: any = { marker: "client" }
    return {
        client,
        directory: "/mem/project",
        project: {},
        worktree: "/mem/project",
        experimental_workspace: { register() {} },
        serverUrl: new URL("http://localhost"),
        $: {},
    } as any
}

function memoryStorageIo() {
    const files = new Map<string, string>()
    const checked: string[] = []
    const reads: string[] = []
    const io: StorageIo = {
        existsSync: (path) => {
            checked.push(path)
            return files.has(path)
        },
        mkdir: async () => {},
        readFile: async (path) => {
            reads.push(path)
            const content = files.get(path)
            if (content === undefined) {
                const error = new Error(`ENOENT: ${path}`) as NodeJS.ErrnoException
                error.code = "ENOENT"
                throw error
            }
            return content
        },
        writeFile: async (path, content) => {
            files.set(path, content)
        },
        readdir: async () => [...files.keys()],
    }
    return { io, files, checked, reads }
}

function buildServer(
    config: PluginConfig,
    options: {
        startAutoUpdate?: (ctx: unknown, enabled: boolean) => void
        secure?: boolean
        configureClientAuth?: (client: unknown) => unknown
        reportBootstrapError?: (error: unknown) => void
        events?: string[]
        LoggerClass?: typeof Logger
        storageOptions?: StorageOptions
    } = {},
) {
    const logger = options.LoggerClass
        ? {
              LoggerClass: options.LoggerClass,
              entries: [] as any[],
              constructedWith: [] as boolean[],
          }
        : fakeLogger(options.events)
    const prompts = fakePromptStore()
    const startCalls: Array<{ ctx: unknown; enabled: boolean }> = []
    const authCalls: unknown[] = []
    const server = createServer({
        getConfig: (() => config) as unknown as typeof import("../lib/config").getConfig,
        Logger: logger.LoggerClass,
        PromptStore: prompts.PromptStoreClass,
        startAutoUpdate: ((ctx: unknown, enabled: boolean) => {
            startCalls.push({ ctx, enabled })
            options.startAutoUpdate?.(ctx, enabled)
        }) as unknown as typeof import("../lib/update").startAutoUpdate,
        isSecureMode: (() =>
            options.secure ?? false) as unknown as typeof import("../lib/auth").isSecureMode,
        configureClientAuth: ((client: unknown) => {
            authCalls.push(client)
            return client
        }) as unknown as typeof import("../lib/auth").configureClientAuth,
        ...(options.reportBootstrapError
            ? { reportBootstrapError: options.reportBootstrapError }
            : {}),
        ...(options.storageOptions ? { storageOptions: options.storageOptions } : {}),
    })
    return { server, logger, prompts, startCalls, authCalls }
}

test("bootstrap wires the enabled plugin through injected dependencies", async () => {
    const config = buildConfig()
    const h = buildServer(config)
    const ctx = fakeContext()

    const hooks: any = await h.server(ctx)

    assert.equal(h.logger.entries[0]?.message, "DCP initialized")
    assert.equal(config.autoUpdate, true)
    assert.deepEqual(h.startCalls, [{ ctx, enabled: true }])
    assert.deepEqual(h.prompts.constructed, [{ directory: "/mem/project", customPrompts: false }])
    assert.equal(typeof hooks.config, "function")
    assert.ok(hooks.tool.compress)
    for (const handler of [
        "experimental.chat.system.transform",
        "experimental.chat.messages.transform",
        "experimental.text.complete",
        "command.execute.before",
        "event",
    ]) {
        assert.equal(typeof hooks[handler], "function", handler)
    }

    const first: any = {}
    await hooks.config(first)
    assert.equal(first.command["dcp-compress"].template, "")
    assert.equal(first.experimental, undefined)
    assert.equal(first.permission.compress, "allow")

    // A second call covers an existing command map and explicit compress rule.
    const second: any = { command: {}, permission: { compress: "deny" }, agent: { build: {} } }
    await hooks.config(second)
    assert.equal(second.permission.compress, "deny")

    const third: any = { command: {}, permission: {}, agent: { build: { permission: "ask" } } }
    await hooks.config(third)
    assert.deepEqual(third.permission, { compress: "deny" })
})

test("bootstrap adds the primary compress tool when subagents are disabled", async () => {
    const config = buildConfig({ experimental: { allowSubAgents: false, customPrompts: true } })
    const h = buildServer(config)
    const hooks: any = await h.server(fakeContext())

    const output: any = { command: {}, experimental: { primary_tools: ["bash"] } }
    await hooks.config(output)

    assert.deepEqual(output.experimental.primary_tools, ["bash", "compress"])
    assert.deepEqual(h.prompts.constructed, [{ directory: "/mem/project", customPrompts: true }])

    const withoutExperimental: any = {}
    await hooks.config(withoutExperimental)
    assert.deepEqual(withoutExperimental.experimental.primary_tools, ["compress"])
})

test("bootstrap omits the compress tool when permission is denied", async () => {
    const config = buildConfig({ compress: { ...buildConfig().compress, permission: "deny" } })
    const h = buildServer(config)
    const hooks: any = await h.server(fakeContext())

    assert.equal(hooks.tool.compress, undefined)
    const output: any = { command: {}, permission: { compress: "deny" } }
    await hooks.config(output)
    assert.equal(output.command["dcp-compress"], undefined)
    assert.equal(output.experimental, undefined)
    assert.deepEqual(output.permission, { compress: "deny" })
})

test("the legacy V1 server command path fails closed for out-of-band compression", async () => {
    const config = buildConfig({
        compress: { ...buildConfig().compress, mode: "range", permission: "allow" },
    })
    // The fallback is the in-memory default the pre-seam factory would use when
    // it ignores the forwarded adapter. Installing it means an adapter-forwarding
    // regression fails on the fallback counter here without ever probing the real
    // data directory.
    const fallback = memoryStorageIo()
    setCommandStorageDefault({
        baseDir: "/mem/fallback",
        defaultIo: fallback.io,
        now: () => 1,
    })
    const forwarded = memoryStorageIo()
    try {
        const h = buildServer(config, {
            storageOptions: {
                baseDir: "/mem/state",
                defaultIo: forwarded.io,
                now: () => 1,
            },
        })
        const ctx = fakeContext()
        ctx.client = {
            session: {
                messages: async () => ({ data: [] }),
            },
        }
        const hooks: any = await h.server(ctx)

        // The V1 server factory has no V2 command host to delegate to. This is the
        // documented removal: /dcp-compress --oob through the legacy ./server
        // subpath rejects instead of silently doing nothing.
        await assert.rejects(
            hooks["command.execute.before"](
                {
                    command: "dcp-compress",
                    sessionID: "session-v1-oob",
                    arguments: "--oob keep auth decisions",
                },
                { parts: [] },
            ),
            /Out-of-band compression is not available/,
        )

        // The forwarded adapter is the only storage surface touched: session
        // initialization read the in-memory base directory directly (persistence
        // never probes existence first), never the real OpenCode data
        // directory, and the rejected command wrote nothing.
        assert.deepEqual(forwarded.reads, ["/mem/state/session-v1-oob.json"])
        assert.deepEqual(forwarded.checked, [])
        assert.equal(forwarded.files.size, 0)
        // Explicit forwarding must win over the installed fallback.
        assert.deepEqual(fallback.checked, [])
        assert.deepEqual(fallback.reads, [])
        assert.equal(fallback.files.size, 0)
    } finally {
        setCommandStorageDefault(undefined)
    }
})

test("the legacy V1 command path uses the installed command storage default when none is forwarded", async () => {
    const config = buildConfig({
        compress: { ...buildConfig().compress, mode: "range", permission: "allow" },
    })
    // No adapter is forwarded through the legacy bootstrap here, so session
    // initialization must fall back to this installed in-memory default. A
    // regression that drops the fallback entirely bypasses the fake, fails the
    // read assertion, and probes the real data directory.
    const fallback = memoryStorageIo()
    setCommandStorageDefault({
        baseDir: "/mem/fallback",
        defaultIo: fallback.io,
        now: () => 1,
    })
    try {
        const h = buildServer(config)
        const ctx = fakeContext()
        ctx.client = {
            session: {
                messages: async () => ({ data: [] }),
            },
        }
        const hooks: any = await h.server(ctx)

        await assert.rejects(
            hooks["command.execute.before"](
                {
                    command: "dcp-compress",
                    sessionID: "session-v1-fallback",
                    arguments: "--oob keep auth decisions",
                },
                { parts: [] },
            ),
            /Out-of-band compression is not available/,
        )

        // Persistence reads the session file directly instead of probing
        // existence first, so the installed fallback is the only surface that
        // sees the exact session path. The rejected command wrote nothing.
        assert.deepEqual(fallback.reads, ["/mem/fallback/session-v1-fallback.json"])
        assert.deepEqual(fallback.checked, [])
        assert.equal(fallback.files.size, 0)
    } finally {
        setCommandStorageDefault(undefined)
    }
})

test("bootstrap wires the range-mode compress tool with range arguments", async () => {
    const config = buildConfig({ compress: { ...buildConfig().compress, mode: "range" } })
    const h = buildServer(config)
    const ctx = fakeContext()

    const hooks: any = await h.server(ctx)

    const rangeArgs: any = hooks.tool.compress.args
    assert.deepEqual(Object.keys(rangeArgs), ["topic", "content"])
    assert.deepEqual(Object.keys(rangeArgs.content.element.shape), ["startId", "endId", "summary"])
    assert.equal(typeof hooks.tool.compress.execute, "function")
    assert.equal(config.autoUpdate, true)
    assert.deepEqual(h.startCalls, [{ ctx, enabled: true }])
})

test("bootstrap wires the message-mode compress tool with message arguments", async () => {
    const config = buildConfig({
        compress: { ...buildConfig().compress, mode: "message" },
        autoUpdate: false,
    })
    const h = buildServer(config)
    const ctx = fakeContext()

    const hooks: any = await h.server(ctx)

    const messageArgs: any = hooks.tool.compress.args
    assert.deepEqual(Object.keys(messageArgs), ["topic", "content"])
    assert.deepEqual(Object.keys(messageArgs.content.element.shape), [
        "messageId",
        "topic",
        "summary",
    ])
    // The configured update setting must be forwarded, not replaced by a
    // constant: an always-enabled updater receives true here and fails.
    assert.deepEqual(h.startCalls, [{ ctx, enabled: false }])
})

test("bootstrap configures client auth only in secure mode", async () => {
    const secure = buildServer(buildConfig(), { secure: true })
    const secureCtx = fakeContext()
    await secure.server(secureCtx)
    assert.deepEqual(secure.authCalls, [secureCtx.client])

    const plain = buildServer(buildConfig(), { secure: false })
    await plain.server(fakeContext())
    assert.deepEqual(plain.authCalls, [])
})

test("disabled config is a no-op bootstrap", async () => {
    const h = buildServer(buildConfig({ enabled: false }))

    const hooks = await h.server(fakeContext())

    assert.deepEqual(hooks, {})
    assert.deepEqual(h.logger.entries, [])
    assert.deepEqual(h.startCalls, [])
    assert.deepEqual(h.prompts.constructed, [])
})

test("a bootstrap Error reaches the non-debug-gated sink and is rethrown unchanged", async () => {
    const config = buildConfig()
    assert.equal(config.debug, false)
    const thrown = new Error("update bootstrap exploded")
    const reported: unknown[] = []
    const h = buildServer(config, {
        startAutoUpdate: () => {
            throw thrown
        },
        reportBootstrapError: (error) => {
            reported.push(error)
        },
    })

    let rethrown: unknown
    await assert.rejects(h.server(fakeContext()), (error) => {
        rethrown = error
        return true
    })

    assert.equal(rethrown, thrown)
    assert.deepEqual(reported, [thrown])
    assert.deepEqual(h.logger.constructedWith, [false])
    assert.deepEqual(
        h.logger.entries.filter((entry) => entry.level === "error"),
        [
            {
                level: "error",
                message: "DCP bootstrap failed",
                extra: { error: "update bootstrap exploded" },
            },
        ],
    )
    assert.equal(h.startCalls.length, 1)
})

test("a non-Error bootstrap rejection is rethrown by identity through the sink", async () => {
    const thrown = "plain failure"
    const reported: unknown[] = []
    const h = buildServer(buildConfig(), {
        startAutoUpdate: () => {
            throw thrown
        },
        reportBootstrapError: (error) => {
            reported.push(error)
        },
    })

    let rethrown: unknown
    await assert.rejects(h.server(fakeContext()), (error) => {
        rethrown = error
        return true
    })

    assert.equal(rethrown, thrown)
    assert.deepEqual(reported, [thrown])
})

test("a throwing sink cannot replace a noncoercible bootstrap rejection", async () => {
    const thrown = Object.create(null)
    const events: string[] = []
    const reported: unknown[] = []
    const h = buildServer(buildConfig(), {
        events,
        startAutoUpdate: () => {
            throw thrown
        },
        reportBootstrapError: (error) => {
            events.push("sink")
            reported.push(error)
            throw new Error("sink exploded")
        },
    })

    let rethrown: unknown
    await assert.rejects(h.server(fakeContext()), (error) => {
        rethrown = error
        return true
    })

    assert.equal(rethrown, thrown)
    assert.deepEqual(reported, [thrown])
    // The sink runs first, then the logger formats the noncoercible value
    // without letting String(error) replace the original rejection.
    assert.deepEqual(events, ["info:DCP initialized", "sink", "error:DCP bootstrap failed"])
    assert.deepEqual(
        h.logger.entries.filter((entry) => entry.level === "error"),
        [
            {
                level: "error",
                message: "DCP bootstrap failed",
                extra: { error: "[object Object]" },
            },
        ],
    )
})

test("a rejection with throwing primitive and toStringTag conversions is rethrown by identity", async () => {
    const thrown = Object.create(null)
    Object.defineProperty(thrown, Symbol.toStringTag, {
        get(): never {
            throw new Error("toStringTag exploded")
        },
    })
    const reported: unknown[] = []
    const h = buildServer(buildConfig(), {
        startAutoUpdate: () => {
            throw thrown
        },
        reportBootstrapError: (error) => {
            reported.push(error)
        },
    })

    let rethrown: unknown
    await assert.rejects(h.server(fakeContext()), (error) => {
        rethrown = error
        return true
    })

    assert.equal(rethrown, thrown)
    assert.deepEqual(reported, [thrown])
    // String(error) and Object.prototype.toString both throw; the formatter
    // must fall back to a literal instead of letting either replace the
    // original rejection.
    assert.deepEqual(
        h.logger.entries.filter((entry) => entry.level === "error"),
        [
            {
                level: "error",
                message: "DCP bootstrap failed",
                extra: { error: "Unknown bootstrap error" },
            },
        ],
    )
})

test("an Error whose message getter throws is rethrown by identity", async () => {
    const thrown = new Error("original message")
    Object.defineProperty(thrown, "message", {
        get(): never {
            throw new Error("message getter exploded")
        },
    })
    const reported: unknown[] = []
    const h = buildServer(buildConfig(), {
        startAutoUpdate: () => {
            throw thrown
        },
        reportBootstrapError: (error) => {
            reported.push(error)
        },
    })

    let rethrown: unknown
    await assert.rejects(h.server(fakeContext()), (error) => {
        rethrown = error
        return true
    })

    assert.equal(rethrown, thrown)
    assert.deepEqual(reported, [thrown])
    assert.deepEqual(
        h.logger.entries.filter((entry) => entry.level === "error"),
        [
            {
                level: "error",
                message: "DCP bootstrap failed",
                extra: { error: "Unknown bootstrap error" },
            },
        ],
    )
})

test("a throwing logger cannot replace the original bootstrap rejection", async () => {
    const thrown = new Error("update bootstrap exploded")
    const reported: unknown[] = []
    class ThrowingLogger {
        constructor(_enabled: boolean) {}
        info() {}
        debug() {}
        warn() {}
        error(): never {
            throw new Error("logger exploded")
        }
        async saveContext() {}
    }
    const h = buildServer(buildConfig(), {
        LoggerClass: ThrowingLogger as unknown as typeof Logger,
        startAutoUpdate: () => {
            throw thrown
        },
        reportBootstrapError: (error) => {
            reported.push(error)
        },
    })

    let rethrown: unknown
    await assert.rejects(h.server(fakeContext()), (error) => {
        rethrown = error
        return true
    })

    assert.equal(rethrown, thrown)
    assert.deepEqual(reported, [thrown])
})

test("the default bootstrap sink reports through the console while debug is disabled", async () => {
    const config = buildConfig()
    assert.equal(config.debug, false)
    const thrown = new Error("console bootstrap failure")
    const consoleError = mock.method(console, "error", () => {})

    try {
        const h = buildServer(config, {
            startAutoUpdate: () => {
                throw thrown
            },
        })
        await assert.rejects(h.server(fakeContext()), (error) => error === thrown)
        assert.deepEqual(h.logger.constructedWith, [false])
    } finally {
        consoleError.mock.restore()
    }

    assert.equal(consoleError.mock.callCount(), 1)
    assert.deepEqual(consoleError.mock.calls[0]?.arguments, ["DCP bootstrap failed:", thrown])
})

test("default export is the V2 plugin entry only", () => {
    assert.equal(opencodeDcp.id, "opencode-dcp")
    assert.equal(typeof opencodeDcp.setup, "function")
    assert.equal("server" in opencodeDcp, false)
})
