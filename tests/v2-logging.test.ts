import assert from "node:assert/strict"
import test from "node:test"
import type { ConfigOptions } from "../lib/config"
import type { OobSessionLock } from "../lib/compress/oob-lock"
import { createLoggingRuntime } from "../lib/logging/lifecycle"
import type { StructuredLogger } from "../lib/logging/logger"
import type { LoggerDependencies } from "../lib/logger"
import type { PromptStoreOptions } from "../lib/prompts/store"
import type { StorageIo, StorageOptions } from "../lib/state"
import { setup, type SetupOptions } from "../lib/v2"
import {
    fixedClock,
    manualScheduler,
    memoryLogSink,
    type MemoryLogSink,
    type ManualScheduler,
} from "./helpers/logging"

/**
 * Lifecycle contract for the structured logger: setup publishes metadata-only
 * start/stop events and dispose closes the writer, while the context hook
 * emits exactly one aggregate summary event. Every effect is injected.
 */

const DIRECTORY = "/mem/v2-logging"
const SESSION_ID = "ses_v2_logging"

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
            throw new Error("logging tests must not acquire the OOB lock")
        },
    }
}

function memoryStorageIo(): StorageIo {
    const files = new Map<string, string>()
    return {
        existsSync: (path) => files.has(path),
        mkdir: async () => {},
        readFile: async (path) => {
            const content = files.get(path)
            if (content === undefined) {
                const error = new Error("ENOENT") as NodeJS.ErrnoException
                error.code = "ENOENT"
                throw error
            }
            return content
        },
        writeFile: async (path, content) => {
            files.set(path, content)
        },
        readdir: async () => [],
        renameSync: (from, to) => {
            const content = files.get(from)
            if (content === undefined) throw new Error("ENOENT")
            files.delete(from)
            files.set(to, content)
        },
        unlink: async (path) => {
            files.delete(path)
        },
    }
}

function storageSeam(): StorageOptions {
    return { baseDir: "/mem/state", io: memoryStorageIo(), now: () => 1 }
}

function loggingHarness() {
    const hooks = new Map<string, (event: any) => Promise<unknown>>()
    const session = {
        id: SESSION_ID,
        agent: "build",
        model: { providerID: "provider", id: "model" },
        location: { directory: DIRECTORY, workspaceID: "ws-1" },
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
    }
    let contextEntries: unknown[] = []
    let rpcHandlers: Record<string, (input: unknown) => Promise<unknown>> | undefined

    const ctx = {
        app: { name: "test", version: "0", channel: "test" },
        location: {
            directory: DIRECTORY,
            workspaceID: "ws-1",
            project: { id: "project-1", directory: DIRECTORY, canonical: DIRECTORY },
        },
        model: {
            transform: async (callback: (editor: { list(): unknown[] }) => void) => {
                callback({ list: () => [] })
                return { dispose: async () => {} }
            },
        },
        session: {
            hook: async (name: string, callback: (event: any) => Promise<unknown>) => {
                hooks.set(name, callback)
                return { dispose: async () => {} }
            },
            get: async ({ sessionID }: { sessionID: string }) => {
                if (sessionID !== SESSION_ID) throw new Error(`unknown session ${sessionID}`)
                return session
            },
            context: async ({ sessionID }: { sessionID: string }) => {
                if (sessionID !== SESSION_ID) throw new Error(`unknown session ${sessionID}`)
                return contextEntries
            },
            create: async () => ({ id: "child-1" }),
            wait: async () => {},
            prompt: async () => {},
            synthetic: async () => {},
            interrupt: async () => {},
        },
        agent: {
            get: async ({ agentID }: { agentID: string }) => ({
                data: {
                    id: agentID,
                    permissions: [{ action: "compress", resource: "*", effect: "allow" }],
                },
            }),
        },
        permission: {
            assert: async () => {},
        },
        command: {
            transform: async (callback: (editor: { add(entry: unknown): void }) => void) => {
                callback({ add: () => {} })
                return { dispose: async () => {} }
            },
        },
        tool: {
            transform: async (callback: (editor: { add(entry: unknown): void }) => void) => {
                callback({ add: () => {} })
                return { dispose: async () => {} }
            },
        },
        rpc: {
            register: async (_definition: unknown, registered: Record<string, unknown>) => {
                assert.ok(registered)
                rpcHandlers = registered as Record<string, (input: unknown) => Promise<unknown>>
                return {
                    events: { emit: async () => {} },
                    dispose: async () => {},
                }
            },
        },
    }

    return {
        ctx,
        hooks,
        get rpcHandlers() {
            assert.ok(rpcHandlers, "RPC handlers were registered")
            return rpcHandlers
        },
        setContextEntries(entries: unknown[]) {
            contextEntries = entries
        },
    }
}

