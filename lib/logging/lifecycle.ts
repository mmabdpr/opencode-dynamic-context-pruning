import { randomBytes } from "node:crypto"
import { homedir as osHomedir } from "node:os"
import { createNodeLogScheduler, createSystemLogClock } from "./adapters"
import { createNodeLogFs, type LogFs } from "./fs"
import { createStructuredLogger, type LogLimits, type StructuredLogger } from "./logger"
import { createNdjsonSink, defaultLogDirectory, type LogSink } from "./sink"
import type { LogClock, LogScheduler } from "./types"
import type { LogLevel } from "./levels"

/**
 * Composition root for the standalone logger. Production resolves the real
 * Node adapters exactly once; tests inject a sink/clock/scheduler so no unit
 * test touches the filesystem or a real timer.
 */
export type LogRole = "server" | "cli" | "tui" | "worker"

export interface LoggingRuntimeOptions {
    level: LogLevel
    role: LogRole
    component: string
    directory?: string
    env?: Record<string, string | undefined>
    homedir?: () => string
    pid?: number
    instanceId?: string
    dcpVersion?: string
    commit?: string
    sink?: LogSink
    clock?: LogClock
    scheduler?: LogScheduler
    random?: () => string
    limits?: Partial<LogLimits>
    /** Injects the sink filesystem so tests never touch a real directory. */
    fs?: LogFs
    retentionDays?: number
    maxFileMB?: number
    maxTotalMB?: number
}

export interface LoggingRuntime {
    logger: StructuredLogger
    close(): Promise<void>
}

const PROCESS_ENV = process.env
const PROCESS_HOME = osHomedir
const PROCESS_PID = process.pid

function defaultRandomToken(): string {
    return randomBytes(6).toString("hex")
}

function createInstanceId(role: LogRole, pid: number, random: () => string): string {
    return `${role}-${String(pid)}-${random()}`
}

function noop(): void {}

function megabytesToBytes(megabytes: number | undefined): number | undefined {
    return megabytes === undefined ? undefined : Math.round(megabytes * 1024 * 1024)
}

function queueBytesFor(queueMB: number): number {
    return Math.max(1, Math.round(queueMB * 1024 * 1024))
}

/**
 * Logging is an observability side channel: if composition fails for any
 * reason, setup keeps working with a logger that admits nothing.
 */
const DISABLED_LOGGER: StructuredLogger = {
    level: "off",
    isEnabled: () => false,
    error: noop,
    warn: noop,
    info: noop,
    debug: noop,
    child: () => DISABLED_LOGGER,
    close: async () => {},
}

export function createDisabledLoggingRuntime(): LoggingRuntime {
    return { logger: DISABLED_LOGGER, close: () => DISABLED_LOGGER.close() }
}

function composeRuntime(options: LoggingRuntimeOptions): LoggingRuntime {
    const env = options.env ?? PROCESS_ENV
    const homedir = options.homedir ?? PROCESS_HOME
    const pid = options.pid ?? PROCESS_PID
    const clock = options.clock ?? createSystemLogClock()
    const scheduler = options.scheduler ?? createNodeLogScheduler()
    const random = options.random ?? defaultRandomToken
    let sink = options.sink
    if (!sink) {
        const home = homedir()
        sink = createNdjsonSink({
            fs: options.fs ?? createNodeLogFs(),
            clock,
            directory: options.directory ?? defaultLogDirectory(env, home),
            role: options.role,
            pid,
            random,
            env,
            homedir: home,
            retentionDays: options.retentionDays,
            maxFileBytes: megabytesToBytes(options.maxFileMB),
            maxTotalBytes: megabytesToBytes(options.maxTotalMB),
        })
    }
    const logger = createStructuredLogger({
        level: options.level,
        component: options.component,
        role: options.role,
        pid,
        instanceId: options.instanceId ?? createInstanceId(options.role, pid, random),
        sink,
        clock,
        scheduler,
        limits: options.limits,
        dcpVersion: options.dcpVersion,
        commit: options.commit,
    })
    return {
        logger,
        close: () => logger.close(),
    }
}

export function createLoggingRuntime(options: LoggingRuntimeOptions): LoggingRuntime {
    try {
        return composeRuntime(options)
    } catch {
        return createDisabledLoggingRuntime()
    }
}

/**
 * Effective plugin logging policy resolved once by the V2 setup composition
 * root from the plugin config, the legacy `debug` flag, and the process
 * environment. `dir: null` means "use the default XDG state directory".
 */
export interface PluginLoggingPolicy {
    level: LogLevel
    dir: string | null
    retentionDays: number
    maxFileMB: number
    maxTotalMB: number
    queueMB: number
}

/**
 * Setup-level logging seam. Tests provide a fully injected runtime; otherwise
 * the policy supplies the level, directory, retention/rotation budgets, and
 * queue cap. The role/component identify the server runtime in every record.
 */
export interface PluginLoggingOptions extends Partial<
    Omit<LoggingRuntimeOptions, "level" | "role" | "component">
> {
    level?: LogLevel
    runtime?: LoggingRuntime
}

export function resolvePluginLogging(
    policy: PluginLoggingPolicy,
    options: PluginLoggingOptions = {},
): LoggingRuntime {
    if (options.runtime) {
        return options.runtime
    }
    return createLoggingRuntime({
        level: options.level ?? policy.level,
        role: "server",
        component: "plugin",
        directory: options.directory ?? policy.dir ?? undefined,
        env: options.env,
        homedir: options.homedir,
        pid: options.pid,
        instanceId: options.instanceId,
        dcpVersion: options.dcpVersion,
        commit: options.commit,
        sink: options.sink,
        clock: options.clock,
        scheduler: options.scheduler,
        random: options.random,
        limits: { ...options.limits, queueBytes: queueBytesFor(policy.queueMB) },
        fs: options.fs,
        retentionDays: policy.retentionDays,
        maxFileMB: policy.maxFileMB,
        maxTotalMB: policy.maxTotalMB,
    })
}
