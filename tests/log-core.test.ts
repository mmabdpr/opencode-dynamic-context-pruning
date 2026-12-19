import assert from "node:assert/strict"
import { Buffer } from "node:buffer"
import test from "node:test"
import {
    DCP_COUNT_KEYS,
    DCP_EVENTS,
    DCP_EVENT_NAMES,
    LOG_OUTCOMES,
    LOG_REASONS,
    isDcpEventName,
} from "../lib/logging/catalog"
import { LOG_LEVELS, isLogLevel, isLogLevelEnabled } from "../lib/logging/levels"
import { MAX_RECORD_BYTES, buildRecordLine } from "../lib/logging/record"

const SENTINEL = "PRIVATE PROMPT SENTINEL 42"

function baseInput() {
    return {
        ts: 1_750_000_000_000,
        level: "info" as const,
        event: "dcp.plugin.start" as const,
        component: "plugin",
        role: "server",
        pid: 7,
        instanceId: "server-7-abc123",
        seq: 1,
    }
}

test("log levels admit themselves and every more severe level; off admits none", () => {
    for (const configured of LOG_LEVELS) {
        for (const level of ["debug", "info", "warn", "error"] as const) {
            const expected =
                configured !== "off" && LOG_LEVELS.indexOf(level) >= LOG_LEVELS.indexOf(configured)
            assert.equal(
                isLogLevelEnabled(configured, level),
                expected,
                `${configured} -> ${level}`,
            )
        }
    }
    assert.equal(isLogLevelEnabled("off", "error"), false)
})

test("isLogLevel narrows the four active levels plus off", () => {
    for (const level of LOG_LEVELS) {
        assert.equal(isLogLevel(level), true)
    }
    assert.equal(isLogLevel("verbose"), false)
    assert.equal(isLogLevel(3), false)
})

test("the event catalog is stable dcp.<domain>.<action> metadata names", () => {
    assert.equal(DCP_EVENT_NAMES.length, Object.values(DCP_EVENTS).length)
    for (const name of DCP_EVENT_NAMES) {
        assert.match(name, /^dcp\.[a-z]+\.[a-z]+$/)
        assert.equal(isDcpEventName(name), true)
    }
    assert.equal(isDcpEventName("user prompt with spaces"), false)
    assert.equal(isDcpEventName("dcp.plugin.start "), false)
    assert.ok(LOG_OUTCOMES.includes("failed"))
    assert.ok(LOG_REASONS.includes("write_failed"))
})

test("a record has exactly the required schema in stable key order", () => {
    const line = buildRecordLine(baseInput())
    assert.ok(line)
    assert.ok(line.endsWith("\n"))

    const record = JSON.parse(line) as Record<string, unknown>
    assert.deepEqual(Object.keys(record), [
        "v",
        "ts",
        "level",
        "event",
        "component",
        "role",
        "pid",
        "instanceId",
        "seq",
    ])
    assert.equal(record.v, 1)
    assert.equal(record.ts, 1_750_000_000_000)
    assert.equal(record.level, "info")
    assert.equal(record.event, "dcp.plugin.start")
    assert.equal(record.component, "plugin")
    assert.equal(record.role, "server")
    assert.equal(record.pid, 7)
    assert.equal(record.instanceId, "server-7-abc123")
    assert.equal(record.seq, 1)
    assert.equal(line.includes("undefined"), false)
})

