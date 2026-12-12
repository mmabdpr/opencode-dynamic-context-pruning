import type { AgentV2Info, SessionMessage, SessionV2Info } from "@opencode-ai/sdk/v2/types"

export type PermissionAction = "ask" | "allow" | "deny"

/** The subset of DCP config the CLI foundation reads. */
export interface CliConfig {
    enabled: boolean
    debug: boolean
    compress: { permission: PermissionAction }
    manualMode: { enabled: boolean }
}

/**
 * Where the CLI found the OpenCode server.
 *
 * Precedence, highest first:
 *   1. `--server <url>` (`"flag"`)
 *   2. `OPENCODE_SERVER_URL` (`"env"`)
 *   3. the local OpenCode service registration (`"discovery"`)
 */
export type DiscoverySource = "flag" | "env" | "discovery"

/** Where the Basic-auth password came from. */
export type AuthSource = "env" | "discovery" | "none"

export interface ServerInfo {
    url: string
    source: DiscoverySource
    authSource: AuthSource
    /** Basic-auth username. OpenCode uses `opencode` by default. */
    username: string
    password?: string
    /** Present when `source` is `"discovery"` and the file carried them. */
    pid?: number
    version?: string
    serviceFile?: string
}

/** Environment variables that participate in server discovery. */
export type DiscoveryEnvironment = Record<string, string | undefined>

/** Minimal filesystem seam so discovery can be unit-tested without disk I/O. */
export interface ReadFileSystem {
    readFile(path: string, encoding: "utf8"): Promise<string>
}

export interface SdkResult<T> {
    data?: T
    error?: unknown
}

/** The subset of the OpenCode V2 SDK client the CLI foundation needs. */
export interface SdkSessionApi {
    get(input: { sessionID: string }): Promise<SdkResult<SessionV2Info>>
    context(input: { sessionID: string }): Promise<SdkResult<SessionMessage[]>>
}

export interface SdkAgentApi {
    list(input?: { location?: { directory?: string } }): Promise<SdkResult<AgentV2Info[]>>
}

export interface SdkClient {
    v2: {
        session: SdkSessionApi
        agent: SdkAgentApi
    }
}

export type SdkClientFactory = (server: ServerInfo) => SdkClient
