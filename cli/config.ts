/**
 * Minimal DCP config loader for the standalone CLI.
 *
 * `lib/config.ts` imports the ESM-only `jsonc-parser/lib/esm/main.js` subpath,
 * which Node/tsx cannot load directly (the package build normally bundles it).
 * The CLI therefore reads the same files with the package root entry and keeps
 * only the fields the foundation needs. Later CLI tasks can widen `CliConfig`.
 */

import { randomBytes } from "node:crypto"
import { homedir as osHomedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { parse } from "jsonc-parser"
import { createNodeLogScheduler, createSystemLogClock } from "../lib/logging/adapters"
import { createNodeLogFs, type LogFs } from "../lib/logging/fs"
import { isLogLevel, type LogLevel } from "../lib/logging/levels"
import {
    createDisabledLoggingRuntime,
    createLoggingRuntime,
    type LoggingRuntime,
} from "../lib/logging/lifecycle"
import { createNdjsonSink, defaultLogDirectory, type LogSink } from "../lib/logging/sink"
import type { LogClock, LogScheduler } from "../lib/logging/types"
import type {
    CliConfig,
    CliLoggingConfig,
    DiscoveryEnvironment,
    PermissionAction,
    ReadFileSystem,
} from "./types"

/** Effective CLI logging policy after config, legacy debug, and environment. */
export interface ResolvedCliLoggingConfig {
    level: LogLevel
    dir: string | null
    retentionDays: number
    maxFileMB: number
    maxTotalMB: number
    queueMB: number
}

export const DEFAULT_CLI_LOGGING: CliLoggingConfig = {
    level: null,
    dir: null,
    retentionDays: 7,
    maxFileMB: 8,
    maxTotalMB: 128,
    queueMB: 4,
}

export const DEFAULT_CLI_CONFIG: CliConfig = {
    enabled: true,
    debug: false,
    compress: { permission: "allow" },
    manualMode: { enabled: false },
    logging: { ...DEFAULT_CLI_LOGGING },
}

export interface LoadCliConfigInput {
    fs: ReadFileSystem
    env: DiscoveryEnvironment
    homeDir: string
    cwd: string
}

export interface CliConfigSource {
    fs: ReadFileSystem
    env: DiscoveryEnvironment
    homeDir: string
}

/**
 * Bind the I/O seams once and resolve the project config from a caller-supplied
 * directory (the session's `location.directory`), not the process cwd.
 */
export function createCliConfigLoader(
    source: CliConfigSource,
): (cwd: string) => Promise<CliConfig> {
    return (cwd) => loadCliConfig({ ...source, cwd })
}

function nonEmpty(value: string | undefined): string | undefined {
    const trimmed = value?.trim()
    return trimmed ? trimmed : undefined
}

function cloneConfig(config: CliConfig): CliConfig {
    return {
        enabled: config.enabled,
        debug: config.debug,
        compress: { permission: config.compress.permission },
        manualMode: { enabled: config.manualMode.enabled },
        logging: { ...config.logging },
    }
}

function isPermission(value: unknown): value is PermissionAction {
    return value === "ask" || value === "allow" || value === "deny"
}

function isPositiveNumber(value: unknown): value is number {
    return typeof value === "number" && Number.isFinite(value) && value > 0
}

function mergeLogging(base: CliLoggingConfig, value: unknown): CliLoggingConfig {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return base
    }
    const source = value as Record<string, unknown>
    const next = { ...base }
    if (isLogLevel(source.level)) {
        next.level = source.level
    }
    if (typeof source.dir === "string" || source.dir === null) {
        next.dir = source.dir
    }
    for (const key of ["retentionDays", "maxFileMB", "maxTotalMB", "queueMB"] as const) {
        if (isPositiveNumber(source[key])) {
            next[key] = source[key]
        }
    }
    return next
}

function mergeConfig(base: CliConfig, data: Record<string, unknown>): CliConfig {
    const next = cloneConfig(base)
    if (typeof data.enabled === "boolean") {
        next.enabled = data.enabled
    }
    if (typeof data.debug === "boolean") {
        next.debug = data.debug
    }
    const manualMode = data.manualMode
    if (typeof manualMode === "object" && manualMode !== null && !Array.isArray(manualMode)) {
        const enabled = (manualMode as Record<string, unknown>).enabled
        if (typeof enabled === "boolean") {
            next.manualMode.enabled = enabled
        }
    }
    const compress = data.compress
    if (typeof compress === "object" && compress !== null && !Array.isArray(compress)) {
        const permission = (compress as Record<string, unknown>).permission
        if (isPermission(permission)) {
            next.compress.permission = permission
        }
    }
    next.logging = mergeLogging(next.logging, data.logging)
    return next
}

function parseConfigText(raw: string, path: string): Record<string, unknown> {
    const data = parse(raw, undefined, { allowTrailingComma: true })
    if (typeof data !== "object" || data === null || Array.isArray(data)) {
        throw new Error(`Invalid DCP config at ${path}`)
    }
    return data as Record<string, unknown>
}

