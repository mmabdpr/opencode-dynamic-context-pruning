import { Buffer } from "node:buffer"
import { LOG_OUTCOMES, LOG_REASONS, isDcpEventName } from "./catalog"
import type { EnabledLogLevel } from "./levels"

/**
 * Bounded metadata serializer. This module is the privacy boundary: only the
 * record schema keys are copied, identifiers must look like opaque ids (no
 * spaces, slashes, or URLs), enum fields must match fixed vocabularies, and
 * counts are rounded non-negative numbers. Anything else is omitted, never
 * logged, and an oversized record is rejected instead of truncated.
 */
export const RECORD_VERSION = 1
export const MAX_RECORD_BYTES = 2 * 1024

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/
const VERSION_PATTERN = /^[0-9A-Za-z.+-]{1,64}$/
const COMMIT_PATTERN = /^[0-9a-f]{7,64}$/
const COUNT_KEY_PATTERN = /^[a-z][A-Za-z0-9]{0,31}$/
const MAX_COUNT_KEYS = 32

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

function copyIdentifier(record: Record<string, unknown>, key: string, value: unknown): void {
    if (typeof value === "string" && ID_PATTERN.test(value)) {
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
        if (copied >= MAX_COUNT_KEYS) {
            break
        }
        if (!COUNT_KEY_PATTERN.test(key)) {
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
    copyIdentifier(record, "sessionId", fields.sessionId)
    copyIdentifier(record, "opId", fields.opId)
    copyIdentifier(record, "parentOpId", fields.parentOpId)
    copyIdentifier(record, "runId", fields.runId)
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
export function buildRecordLine(input: RecordInput): string | undefined {
    if (!isDcpEventName(input.event)) {
        return undefined
    }
    if (
        !ID_PATTERN.test(input.component) ||
        !ID_PATTERN.test(input.role) ||
        !ID_PATTERN.test(input.instanceId)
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
    return Buffer.byteLength(line) <= MAX_RECORD_BYTES ? line : undefined
}
