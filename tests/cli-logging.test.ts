import assert from "node:assert/strict"
import test from "node:test"
import {
    DEFAULT_CLI_CONFIG,
    DEFAULT_CLI_LOGGING,
    createCliLoggingRuntime,
    loadCliConfig,
    resolveCliLoggingConfig,
} from "../cli/config"
import {
    fixedClock,
    flushMicrotasks,
    manualScheduler,
    memoryLogFs,
    memoryLogSink,
} from "./helpers/logging"

function fakeFs(files: Record<string, string>): {
    readFile(path: string, encoding: "utf8"): Promise<string>
    reads: string[]
} {
    const reads: string[] = []
    return {
        reads,
        async readFile(path) {
            reads.push(path)
            const content = files[path]
            if (content === undefined) {
                throw new Error(`ENOENT: ${path}`)
            }
            return content
        },
    }
}

function policy(
    overrides: Partial<ReturnType<typeof resolveCliLoggingConfig>> = {},
): ReturnType<typeof resolveCliLoggingConfig> {
    return {
        level: "debug",
        dir: null,
        retentionDays: 7,
        maxFileMB: 8,
        maxTotalMB: 128,
        queueMB: 4,
        ...overrides,
    }
}

test("the default CLI config carries the documented logging policy", () => {
    assert.deepEqual(DEFAULT_CLI_CONFIG.logging, DEFAULT_CLI_LOGGING)
    assert.deepEqual(DEFAULT_CLI_LOGGING, {
        level: null,
        dir: null,
        retentionDays: 7,
        maxFileMB: 8,
        maxTotalMB: 128,
        queueMB: 4,
    })
})

test("loadCliConfig parses and merges the logging section across layers", async () => {
    const result = await loadCliConfig({
        fs: fakeFs({
            "/xdg/opencode/dcp.jsonc": JSON.stringify({
                debug: true,
                logging: { level: "info", dir: "/logs", retentionDays: 2 },
            }),
            "/work/.opencode/dcp.json": JSON.stringify({
                logging: { level: "error", maxFileMB: 16, maxTotalMB: 64, queueMB: 2 },
            }),
        }),
        env: { XDG_CONFIG_HOME: "/xdg" },
        homeDir: "/home/user",
        cwd: "/work",
    })

    assert.equal(result.debug, true)
    assert.deepEqual(result.logging, {
        level: "error",
        dir: "/logs",
        retentionDays: 2,
        maxFileMB: 16,
        maxTotalMB: 64,
        queueMB: 2,
    })
})

test("loadCliConfig ignores invalid logging values and keeps defaults", async () => {
    const invalid: Array<Record<string, unknown>> = [
        { logging: 1 },
        { logging: null },
        { logging: [] },
        { logging: { level: "verbose" } },
        { logging: { level: null } },
        { logging: { dir: 42 } },
        { logging: { retentionDays: 0 } },
        { logging: { maxFileMB: "8" } },
        { logging: { maxTotalMB: -1 } },
        { logging: { queueMB: null } },
    ]
    for (const data of invalid) {
        const result = await loadCliConfig({
            fs: fakeFs({
                "/home/user/.config/opencode/dcp.jsonc": JSON.stringify(data),
            }),
            env: {},
            homeDir: "/home/user",
            cwd: "/",
        })
        assert.deepEqual(result.logging, DEFAULT_CLI_LOGGING, JSON.stringify(data))
    }
})

test("loadCliConfig accepts a null directory and explicit off level", async () => {
    const result = await loadCliConfig({
        fs: fakeFs({
            "/home/user/.config/opencode/dcp.jsonc": JSON.stringify({
                logging: { level: "off", dir: null },
            }),
        }),
        env: {},
        homeDir: "/home/user",
        cwd: "/",
    })
    assert.equal(result.logging.level, "off")
    assert.equal(result.logging.dir, null)
})

test("resolveCliLoggingConfig applies env > logging.level > legacy debug > warn", () => {
    assert.equal(resolveCliLoggingConfig(DEFAULT_CLI_CONFIG, {}).level, "warn")
    assert.equal(resolveCliLoggingConfig({ ...DEFAULT_CLI_CONFIG, debug: true }, {}).level, "debug")
    assert.equal(
        resolveCliLoggingConfig(
            {
                debug: true,
                logging: { ...DEFAULT_CLI_LOGGING, level: "info" },
            },
            {},
        ).level,
        "info",
    )
    assert.equal(
        resolveCliLoggingConfig(
            { debug: false, logging: { ...DEFAULT_CLI_LOGGING, level: "info" } },
            { DCP_LOG_LEVEL: "off" },
        ).level,
        "off",
    )
    assert.equal(
        resolveCliLoggingConfig(
            { debug: false, logging: { ...DEFAULT_CLI_LOGGING, level: "info" } },
            { DCP_LOG_LEVEL: " loud " },
        ).level,
        "info",
    )
    assert.equal(
        resolveCliLoggingConfig(
            { debug: true, logging: { ...DEFAULT_CLI_LOGGING } },
            { DCP_LOG_LEVEL: "  " },
        ).level,
        "debug",
    )
})

