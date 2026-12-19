/**
 * Metadata-only diagnostics over the console each host already owns.
 *
 * The Desktop contract (1.22) exposes no logging service and no logging
 * capability, and the TUI has no DCP log directory, so the only diagnostic
 * channel available to these host-run halves is their existing console. This
 * module adapts that console behind a small owned port: call sites never touch
 * `console` directly, tests inject a recording or failing host, and the GUI
 * still opens no files and adds no RPC.
 *
 * The adapter is a privacy boundary. A record carries only a fixed event name
 * and the fixed outcome/reason vocabularies; prompts, message text, reasoning,
 * tool I/O, OOB instructions, raw errors or stacks, URLs, secrets and absolute
 * paths have no field here and are dropped even if a caller smuggles them
 * through a widened type.
 *
 * Emission never throws and returns nothing, so a missing or broken host
 * console cannot change a panel state, a TUI setup, or a command outcome.
 */

export const HOST_DIAGNOSTIC_LEVELS = ["debug", "info", "warn", "error"] as const

export type HostDiagnosticLevel = (typeof HOST_DIAGNOSTIC_LEVELS)[number]

/** A configured diagnostic level; `off` disables the adapter entirely. */
export type HostConsoleLevel = HostDiagnosticLevel | "off"

/** Matches the structured logger's default, so host consoles stay quiet on success. */
export const DEFAULT_HOST_CONSOLE_LEVEL = "warn" satisfies HostConsoleLevel

/** The only event names the two host halves may emit. */
export const HOST_DIAGNOSTIC_EVENTS = ["dcp.gui.refresh", "dcp.tui.setup"] as const

export type HostDiagnosticEvent = (typeof HOST_DIAGNOSTIC_EVENTS)[number]

/** Fixed outcome vocabulary. Never a message or a free-form status string. */
export const HOST_DIAGNOSTIC_OUTCOMES = [
    "started",
    "completed",
    "failed",
    "skipped",
    "cancelled",
] as const

export type HostDiagnosticOutcome = (typeof HOST_DIAGNOSTIC_OUTCOMES)[number]

/** Fixed error/reason categories used instead of raw error text. */
export const HOST_DIAGNOSTIC_REASONS = [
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

export type HostDiagnosticReason = (typeof HOST_DIAGNOSTIC_REASONS)[number]

/**
 * Bounded metadata accepted by every event. Identifiers and free text have no
 * field here: the console line only ever describes what happened, never the
 * content it happened to.
 */
export interface HostDiagnosticFields {
    outcome?: HostDiagnosticOutcome
    reason?: HostDiagnosticReason
}

/** The console methods a host promises to provide. */
export interface HostConsoleLike {
    debug(...data: unknown[]): void
    info(...data: unknown[]): void
    warn(...data: unknown[]): void
    error(...data: unknown[]): void
}

/** The owned port every diagnostic call site depends on. */
export interface HostDiagnosticPort {
    readonly enabled: boolean
    emit(
        level: HostDiagnosticLevel,
        event: HostDiagnosticEvent,
        fields?: HostDiagnosticFields,
    ): void
}

/** A port that admits nothing, used when the composition root wires no host. */
export const DISABLED_HOST_DIAGNOSTICS: HostDiagnosticPort = {
    enabled: false,
    emit: () => {},
}

export interface HostConsoleAdapterOptions {
    level: HostConsoleLevel
    console?: HostConsoleLike | null
}

const SEVERITY: Record<HostDiagnosticLevel, number> = {
    debug: 10,
    info: 20,
    warn: 30,
    error: 40,
}

const LEVEL_SET: ReadonlySet<string> = new Set(HOST_DIAGNOSTIC_LEVELS)
const EVENT_SET: ReadonlySet<string> = new Set(HOST_DIAGNOSTIC_EVENTS)
const OUTCOME_SET: ReadonlySet<string> = new Set(HOST_DIAGNOSTIC_OUTCOMES)
const REASON_SET: ReadonlySet<string> = new Set(HOST_DIAGNOSTIC_REASONS)

/**
 * A host may omit the console or expose a partial one. Checking every method
 * up front keeps the emit path free of per-level feature tests.
 */
function isHostConsole(value: HostConsoleLike | null | undefined): value is HostConsoleLike {
    if (typeof value !== "object" || value === null) {
        return false
    }
    return HOST_DIAGNOSTIC_LEVELS.every(
        (level) => typeof (value as unknown as Record<string, unknown>)[level] === "function",
    )
}

/** Serialize only catalog values; an unknown value is dropped, not echoed. */
function encodeFields(fields: HostDiagnosticFields | undefined): string {
    if (fields === undefined) {
        return ""
    }
    const record: { outcome?: HostDiagnosticOutcome; reason?: HostDiagnosticReason } = {}
    if (fields.outcome !== undefined && OUTCOME_SET.has(fields.outcome)) {
        record.outcome = fields.outcome
    }
    if (fields.reason !== undefined && REASON_SET.has(fields.reason)) {
        record.reason = fields.reason
    }
    const json = JSON.stringify(record)
    return json === "{}" ? "" : ` ${json}`
}

/**
 * Wrap any diagnostic port behind the adapter's no-throw guarantee. Call sites
 * treat diagnostics as a side channel: an injected port that throws must never
 * escape an `emit` call and change a refresh, setup, or command outcome.
 */
export function guardHostDiagnostics(port: HostDiagnosticPort): HostDiagnosticPort {
    let enabled = false
    try {
        enabled = port.enabled
    } catch {
        // A port that cannot report its flag is treated as disabled.
    }
    return {
        enabled,
        emit(level, event, fields) {
            try {
                port.emit(level, event, fields)
            } catch {
                // The port is outside our control; diagnostics stay best effort.
            }
        },
    }
}

/**
 * Adapt the host console to the owned port. `level` is fixed by the
 * composition root: both host halves default to `warn`, so successful refreshes
 * stay off the console and only failures are visible.
 */
export function createHostConsoleAdapter(options: HostConsoleAdapterOptions): HostDiagnosticPort {
    try {
        const level = options.level
        const host = isHostConsole(options.console) ? options.console : null
        const threshold = level === "off" ? null : SEVERITY[level]
        return guardHostDiagnostics({
            enabled: host !== null && threshold !== null,
            emit(target, event, fields) {
                // An unknown target level must never reach the host: without
                // this gate `SEVERITY[target]` is undefined and the severity
                // comparison silently passes, letting the value select an
                // arbitrary property on the host object.
                if (host === null || threshold === null || !LEVEL_SET.has(target)) {
                    return
                }
                if (SEVERITY[target] < threshold) {
                    return
                }
                if (!EVENT_SET.has(event)) {
                    return
                }
                host[target](`[dcp] ${target} ${event}${encodeFields(fields)}`)
            },
        })
    } catch {
        // Inspecting a hostile console must not break plugin setup either.
        return DISABLED_HOST_DIAGNOSTICS
    }
}
