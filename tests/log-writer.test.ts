import assert from "node:assert/strict"
import { Buffer } from "node:buffer"
import test from "node:test"
import { createStructuredLogger } from "../lib/logging/logger"
import { buildRecordLine } from "../lib/logging/record"
import type { LogScheduler } from "../lib/logging/types"
import {
    FIXED_NOW,
    createLoggerHarness,
    fixedClock,
    flushMicrotasks,
    manualScheduler,
    memoryLogSink,
} from "./helpers/logging"

const SENTINEL = "PRIVATE REASONING SENTINEL 7c1"

function unitBytes(): number {
    const line = buildRecordLine({
        ts: FIXED_NOW,
        level: "info",
        event: "dcp.plugin.start",
        component: "plugin",
        role: "server",
        pid: 7,
        instanceId: "server-7-abc123",
        seq: 1,
    })
    assert.ok(line)
    return Buffer.byteLength(line)
}

test("disabled levels never read fields or enqueue anything", async () => {
    const harness = createLoggerHarness({ level: "warn" })
    let reads = 0
    const fields = {
        get sessionId(): string {
            reads += 1
            return "ses_secret"
        },
    }
    harness.logger.debug("dcp.plugin.start", fields)
    harness.logger.info("dcp.context.summary", fields)

    assert.equal(reads, 0, "fields must not be built or read when the level is disabled")
    assert.equal(harness.scheduler.pending(), 0)
    assert.equal(harness.sink.appendCalls(), 0)
    assert.equal(harness.logger.isEnabled("debug"), false)
    assert.equal(harness.logger.isEnabled("warn"), true)
    await harness.logger.close()
})

test("the off level admits nothing", async () => {
    const harness = createLoggerHarness({ level: "off" })
    harness.logger.error("dcp.plugin.stop")
    assert.equal(harness.logger.isEnabled("error"), false)
    await harness.flush()
    assert.deepEqual(harness.records(), [])
})

test("enabled events encode the exact schema with bound child context", async () => {
    const harness = createLoggerHarness({ dcpVersion: "4.0.0", commit: "abcdef1" })
    harness.logger.info("dcp.plugin.start", { outcome: "started" })
    const child = harness.logger.child({ sessionId: "ses_one", runId: "run_1" })
    const nested = child.child({ opId: "op-2" })
    nested.info("dcp.context.summary", {
        sessionId: "ses_two",
        counts: { messages: 3, parts: 5 },
    })
    await harness.flush()

    const [first, second] = harness.records()
    assert.ok(first)
    assert.ok(second)
    assert.deepEqual(Object.keys(first), [
        "v",
        "ts",
        "level",
        "event",
        "component",
        "role",
        "pid",
        "instanceId",
        "seq",
        "dcpVersion",
        "commit",
        "outcome",
    ])
    assert.equal(first.dcpVersion, "4.0.0")
    assert.equal(first.commit, "abcdef1")
    assert.equal(first.outcome, "started")
    assert.equal(first.seq, 1)
    assert.equal(second.event, "dcp.context.summary")
    assert.equal(second.sessionId, "ses_two", "event fields override bound context")
    assert.equal(second.runId, "run_1")
    assert.equal(second.opId, "op-2")
    assert.deepEqual(second.counts, { messages: 3, parts: 5 })
    assert.equal(second.seq, 2)
    assert.equal(second.ts, fixedClock().now())
})

test("invalid version/commit are omitted from otherwise valid events", async () => {
    const harness = createLoggerHarness({
        dcpVersion: `v ${SENTINEL}`,
        commit: "not hex!",
    })
    harness.logger.info("dcp.plugin.start")
    await harness.flush()
    const [record] = harness.records()
    assert.ok(record)
    assert.equal("dcpVersion" in record, false)
    assert.equal("commit" in record, false)
})

