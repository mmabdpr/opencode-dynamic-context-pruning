import assert from "node:assert/strict"
import test from "node:test"
import { join } from "node:path"
import { Logger, type LoggerDependencies } from "../lib/logger"

type Write = { path: string; data: string; options: { flag: string } }

function frame(filename: string | undefined) {
    return { getFileName: () => filename }
}

function createHarness(
    enabled = true,
    options: {
        env?: NodeJS.ProcessEnv
        stack?: Array<{ getFileName(): string | undefined }>
        existing?: string[]
        captureStack?: () => Array<{ getFileName(): string | undefined }>
    } = {},
) {
    const writes: Write[] = []
    const mkdirs: string[] = []
    const existing = new Set(options.existing ?? [])
    const dependencies: LoggerDependencies = {
        env: options.env ?? {},
        homedir: () => "/home/tester",
        existsSync: (path) => existing.has(path),
        mkdir: async (path) => {
            mkdirs.push(path)
        },
        writeFile: async (path, data, writeOptions) => {
            writes.push({ path, data, options: writeOptions as any })
        },
        now: () => new Date("2026-01-02T03:04:05.678Z"),
        captureStack:
            options.captureStack ?? (() => options.stack ?? [frame("/repo/lib/logger.ts")]),
    }
    return { logger: new Logger(enabled, dependencies), writes, mkdirs, existing }
}

const defaultLogDir = join("/home/tester/.config/opencode/logs/dcp")

test("logger defaults to production adapters when none are provided", async () => {
    const logger = new Logger(false)
    await logger.info("noop")

    assert.equal(logger.enabled, false)

    const writes: Write[] = []
    const withDefaultClock = new Logger(true, {
        env: {},
        homedir: () => "/home/tester",
        existsSync: () => true,
        mkdir: async () => undefined,
        writeFile: async (path, data, options) => {
            writes.push({ path, data, options: options as any })
        },
        captureStack: () => [
            frame("/repo/lib/logger.ts"),
            frame("/repo/lib/logger.ts"),
            frame("/repo/tests/logger-coverage.test.ts"),
        ],
    })
    await withDefaultClock.info("default clock")

    assert.equal(writes.length, 1)
    assert.match(writes[0].data, / INFO  logger-coverage\.test: default clock\n$/)
})

test("logger resolves the config home from XDG_CONFIG_HOME and homedir", async () => {
    const homeHarness = createHarness()
    await homeHarness.logger.info("home")

    assert.equal(homeHarness.writes.length, 1)
    assert.equal(homeHarness.writes[0].path, join(defaultLogDir, "daily", "2026-01-02.log"))
    assert.deepEqual(homeHarness.mkdirs, [defaultLogDir, join(defaultLogDir, "daily")])

    const xdgHarness = createHarness(true, { env: { XDG_CONFIG_HOME: "/xdg" } })
    await xdgHarness.logger.info("xdg")

    assert.equal(
        xdgHarness.writes[0].path,
        join("/xdg/opencode/logs/dcp", "daily", "2026-01-02.log"),
    )
})

test("logger skips directory creation when directories already exist", async () => {
    const harness = createHarness(true, {
        existing: [defaultLogDir, join(defaultLogDir, "daily")],
    })
    await harness.logger.info("existing")

    assert.deepEqual(harness.mkdirs, [])
    assert.equal(harness.writes.length, 1)
})

test("logger formats caller, level, and compact data", async () => {
    const harness = createHarness(true, {
        stack: [
            frame("/repo/lib/logger.ts"),
            frame("/repo/lib/logger.ts"),
            frame("/repo/tests/logger-coverage.test.ts"),
            frame("/repo/lib/inner.ts"),
        ],
    })

    await harness.logger.info("hello", {
        text: "value",
        number: 7,
        missing: undefined,
        empty: null,
        emptyArray: [],
        shortArray: [1, 2],
        longArray: [1, 2, 3, 4, 5],
        smallObject: { ok: true },
        largeObject: { payload: "x".repeat(60) },
    })

    assert.equal(harness.writes.length, 1)
    const line = harness.writes[0].data
    assert.match(line, /^2026-01-02T03:04:05\.678Z INFO  logger-coverage\.test: hello \| /)
    assert.match(line, /text=value/)
    assert.match(line, /number=7/)
    assert.match(line, /shortArray=\[1,2\]/)
    assert.match(line, /longArray=\[1,2,3\.\.\.\+2\]/)
    assert.match(line, /smallObject=\{"ok":true\}/)
    assert.doesNotMatch(line, /missing=/)
    assert.doesNotMatch(line, /empty=/)
    assert.doesNotMatch(line, /emptyArray=/)
    assert.doesNotMatch(line, /largeObject=/)
    assert.deepEqual(harness.writes[0].options, { flag: "a" })
})

test("logger writes every level label", async () => {
    const harness = createHarness(true, {
        stack: [
            frame("/repo/lib/logger.ts"),
            frame("/repo/lib/logger.ts"),
            frame("/repo/lib/caller.ts"),
        ],
    })

    await harness.logger.debug("debug message")
    await harness.logger.warn("warn message")
    await harness.logger.error("error message")

    assert.match(harness.writes[0].data, / DEBUG caller: debug message/)
    assert.match(harness.writes[1].data, / WARN  caller: warn message/)
    assert.match(harness.writes[2].data, / ERROR caller: error message/)
    assert.match(harness.writes[0].data, /\n$/)
})