interface LoggingSeams {
    sink: MemoryLogSink
    scheduler: ManualScheduler
}

function loggingRuntime(closing?: { closed: boolean }) {
    const sink = memoryLogSink()
    const scheduler = manualScheduler()
    const runtime = createLoggingRuntime({
        level: "info",
        role: "server",
        component: "plugin",
        sink: sink.sink,
        clock: fixedClock(),
        scheduler: scheduler.scheduler,
        env: {},
        homedir: () => "/mem/home",
        pid: 3,
        instanceId: "server-3-test",
    })
    const originalClose = runtime.close.bind(runtime)
    runtime.close = async () => {
        if (closing) closing.closed = true
        await originalClose()
    }
    return { runtime, sink, scheduler }
}

function setupOptions(
    logging: ReturnType<typeof loggingRuntime>,
    overrides: Partial<SetupOptions> = {},
): SetupOptions {
    return {
        config: configSeam(),
        logger: loggerSeam(),
        prompts: promptSeam(),
        storage: storageSeam(),
        lock: lockSeam(),
        now: () => 1_000,
        logging: { runtime: logging.runtime },
        ...overrides,
    }
}

async function flush(seams: LoggingSeams): Promise<void> {
    for (let attempt = 0; attempt < 4; attempt += 1) {
        seams.scheduler.runAll()
        await new Promise((resolve) => setImmediate(resolve))
        if (seams.scheduler.pending() === 0) return
    }
}

test("setup emits one start event and dispose emits one stop event", async () => {
    const h = loggingHarness()
    const logging = loggingRuntime()
    let disposed = false
    const cleanup = await setup(
        h.ctx as never,
        setupOptions(logging, {
            logging: {
                runtime: {
                    logger: logging.runtime.logger,
                    close: async () => {
                        disposed = true
                        await logging.runtime.close()
                    },
                },
            },
        }),
    )
    try {
        await flush(logging)
        assert.equal(disposed, false)
        const starts = logging.sink
            .records()
            .filter((record) => record.event === "dcp.plugin.start")
        assert.equal(starts.length, 1)
        assert.equal(starts[0]?.component, "plugin")
        assert.equal(starts[0]?.role, "server")
        assert.equal(starts[0]?.instanceId, "server-3-test")
        assert.equal(starts[0]?.outcome, "started")
    } finally {
        await (cleanup as () => void)()
    }

    await flush(logging)
    const stops = logging.sink.records().filter((record) => record.event === "dcp.plugin.stop")
    assert.equal(stops.length, 1)
    assert.equal(stops[0]?.outcome, "completed")
    assert.equal(disposed, true)
    assert.equal(logging.sink.closeCalls(), 1)
})

test("the context hook emits one aggregate summary event with counts", async () => {
    const h = loggingHarness()
    const logging = loggingRuntime()
    const cleanup = await setup(h.ctx as never, setupOptions(logging))
    try {
        const hook = h.hooks.get("context")
        assert.ok(hook)

        await hook({
            sessionID: SESSION_ID,
            agent: "build",
            model: { providerID: "provider", id: "model" },
            system: [],
            messages: [],
            tools: {},
        })
        await flush(logging)

        h.setContextEntries([{ id: "msg_user", type: "user", text: "hello", time: { created: 1 } }])
        await hook({
            sessionID: SESSION_ID,
            agent: "build",
            model: { providerID: "provider", id: "model" },
            system: [{ type: "text", text: "system" }],
            messages: [{ id: "msg_user", role: "user", content: [{ type: "text", text: "hi" }] }],
            tools: {},
        })
        await flush(logging)

        const summaries = logging.sink
            .records()
            .filter((record) => record.event === "dcp.context.summary")
        assert.equal(summaries.length, 2, "one summary per context hook run")
        assert.equal(summaries[0]?.sessionId, SESSION_ID)
        assert.deepEqual(summaries[0]?.counts, { messages: 0, parts: 0 })
        assert.deepEqual(summaries[1]?.counts, { messages: 1, parts: 1 })
        for (const record of logging.sink.records()) {
            assert.equal(JSON.stringify(record).includes("hello"), false)
            assert.equal(JSON.stringify(record).includes("hi"), false)
        }
    } finally {
        await (cleanup as () => void)()
    }
})

