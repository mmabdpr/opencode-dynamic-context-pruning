import assert from "node:assert/strict"
import test from "node:test"
import { createNodeLogScheduler, createSystemLogClock } from "../lib/logging/adapters"
import { createNodeLogFs, defaultLogFs } from "../lib/logging/fs"
import { createLoggingRuntime, resolvePluginLogging } from "../lib/logging/lifecycle"
import type { LogFs, NodeLogFsModule } from "../lib/logging/fs"
import {
    FIXED_NOW,
    fixedClock,
    flushMicrotasks,
    manualScheduler,
    memoryLogFs,
    memoryLogSink,
} from "./helpers/logging"

test("the system clock adapter delegates to injected globals", () => {
    const clock = createSystemLogClock({ now: () => FIXED_NOW })
    assert.equal(clock.now(), FIXED_NOW)

    // The default global binding is selected without invoking the real wall
    // clock, so coverage never depends on host time.
    const defaultClock = createSystemLogClock()
    assert.equal(typeof defaultClock.now, "function")
})

test("the Node scheduler adapter delegates schedule and cancel", () => {
    const scheduled: Array<{ callback: () => void; delayMs: number }> = []
    const cancelled: unknown[] = []
    const handle = { token: true }
    const scheduler = createNodeLogScheduler({
        setTimeout: (callback, delayMs) => {
            scheduled.push({ callback, delayMs })
            return handle
        },
        clearTimeout: (value) => {
            cancelled.push(value)
        },
    })
    let fired = 0
    const returned = scheduler.schedule(() => {
        fired += 1
    }, 25)
    assert.equal(returned, handle)
    scheduled[0]?.callback()
    assert.equal(fired, 1)
    assert.equal(scheduled[0]?.delayMs, 25)

    scheduler.cancel(returned)
    assert.deepEqual(cancelled, [handle])

    // The default global binding is selected without scheduling a real timer.
    const defaultScheduler = createNodeLogScheduler()
    assert.equal(typeof defaultScheduler.schedule, "function")
})

test("the Node filesystem adapter delegates every operation", async () => {
    const calls: Array<{ method: string; args: unknown[] }> = []
    const io: NodeLogFsModule = {
        async mkdir(...args: [string, { recursive: true; mode: number }]) {
            calls.push({ method: "mkdir", args })
        },
        async chmod(...args: [string, number]) {
            calls.push({ method: "chmod", args })
        },
        async appendFile(...args: [string, string, { mode: number; flag: "a" }]) {
            calls.push({ method: "appendFile", args })
        },
        async rename(...args: [string, string]) {
            calls.push({ method: "rename", args })
        },
        async realpath(...args: [string]) {
            calls.push({ method: "realpath", args })
            return args[0]
        },
        async stat(...args: [string]) {
            calls.push({ method: "stat", args })
            return { size: 3, mtimeMs: 7, mode: 0o600 }
        },
        async readdir(...args: [string]) {
            calls.push({ method: "readdir", args })
            return ["a.ndjson"]
        },
        async unlink(...args: [string]) {
            calls.push({ method: "unlink", args })
        },
    }
    const fs = createNodeLogFs(io)
    await fs.mkdir("/logs", { recursive: true, mode: 0o700 })
    await fs.chmod("/logs", 0o700)
    await fs.appendFile("/logs/a", "x", { mode: 0o600, flag: "a" })
    await fs.rename("/logs/a.open", "/logs/a")
    assert.equal(await fs.realpath("/logs/a"), "/logs/a")
    assert.deepEqual(await fs.stat("/logs/a"), { size: 3, mtimeMs: 7, mode: 0o600 })
    assert.deepEqual(await fs.readdir("/logs"), ["a.ndjson"])
    await fs.unlink("/logs/a")
    assert.deepEqual(
        calls.map((call) => call.method),
        ["mkdir", "chmod", "appendFile", "rename", "realpath", "stat", "readdir", "unlink"],
    )
})

test("a logging runtime composes an injected sink, clock, and scheduler", async () => {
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
        pid: 9,
        random: () => "rand",
    })
    runtime.logger.info("dcp.plugin.start")
    scheduler.runAll()
    await flushMicrotasks()

    const [record] = sink.records()
    assert.ok(record)
    assert.equal(record.instanceId, "server-9-rand")
    assert.equal(record.ts, FIXED_NOW)
    assert.equal(record.pid, 9)

    await runtime.close()
    assert.equal(sink.closeCalls(), 1)
})