test("runtime event names outside the catalog are dropped, not persisted", async () => {
    const harness = createLoggerHarness()
    harness.logger.info(`prompt ${SENTINEL}` as never)
    harness.logger.info("dcp.plugin.start")
    await harness.flush()

    const records = harness.records()
    assert.equal(records.length, 2)
    assert.equal(records[0]?.event, "dcp.plugin.start")
    assert.deepEqual(records[1]?.counts, { dropped: 1 })
    assert.equal(JSON.stringify(records).includes(SENTINEL), false)
})

test("fields that throw while being read are dropped, never propagated", async () => {
    const harness = createLoggerHarness()
    const exploding = {
        get sessionId(): string {
            throw new Error(SENTINEL)
        },
    }
    assert.doesNotThrow(() => harness.logger.info("dcp.plugin.start", exploding))
    harness.logger.info("dcp.plugin.start")
    await harness.flush()

    const dropped = harness.records().find((record) => record.event === "dcp.logging.dropped")
    assert.deepEqual(dropped?.counts, { dropped: 1 })
    assert.equal(JSON.stringify(harness.records()).includes(SENTINEL), false)
})

test("a logger with an invalid component drops every record and never loops", async () => {
    const harness = createLoggerHarness({ component: "not a component" })
    harness.logger.info("dcp.plugin.start")
    await harness.flush()
    assert.deepEqual(harness.records(), [])
    await harness.logger.close()
    assert.equal(harness.sink.closeCalls(), 1)
})

test("a record larger than the entire queue budget is dropped safely", async () => {
    const harness = createLoggerHarness({
        limits: { queueBytes: 64, warnReserveBytes: 0 },
    })
    harness.logger.info("dcp.plugin.start")
    assert.equal(harness.scheduler.pending(), 0)
    await harness.logger.close()
    assert.deepEqual(harness.records(), [])
})

test("a small queue flushes on the 100 ms deadline with one timer", async () => {
    const harness = createLoggerHarness()
    harness.logger.info("dcp.plugin.start")
    harness.logger.info("dcp.plugin.stop")

    assert.equal(harness.scheduler.pending(), 1, "both records share one flush deadline")
    assert.deepEqual(harness.scheduler.delays(), [100])

    harness.scheduler.runAll()
    await flushMicrotasks()
    assert.equal(harness.records().length, 2)
})

test("crossing the batch threshold defers the drain off the producer stack", async () => {
    const unit = unitBytes()
    const harness = createLoggerHarness({
        limits: { batchBytes: unit * 2 },
        hold: true,
    })
    harness.logger.info("dcp.plugin.start")
    harness.logger.info("dcp.plugin.start")
    assert.equal(harness.sink.appendCalls(), 0, "the producer only enqueues")
    assert.equal(harness.sink.heldCount(), 0)
    assert.equal(harness.scheduler.pending(), 1)
    assert.deepEqual(harness.scheduler.delays(), [0])

    harness.scheduler.runAll()
    assert.equal(harness.sink.appendCalls(), 1)
    assert.equal(harness.sink.heldCount(), 1)
    harness.logger.info("dcp.plugin.start")
    assert.equal(harness.sink.appendCalls(), 1, "only one filesystem operation in flight")

    harness.sink.releaseNext()
    await flushMicrotasks()
    const closing = harness.logger.close()
    harness.sink.releaseNext()
    await closing
    assert.equal(harness.records().length, 3)
})

test("batch boundaries split entries that would exceed the batch size", async () => {
    const unit = unitBytes()
    const harness = createLoggerHarness({ limits: { batchBytes: unit + 10 } })
    harness.logger.info("dcp.plugin.start")
    assert.equal(harness.scheduler.pending(), 1)
    harness.logger.info("dcp.plugin.stop")
    assert.equal(harness.scheduler.pending(), 1, "the threshold drain is scheduled, not run inline")
    assert.deepEqual(harness.scheduler.delays(), [0])

    harness.scheduler.runAll()
    await flushMicrotasks()
    assert.equal(harness.sink.appendCalls(), 1, "only the first entry fits the batch")
    harness.scheduler.runAll()
    await flushMicrotasks()
    assert.equal(harness.sink.appendCalls(), 2)
    assert.equal(harness.records().length, 2)
})