test("status and snapshot RPCs emit one metadata-only completion each", async () => {
    const h = loggingHarness()
    const logging = loggingRuntime()
    const cleanup = await setup(h.ctx as never, setupOptions(logging))
    try {
        const status = await h.rpcHandlers.status({})
        assert.equal(typeof (status as { enabled?: unknown }).enabled, "boolean")

        const snapshot = await h.rpcHandlers.snapshot({ sessionID: SESSION_ID })
        assert.equal(typeof snapshot, "object")
        await flush(logging)

        const completes = logging.sink
            .records()
            .filter((record) => record.event === "dcp.rpc.complete")
        assert.equal(completes.length, 2)
        assert.deepEqual(
            completes.map((record) => ({
                opId: record.opId,
                outcome: record.outcome,
                sessionId: record.sessionId,
                reason: record.reason,
            })),
            [
                {
                    opId: "op-rpc-status",
                    outcome: "completed",
                    sessionId: undefined,
                    reason: undefined,
                },
                {
                    opId: "op-rpc-snapshot",
                    outcome: "completed",
                    sessionId: SESSION_ID,
                    reason: undefined,
                },
            ],
        )
        for (const record of completes) {
            assert.equal(typeof record.durationMs, "number")
            assert.ok((record.durationMs as number) >= 0)
            const encoded = JSON.stringify(record)
            assert.equal(encoded.includes(DIRECTORY), false)
            assert.equal(encoded.includes("hello"), false)
            assert.equal(encoded.includes("opencode-dynamic"), false)
        }
    } finally {
        await (cleanup as () => void)()
    }
})

test("state persistence shares the injected logger through the storage seam", async () => {
    const h = loggingHarness()
    const logging = loggingRuntime()
    const cleanup = await setup(h.ctx as never, setupOptions(logging))
    try {
        await h.rpcHandlers.manual({ sessionID: SESSION_ID, enabled: true })
        await flush(logging)

        const loads = logging.sink.records().filter((record) => record.event === "dcp.state.load")
        const saves = logging.sink.records().filter((record) => record.event === "dcp.state.save")
        assert.deepEqual(
            loads.map((record) => ({
                sessionId: record.sessionId,
                outcome: record.outcome,
                reason: record.reason,
            })),
            [{ sessionId: SESSION_ID, outcome: "skipped", reason: "not_found" }],
        )
        assert.deepEqual(
            saves.map((record) => ({
                sessionId: record.sessionId,
                outcome: record.outcome,
                counts: record.counts,
            })),
            [{ sessionId: SESSION_ID, outcome: "completed", counts: { tokens: 0 } }],
        )
        for (const record of [...loads, ...saves]) {
            const encoded = JSON.stringify(record)
            assert.equal(encoded.includes(DIRECTORY), false)
            assert.equal(encoded.includes("/mem/state"), false)
        }
    } finally {
        await (cleanup as () => void)()
    }
})

test("a failing RPC records a fixed internal reason without the raw error", async () => {
    const h = loggingHarness()
    const logging = loggingRuntime()
    const cleanup = await setup(h.ctx as never, setupOptions(logging))
    try {
        await assert.rejects(
            h.rpcHandlers.snapshot({ sessionID: "ses_missing" }),
            /unknown session ses_missing/,
        )
        await flush(logging)

        const completes = logging.sink
            .records()
            .filter((record) => record.event === "dcp.rpc.complete")
        assert.equal(completes.length, 1)
        assert.equal(completes[0]?.opId, "op-rpc-snapshot")
        assert.equal(completes[0]?.outcome, "failed")
        assert.equal(completes[0]?.reason, "internal")
        assert.equal(completes[0]?.sessionId, "ses_missing")
        assert.equal(JSON.stringify(completes[0]).includes("unknown session"), false)
    } finally {
        await (cleanup as () => void)()
    }
})