async function readConfigDir(
    fs: ReadFileSystem,
    directory: string,
): Promise<Record<string, unknown> | undefined> {
    for (const name of ["dcp.jsonc", "dcp.json"]) {
        const path = join(directory, name)
        let raw: string
        try {
            raw = await fs.readFile(path, "utf8")
        } catch {
            continue
        }
        return parseConfigText(raw, path)
    }
    return undefined
}

async function readProjectConfig(
    fs: ReadFileSystem,
    cwd: string,
): Promise<Record<string, unknown> | undefined> {
    let current = resolve(cwd)
    while (true) {
        const config = await readConfigDir(fs, join(current, ".opencode"))
        if (config) {
            return config
        }
        const parent = dirname(current)
        if (parent === current) {
            return undefined
        }
        current = parent
    }
}

export async function loadCliConfig(input: LoadCliConfigInput): Promise<CliConfig> {
    let config = cloneConfig(DEFAULT_CLI_CONFIG)

    const configHome = nonEmpty(input.env.XDG_CONFIG_HOME) ?? join(input.homeDir, ".config")
    const global = await readConfigDir(input.fs, join(configHome, "opencode"))
    if (global) {
        config = mergeConfig(config, global)
    }

    const configDir = nonEmpty(input.env.OPENCODE_CONFIG_DIR)
    if (configDir) {
        const scoped = await readConfigDir(input.fs, configDir)
        if (scoped) {
            config = mergeConfig(config, scoped)
        }
    }

    const project = await readProjectConfig(input.fs, input.cwd)
    if (project) {
        config = mergeConfig(config, project)
    }

    return config
}

/**
 * Resolve the effective logging policy for the CLI:
 * DCP_LOG_LEVEL > configured `logging.level` (any merged layer) >
 * legacy `debug: true` > `warn`. `DCP_LOG_DIR` overrides the configured
 * directory. Invalid environment values fall through instead of failing.
 */
export function resolveCliLoggingConfig(
    config: Pick<CliConfig, "debug" | "logging">,
    env: DiscoveryEnvironment,
): ResolvedCliLoggingConfig {
    const envLevel = env.DCP_LOG_LEVEL?.trim()
    const level: LogLevel = isLogLevel(envLevel)
        ? envLevel
        : (config.logging.level ?? (config.debug ? "debug" : "warn"))
    const envDir = env.DCP_LOG_DIR?.trim()
    const configDir = config.logging.dir?.trim()
    return {
        level,
        dir: envDir || configDir || null,
        retentionDays: config.logging.retentionDays,
        maxFileMB: config.logging.maxFileMB,
        maxTotalMB: config.logging.maxTotalMB,
        queueMB: config.logging.queueMB,
    }
}

/** Injectable seams for the production logging composition root. */
export interface CliLoggingRuntimeOverrides {
    env?: DiscoveryEnvironment
    homedir?: () => string
    pid?: number
    instanceId?: string
    dcpVersion?: string
    fs?: LogFs
    sink?: LogSink
    clock?: LogClock
    scheduler?: LogScheduler
    random?: () => string
}

function cliLogRandom(): string {
    return randomBytes(6).toString("hex")
}

/**
 * Compose the T-0118 structured logger for the CLI. This is the only place
 * the CLI binds real filesystem/clock/timer adapters; unit tests inject a
 * sink or the individual seams, so no test touches disk or a real timer.
 * Composition is fail-open: a broken logging setup returns a disabled runtime
 * and never changes the command result.
 */
export function createCliLoggingRuntime(
    policy: ResolvedCliLoggingConfig,
    overrides: CliLoggingRuntimeOverrides = {},
): LoggingRuntime {
    try {
        const env = overrides.env ?? process.env
        const pid = overrides.pid ?? process.pid
        const clock = overrides.clock ?? createSystemLogClock()
        const scheduler = overrides.scheduler ?? createNodeLogScheduler()
        let sink = overrides.sink
        if (!sink) {
            const home = (overrides.homedir ?? osHomedir)()
            sink = createNdjsonSink({
                fs: overrides.fs ?? createNodeLogFs(),
                clock,
                directory: policy.dir ?? defaultLogDirectory(env, home),
                role: "cli",
                pid,
                random: overrides.random ?? cliLogRandom,
                env,
                homedir: home,
                retentionDays: policy.retentionDays,
                maxFileBytes: Math.round(policy.maxFileMB * 1024 * 1024),
                maxTotalBytes: Math.round(policy.maxTotalMB * 1024 * 1024),
            })
        }
        return createLoggingRuntime({
            level: policy.level,
            role: "cli",
            component: "cli",
            pid,
            instanceId: overrides.instanceId,
            dcpVersion: overrides.dcpVersion,
            random: overrides.random,
            sink,
            clock,
            scheduler,
            limits: { queueBytes: Math.max(1, Math.round(policy.queueMB * 1024 * 1024)) },
        })
    } catch {
        return createDisabledLoggingRuntime()
    }
}
