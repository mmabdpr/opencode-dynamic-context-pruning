import { Buffer } from "node:buffer"
import { DCP_COUNT_KEYS, LOG_OUTCOMES, LOG_REASONS, isDcpEventName } from "./catalog"
import type { EnabledLogLevel } from "./levels"

/**
 * Bounded metadata serializer. This module is the privacy boundary: only the
 * record schema keys are copied, identifiers must match their actual
 * host-issued/internal formats (a bare filename or arbitrary secret-like
 * token is not an id), enum fields must match fixed vocabularies, count keys
 * come from a fixed vocabulary, and an oversized record is rejected instead
 * of truncated.
 */
export const RECORD_VERSION = 1
export const MAX_RECORD_BYTES = 2 * 1024

const BASE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/
const SESSION_ID_PATTERN = /^ses_[A-Za-z0-9][A-Za-z0-9_]{0,95}$/
const RUN_ID_PATTERN = /^(?:run[-_]|oob[-_])[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/
const OP_ID_PATTERN = /^op[-_][A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const VERSION_PATTERN = /^[0-9A-Za-z.+-]{1,64}$/
const COMMIT_PATTERN = /^[0-9a-f]{7,64}$/
const COUNT_KEY_SET: ReadonlySet<string> = new Set(DCP_COUNT_KEYS)

export interface RecordFields {
    sessionId?: unknown
    opId?: unknown
    parentOpId?: unknown
    runId?: unknown
    round?: unknown
    outcome?: unknown
    reason?: unknown
    durationMs?: unknown
    counts?: unknown
}

export interface RecordInput {
    ts: number
    level: EnabledLogLevel
    event: string
    component: string
    role: string
    pid: number
    instanceId: string
    seq: number
    dcpVersion?: string
    commit?: string
    fields?: RecordFields
}

function isNonNegativeInteger(value: number): boolean {
    return Number.isInteger(value) && value >= 0
}

function copyIdentifier(
    record: Record<string, unknown>,
    key: string,
    value: unknown,
    pattern: RegExp,
    allowUuid = false,
): void {
    if (
        typeof value === "string" &&
        (pattern.test(value) || (allowUuid && UUID_PATTERN.test(value)))
    ) {
        record[key] = value
    }
}

function copyEnum(
    record: Record<string, unknown>,
    key: string,
    value: unknown,
    allowed: readonly string[],
): void {
    if (typeof value === "string" && allowed.includes(value)) {
        record[key] = value
    }
}

function copyCounts(record: Record<string, unknown>, value: unknown): void {
    if (typeof value !== "object" || value === null) {
        return
    }
    const counts: Record<string, number> = {}
    let copied = 0
    for (const [key, count] of Object.entries(value)) {
        if (!COUNT_KEY_SET.has(key)) {
            continue
        }
        if (typeof count !== "number" || !Number.isFinite(count) || count < 0) {
            continue
        }
        counts[key] = Math.round(count)
        copied += 1
    }
    if (copied > 0) {
        record.counts = counts
    }
}

function copyFields(record: Record<string, unknown>, fields: RecordFields): void {
    copyIdentifier(record, "sessionId", fields.sessionId, SESSION_ID_PATTERN)
    copyIdentifier(record, "opId", fields.opId, OP_ID_PATTERN, true)
    copyIdentifier(record, "parentOpId", fields.parentOpId, OP_ID_PATTERN, true)
    copyIdentifier(record, "runId", fields.runId, RUN_ID_PATTERN, true)
    if (typeof fields.round === "number" && isNonNegativeInteger(fields.round)) {
        record.round = fields.round
    }
    copyEnum(record, "outcome", fields.outcome, LOG_OUTCOMES)
    copyEnum(record, "reason", fields.reason, LOG_REASONS)
    if (
        typeof fields.durationMs === "number" &&
        Number.isFinite(fields.durationMs) &&
        fields.durationMs >= 0
    ) {
        record.durationMs = Math.round(fields.durationMs)
    }
    copyCounts(record, fields.counts)
}

/**
 * Build one NDJSON line or return undefined when the envelope is invalid or
 * the encoded record exceeds the 2 KiB cap. Never throws for schema-valid
 * inputs; callers still guard the whole producer path.
 */
export function buildRecordLine(
    input: RecordInput,
    maxBytes: number = MAX_RECORD_BYTES,
): string | undefined {
    if (!isDcpEventName(input.event)) {
        return undefined
    }
    if (
        !BASE_ID_PATTERN.test(input.component) ||
        !BASE_ID_PATTERN.test(input.role) ||
        !BASE_ID_PATTERN.test(input.instanceId)
    ) {
        return undefined
    }
    if (
        !isNonNegativeInteger(input.ts) ||
        !isNonNegativeInteger(input.pid) ||
        !isNonNegativeInteger(input.seq)
    ) {
        return undefined
    }

    const record: Record<string, unknown> = {
        v: RECORD_VERSION,
        ts: input.ts,
        level: input.level,
        event: input.event,
        component: input.component,
        role: input.role,
        pid: input.pid,
        instanceId: input.instanceId,
        seq: input.seq,
    }
    if (input.dcpVersion !== undefined && VERSION_PATTERN.test(input.dcpVersion)) {
        record.dcpVersion = input.dcpVersion
    }
    if (input.commit !== undefined && COMMIT_PATTERN.test(input.commit)) {
        record.commit = input.commit
    }
    if (input.fields) {
        copyFields(record, input.fields)
    }

    const line = `${JSON.stringify(record)}\n`
    return Buffer.byteLength(line) <= maxBytes ? line : undefined
}
