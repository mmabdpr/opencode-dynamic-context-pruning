/**
 * Server discovery for the standalone DCP CLI.
 *
 * Precedence, highest first:
 *   1. `--server <url>` passed by the caller.
 *   2. `OPENCODE_SERVER_URL`.
 *   3. The OpenCode background-service registration written by
 *      `opencode serve --service` to
 *      `${XDG_STATE_HOME:-~/.local/state}/opencode/service.json`.
 *
 * The registration file was verified against the installed OpenCode 2.5.1
 * binary: it writes `{ id, version, url, pid, password }` and authenticates
 * with HTTP Basic using the username `opencode` and that password. The
 * `~/.config/opencode/service.json` file only carries host/port settings and
 * is not usable for URL discovery.
 *
 * A discovered registration is not trusted on its own: callers can pass a
 * `healthCheck` and a failed check rejects the registration with a clear error
 * instead of sending credentials to a stale process. The probe composition
 * root passes the cheap `GET /global/health` adapter.
 *
 * Explicit and environment URLs only take a password from the environment.
 * This keeps a locally discovered service password from being sent to an
 * arbitrary host supplied on the command line.
 */

import { join } from "node:path"
import type { DiscoveryEnvironment, ReadFileSystem, ServerInfo } from "./types"

export const DEFAULT_SERVER_USERNAME = "opencode"
export const SERVICE_FILE = "service.json"

export class ServerDiscoveryError extends Error {
    readonly code = "SERVER_NOT_FOUND"

    constructor(message: string) {
        super(message)
        this.name = "ServerDiscoveryError"
    }
}

export interface ServiceRegistration {
    url: string
    password?: string
    pid?: number
    version?: string
}

export interface ResolveServerInput {
    /** Value of `--server`, if any. */
    server?: string
    env: DiscoveryEnvironment
    fs: ReadFileSystem
    /** Injected so the fallback path is testable without touching `$HOME`. */
    homeDir: string
    /**
     * Cheap liveness probe for a discovered registration. Without it the
     * registration is used as-is; with it, a failed or throwing check makes
     * discovery fail closed.
     */
    healthCheck?: (server: ServerInfo) => Promise<boolean>
}

function nonEmpty(value: string | undefined): string | undefined {
    const trimmed = value?.trim()
    return trimmed ? trimmed : undefined
}

export function stateServicePath(env: DiscoveryEnvironment, homeDir: string): string {
    const stateHome = nonEmpty(env.XDG_STATE_HOME) ?? join(homeDir, ".local", "state")
    return join(stateHome, "opencode", SERVICE_FILE)
}

export function normalizeServerUrl(value: string): string {
    const trimmed = value.trim()
    if (!trimmed) {
        throw new ServerDiscoveryError("The OpenCode server URL is empty.")
    }
    let url: URL
    try {
        url = new URL(trimmed)
    } catch {
        throw new ServerDiscoveryError(
            "Invalid OpenCode server URL: it could not be parsed. Pass a plain http(s) URL.",
        )
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
        throw new ServerDiscoveryError(
            `Invalid OpenCode server URL protocol: ${url.protocol.replace(":", "")}`,
        )
    }
    return trimmed.replace(/\/+$/, "")
}

export function parseServiceRegistration(raw: string): ServiceRegistration | null {
    let value: unknown
    try {
        value = JSON.parse(raw)
    } catch {
        return null
    }
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return null
    }
    const record = value as Record<string, unknown>
    if (typeof record.url !== "string" || !record.url.trim()) {
        return null
    }
    if (record.password !== undefined && typeof record.password !== "string") {
        return null
    }
    if (
        record.pid !== undefined &&
        (typeof record.pid !== "number" || !Number.isInteger(record.pid) || record.pid < 0)
    ) {
        return null
    }
    if (record.version !== undefined && typeof record.version !== "string") {
        return null
    }
    return {
        url: record.url.trim(),
        ...(record.password !== undefined ? { password: record.password } : {}),
        ...(record.pid !== undefined ? { pid: record.pid } : {}),
        ...(record.version !== undefined ? { version: record.version } : {}),
    }
}

export async function resolveServer(input: ResolveServerInput): Promise<ServerInfo> {
    const username = nonEmpty(input.env.OPENCODE_SERVER_USERNAME) ?? DEFAULT_SERVER_USERNAME
    const envPassword = nonEmpty(input.env.OPENCODE_SERVER_PASSWORD)

    const explicit = nonEmpty(input.server)
    if (explicit) {
        return {
            url: normalizeServerUrl(explicit),
            source: "flag",
            authSource: envPassword ? "env" : "none",
            username,
            ...(envPassword ? { password: envPassword } : {}),
        }
    }

    const fromEnv = nonEmpty(input.env.OPENCODE_SERVER_URL)
    if (fromEnv) {
        return {
            url: normalizeServerUrl(fromEnv),
            source: "env",
            authSource: envPassword ? "env" : "none",
            username,
            ...(envPassword ? { password: envPassword } : {}),
        }
    }

    const serviceFile = stateServicePath(input.env, input.homeDir)
    let raw: string
    try {
        raw = await input.fs.readFile(serviceFile, "utf8")
    } catch {
        throw new ServerDiscoveryError(
            `Could not find a running OpenCode server. Pass --server, set OPENCODE_SERVER_URL, or start OpenCode (looked for ${serviceFile}).`,
        )
    }

    const service = parseServiceRegistration(raw)
    if (!service) {
        throw new ServerDiscoveryError(
            `The OpenCode service registration at ${serviceFile} is invalid. Pass --server or set OPENCODE_SERVER_URL.`,
        )
    }

    const password = envPassword ?? service.password
    const discovered: ServerInfo = {
        url: normalizeServerUrl(service.url),
        source: "discovery",
        authSource: envPassword ? "env" : service.password !== undefined ? "discovery" : "none",
        username,
        ...(password !== undefined ? { password } : {}),
        ...(service.pid !== undefined ? { pid: service.pid } : {}),
        ...(service.version !== undefined ? { version: service.version } : {}),
        serviceFile,
    }

    if (input.healthCheck) {
        let healthy = false
        try {
            healthy = await input.healthCheck(discovered)
        } catch {
            healthy = false
        }
        if (!healthy) {
            throw new ServerDiscoveryError(
                `The OpenCode service registration at ${serviceFile} was found but failed its health check (/global/health); the registration was not health-checked successfully. Start OpenCode again, pass --server, or set OPENCODE_SERVER_URL.`,
            )
        }
    }

    return discovered
}