test("optional metadata is copied only when it matches the bounded schema", () => {
    const line = buildRecordLine({
        ...baseInput(),
        dcpVersion: "4.0.0",
        commit: "abcdef1",
        fields: {
            sessionId: "ses_abc",
            opId: "op-1",
            parentOpId: "op-0",
            runId: "run_9",
            round: 3,
            outcome: "completed",
            reason: "timeout",
            durationMs: 12.6,
            counts: { messages: 4, tools: 2 },
        },
    })
    assert.ok(line)
    const record = JSON.parse(line) as Record<string, unknown>
    assert.equal(record.dcpVersion, "4.0.0")
    assert.equal(record.commit, "abcdef1")
    assert.equal(record.sessionId, "ses_abc")
    assert.equal(record.opId, "op-1")
    assert.equal(record.parentOpId, "op-0")
    assert.equal(record.runId, "run_9")
    assert.equal(record.round, 3)
    assert.equal(record.outcome, "completed")
    assert.equal(record.reason, "timeout")
    assert.equal(record.durationMs, 13)
    assert.deepEqual(record.counts, { messages: 4, tools: 2 })
})

test("free text, paths, URLs, and raw errors never reach the record", () => {
    const line = buildRecordLine({
        ...baseInput(),
        dcpVersion: `${SENTINEL} version`,
        commit: "not-a-commit",
        fields: {
            sessionId: SENTINEL,
            opId: "../secret/path",
            parentOpId: "https://example.test/a",
            runId: "run with spaces",
            round: -1,
            outcome: SENTINEL,
            reason: `ENOENT: ${SENTINEL}`,
            durationMs: Number.NaN,
            counts: {
                "not a valid key": 1,
                "PRIVATE PROMPT": 1,
                messages: Number.NaN,
                parts: -2,
                tools: SENTINEL as unknown as number,
                dropped: 2.7,
            },
        },
    })
    assert.ok(line)
    assert.equal(line.includes(SENTINEL), false)
    assert.equal(line.includes("secret/path"), false)
    assert.equal(line.includes("https://"), false)
    assert.equal(line.includes("ENOENT"), false)

    const record = JSON.parse(line) as Record<string, unknown>
    for (const key of [
        "dcpVersion",
        "commit",
        "sessionId",
        "opId",
        "parentOpId",
        "runId",
        "round",
        "outcome",
        "reason",
        "durationMs",
    ]) {
        assert.equal(key in record, false, `${key} must be omitted`)
    }
    assert.deepEqual(record.counts, { dropped: 3 })
})

test("identifier-shaped filenames and arbitrary secret-like tokens are rejected", () => {
    const line = buildRecordLine({
        ...baseInput(),
        fields: {
            sessionId: "notes.txt",
            opId: "README.md",
            parentOpId: "secret.token",
            runId: "package.json",
            counts: { messages: 1 },
        },
    })
    assert.ok(line)
    const record = JSON.parse(line) as Record<string, unknown>
    for (const key of ["sessionId", "opId", "parentOpId", "runId"]) {
        assert.equal(key in record, false, `${key} must not admit a bare filename`)
    }
    assert.deepEqual(record.counts, { messages: 1 })

    const valid = buildRecordLine({
        ...baseInput(),
        fields: {
            sessionId: "ses_abc123",
            opId: "op-1",
            parentOpId: "op-0",
            runId: "run_123",
        },
    })
    assert.ok(valid)
    assert.deepEqual(
        Object.keys(JSON.parse(valid) as object).filter((key) =>
            ["sessionId", "opId", "parentOpId", "runId"].includes(key),
        ),
        ["sessionId", "opId", "parentOpId", "runId"],
    )

    const uuid = "123e4567-e89b-42d3-a456-426614174000"
    const uuidLine = buildRecordLine({
        ...baseInput(),
        fields: { opId: uuid, parentOpId: uuid, runId: uuid },
    })
    assert.ok(uuidLine)
    const uuidRecord = JSON.parse(uuidLine) as Record<string, unknown>
    assert.equal(uuidRecord.opId, uuid)
    assert.equal(uuidRecord.parentOpId, uuid)
    assert.equal(uuidRecord.runId, uuid)
})