test("resolveCliLoggingConfig picks the environment directory over config", () => {
    const configured = { ...DEFAULT_CLI_CONFIG, logging: { ...DEFAULT_CLI_LOGGING, dir: "/cfg" } }
    assert.equal(resolveCliLoggingConfig(configured, { DCP_LOG_DIR: " /env " }).dir, "/env")
    assert.equal(resolveCliLoggingConfig(configured, { DCP_LOG_DIR: "   " }).dir, "/cfg")
    assert.equal(
        resolveCliLoggingConfig(
            { ...DEFAULT_CLI_CONFIG, logging: { ...DEFAULT_CLI_LOGGING, dir: "  " } },
            {},
        ).dir,
        null,
    )
    assert.equal(resolveCliLoggingConfig(DEFAULT_CLI_CONFIG, {}).dir, null)
})

test("createCliLoggingRuntime composes the owned logger with an injected sink", async () => {
    const sink = memoryLogSink()
    const clock = fixedClock()
    const scheduler = manualScheduler()
    const runtime = createCliLoggingRuntime(policy({ level: "info" }), {
        env: {},
        pid: 41,
        instanceId: "cli-41-test",
        dcpVersion: "9.9.9",
        sink: sink.sink,
        clock,
        scheduler: scheduler.scheduler,
        random: () => "abc123",
    })

    assert.equal(runtime.logger.level, "info")
    runtime.logger.info("dcp.rpc.complete", { outcome: "completed", durationMs: 5 })
    scheduler.runAll()
    await flushMicrotasks()
    await runtime.close()

    const records = sink.records()
    assert.equal(records.length, 1)
    assert.equal(records[0]?.role, "cli")
    assert.equal(records[0]?.component, "cli")
    assert.equal(records[0]?.dcpVersion, "9.9.9")
    assert.equal(records[0]?.instanceId, "cli-41-test")
})

test("createCliLoggingRuntime creates a private sink under the configured directory", async () => {
    const fs = memoryLogFs()
    const scheduler = manualScheduler()
    const runtime = createCliLoggingRuntime(policy({ level: "debug", dir: "/tmp/dcp-logs" }), {
        env: {},
        homedir: () => "/home/tester",
        pid: 42,
        instanceId: "cli-42-test",
        fs: fs.fs,
        clock: fixedClock(),
        scheduler: scheduler.scheduler,
    })

    runtime.logger.debug("dcp.plugin.start", { outcome: "started" })
    scheduler.runAll()
    await flushMicrotasks()
    await runtime.close()

    const open = [...fs.files.keys()].filter((path) => path.endsWith(".ndjson"))
    assert.equal(open.length, 1)
    assert.match(open[0] as string, /^\/tmp\/dcp-logs\/cli-/)
    const content = [...fs.files.values()][0]?.content ?? ""
    assert.match(content, /"event":"dcp.plugin.start"/)
    assert.match(content, /"role":"cli"/)
})

test("createCliLoggingRuntime falls back to the state directory without a hint", async () => {
    const scheduler = manualScheduler()
    const runtime = createCliLoggingRuntime(policy({ level: "off" }), {
        env: { XDG_STATE_HOME: "/mem/state" },
        clock: fixedClock(),
        scheduler: scheduler.scheduler,
    })
    assert.equal(runtime.logger.level, "off")
    await runtime.close()
})

test("createCliLoggingRuntime selects its default adapters without touching I/O", async () => {
    const sink = memoryLogSink()
    const runtime = createCliLoggingRuntime(policy({ level: "off" }), { sink: sink.sink })
    assert.equal(runtime.logger.level, "off")
    await runtime.close()
})

test("createCliLoggingRuntime fails open when composition throws", async () => {
    const runtime = createCliLoggingRuntime(policy(), {
        env: {},
        homedir: () => {
            throw new Error("no home")
        },
        clock: fixedClock(),
        scheduler: manualScheduler().scheduler,
    })
    assert.equal(runtime.logger.level, "off")
    assert.equal(runtime.logger.isEnabled("error"), false)
    assert.equal(runtime.logger.isEnabled("debug"), false)
    runtime.logger.error("dcp.plugin.stop", { outcome: "failed" })
    await runtime.close()
})