test("the 4 MiB cap reserves its tail for warn/error and drops debug first", async () => {
    const probe = createLoggerHarness()
    probe.logger.info("dcp.plugin.start")
    await probe.flush()
    const unit = Buffer.byteLength(probe.sink.lines()[0] as string)

    const harness = createLoggerHarness({
        limits: { queueBytes: unit * 4 + 40, warnReserveBytes: unit },
    })
    harness.logger.info("dcp.plugin.start")
    harness.logger.info("dcp.plugin.start")
    harness.logger.info("dcp.plugin.start")
    harness.logger.debug("dcp.plugin.start")
    harness.logger.warn("dcp.plugin.stop", { outcome: "cancelled" })
    harness.logger.info("dcp.plugin.start")
    await harness.flush()

    const records = harness.records()
    assert.equal(records.length, 5)
    assert.deepEqual(
        records.slice(0, 4).map((record) => record.level),
        ["info", "info", "info", "warn"],
    )
    assert.equal(records[4]?.event, "dcp.logging.dropped")
    assert.deepEqual(records[4]?.counts, { dropped: 2 })
})

test("info may not consume the warning reserve while a warning still fits", async () => {
    const unit = unitBytes()
    const harness = createLoggerHarness({
        limits: { queueBytes: unit * 3, warnReserveBytes: unit },
    })
    harness.logger.info("dcp.plugin.start")
    harness.logger.info("dcp.plugin.start")
    harness.logger.info("dcp.plugin.start")
    assert.equal(harness.logger.isEnabled("warn"), true)
    harness.logger.warn("dcp.plugin.stop")
    await harness.flush()

    const records = harness.records()
    assert.deepEqual(
        records.slice(0, 3).map((record) => record.level),
        ["info", "info", "warn"],
    )
    assert.equal(records[3]?.event, "dcp.logging.dropped")
    assert.deepEqual(records[3]?.counts, { dropped: 1 })
})

test("an arriving warning evicts queued debug before dropping itself", async () => {
    const unit = unitBytes()
    const harness = createLoggerHarness({
        limits: { queueBytes: unit * 3, warnReserveBytes: unit },
    })
    harness.logger.debug("dcp.plugin.start")
    harness.logger.info("dcp.plugin.start")
    harness.logger.warn("dcp.plugin.stop", { counts: { messages: 123456789, parts: 987654321 } })
    harness.logger.info("dcp.plugin.start")
    await harness.flush()

    const records = harness.records()
    assert.deepEqual(
        records.slice(0, 2).map((record) => record.level),
        ["info", "warn"],
    )
    assert.equal(records[2]?.event, "dcp.logging.dropped")
    assert.deepEqual(records[2]?.counts, { dropped: 2 })
    assert.equal(
        records.some((record) => record.level === "debug"),
        false,
    )
})

test("close drains a full queue and retries the coalesced drop summary", async () => {
    const unit = unitBytes()
    const harness = createLoggerHarness({
        limits: { queueBytes: unit * 2 + 10, batchBytes: unit * 100, warnReserveBytes: 0 },
    })
    harness.logger.info("dcp.plugin.start")
    harness.logger.info("dcp.plugin.start")
    harness.logger.info("dcp.plugin.start")
    assert.equal(harness.scheduler.pending(), 1)

    await harness.logger.close()
    const records = harness.records()
    assert.deepEqual(
        records.map((record) => record.event),
        ["dcp.plugin.start", "dcp.plugin.start", "dcp.logging.dropped"],
    )
    assert.deepEqual(records[2]?.counts, { dropped: 1 })
})

