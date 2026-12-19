import assert from "node:assert/strict"
import { Buffer } from "node:buffer"
import test from "node:test"
import { DEFAULT_CLI_LOG_FLUSH_MS, closeLoggingRuntime } from "../cli/command"
import {
    DEFAULT_BATCH_BYTES,
    DEFAULT_FLUSH_MS,
    DEFAULT_LOG_LIMITS,
    DEFAULT_QUEUE_BYTES,
    DEFAULT_WARN_RESERVE_BYTES,
    createStructuredLogger,
} from "../lib/logging/logger"
import {
    LOG_DIRECTORY_MODE,
    LOG_FILE_MODE,
    LOG_MAX_FILE_BYTES,
    LOG_MAX_TOTAL_BYTES,
    LOG_RETENTION_DAYS,
    LOG_ROTATE_AFTER_MS,
    createNdjsonSink,
} from "../lib/logging/sink"
import {
    FIXED_NOW,
    fixedClock,
    flushMicrotasks,
    manualScheduler,
    memoryLogFs,
    memoryLogSink,
    mutableClock,
} from "./helpers/logging"

/**
 * Pins the ratified retention, rotation, permission, queue, and shutdown
 * budgets. The sink and writer receive injected clocks and filesystems, so
 * these tests never wait an hour, write a real log, or depend on host time.
 */

const HOME = "/mem/home"
const DIRECTORY = "/mem/state/opencode/dcp/logs"
const DAY_MS = 24 * 60 * 60 * 1000
const MIB = 1024 * 1024

function sinkOptions(
    overrides: Partial<Parameters<typeof createNdjsonSink>[0]> = {},
): Parameters<typeof createNdjsonSink>[0] {
    return {
        clock: fixedClock(),
        directory: DIRECTORY,
        role: "server",
        pid: 42,
        random: () => "fixed01",
        env: {},
        homedir: HOME,
        ...overrides,
    }
}

function ownedName(mtimeMs: number, token: string): string {
    const stamp = new Date(mtimeMs).toISOString().replace(/[:.]/g, "-")
    return `server-${stamp}-42-${token}.ndjson`
}

function addSealed(
    memory: ReturnType<typeof memoryLogFs>,
    name: string,
    content: string,
    mtimeMs: number,
): string {
    const path = `${DIRECTORY}/${name}`
    memory.files.set(path, { content, mode: LOG_FILE_MODE, mtimeMs })
    return path
}

function names(memory: ReturnType<typeof memoryLogFs>, suffix: string): string[] {
    return [...memory.files.keys()].filter((path) => path.endsWith(suffix))
}

test("the default budgets match the ratified design", () => {
    assert.equal(LOG_MAX_FILE_BYTES, 8 * MIB)
    assert.equal(LOG_ROTATE_AFTER_MS, 60 * 60 * 1000)
    assert.equal(LOG_RETENTION_DAYS, 7)
    assert.equal(LOG_MAX_TOTAL_BYTES, 128 * MIB)
    assert.equal(LOG_DIRECTORY_MODE, 0o700)
    assert.equal(LOG_FILE_MODE, 0o600)

    assert.equal(DEFAULT_QUEUE_BYTES, 4 * MIB)
    assert.equal(DEFAULT_BATCH_BYTES, 64 * 1024)
    assert.equal(DEFAULT_FLUSH_MS, 100)
    assert.equal(DEFAULT_WARN_RESERVE_BYTES, 512 * 1024)
    assert.deepEqual(DEFAULT_LOG_LIMITS, {
        queueBytes: DEFAULT_QUEUE_BYTES,
        batchBytes: DEFAULT_BATCH_BYTES,
        flushMs: DEFAULT_FLUSH_MS,
        warnReserveBytes: DEFAULT_WARN_RESERVE_BYTES,
    })
    assert.equal(DEFAULT_CLI_LOG_FLUSH_MS, 100)
})

test("the default sink rotates at 8 MiB and keeps a 0600 open segment", async () => {
    const memory = memoryLogFs()
    let sequence = 0
    const sink = createNdjsonSink(
        sinkOptions({ fs: memory.fs, random: () => `seg${(sequence += 1)}` }),
    )

    // The first batch opens the segment; the next byte forces a seal because
    // the default 8 MiB cap is reached without any explicit override.
    await sink.append("x".repeat(LOG_MAX_FILE_BYTES))
    assert.equal(names(memory, ".open").length, 1)
    assert.equal(names(memory, ".ndjson").length, 0)

    await sink.append("y")
    assert.equal(names(memory, ".ndjson").length, 1, "the full segment is sealed")
    assert.equal(names(memory, ".open").length, 1, "a new segment is opened")

    const openPath = names(memory, ".open")[0] as string
    assert.equal(memory.files.get(openPath)?.mode, LOG_FILE_MODE)
    assert.equal(memory.directories.get(DIRECTORY), LOG_DIRECTORY_MODE)

    await sink.close()
    assert.equal(names(memory, ".open").length, 0)
    assert.equal(names(memory, ".ndjson").length, 2)
})