test("count keys come only from the fixed vocabulary", () => {
    const counts: Record<string, number> = {
        messages: 1,
        parts: 2,
        tools: 3,
        tokens: 4,
        afterTokens: 7,
        characters: 5,
        dropped: 6,
        secret: 7,
        "notes.txt": 8,
    }
    const line = buildRecordLine({ ...baseInput(), fields: { counts } })
    assert.ok(line)
    const record = JSON.parse(line) as Record<string, unknown>
    assert.deepEqual(record.counts, {
        messages: 1,
        parts: 2,
        tools: 3,
        tokens: 4,
        afterTokens: 7,
        characters: 5,
        dropped: 6,
    })
    assert.equal(Object.keys(record.counts as object).length, DCP_COUNT_KEYS.length)
    assert.equal("secret" in (record.counts as object), false)
})

test("records above the byte cap are rejected instead of truncated", () => {
    const line = buildRecordLine(baseInput())
    assert.ok(line)
    const exact = Buffer.byteLength(line)
    assert.equal(MAX_RECORD_BYTES, 2 * 1024)
    assert.equal(buildRecordLine(baseInput(), exact), line)
    assert.equal(buildRecordLine(baseInput(), exact - 1), undefined)
    assert.ok(Buffer.byteLength(line) <= MAX_RECORD_BYTES)
})

test("invalid envelopes are rejected", () => {
    const invalidEvents = buildRecordLine({ ...baseInput(), event: SENTINEL })
    assert.equal(invalidEvents, undefined)

    for (const component of ["bad component", "", "x".repeat(129)]) {
        assert.equal(buildRecordLine({ ...baseInput(), component }), undefined)
    }
    for (const role of ["bad role", "", "y".repeat(129)]) {
        assert.equal(buildRecordLine({ ...baseInput(), role }), undefined)
    }
    for (const instanceId of ["has space", "", "z".repeat(129)]) {
        assert.equal(buildRecordLine({ ...baseInput(), instanceId }), undefined)
    }
    for (const ts of [-1, 1.5, Number.NaN]) {
        assert.equal(buildRecordLine({ ...baseInput(), ts }), undefined)
    }
    for (const pid of [-1, 2.5]) {
        assert.equal(buildRecordLine({ ...baseInput(), pid }), undefined)
    }
    for (const seq of [-1, 1.5]) {
        assert.equal(buildRecordLine({ ...baseInput(), seq }), undefined)
    }
})

test("non-object counts and non-numeric optional fields are omitted", () => {
    const line = buildRecordLine({
        ...baseInput(),
        fields: {
            round: "3",
            outcome: "done",
            reason: "because",
            durationMs: "fast",
            counts: SENTINEL,
        },
    })
    assert.ok(line)
    assert.equal(line.includes(SENTINEL), false)
    const record = JSON.parse(line) as Record<string, unknown>
    assert.equal("round" in record, false)
    assert.equal("outcome" in record, false)
    assert.equal("reason" in record, false)
    assert.equal("durationMs" in record, false)
    assert.equal("counts" in record, false)

    const nullCounts = buildRecordLine({ ...baseInput(), fields: { counts: null } })
    assert.ok(nullCounts)
    assert.equal("counts" in (JSON.parse(nullCounts) as Record<string, unknown>), false)

    const emptyCounts = buildRecordLine({ ...baseInput(), fields: { counts: {} } })
    assert.ok(emptyCounts)
    assert.equal("counts" in (JSON.parse(emptyCounts) as Record<string, unknown>), false)
})

test("negative and non-finite durations are omitted while zero is kept", () => {
    for (const durationMs of [-1, Number.POSITIVE_INFINITY, Number.NaN]) {
        const line = buildRecordLine({ ...baseInput(), fields: { durationMs } })
        assert.ok(line)
        assert.equal("durationMs" in (JSON.parse(line) as Record<string, unknown>), false)
    }
    const zero = buildRecordLine({ ...baseInput(), fields: { durationMs: 0 } })
    assert.ok(zero)
    assert.equal((JSON.parse(zero) as Record<string, unknown>).durationMs, 0)
})
