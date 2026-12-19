export interface DcpStatus {
    enabled: boolean
    version: string
    commit: string
}

export interface DcpContext {
    system: number
    user: number
    assistant: number
    tools: number
    summaries: number
    toolCount: number
    toolsInContextCount: number
    prunedTokens: number
    prunedToolCount: number
    prunedMessageCount: number
    total: number
    reportedTotal: number
    liveTotal: number
    systemKnown: boolean
    reportedFresh: boolean
}

export interface DcpAllTimeStats {
    totalTokens: number
    totalTools: number
    totalMessages: number
    sessionCount: number
}

export interface DcpStats {
    sessionTokens: number
    sessionSummaryTokens: number
    sessionDurationMs: number
    sessionTools: number
    sessionMessages: number
    allTime: DcpAllTimeStats
}

export interface DcpSnapshot {
    manualMode: boolean
    canCompress: boolean
    blockedReason?: string
    context: DcpContext
    stats: DcpStats
}

export interface GuiTarget {
    server: string
    directory: string
    sessionId: string
}

export interface ServerResponseLike<T> {
    ok: boolean
    status: number
    json?: T
    text?: string
    error?: string
}

export interface RpcOptionsLike {
    server?: string
    directory?: string
}

export interface RpcServerLike {
    IsLive(): boolean
    RpcAsync<T = unknown, TInput = unknown>(
        rpcId: string,
        method: string,
        input?: TInput,
        options?: RpcOptionsLike,
    ): Promise<ServerResponseLike<T>>
}

export type RpcFailureKind = "offline" | "unavailable" | "fetch" | "response" | "invalid"

export interface RpcFailure {
    ok: false
    kind: RpcFailureKind
    message: string
}

export interface RpcSuccess<T> {
    ok: true
    data: T
}

export type RpcResult<T> = RpcSuccess<T> | RpcFailure

export const RPC_MESSAGES = {
    offline: "OpenCode server is offline.",
    unavailable: "DCP server plugin not loaded",
    fetch: "Couldn't reach DCP",
    invalid: "DCP returned an invalid response.",
} as const

type DcpMethod = "status" | "snapshot" | "manual"

export function httpFailureMessage(status: number): string {
    return `DCP request failed (HTTP ${status}).`
}

async function invokeRpc<T>(
    server: RpcServerLike,
    method: DcpMethod,
    input: unknown,
    target: GuiTarget,
): Promise<RpcResult<T>> {
    if (!server.IsLive()) {
        return { ok: false, kind: "offline", message: RPC_MESSAGES.offline }
    }

    let response: ServerResponseLike<T>
    try {
        response = await server.RpcAsync<T, unknown>("dcp", method, input, {
            server: target.server,
            directory: target.directory,
        })
    } catch {
        return { ok: false, kind: "fetch", message: RPC_MESSAGES.fetch }
    }

    if (response.status === 0) {
        return { ok: false, kind: "offline", message: RPC_MESSAGES.offline }
    }

    if (!response.ok) {
        if (response.status === 404) {
            return { ok: false, kind: "unavailable", message: RPC_MESSAGES.unavailable }
        }
        return { ok: false, kind: "response", message: httpFailureMessage(response.status) }
    }

    if (response.json === undefined || response.json === null) {
        return { ok: false, kind: "invalid", message: RPC_MESSAGES.invalid }
    }

    return { ok: true, data: response.json }
}

export function fetchStatus(
    server: RpcServerLike,
    target: GuiTarget,
): Promise<RpcResult<DcpStatus>> {
    return invokeRpc<DcpStatus>(server, "status", {}, target)
}

export function fetchSnapshot(
    server: RpcServerLike,
    target: GuiTarget,
): Promise<RpcResult<DcpSnapshot>> {
    return invokeRpc<DcpSnapshot>(server, "snapshot", { sessionID: target.sessionId }, target)
}

export function setManualMode(
    server: RpcServerLike,
    target: GuiTarget,
    enabled: boolean,
): Promise<RpcResult<Record<string, never>>> {
    return invokeRpc<Record<string, never>>(
        server,
        "manual",
        { sessionID: target.sessionId, enabled },
        target,
    )
}