test("the default sink rotates after one hour below the size cap", async () => {
    const memory = memoryLogFs()
    const clock = mutableClock()
    let sequence = 0
    const sink = createNdjsonSink(
        sinkOptions({ fs: memory.fs, clock: clock.clock, random: () => `hour${(sequence += 1)}` }),
    )

    await sink.append("first")
    const firstPath = names(memory, ".open")[0] as string
    clock.set(FIXED_NOW + LOG_ROTATE_AFTER_MS)
    await sink.append("second")

    assert.equal(names(memory, ".ndjson").length, 1)
    assert.equal(names(memory, ".ndjson")[0], firstPath.slice(0, -".open".length))
    assert.equal(names(memory, ".open").length, 1)
    await sink.close()
})

test("the default 7 day retention removes older owned sealed segments only", async () => {
    const memory = memoryLogFs()
    const oldPath = addSealed(
        memory,
        ownedName(FIXED_NOW - 8 * DAY_MS, "old"),
        "old",
        FIXED_NOW - 8 * DAY_MS,
    )
    const freshPath = addSealed(
        memory,
        ownedName(FIXED_NOW - 1 * DAY_MS, "fresh"),
        "fresh",
        FIXED_NOW - 1 * DAY_MS,
    )
    const foreignPath = addSealed(memory, "notes.ndjson", "foreign", FIXED_NOW - 30 * DAY_MS)

    const sink = createNdjsonSink(sinkOptions({ fs: memory.fs }))
    await sink.append("run")
    await sink.close()

    assert.equal(memory.files.has(oldPath), false, "the 8 day old owned segment is pruned")
    assert.equal(memory.files.has(freshPath), true)
    assert.equal(memory.files.has(foreignPath), true, "unowned files are never pruned")
})

test("the default 128 MiB budget prunes sealed segments oldest-first", async () => {
    const memory = memoryLogFs()
    const oldest = addSealed(memory, ownedName(FIXED_NOW - 300, "oldest"), "small", FIXED_NOW - 300)
    const middle = addSealed(memory, ownedName(FIXED_NOW - 200, "middle"), "small", FIXED_NOW - 200)
    const newest = addSealed(memory, ownedName(FIXED_NOW - 100, "newest"), "small", FIXED_NOW - 100)
    const virtualSizes = new Map<string, number>([
        [oldest, 100 * MIB],
        [middle, 40 * MIB],
        [newest, 10 * MIB],
    ])
    const fs = {
        ...memory.fs,
        async stat(path: string) {
            const stat = await memory.fs.stat(path)
            const size = virtualSizes.get(path)
            return size === undefined ? stat : { ...stat, size }
        },
    }

    // 150 MiB of recent sealed segments exceeds the default budget; removing
    // only the 100 MiB oldest segment brings the total back under 128 MiB.
    const sink = createNdjsonSink(sinkOptions({ fs }))
    await sink.append("run")
    await sink.close()

    assert.equal(memory.files.has(oldest), false)
    assert.equal(memory.files.has(middle), true)
    assert.equal(memory.files.has(newest), true)
})

test("segments are written through a 0700 directory and 0600 files", async () => {
    const memory = memoryLogFs()
    const sink = createNdjsonSink(sinkOptions({ fs: memory.fs }))
    await sink.append("metadata")

    assert.equal(memory.directories.get(DIRECTORY), 0o700)
    const [path, file] = [...memory.files.entries()][0] as [
        string,
        { content: string; mode: number; mtimeMs: number },
    ]
    assert.equal(path.endsWith(".ndjson.open"), true)
    assert.equal(file.mode, 0o600)
    assert.ok(Buffer.byteLength(file.content) > 0)
    await sink.close()
})

test("the CLI shutdown flush is bounded by the documented 100 ms deadline", async () => {
    const sink = memoryLogSink()
    sink.hold()
    const loggerScheduler = manualScheduler()
    const flushScheduler = manualScheduler()
    const logger = createStructuredLogger({
        level: "debug",
        component: "plugin",
        role: "server",
        pid: 7,
        instanceId: "server-7-flush",
        sink: sink.sink,
        clock: fixedClock(),
        scheduler: loggerScheduler.scheduler,
    })

    logger.info("dcp.plugin.start")
    loggerScheduler.runAll()
    assert.equal(sink.heldCount(), 1, "the sink write is in flight")

    let settled = false
    const pending = closeLoggingRuntime(
        { close: () => logger.close() },
        flushScheduler.scheduler,
        DEFAULT_CLI_LOG_FLUSH_MS,
    )
    pending.then(() => {
        settled = true
    })
    await flushMicrotasks()

    assert.equal(settled, false, "close has not settled while the sink is held")
    assert.deepEqual(flushScheduler.delays(), [DEFAULT_CLI_LOG_FLUSH_MS])

    flushScheduler.runAll()
    await pending
    assert.equal(settled, true, "the deadline resolves shutdown despite the stalled sink")
    assert.equal(flushScheduler.pending(), 0, "the deadline timer is cleared")

    // Let the underlying close finish so no promise or held write survives.
    sink.releaseNext()
    await flushMicrotasks()
    const closing = logger.close()
    let closed = false
    closing.then(() => {
        closed = true
    })
    for (let guard = 0; guard < 20 && !closed; guard += 1) {
        sink.releaseNext()
        await flushMicrotasks()
    }
    await closing
    assert.equal(closed, true)
})
