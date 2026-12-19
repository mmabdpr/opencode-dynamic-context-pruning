import type { AgentV2Info, SessionMessage, SessionV2Info } from "@opencode-ai/sdk/v2/types"
import type { LogLevel } from "../lib/logging/levels"

export type PermissionAction = "ask" | "allow" | "deny"

/** Structured logging policy parsed by the CLI config loader. */
export interface CliLoggingConfig {
    /** `null` means "not configured": legacy `debug` then the `warn` default apply. */
    level: LogLevel | null
    dir: string | null
    retentionDays: number
    maxFileMB: number
    maxTotalMB: number
    queueMB: number
}

/** The subset of DCP config the CLI foundation reads. */
export interface CliConfig {
    enabled: boolean
    debug: boolean
    compress: { permission: PermissionAction }
    manualMode: { enabled: boolean }
    logging: CliLoggingConfig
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

/** Request accepted by the plugin's `dcp.compress` RPC. */
export interface CompressRpcRequest {
    sessionID: string
    instruction?: string
    timeoutMinutes?: number
    dryRun?: boolean
}

export interface CompressRpcPlan {
    sessionID: string
    instruction: string
    timeoutMinutes: number
    permission: PermissionAction
    before: number
}

export type CompressStopReason = "completed" | "timeout" | "budget" | "no-progress" | "failed"

/** Result returned by the plugin's `dcp.compress` RPC. */
export interface CompressRpcResult {
    sessionID: string
    dryRun: boolean
    plan?: CompressRpcPlan
    stopped?: CompressStopReason
    chunks?: number
    rounds?: number
    before?: number
    after?: number
    blocks?: number
    blocksBefore?: number
    runId?: string
    childSessionID?: string
}

export type CompressProgressPhase = "preparing" | "locked"

export type CompressEvent =
    | { kind: "progress"; phase: CompressProgressPhase; message: string }
    | { kind: "round"; round: number; runId: string; childSessionID: string }

export type CompressFailureCode = "already-running" | "permission-denied" | "run-failed"

export type CompressOutcome =
    | { kind: "result"; result: CompressRpcResult }
    | { kind: "error"; code: CompressFailureCode }

/** Injectable transport so command tests never touch the network. */
export interface CompressTransport {
    compress(
        request: CompressRpcRequest,
        onEvent?: (event: CompressEvent) => void,
    ): Promise<CompressOutcome>
}