test("a held sink proves the producer returns before the write releases", async () => {
    const harness = createLoggerHarness({ hold: true })
    harness.logger.info("dcp.plugin.start")
    harness.scheduler.runAll()

    assert.equal(harness.sink.heldCount(), 1)
    assert.equal(harness.sink.appendCalls(), 1)

    // The second producer call must return synchronously while the first fs
    // operation is still held: it only enqueues, it never awaits the sink.
    harness.logger.info("dcp.plugin.stop")
    assert.equal(harness.sink.appendCalls(), 1, "one in-flight filesystem operation at most")

    harness.sink.releaseNext()
    await flushMicrotasks()
    harness.scheduler.runAll()
    harness.sink.releaseNext()
    await flushMicrotasks()

    assert.equal(harness.records().length, 2)
    await harness.logger.close()
})

test("close waits for the in-flight write, flushes the queue, and seals once", async () => {
    const harness = createLoggerHarness({ hold: true })
    harness.logger.info("dcp.plugin.start")
    harness.logger.info("dcp.plugin.stop")
    harness.scheduler.runAll()
    assert.equal(harness.sink.heldCount(), 1)

    const closing = harness.logger.close()
    harness.sink.releaseNext()
    await closing

    assert.equal(harness.records().length, 2)
    assert.equal(harness.scheduler.pending(), 0)
    assert.equal(harness.sink.closeCalls(), 1)
    assert.equal(harness.sink.closed(), true)
    assert.equal(harness.logger.isEnabled("error"), false, "closed loggers admit nothing")
    harness.logger.error("dcp.plugin.stop")
    assert.equal(harness.sink.appendCalls(), 1)
})

test("close flushes records queued before its deadline without waiting for the timer", async () => {
    const harness = createLoggerHarness()
    harness.logger.info("dcp.plugin.start")
    harness.logger.info("dcp.plugin.stop")
    assert.equal(harness.scheduler.pending(), 1)

    const first = harness.logger.close()
    const second = harness.logger.close()
    assert.equal(first, second, "close is idempotent")
    await first

    assert.equal(harness.scheduler.pending(), 0)
    assert.equal(harness.records().length, 2)
    assert.equal(harness.sink.closeCalls(), 1)
})

test("close emits the coalesced dropped record", async () => {
    const harness = createLoggerHarness()
    harness.logger.info(`prompt ${SENTINEL}` as never)
    await harness.logger.close()

    const records = harness.records()
    assert.equal(records.length, 1)
    assert.equal(records[0]?.event, "dcp.logging.dropped")
    assert.deepEqual(records[0]?.counts, { dropped: 1 })
})

test("a failing sink fails open: records are dropped and close still resolves", async () => {
    const harness = createLoggerHarness()
    harness.sink.failAppends()
    harness.logger.info("dcp.plugin.start")
    await harness.flush()

    harness.logger.info("dcp.plugin.stop")
    await harness.logger.close()

    assert.equal(harness.sink.appendCalls(), 1, "a failed sink is not retried")
    assert.equal(harness.sink.closeCalls(), 1)
    assert.deepEqual(harness.records(), [])
})

test("close still resolves when the sink close throws", async () => {
    const harness = createLoggerHarness()
    harness.sink.failClose(new Error("close failed"))
    harness.logger.info("dcp.plugin.start")
    await harness.logger.close()
    assert.equal(harness.sink.closeCalls(), 1)
    assert.equal(harness.records().length, 1)
})

test("a scheduler failure in the drain completion path is swallowed", async () => {
    const sink = memoryLogSink()
    let schedules = 0
    const scheduler: LogScheduler = {
        schedule(callback) {
            schedules += 1
            if (schedules > 1) {
                throw new Error("timer failure")
            }
            queueMicrotask(callback)
            return schedules
        },
        cancel() {},
    }
    const logger = createStructuredLogger({
        level: "debug",
        component: "plugin",
        role: "server",
        pid: 7,
        instanceId: "server-7-abc123",
        sink: sink.sink,
        clock: fixedClock(),
        scheduler,
        limits: { batchBytes: unitBytes() + 10 },
    })
    logger.info("dcp.plugin.start")
    logger.info("dcp.plugin.stop")
    await flushMicrotasks()
    await logger.close()
    assert.ok(sink.appendCalls() >= 1)
})

