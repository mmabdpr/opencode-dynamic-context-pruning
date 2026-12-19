/**
 * Log level policy for the structured DCP logger. Levels are ordered by
 * severity; a configured level admits itself and every more severe level.
 * `off` admits nothing.
 */
export const LOG_LEVELS = ["debug", "info", "warn", "error", "off"] as const

export type LogLevel = (typeof LOG_LEVELS)[number]

/** A level that can produce a record; `off` only configures the logger. */
export type EnabledLogLevel = Exclude<LogLevel, "off">

const LEVEL_SEVERITY: Record<EnabledLogLevel, number> = {
    debug: 10,
    info: 20,
    warn: 30,
    error: 40,
}

/** True when `level` is admitted by the configured level. */
export function isLogLevelEnabled(configured: LogLevel, level: EnabledLogLevel): boolean {
    if (configured === "off") {
        return false
    }
    return LEVEL_SEVERITY[level] >= LEVEL_SEVERITY[configured]
}

/** Narrow an untrusted value (config or environment) to a log level. */
export function isLogLevel(value: unknown): value is LogLevel {
    return typeof value === "string" && (LOG_LEVELS as readonly unknown[]).includes(value)
}
