import assert from "node:assert/strict"
import test from "node:test"
import { createNodeLogScheduler, createSystemLogClock } from "../lib/logging/adapters"
import { createNodeLogFs, defaultLogFs } from "../lib/logging/fs"
import { createLoggingRuntime, resolvePluginLogging } from "../lib/logging/lifecycle"
import type { PluginLoggingPolicy } from "../lib/logging/lifecycle"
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

function pluginPolicy(overrides: Partial<PluginLoggingPolicy> = {}): PluginLoggingPolicy {
    return {
        level: "warn",
        dir: null,
        retentionDays: 7,
        maxFileMB: 8,
        maxTotalMB: 128,
        queueMB: 4,
        ...overrides,
    }
}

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
    assert.equal(resolvePluginLogging(pluginPolicy({ level: "debug" }), { runtime }), runtime)
})

test("resolvePluginLogging applies the resolved policy level to the plugin logger", async () => {
    const sink = memoryLogSink()
    const scheduler = manualScheduler()
    const runtime = resolvePluginLogging(pluginPolicy(), {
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

    const debugSink = memoryLogSink()
    const debugScheduler = manualScheduler()
    const debugRuntime = resolvePluginLogging(pluginPolicy({ level: "debug" }), {
        sink: debugSink.sink,
        clock: fixedClock(),
        scheduler: debugScheduler.scheduler,
        env: {},
        homedir: () => "/mem/home",
        pid: 1,
        instanceId: "server-1-debug",
    })
    debugRuntime.logger.debug("dcp.plugin.start")
    debugScheduler.runAll()
    await flushMicrotasks()
    assert.equal(debugSink.records()[0]?.level, "debug")

    const explicitSink = memoryLogSink()
    const explicitScheduler = manualScheduler()
    const explicit = resolvePluginLogging(pluginPolicy({ level: "debug" }), {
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

test("the policy directory, retention, rotation, and modes reach the sink", async () => {
    const mem = memoryLogFs()
    const clock = fixedClock()
    const scheduler = manualScheduler()
    const directory = "/mem/dcp-logs"
    // Seed one segment past a one-day retention and one recent segment above
    // a 1 KiB total budget; both must be pruned when the first record opens.
    mem.files.set(`${directory}/server-2025-01-01T00-00-00-000Z-1-expired.ndjson`, {
        content: "old\n",
        mode: 0o600,
        mtimeMs: FIXED_NOW - 2 * 24 * 60 * 60 * 1000,
    })
    mem.files.set(`${directory}/server-2025-01-01T00-00-00-000Z-1-large.ndjson`, {
        content: "x".repeat(2048),
        mode: 0o600,
        mtimeMs: FIXED_NOW,
    })
    const runtime = resolvePluginLogging(
        pluginPolicy({
            level: "debug",
            dir: directory,
            retentionDays: 1,
            maxFileMB: 0.0002,
            maxTotalMB: 0.001,
            queueMB: 1,
        }),
        {
            fs: mem.fs,
            clock,
            scheduler: scheduler.scheduler,
            env: {},
            homedir: () => "/mem/home",
            pid: 2,
            instanceId: "server-2-policy",
        },
    )
    for (let index = 0; index < 3; index += 1) {
        runtime.logger.debug("dcp.plugin.start")
        scheduler.runAll()
        await flushMicrotasks()
    }
    await runtime.close()

    assert.equal(mem.directories.get(directory), 0o700, "the policy directory is private")
    const segments = [...mem.files.keys()].filter((path) => path.startsWith(`${directory}/`))
    assert.ok(segments.length >= 2, "a small policy file budget rotates the segment")
    assert.equal(
        mem.files.has(`${directory}/server-2025-01-01T00-00-00-000Z-1-expired.ndjson`),
        false,
        "the retention budget prunes an expired segment",
    )
    assert.equal(
        mem.files.has(`${directory}/server-2025-01-01T00-00-00-000Z-1-large.ndjson`),
        false,
        "the total budget prunes an oversized segment",
    )
    for (const path of segments) {
        assert.match(path, /\/server-.*\.ndjson$/)
        assert.equal(mem.files.get(path)?.mode, 0o600, "each segment is private")
    }
})

test("the policy queue budget bounds the writer and drops debug first", async () => {
    const sink = memoryLogSink()
    const scheduler = manualScheduler()
    const runtime = resolvePluginLogging(pluginPolicy({ level: "debug", queueMB: 0.0004 }), {
        limits: { warnReserveBytes: 0 },
        sink: sink.sink,
        clock: fixedClock(),
        scheduler: scheduler.scheduler,
        env: {},
        homedir: () => "/mem/home",
        pid: 3,
        instanceId: "server-3-queue",
    })
    runtime.logger.debug("dcp.plugin.start")
    runtime.logger.debug("dcp.plugin.start")
    runtime.logger.debug("dcp.plugin.start")
    scheduler.runAll()
    await flushMicrotasks()
    scheduler.runAll()
    await flushMicrotasks()
    await runtime.close()

    const records = sink.records()
    assert.equal(records.filter((record) => record.level === "debug").length, 2)
    assert.equal(
        records.filter((record) => record.event === "dcp.logging.dropped").length,
        1,
        "the dropped debug record is coalesced into one summary",
    )
})

test("a null policy directory uses XDG_STATE_HOME and an option overrides it", async () => {
    const defaultMem = memoryLogFs()
    const defaultScheduler = manualScheduler()
    const defaultRuntime = resolvePluginLogging(pluginPolicy({ level: "debug", dir: null }), {
        fs: defaultMem.fs,
        clock: fixedClock(),
        scheduler: defaultScheduler.scheduler,
        env: { XDG_STATE_HOME: "/mem/state-home" },
        homedir: () => "/mem/home",
        pid: 5,
        instanceId: "server-5-default",
    })
    defaultRuntime.logger.debug("dcp.plugin.start")
    defaultScheduler.runAll()
    await flushMicrotasks()
    await defaultRuntime.close()
    assert.ok(
        [...defaultMem.files.keys()].some((path) =>
            path.startsWith("/mem/state-home/opencode/dcp/logs/"),
        ),
        "the default directory comes from the XDG state home",
    )

    const overrideMem = memoryLogFs()
    const overrideScheduler = manualScheduler()
    const overrideRuntime = resolvePluginLogging(
        pluginPolicy({ level: "debug", dir: "/mem/policy-logs" }),
        {
            directory: "/mem/injected-logs",
            fs: overrideMem.fs,
            clock: fixedClock(),
            scheduler: overrideScheduler.scheduler,
            env: {},
            homedir: () => "/mem/home",
            pid: 6,
            instanceId: "server-6-override",
        },
    )
    overrideRuntime.logger.debug("dcp.plugin.start")
    overrideScheduler.runAll()
    await flushMicrotasks()
    await overrideRuntime.close()
    assert.ok(
        [...overrideMem.files.keys()].some((path) => path.startsWith("/mem/injected-logs/")),
        "an injected directory wins over the policy",
    )
})

test("resolvePluginLogging with no options resolves a default runtime", async () => {
    const runtime = resolvePluginLogging(pluginPolicy())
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
    const runtime = resolvePluginLogging(pluginPolicy({ level: "debug" }), {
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
