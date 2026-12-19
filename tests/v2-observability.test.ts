import assert from "node:assert/strict"
import test from "node:test"
import {
    OobPermissionDeniedError,
    OobPersistenceError,
    OobPublicationBlockedError,
    OobTargetLocationError,
    OobWriteRevokedError,
    type OutOfBandResult,
} from "../lib/compress/oob"
import { OobLockedError } from "../lib/compress/oob-lock"
import {
    RPC_OP_LABELS,
    compressRpcOutcome,
    elapsedMs,
    logCompressionSkipped,
    logRpcComplete,
    observeCompressionRun,
    observeOobRun,
    observeRpcCall,
    oobErrorReason,
    oobOutcomeForStopped,
    type BoundaryLogger,
} from "../lib/v2/observability"

const SESSION_ID = "ses_observability"

interface RecordedLog {
    level: string
    event: string
    fields: Record<string, unknown> | undefined
}

function recordingLogger(options: { enabled?: boolean; throwOn?: string } = {}): {
    logger: BoundaryLogger
    calls: RecordedLog[]
} {
    const calls: RecordedLog[] = []
    const record =
        (level: string) =>
        (event: string, fields?: unknown): void => {
            if (options.throwOn === level) {
                throw new Error("injected logger failure")
            }
            calls.push({
                level,
                event,
                fields: fields as Record<string, unknown> | undefined,
            })
        }
    return {
        calls,
        logger: {
            isEnabled: () => options.enabled ?? true,
            error: record("error"),
            warn: record("warn"),
            info: record("info"),
            debug: record("debug"),
        },
    }
}

function clock(values: number[]): () => number {
    let index = 0
    return () => values[Math.min(index++, values.length - 1)]!
}

function oobResult(overrides: Partial<OutOfBandResult> = {}): OutOfBandResult {
    return {
        chunks: 1,
        rounds: 1,
        before: 120,
        after: 45,
        stopped: "completed",
        blocks: 1,
        runId: "run-observability",
        ...overrides,
    }
}

test("elapsedMs rounds whole milliseconds and clamps negative deltas", () => {
    assert.equal(
        elapsedMs(() => 1_005.6, 1_000),
        6,
    )
    assert.equal(
        elapsedMs(() => 999, 1_000),
        0,
    )
})

test("logRpcComplete emits the fixed RPC event with only metadata fields", () => {
    const { logger, calls } = recordingLogger()
    logRpcComplete(logger, "snapshot", "completed", 12, SESSION_ID)

    assert.deepEqual(calls, [
        {
            level: "info",
            event: "dcp.rpc.complete",
            fields: {
                opId: "op-rpc-snapshot",
                sessionId: SESSION_ID,
                outcome: "completed",
                reason: undefined,
                durationMs: 12,
            },
        },
    ])
    assert.deepEqual(RPC_OP_LABELS, {
        status: "op-rpc-status",
        snapshot: "op-rpc-snapshot",
        manual: "op-rpc-manual",
        compress: "op-rpc-compress",
    })
})

test("observeRpcCall records success with a stable op label and returns the result", async () => {
    const { logger, calls } = recordingLogger()
    const output = await observeRpcCall(
        logger,
        "status",
        clock([100, 145]),
        async () => "status-result",
    )

    assert.equal(output, "status-result")
    assert.deepEqual(calls, [
        {
            level: "info",
            event: "dcp.rpc.complete",
            fields: {
                opId: "op-rpc-status",
                sessionId: undefined,
                outcome: "completed",
                reason: undefined,
                durationMs: 45,
            },
        },
    ])
    const encoded = JSON.stringify(calls)
    assert.equal(encoded.includes("SECRET"), false)
    assert.equal(encoded.includes("status-result"), false)
})