test("duplicate deadline callbacks and drained queues are harmless", async () => {
    const sink = memoryLogSink()
    const callbacks: Array<() => void> = []
    const scheduler: LogScheduler = {
        schedule(callback) {
            callbacks.push(callback)
            return callback
        },
        cancel() {},
    }
    const logger = createStructuredLogger({
        level: "debug",
        component: "plugin",
        role: "server",
        pid: 7,
        instanceId: "server-7-abc123",
        sink: sink.sink,
        clock: fixedClock(),
        scheduler,
    })
    logger.info("dcp.plugin.start")
    assert.equal(callbacks.length, 1)
    callbacks[0]?.()
    callbacks[0]?.()
    await flushMicrotasks()
    callbacks[0]?.()
    assert.equal(sink.appendCalls(), 1)
    await logger.close()
})

test("starting a drain while one is in flight is ignored", async () => {
    const sink = memoryLogSink()
    sink.hold()
    const callbacks: Array<() => void> = []
    const scheduler: LogScheduler = {
        schedule(callback) {
            callbacks.push(callback)
            return callback
        },
        cancel() {},
    }
    const logger = createStructuredLogger({
        level: "debug",
        component: "plugin",
        role: "server",
        pid: 7,
        instanceId: "server-7-abc123",
        sink: sink.sink,
        clock: fixedClock(),
        scheduler,
    })
    logger.info("dcp.plugin.start")
    callbacks[0]?.()
    callbacks[0]?.()
    assert.equal(sink.appendCalls(), 1)
    sink.releaseNext()
    await flushMicrotasks()
    await logger.close()
})

test("close still resolves when the clock fails during the dropped record", async () => {
    const sink = memoryLogSink()
    let nowCalls = 0
    const logger = createStructuredLogger({
        level: "debug",
        component: "plugin",
        role: "server",
        pid: 7,
        instanceId: "server-7-abc123",
        sink: sink.sink,
        clock: {
            now: () => {
                nowCalls += 1
                throw new Error("clock failure")
            },
        },
        scheduler: manualScheduler().scheduler,
    })
    logger.info(`prompt ${SENTINEL}` as never)
    assert.equal(nowCalls, 0)
    await logger.close()
    assert.equal(nowCalls, 1)
    assert.equal(sink.closeCalls(), 1)
})

test("a throwing timer cancel still lets close flush and resolve", async () => {
    const sink = memoryLogSink()
    const scheduler: LogScheduler = {
        schedule() {
            return 1
        },
        cancel() {
            throw new Error("cancel failure")
        },
    }
    const logger = createStructuredLogger({
        level: "debug",
        component: "plugin",
        role: "server",
        pid: 7,
        instanceId: "server-7-abc123",
        sink: sink.sink,
        clock: fixedClock(),
        scheduler,
    })
    logger.info("dcp.plugin.start")
    await logger.close()
    assert.equal(sink.closeCalls(), 1)
    assert.equal(sink.records().length, 1)
})

test("child loggers share the writer and close it", async () => {
    const harness = createLoggerHarness()
    const session = harness.logger.child({ sessionId: "ses_child" })
    session.info("dcp.plugin.start")
    const closing = session.close()
    await closing
    assert.equal(harness.sink.closed(), true)
    assert.equal(harness.records()[0]?.sessionId, "ses_child")
})

test("records emitted after close are dropped silently", async () => {
    const harness = createLoggerHarness()
    await harness.logger.close()
    harness.logger.info("dcp.plugin.start")
    await harness.flush()
    assert.deepEqual(harness.records(), [])
})

test("manual scheduler runs a single deadline", async () => {
    const scheduler = manualScheduler()
    scheduler.runAll()
    assert.equal(scheduler.pending(), 0)
})