test("logger skips write and saveContext when disabled", async () => {
    const harness = createHarness(false, {
        stack: [frame("/repo/tests/logger-coverage.test.ts")],
    })

    await harness.logger.info("ignored")
    await harness.logger.saveContext("ses-disabled", [{ info: { role: "user" }, parts: [] }])

    assert.equal(harness.writes.length, 0)
    assert.equal(harness.mkdirs.length, 0)
})

test("logger resolves unexpected and missing caller frames to unknown", async () => {
    const emptyHarness = createHarness(true, { stack: [] })
    await emptyHarness.logger.info("empty")
    assert.match(emptyHarness.writes[0].data, / unknown: empty/)

    const extensionless = createHarness(true, {
        stack: [
            frame("/repo/lib/logger.ts"),
            frame("/repo/lib/logger.ts"),
            frame("/repo/lib/logger.ts"),
            frame("/repo/lib/extensionless"),
        ],
    })
    await extensionless.logger.info("extensionless")
    assert.match(extensionless.writes[0].data, /\/repo\/lib\/extensionless: extensionless/)

    const throwing = createHarness(true, {
        captureStack: () => {
            throw new Error("no stack")
        },
    })
    await throwing.logger.info("throwing")
    assert.match(throwing.writes[0].data, / unknown: throwing/)
})

test("logger swallows filesystem failures", async () => {
    const failingWrite = new Logger(true, {
        env: {},
        homedir: () => "/home/tester",
        existsSync: () => true,
        mkdir: async () => undefined,
        writeFile: async () => {
            throw new Error("write failed")
        },
        now: () => new Date("2026-01-02T03:04:05.678Z"),
        captureStack: () => [frame("/repo/tests/logger-coverage.test.ts")],
    })

    await assert.doesNotReject(failingWrite.info("fails"))
    await assert.doesNotReject(
        failingWrite.saveContext("ses-failing", [
            { info: { role: "user" }, parts: [{ type: "text", text: "hi" }] },
        ]),
    )
})

test("saveContext minimizes messages for debugging", async () => {
    const contextDir = join(defaultLogDir, "context", "ses-minimize")
    const harness = createHarness(true, {
        existing: [defaultLogDir, join(defaultLogDir, "daily"), contextDir],
        stack: [frame("/repo/tests/logger-coverage.test.ts")],
    })

    await harness.logger.saveContext("ses-minimize", [
        {
            info: {
                id: "msg-1",
                role: "assistant",
                sessionID: "ses-minimize",
                time: { created: 123, completed: 456 },
                tokens: {
                    input: 1,
                    output: 2,
                    reasoning: 3,
                    cache: { read: 4, write: 5 },
                },
            },
            parts: [
                { type: "step-start" },
                { type: "step-finish" },
                { type: "text", text: "ignored", ignored: true },
                { type: "text", text: "kept with metadata", metadata: { a: 1 } },
                { type: "text", text: "kept plainly" },
                { type: "reasoning", text: "thinking", metadata: { b: 2 } },
                { type: "reasoning", text: "thinking plainly" },
                {
                    type: "tool",
                    tool: "bash",
                    callID: "call-1",
                    metadata: { part: true },
                    state: {
                        status: "completed",
                        input: { command: "ls" },
                        output: "ok",
                        error: "none",
                        metadata: { state: true },
                        title: "List files",
                    },
                },
                { type: "tool", tool: "read", callID: "call-2" },
                {
                    type: "tool",
                    tool: "write",
                    callID: "call-3",
                    state: { metadata: { only: "state" } },
                },
                { type: "unknown" },
            ],
        },
        { info: { id: "msg-2", role: "user" } },
        { info: { id: "msg-3", role: "user" }, parts: [] },
        { info: { id: "msg-4", role: "user" }, parts: [{ type: "step-start" }] },
    ])

    assert.deepEqual(harness.mkdirs, [])
    assert.equal(harness.writes.length, 1)
    assert.equal(harness.writes[0].path, join(contextDir, "2026-01-02T03-04-05-678Z.json"))

    const saved = JSON.parse(harness.writes[0].data)
    assert.equal(saved.length, 1)
    assert.equal(saved[0].role, "assistant")
    assert.equal(saved[0].time, 123)
    assert.deepEqual(saved[0].tokens, {
        input: 1,
        output: 2,
        reasoning: 3,
        cache: { read: 4, write: 5 },
    })
    assert.deepEqual(saved[0].parts, [
        { type: "text", text: "kept with metadata", metadata: { a: 1 } },
        { type: "text", text: "kept plainly" },
        { type: "reasoning", text: "thinking", metadata: { b: 2 } },
        { type: "reasoning", text: "thinking plainly" },
        {
            type: "tool",
            tool: "bash",
            callID: "call-1",
            status: "completed",
            input: { command: "ls" },
            output: "ok",
            error: "none",
            metadata: { part: true, state: true },
            title: "List files",
        },
        { type: "tool", tool: "read", callID: "call-2" },
        {
            type: "tool",
            tool: "write",
            callID: "call-3",
            metadata: { only: "state" },
        },
    ])
})

test("saveContext creates a missing context directory", async () => {
    const contextDir = join(defaultLogDir, "context", "ses-new")
    const harness = createHarness(true, {
        existing: [defaultLogDir, join(defaultLogDir, "daily")],
        stack: [frame("/repo/tests/logger-coverage.test.ts")],
    })

    await harness.logger.saveContext("ses-new", [
        { info: { role: "user" }, parts: [{ type: "text", text: "hi" }] },
    ])

    assert.deepEqual(harness.mkdirs, [contextDir])
})
