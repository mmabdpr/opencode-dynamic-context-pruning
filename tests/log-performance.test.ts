import assert from "node:assert/strict"
import { Buffer } from "node:buffer"
import test from "node:test"
import type { OutOfBandResult } from "../lib/compress/oob"
import type { DcpEventFields } from "../lib/logging/catalog"
import { DEFAULT_LOG_LIMITS, createStructuredLogger } from "../lib/logging/logger"
import { buildRecordLine } from "../lib/logging/record"
import { observeOobRun } from "../lib/v2/observability"
import {
    FIXED_NOW,
    createLoggerHarness,
    flushMicrotasks,
    manualScheduler,
    memoryLogSink,
    type LoggerHarness,
} from "./helpers/logging"

/**
 * Performance and liveness proofs for the structured logging side channel.
 * Every effect is injected: the tests count clock reads, scheduler callbacks,
 * and sink operations instead of measuring wall time, so the invariants are
 * deterministic on any host.
 */

const SESSION_ID = "ses_log_performance"

/**
 * Near the 2 KiB record cap so a few thousand records fill the default 4 MiB
 * queue; this keeps the cap test fast without changing the default limits.
 */
function bulkyFields(): DcpEventFields {
    const tail = "a".repeat(92)
    return {
        sessionId: `ses_${tail}`,
        opId: `op-${tail}`,
        parentOpId: `op-${tail}`,
        runId: `run_${tail}`,
        counts: {
            messages: 1_000_000_000,
            parts: 2_000_000_000,
            tools: 3_000_000_000,
            tokens: 4_000_000_000,
            afterTokens: 5_000_000_000,
            characters: 6_000_000_000,
            dropped: 7_000_000_000,
        },
    }
}

/**
 * Run every scheduled drain while letting each async sink append settle. The
 * helper is bounded so a writer that stops scheduling or stops draining fails
 * the test instead of hanging the suite.
 */
async function drainAll(harness: LoggerHarness): Promise<void> {
    for (let guard = 0; guard < 10_000; guard += 1) {
        harness.scheduler.runAll()
        await flushMicrotasks()
        if (harness.scheduler.pending() === 0) {
            // A sink completion can schedule the next batch one microtask
            // later; give it that turn before declaring the queue empty.
            await flushMicrotasks()
            if (harness.scheduler.pending() === 0) {
                return
            }
        }
    }
    assert.fail("the logger never finished draining")
}

function oobResult(overrides: Partial<OutOfBandResult> = {}): OutOfBandResult {
    return {
        chunks: 1,
        rounds: 1,
        before: 120,
        after: 45,
        stopped: "completed",
        blocks: 1,
        runId: "run-log-performance",
        ...overrides,
    }
}

test("a disabled logger reads no clock, fields, sink, or timer", async () => {
    const sink = memoryLogSink()
    const scheduler = manualScheduler()
    let clockReads = 0
    let fieldReads = 0
    const logger = createStructuredLogger({
        level: "off",
        component: "plugin",
        role: "server",
        pid: 7,
        instanceId: "server-7-off",
        sink: sink.sink,
        clock: {
            now() {
                clockReads += 1
                return FIXED_NOW
            },
        },
        scheduler: scheduler.scheduler,
    })
    const fields = {
        get sessionId(): string {
            fieldReads += 1
            return "ses_disabled"
        },
        get counts(): { messages: number } {
            fieldReads += 1
            return { messages: 1 }
        },
    }

    for (let index = 0; index < 20_000; index += 1) {
        logger.debug("dcp.plugin.start", fields)
        logger.info("dcp.plugin.start", fields)
        logger.warn("dcp.plugin.stop", fields)
        logger.error("dcp.plugin.stop", fields)
    }

    assert.equal(clockReads, 0, "a disabled logger never reads the clock")
    assert.equal(fieldReads, 0, "a disabled logger never builds or reads fields")
    assert.equal(sink.appendCalls(), 0, "a disabled logger performs no sink append work")
    assert.equal(scheduler.pending(), 0, "a disabled logger allocates no flush timer")
    assert.deepEqual(sink.records(), [], "a disabled logger retains no records")

    await logger.close()
    assert.equal(sink.appendCalls(), 0)
    assert.equal(sink.closeCalls(), 1, "close still releases an injected sink exactly once")
})

test("many enabled records share exactly one bounded flush deadline", async () => {
    const harness = createLoggerHarness({ level: "info" })
    for (let index = 0; index < 10_000; index += 1) {
        harness.logger.info("dcp.plugin.start")
    }

    assert.equal(harness.scheduler.pending(), 1, "one timer for the whole queue")
    // A queue larger than one 64 KiB batch upgrades the shared deadline from
    // 100 ms to the next turn; it must not create a timer per record.
    assert.deepEqual(harness.scheduler.delays(), [0])
    assert.equal(harness.sink.appendCalls(), 0, "the producer only enqueues")

    await drainAll(harness)
    assert.equal(harness.records().length, 10_000)
})