test("observeRpcCall records a failed boundary and rethrows the original error", async () => {
    const { logger, calls } = recordingLogger()
    const failure = new Error("SECRET RAW RPC FAILURE")

    await assert.rejects(
        observeRpcCall(
            logger,
            "compress",
            clock([7, 9]),
            async () => {
                throw failure
            },
            SESSION_ID,
        ),
        (error) => error === failure,
    )

    assert.deepEqual(calls, [
        {
            level: "info",
            event: "dcp.rpc.complete",
            fields: {
                opId: "op-rpc-compress",
                sessionId: SESSION_ID,
                outcome: "failed",
                reason: "internal",
                durationMs: 2,
            },
        },
    ])
    assert.equal(JSON.stringify(calls).includes("SECRET"), false)
})

test("observeRpcCall is a silent pass-through when the logger is absent, disabled, or throwing", async () => {
    const disabled = recordingLogger({ enabled: false })
    const throwing = recordingLogger({ throwOn: "info" })
    const now = () => 1

    assert.equal(await observeRpcCall(undefined, "manual", now, async () => "a"), "a")
    assert.equal(await observeRpcCall(disabled.logger, "manual", now, async () => "b"), "b")
    assert.equal(await observeRpcCall(throwing.logger, "manual", now, async () => "c"), "c")
    assert.deepEqual(disabled.calls, [])

    const failure = new Error("product failure")
    await assert.rejects(
        observeRpcCall(throwing.logger, "manual", now, async () => {
            throw failure
        }),
        (error) => error === failure,
    )
})

test("compressRpcOutcome maps returned refusals and leaves success envelopes completed", () => {
    assert.deepEqual(compressRpcOutcome({ type: "alreadyRunning" }), {
        outcome: "skipped",
        reason: "conflict",
    })
    assert.deepEqual(compressRpcOutcome({ type: "permissionDenied" }), {
        outcome: "skipped",
        reason: "permission",
    })
    assert.deepEqual(compressRpcOutcome({ type: "runFailed" }), {
        outcome: "failed",
        reason: "internal",
    })
    assert.equal(compressRpcOutcome({ type: "unknown-refusal" }), undefined)
    assert.equal(compressRpcOutcome({ sessionID: SESSION_ID, dryRun: true }), undefined)
    assert.equal(compressRpcOutcome("completed"), undefined)
    assert.equal(compressRpcOutcome(null), undefined)
})

test("observeRpcCall records a returned refusal through its classifier", async () => {
    const { logger, calls } = recordingLogger()
    const refusal = { type: "permissionDenied", message: "denied" }
    const output = await observeRpcCall(
        logger,
        "compress",
        clock([10, 14]),
        async () => refusal,
        SESSION_ID,
        compressRpcOutcome,
    )

    assert.equal(output, refusal)
    assert.deepEqual(calls, [
        {
            level: "info",
            event: "dcp.rpc.complete",
            fields: {
                opId: "op-rpc-compress",
                sessionId: SESSION_ID,
                outcome: "skipped",
                reason: "permission",
                durationMs: 4,
            },
        },
    ])

    const success = recordingLogger()
    const result = { sessionID: SESSION_ID, dryRun: true }
    assert.equal(
        await observeRpcCall(
            success.logger,
            "compress",
            clock([20, 25]),
            async () => result,
            SESSION_ID,
            compressRpcOutcome,
        ),
        result,
    )
    assert.deepEqual(success.calls, [
        {
            level: "info",
            event: "dcp.rpc.complete",
            fields: {
                opId: "op-rpc-compress",
                sessionId: SESSION_ID,
                outcome: "completed",
                reason: undefined,
                durationMs: 5,
            },
        },
    ])
})

test("logCompressionSkipped emits only the session, skip outcome, and fixed reason", () => {
    const { logger, calls } = recordingLogger()
    logCompressionSkipped(logger, SESSION_ID, "timeout")

    assert.deepEqual(calls, [
        {
            level: "info",
            event: "dcp.compression.skipped",
            fields: { sessionId: SESSION_ID, outcome: "skipped", reason: "timeout" },
        },
    ])

    logCompressionSkipped(undefined, SESSION_ID, "conflict")
})

