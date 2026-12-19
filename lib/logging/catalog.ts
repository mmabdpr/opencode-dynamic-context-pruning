/**
 * Stable, metadata-only event catalog. Event names follow
 * `dcp.<domain>.<action>` and are the only names the sink will persist: an
 * unknown name is dropped instead of written, so a stray free-text string can
 * never become an event field.
 */
export const DCP_EVENTS = {
    pluginStart: "dcp.plugin.start",
    pluginStop: "dcp.plugin.stop",
    contextSummary: "dcp.context.summary",
    compressionStart: "dcp.compression.start",
    compressionEnd: "dcp.compression.end",
    compressionSkipped: "dcp.compression.skipped",
    oobStart: "dcp.oob.start",
    oobEnd: "dcp.oob.end",
    rpcComplete: "dcp.rpc.complete",
    stateLoad: "dcp.state.load",
    stateSave: "dcp.state.save",
    stateRefused: "dcp.state.refused",
    stateMigrated: "dcp.state.migrated",
    loggingDropped: "dcp.logging.dropped",
} as const

export type DcpEventName = (typeof DCP_EVENTS)[keyof typeof DCP_EVENTS]

export const DCP_EVENT_NAMES: readonly DcpEventName[] = Object.values(DCP_EVENTS)

const DCP_EVENT_SET: ReadonlySet<string> = new Set(DCP_EVENT_NAMES)

/** Fixed outcome vocabulary. Never a message or a free-form status string. */
export const LOG_OUTCOMES = ["started", "completed", "failed", "skipped", "cancelled"] as const

export type LogOutcome = (typeof LOG_OUTCOMES)[number]

/** Fixed error/reason categories used instead of raw error text. */
export const LOG_REASONS = [
    "none",
    "invalid_request",
    "not_found",
    "permission",
    "timeout",
    "conflict",
    "unavailable",
    "internal",
    "write_failed",
    "limit_reached",
    "disabled",
    "unsupported",
] as const

export type LogReason = (typeof LOG_REASONS)[number]

/**
 * Fixed count-key vocabulary. Counts are aggregate measurements, never
 * caller-authored labels: a call site cannot smuggle a filename, URL, prompt
 * fragment, or other private token through a count key.
 */
export const DCP_COUNT_KEYS = [
    "messages",
    "parts",
    "tools",
    "tokens",
    "afterTokens",
    "characters",
    "dropped",
] as const

export type DcpCountKey = (typeof DCP_COUNT_KEYS)[number]

export type DcpCounts = Partial<Record<DcpCountKey, number>>

/**
 * Bounded metadata fields accepted by every event. Identifiers are opaque
 * host-issued ids (validated again by the serializer); counts use the fixed
 * vocabulary above; reason/outcome are fixed enums. Free text has no field
 * here at all.
 */
export interface DcpEventFields {
    sessionId?: string
    opId?: string
    parentOpId?: string
    runId?: string
    round?: number
    outcome?: LogOutcome
    reason?: LogReason
    durationMs?: number
    counts?: Readonly<DcpCounts>
}

/** True when the value is a catalog event name. */
export function isDcpEventName(value: string): value is DcpEventName {
    return DCP_EVENT_SET.has(value)
}
