/**
 * Minimal DCP config loader for the standalone CLI.
 *
 * `lib/config.ts` imports the ESM-only `jsonc-parser/lib/esm/main.js` subpath,
 * which Node/tsx cannot load directly (the package build normally bundles it).
 * The CLI therefore reads the same files with the package root entry and keeps
 * only the fields the foundation needs. Later CLI tasks can widen `CliConfig`.
 */

import { dirname, join, resolve } from "node:path"
import { parse } from "jsonc-parser"
import type { CliConfig, DiscoveryEnvironment, PermissionAction, ReadFileSystem } from "./types"

export const DEFAULT_CLI_CONFIG: CliConfig = {
    enabled: true,
    debug: false,
    compress: { permission: "allow" },
    manualMode: { enabled: false },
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
    }
}

function isPermission(value: unknown): value is PermissionAction {
    return value === "ask" || value === "allow" || value === "deny"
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