test("an explicit instance id wins over the generated one", async () => {
    const sink = memoryLogSink()
    const runtime = createLoggingRuntime({
        level: "info",
        role: "worker",
        component: "plugin",
        instanceId: "server-1-explicit",
        sink: sink.sink,
        clock: fixedClock(),
        scheduler: manualScheduler().scheduler,
        env: {},
        homedir: () => "/mem/home",
        pid: 1,
    })
    runtime.logger.info("dcp.plugin.start")
    await runtime.close()
    const [record] = sink.records()
    assert.equal(record?.instanceId, "server-1-explicit")
    assert.equal(record?.role, "worker")
})

test("a default runtime constructs adapters lazily and closes without touching disk", async () => {
    const runtime = createLoggingRuntime({
        level: "off",
        role: "server",
        component: "plugin",
        env: { XDG_STATE_HOME: "/mem/state" },
        homedir: () => "/mem/home",
    })
    await runtime.close()
})

test("the fully default runtime resolves real process adapters", async () => {
    const runtime = createLoggingRuntime({ level: "off", role: "server", component: "plugin" })
    await runtime.close()
})

test("resolvePluginLogging returns an injected runtime untouched", () => {
    const sink = memoryLogSink()
    const runtime = createLoggingRuntime({
        level: "error",
        role: "server",
        component: "plugin",
        sink: sink.sink,
        clock: fixedClock(),
        scheduler: manualScheduler().scheduler,
        env: {},
        homedir: () => "/mem/home",
        pid: 1,
        instanceId: "server-1-injected",
    })
    assert.equal(resolvePluginLogging(false, { runtime }), runtime)
})

test("resolvePluginLogging maps the legacy debug flag to the warn default", async () => {
    const sink = memoryLogSink()
    const scheduler = manualScheduler()
    const runtime = resolvePluginLogging(false, {
        sink: sink.sink,
        clock: fixedClock(),
        scheduler: scheduler.scheduler,
        env: {},
        homedir: () => "/mem/home",
        pid: 1,
        instanceId: "server-1-warn",
    })
    runtime.logger.info("dcp.plugin.start")
    runtime.logger.debug("dcp.plugin.start")
    scheduler.runAll()
    await flushMicrotasks()
    assert.deepEqual(sink.records(), [], "warn is the production default")

    const secondSink = memoryLogSink()
    const secondScheduler = manualScheduler()
    const debugRuntime = resolvePluginLogging(true, {
        sink: secondSink.sink,
        clock: fixedClock(),
        scheduler: secondScheduler.scheduler,
        env: {},
        homedir: () => "/mem/home",
        pid: 1,
        instanceId: "server-1-debug",
    })
    debugRuntime.logger.debug("dcp.plugin.start")
    secondScheduler.runAll()
    await flushMicrotasks()
    assert.equal(secondSink.records()[0]?.level, "debug")

    const explicitSink = memoryLogSink()
    const explicitScheduler = manualScheduler()
    const explicit = resolvePluginLogging(true, {
        level: "error",
        sink: explicitSink.sink,
        clock: fixedClock(),
        scheduler: explicitScheduler.scheduler,
        env: {},
        homedir: () => "/mem/home",
        pid: 1,
        instanceId: "server-1-error",
    })
    explicit.logger.warn("dcp.plugin.start")
    explicitScheduler.runAll()
    await flushMicrotasks()
    assert.deepEqual(explicitSink.records(), [], "the explicit level wins")
})

test("resolvePluginLogging with no options resolves a default runtime", async () => {
    const runtime = resolvePluginLogging(false)
    await runtime.close()
})

test("the default filesystem adapter is exported for the composition root", () => {
    const fs: LogFs = defaultLogFs
    assert.equal(typeof fs.appendFile, "function")
})

test("creation is fail-open when home resolution throws", async () => {
    const runtime = createLoggingRuntime({
        level: "debug",
        role: "server",
        component: "plugin",
        env: {},
        homedir: () => {
            throw new Error("home failure")
        },
    })

    assert.equal(runtime.logger.level, "off")
    assert.equal(runtime.logger.isEnabled("error"), false)
    assert.doesNotThrow(() => runtime.logger.error("dcp.plugin.start"))
    assert.doesNotThrow(() => runtime.logger.warn("dcp.plugin.start"))
    assert.doesNotThrow(() => runtime.logger.info("dcp.plugin.start"))
    assert.doesNotThrow(() => runtime.logger.debug("dcp.plugin.start"))
    assert.equal(runtime.logger.child({ sessionId: "ses_abc" }), runtime.logger)
    await runtime.close()
})

test("plugin resolution is fail-open when instance id generation throws", async () => {
    const runtime = resolvePluginLogging(true, {
        env: {},
        homedir: () => "/mem/home",
        pid: 4,
        random: () => {
            throw new Error("random failure")
        },
    })

    assert.equal(runtime.logger.level, "off")
    assert.equal(runtime.logger.isEnabled("debug"), false)
    await runtime.close()
})