test("a refused compress RPC records its failure outcome, never completed", async () => {
    const h = loggingHarness()
    const logging = loggingRuntime()
    const cleanup = await setup(h.ctx as never, setupOptions(logging))
    try {
        const refuse = h.rpcHandlers.compress as (
            input: unknown,
            context: { error: (type: string, message: string, data: unknown) => unknown },
        ) => Promise<{ type?: string }>
        const refusal = await refuse(
            { sessionID: "ses_missing" },
            { error: (type, message, data) => ({ type, message, data }) },
        )
        assert.equal(refusal.type, "runFailed")
        await flush(logging)

        const completes = logging.sink
            .records()
            .filter((record) => record.event === "dcp.rpc.complete")
        assert.equal(completes.length, 1)
        assert.equal(completes[0]?.opId, "op-rpc-compress")
        assert.equal(completes[0]?.outcome, "failed")
        assert.equal(completes[0]?.reason, "internal")
        assert.equal(completes[0]?.sessionId, "ses_missing")
    } finally {
        await (cleanup as () => void)()
    }
})

test("RPC boundaries emit nothing when info is disabled", async () => {
    const h = loggingHarness()
    const events: string[] = []
    const disabled: StructuredLogger = {
        level: "warn",
        isEnabled: () => false,
        error: () => {},
        warn: () => {},
        info: (event) => events.push(event),
        debug: () => {},
        child: () => disabled,
        close: async () => {},
    }
    const cleanup = await setup(h.ctx as never, {
        config: configSeam(),
        logger: loggerSeam(),
        prompts: promptSeam(),
        storage: storageSeam(),
        lock: lockSeam(),
        now: () => 1_000,
        logging: { runtime: { logger: disabled, close: async () => {} } },
    })
    try {
        await h.rpcHandlers.status({})
        assert.deepEqual(events, ["dcp.plugin.start"], "no RPC fields were built")
    } finally {
        await (cleanup as () => void)()
    }
    assert.deepEqual(events, ["dcp.plugin.start", "dcp.plugin.stop"])
})

test("a setup without an injected runtime resolves the production warn default", async () => {
    const h = loggingHarness()
    const cleanup = await setup(h.ctx as never, {
        config: configSeam(),
        logger: loggerSeam(),
        prompts: promptSeam(),
        storage: storageSeam(),
        lock: lockSeam(),
        now: () => 1_000,
        logging: { level: "off" },
    })
    try {
        await (cleanup as () => void)()
    } catch (error) {
        assert.fail(`cleanup must not throw: ${String(error)}`)
    }
})

test("the context hook neither scans nor emits when info is disabled", async () => {
    const h = loggingHarness()
    const events: string[] = []
    const disabled: StructuredLogger = {
        level: "warn",
        isEnabled: () => false,
        error: () => {},
        warn: () => {},
        info: (event) => events.push(event),
        debug: () => {},
        child: () => disabled,
        close: async () => {},
    }
    const cleanup = await setup(h.ctx as never, {
        config: configSeam(),
        logger: loggerSeam(),
        prompts: promptSeam(),
        storage: storageSeam(),
        lock: lockSeam(),
        now: () => 1_000,
        logging: { runtime: { logger: disabled, close: async () => {} } },
    })
    try {
        assert.deepEqual(events, ["dcp.plugin.start"])
        const hook = h.hooks.get("context")
        assert.ok(hook)
        h.setContextEntries([{ id: "msg_user", type: "user", text: "hello", time: { created: 1 } }])
        await hook({
            sessionID: SESSION_ID,
            agent: "build",
            model: { providerID: "provider", id: "model" },
            system: [],
            messages: [{ id: "msg_user", role: "user", content: [{ type: "text", text: "hi" }] }],
            tools: {},
        })
        assert.deepEqual(events, ["dcp.plugin.start"], "no context fields were built")
    } finally {
        await (cleanup as () => void)()
    }
    assert.deepEqual(events, ["dcp.plugin.start", "dcp.plugin.stop"])
})