test("observeCompressionRun brackets a success without changing its result", async () => {
    const { logger, calls } = recordingLogger()
    const output = await observeCompressionRun(logger, SESSION_ID, clock([50, 80]), async () => ({
        saved: true,
    }))

    assert.deepEqual(output, { saved: true })
    assert.deepEqual(calls, [
        {
            level: "info",
            event: "dcp.compression.start",
            fields: { sessionId: SESSION_ID, outcome: "started" },
        },
        {
            level: "info",
            event: "dcp.compression.end",
            fields: {
                sessionId: SESSION_ID,
                outcome: "completed",
                durationMs: 30,
            },
        },
    ])
})

test("observeCompressionRun records a failed end and rethrows the original error", async () => {
    const { logger, calls } = recordingLogger()
    const failure = new Error("SECRET TOOL INPUT")

    await assert.rejects(
        observeCompressionRun(logger, SESSION_ID, clock([10, 14]), async () => {
            throw failure
        }),
        (error) => error === failure,
    )

    assert.deepEqual(calls, [
        {
            level: "info",
            event: "dcp.compression.start",
            fields: { sessionId: SESSION_ID, outcome: "started" },
        },
        {
            level: "info",
            event: "dcp.compression.end",
            fields: {
                sessionId: SESSION_ID,
                outcome: "failed",
                reason: "internal",
                durationMs: 4,
            },
        },
    ])
    assert.equal(JSON.stringify(calls).includes("SECRET"), false)
})

test("observeCompressionRun ignores disabled and throwing loggers", async () => {
    const disabled = recordingLogger({ enabled: false })
    const throwing = recordingLogger({ throwOn: "info" })

    assert.equal(
        await observeCompressionRun(
            undefined,
            SESSION_ID,
            () => 1,
            async () => "a",
        ),
        "a",
    )
    assert.equal(
        await observeCompressionRun(
            disabled.logger,
            SESSION_ID,
            () => 1,
            async () => "b",
        ),
        "b",
    )
    assert.equal(
        await observeCompressionRun(
            throwing.logger,
            SESSION_ID,
            () => 1,
            async () => "c",
        ),
        "c",
    )
    assert.deepEqual(disabled.calls, [])

    const failure = new Error("product failure")
    await assert.rejects(
        observeCompressionRun(
            throwing.logger,
            SESSION_ID,
            () => 1,
            async () => {
                throw failure
            },
        ),
        (error) => error === failure,
    )
})

test("oobOutcomeForStopped maps every terminal stop reason to the fixed vocabulary", () => {
    assert.deepEqual(oobOutcomeForStopped("completed"), { outcome: "completed" })
    assert.deepEqual(oobOutcomeForStopped("timeout"), {
        outcome: "failed",
        reason: "timeout",
    })
    assert.deepEqual(oobOutcomeForStopped("budget"), {
        outcome: "failed",
        reason: "limit_reached",
    })
    assert.deepEqual(oobOutcomeForStopped("no-progress"), {
        outcome: "failed",
        reason: "limit_reached",
    })
    assert.deepEqual(oobOutcomeForStopped("failed"), {
        outcome: "failed",
        reason: "internal",
    })
})

test("oobErrorReason maps every typed rejection to a fixed category", () => {
    assert.equal(oobErrorReason(new OobLockedError("busy", SESSION_ID, "/locks/x")), "conflict")
    assert.equal(oobErrorReason(new OobWriteRevokedError()), "conflict")
    assert.equal(oobErrorReason(new OobPermissionDeniedError("permission")), "permission")
    assert.equal(oobErrorReason(new OobPersistenceError()), "write_failed")
    assert.equal(oobErrorReason(new OobTargetLocationError()), "not_found")
    assert.equal(oobErrorReason(new OobPublicationBlockedError("validation-failed")), "unavailable")
    assert.equal(oobErrorReason(new Error("SECRET UNCLASSIFIED")), "internal")
    assert.equal(oobErrorReason("not an error"), "internal")
})