test("the default 4 MiB queue stays bounded and coalesces one dropped summary", async () => {
    const harness = createLoggerHarness({ level: "info" })
    const fields = bulkyFields()
    const unit = buildRecordLine({
        ts: FIXED_NOW,
        level: "info",
        event: "dcp.plugin.start",
        component: "plugin",
        role: "server",
        pid: 7,
        instanceId: "server-7-abc123",
        seq: 1,
        fields,
    })
    assert.ok(unit)
    assert.ok(Buffer.byteLength(unit) > 400, "the bulky fixture must fill the queue quickly")

    const total = 10_000
    for (let index = 0; index < total; index += 1) {
        harness.logger.info("dcp.plugin.start", fields)
    }

    await drainAll(harness)
    const records = harness.records()
    const dropped = records.filter((record) => record.event === "dcp.logging.dropped")
    const kept = records.filter((record) => record.event === "dcp.plugin.start")

    assert.equal(dropped.length, 1, "drops are coalesced into one summary")
    assert.ok(kept.length > 0)
    assert.ok(kept.length < total, "the queue rejected records instead of growing")
    assert.equal(
        kept.length + (dropped[0]?.counts as { dropped: number }).dropped,
        total,
        "every admitted or dropped record is accounted for",
    )
    const bytes = harness.sink.batches.reduce((sum, batch) => sum + Buffer.byteLength(batch), 0)
    assert.ok(
        bytes <= DEFAULT_LOG_LIMITS.queueBytes,
        `written bytes ${bytes} must stay within the queue cap`,
    )
})

test("at the default cap, non-debug traffic evicts queued debug before itself", async () => {
    const harness = createLoggerHarness({ level: "debug" })
    const fields = bulkyFields()
    const totalEach = 10_000

    for (let index = 0; index < totalEach; index += 1) {
        harness.logger.debug("dcp.plugin.start", fields)
    }
    for (let index = 0; index < totalEach; index += 1) {
        harness.logger.info("dcp.plugin.start", fields)
    }

    await drainAll(harness)
    const records = harness.records()
    const kept = records.filter((record) => record.event === "dcp.plugin.start")
    const dropped = records.filter((record) => record.event === "dcp.logging.dropped")

    assert.equal(
        kept.some((record) => record.level === "debug"),
        false,
        "all queued debug records were evicted before info dropped",
    )
    assert.ok(kept.some((record) => record.level === "info"))
    assert.equal(dropped.length, 1)
    assert.equal(kept.length + (dropped[0]?.counts as { dropped: number }).dropped, totalEach * 2)
})

test("a held sink never blocks product work, lock ordering, or the OOB result", async () => {
    const harness = createLoggerHarness({ level: "debug", hold: true })
    const result = oobResult()
    const order: string[] = []
    const lock = {
        held: false,
        acquire() {
            assert.equal(this.held, false, "the lock is free before admission")
            this.held = true
            order.push("admit")
        },
        release() {
            assert.equal(this.held, true, "publication happened while the lock was held")
            this.held = false
            order.push("release")
        },
    }

    lock.acquire()
    const pending = observeOobRun(
        harness.logger,
        SESSION_ID,
        () => FIXED_NOW,
        async () => {
            order.push("run")
            return result
        },
    )
    const output = await pending
    lock.release()

    assert.equal(output, result, "the product result is returned unchanged")
    assert.deepEqual(order, ["admit", "run", "release"], "logging never reorders the lock")
    assert.equal(harness.sink.appendCalls(), 0, "the product path only enqueued a record")

    harness.scheduler.runAll()
    assert.equal(harness.sink.appendCalls(), 1)
    assert.equal(harness.sink.heldCount(), 1, "the sink write is still in flight")

    const closing = harness.logger.close()
    let closed = false
    closing.then(() => {
        closed = true
    })
    for (let guard = 0; guard < 20 && !closed; guard += 1) {
        harness.sink.releaseNext()
        await flushMicrotasks()
    }
    await closing
    assert.equal(closed, true, "close settles after the held sink is released")
})

test("a failing sink never changes a returned result or a rejection identity", async () => {
    const harness = createLoggerHarness({ level: "debug" })
    harness.sink.failAppends()
    const success = oobResult({ runId: "run-failing-sink" })

    const output = await observeOobRun(
        harness.logger,
        SESSION_ID,
        () => FIXED_NOW,
        async () => success,
    )
    assert.equal(output, success)

    await drainAll(harness)
    assert.equal(harness.sink.appendCalls(), 1, "a failed append is never retried")
    assert.deepEqual(harness.records(), [])

    const failure = new Error("SECRET PRODUCT FAILURE")
    await assert.rejects(
        observeOobRun(
            harness.logger,
            SESSION_ID,
            () => FIXED_NOW,
            async () => {
                throw failure
            },
        ),
        (error) => error === failure,
        "the product rejection passes through unchanged",
    )

    await harness.logger.close()
    assert.equal(harness.sink.appendCalls(), 1)
})

test("the writer never retains source field objects after encoding", async () => {
    const harness = createLoggerHarness({ level: "debug" })
    const fields: DcpEventFields = { sessionId: "ses_retained", counts: { messages: 1 } }
    harness.logger.info("dcp.plugin.start", fields)
    fields.sessionId = "ses_changed_after_enqueue"
    ;(fields.counts as { messages: number }).messages = 99
    await drainAll(harness)

    const [record] = harness.records()
    assert.equal(record?.sessionId, "ses_retained", "the encoded line is immutable")
    assert.deepEqual(record?.counts, { messages: 1 })
})
