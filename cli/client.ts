/**
 * OpenCode V2 SDK adapter for the standalone CLI.
 *
 * The factory takes the resolved `ServerInfo` so callers can inject a fake
 * client in tests; only `createSdkClient` touches the real SDK package.
 */

import { createOpencodeClient } from "@opencode-ai/sdk/v2"
import { DEFAULT_SERVER_USERNAME } from "./discovery"
import type { ServerInfo, SdkClient, SdkClientFactory } from "./types"

/** Basic-auth header expected by the OpenCode server (`user:password`). */
export function buildBasicAuthHeader(username: string, password: string): string {
    return `Basic ${Buffer.from(`${username}:${password}`, "utf8").toString("base64")}`
}

export function authHeaders(server: ServerInfo): Record<string, string> | undefined {
    if (server.password === undefined) {
        return undefined
    }
    return {
        Authorization: buildBasicAuthHeader(
            server.username || DEFAULT_SERVER_USERNAME,
            server.password,
        ),
    }
}

/** Dependencies of the liveness probe; both are injectable for unit tests. */
export interface HealthProbeOptions {
    fetchImpl?: typeof fetch
    timeoutMs?: number
}

const DEFAULT_HEALTH_TIMEOUT_MS = 3000

/**
 * Cheap liveness probe for a discovered registration. The OpenCode server
 * exposes `GET /global/health`; Basic auth is forwarded when configured.
 * The probe fails closed: a connection error, a timeout, or a stalled
 * response is reported as unhealthy instead of hanging the CLI.
 */
export async function probeServerHealth(
    server: ServerInfo,
    options: HealthProbeOptions = {},
): Promise<boolean> {
    const fetchImpl = options.fetchImpl ?? fetch
    const timeoutMs = options.timeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS
    try {
        const response = await fetchImpl(`${server.url}/global/health`, {
            headers: authHeaders(server),
            signal: AbortSignal.timeout(timeoutMs),
        })
        return response.ok === true
    } catch {
        return false
    }
}

export function createSdkClient(server: ServerInfo): SdkClient {
    return createOpencodeClient({
        baseUrl: server.url,
        headers: authHeaders(server),
    }) as unknown as SdkClient
}

export const defaultClientFactory: SdkClientFactory = (server) => createSdkClient(server)