test("observeOobRun brackets a completed run with counts and no content", async () => {
    const { logger, calls } = recordingLogger()
    const result = oobResult({
        runId: "run-observability",
        report: "SECRET OOB REPORT",
        childSessionID: "ses_child",
    })

    const output = await observeOobRun(
        logger,
        SESSION_ID,
        clock([1_000, 1_250]),
        async () => result,
    )

    assert.equal(output, result)
    assert.deepEqual(calls, [
        {
            level: "info",
            event: "dcp.oob.start",
            fields: { sessionId: SESSION_ID, outcome: "started" },
        },
        {
            level: "info",
            event: "dcp.oob.end",
            fields: {
                sessionId: SESSION_ID,
                runId: "run-observability",
                outcome: "completed",
                reason: undefined,
                durationMs: 250,
                counts: { afterTokens: 45 },
            },
        },
    ])
    const encoded = JSON.stringify(calls)
    for (const forbidden of [
        "SECRET",
        "report",
        "ses_child",
        "/locks",
        "/mem/project",
        "instruction",
    ]) {
        assert.equal(encoded.includes(forbidden), false)
    }
})

test("observeOobRun maps each terminal result to the fixed end vocabulary", async () => {
    for (const [stopped, reason] of [
        ["timeout", "timeout"],
        ["budget", "limit_reached"],
        ["no-progress", "limit_reached"],
        ["failed", "internal"],
    ] as const) {
        const { logger, calls } = recordingLogger()
        const output = await observeOobRun(
            logger,
            SESSION_ID,
            () => 5,
            async () => oobResult({ stopped }),
        )

        assert.equal(output.stopped, stopped)
        assert.deepEqual(calls[1]?.fields, {
            sessionId: SESSION_ID,
            runId: "run-observability",
            outcome: "failed",
            reason,
            durationMs: 0,
            counts: { afterTokens: 45 },
        })
    }
})

test("observeOobRun records a typed failure reason and rethrows the original error", async () => {
    const { logger, calls } = recordingLogger()
    const failure = new OobPersistenceError("SECRET PERSISTENCE")

    await assert.rejects(
        observeOobRun(logger, SESSION_ID, clock([2, 6]), async () => {
            throw failure
        }),
        (error) => error === failure,
    )

    assert.deepEqual(calls, [
        {
            level: "info",
            event: "dcp.oob.start",
            fields: { sessionId: SESSION_ID, outcome: "started" },
        },
        {
            level: "info",
            event: "dcp.oob.end",
            fields: {
                sessionId: SESSION_ID,
                outcome: "failed",
                reason: "write_failed",
                durationMs: 4,
            },
        },
    ])
    assert.equal(JSON.stringify(calls).includes("SECRET"), false)
})

test("observeOobRun is a silent pass-through when the logger is absent, disabled, or throwing", async () => {
    const disabled = recordingLogger({ enabled: false })
    const throwing = recordingLogger({ throwOn: "info" })

    assert.equal(
        (
            await observeOobRun(
                undefined,
                SESSION_ID,
                () => 1,
                async () => oobResult(),
            )
        ).stopped,
        "completed",
    )
    assert.equal(
        (
            await observeOobRun(
                disabled.logger,
                SESSION_ID,
                () => 1,
                async () => oobResult(),
            )
        ).stopped,
        "completed",
    )
    assert.equal(
        (
            await observeOobRun(
                throwing.logger,
                SESSION_ID,
                () => 1,
                async () => oobResult(),
            )
        ).stopped,
        "completed",
    )
    assert.deepEqual(disabled.calls, [])

    const failure = new OobLockedError("busy", SESSION_ID, "/locks/x")
    await assert.rejects(
        observeOobRun(
            throwing.logger,
            SESSION_ID,
            () => 1,
            async () => {
                throw failure
            },
        ),
        (error) => error === failure,
    )
})
