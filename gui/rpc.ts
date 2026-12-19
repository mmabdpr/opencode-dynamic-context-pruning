/**
 * The `dcp.status` payload. Only `enabled` is required: the panel normalizes
 * absent, empty or wrong-typed version/commit metadata to a stable header
 * instead of rejecting the whole status.
 */
export interface DcpStatus {
    enabled: boolean
    version?: unknown
    commit?: unknown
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
    /** Request timeout in seconds, clamped by the host to 1..300. */
    timeout?: number
}

/** The host bounds `RpcAsync` requests to 300 seconds. */
export const RPC_MAX_TIMEOUT_SECONDS = 300

/**
 * A GUI-initiated out-of-band run is capped at 240 seconds so the live request
 * stays inside the `RpcAsync` bound; longer runs belong to the CLI/tool paths.
 */
export const COMPRESS_MAX_TIMEOUT_SECONDS = 240

export const COMPRESS_PLAN_TIMEOUT_MESSAGE =
    "The compression plan's timeout is outside the GUI's 1–240 second limit. Preview again with a valid timeout; nothing was started."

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

export type CompressPermission = "ask" | "allow" | "deny"
export type CompressStopReason = "completed" | "timeout" | "budget" | "no-progress" | "failed"

/** The resolved plan a `dcp.compress` dry run returns. */
export interface CompressPlanPayload {
    sessionID: string
    instruction: string
    timeoutMinutes: number
    permission: CompressPermission
    before: number
}

/** The direct `dcp.compress` response. Broadcast events are advisory and unused here. */
export interface CompressResultPayload {
    sessionID: string
    dryRun: boolean
    plan?: CompressPlanPayload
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

export interface CompressRequestPayload {
    sessionID: string
    instruction?: string
    timeoutMinutes: number
    dryRun: boolean
}

export type CompressFailureKind =
    | RpcFailureKind
    | "permission-denied"
    | "already-running"
    | "run-failed"

export interface CompressFailure {
    ok: false
    kind: CompressFailureKind
    message: string
    /** True once the request was handed to the host transport. */
    sent: boolean
}

export type CompressResult<T> = { ok: true; data: T } | CompressFailure

export const COMPRESS_ERROR_MESSAGES = {
    "permission-denied": "Out-of-band compression requires permission allow for this session.",
    "already-running": "Another out-of-band compression is already running for this session.",
    "run-failed": "The out-of-band compression run failed.",
} as const

type CompressTypedFailureKind = keyof typeof COMPRESS_ERROR_MESSAGES

const COMPRESS_ERROR_TYPES: Readonly<Record<string, CompressTypedFailureKind>> = {
    permissionDenied: "permission-denied",
    alreadyRunning: "already-running",
    runFailed: "run-failed",
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * Read the Desktop host's RPC result envelope. `Server.RpcAsync` wraps every
 * method result as `{ output: T }` (the protocol's `RpcOutput`); a body without
 * a record envelope is malformed and must never be trusted as the payload.
 */
function readRpcEnvelope(payload: unknown): unknown {
    if (!isRecord(payload)) {
        return undefined
    }
    return payload.output
}

function isFiniteNumber(value: unknown): value is number {
    return typeof value === "number" && Number.isFinite(value)
}

function isPermission(value: unknown): value is CompressPermission {
    return value === "ask" || value === "allow" || value === "deny"
}

function isStopReason(value: unknown): value is CompressStopReason {
    return (
        value === "completed" ||
        value === "timeout" ||
        value === "budget" ||
        value === "no-progress" ||
        value === "failed"
    )
}

/** True when a plan timeout, in minutes, resolves to the GUI's 1..240 second bound. */
export function isCompressTimeoutInRange(timeoutMinutes: number): boolean {
    return (
        isFiniteNumber(timeoutMinutes) &&
        timeoutMinutes >= 1 / 60 &&
        timeoutMinutes <= COMPRESS_MAX_TIMEOUT_SECONDS / 60
    )
}

/** Validate the dry-run plan before the panel trusts it. */
export function isCompressPlan(value: unknown): value is CompressPlanPayload {
    return (
        isRecord(value) &&
        typeof value.sessionID === "string" &&
        typeof value.instruction === "string" &&
        isFiniteNumber(value.timeoutMinutes) &&
        isCompressTimeoutInRange(value.timeoutMinutes) &&
        isPermission(value.permission) &&
        isFiniteNumber(value.before)
    )
}

const DCP_CONTEXT_NUMBER_FIELDS = [
    "system",
    "user",
    "assistant",
    "tools",
    "summaries",
    "toolCount",
    "toolsInContextCount",
    "prunedTokens",
    "prunedToolCount",
    "prunedMessageCount",
    "total",
    "reportedTotal",
    "liveTotal",
] as const

const DCP_STATS_NUMBER_FIELDS = [
    "sessionTokens",
    "sessionSummaryTokens",
    "sessionDurationMs",
    "sessionTools",
    "sessionMessages",
] as const

const DCP_ALL_TIME_NUMBER_FIELDS = [
    "totalTokens",
    "totalTools",
    "totalMessages",
    "sessionCount",
] as const

function hasFiniteNumbers(value: Record<string, unknown>, keys: readonly string[]): boolean {
    return keys.every((key) => isFiniteNumber(value[key]))
}

/**
 * Validate the `dcp.status` payload before the panel reads its header fields.
 * `version` and `commit` are optional metadata that `statusSecondary` turns
 * into the stable `DCP`/`vX` render, so their absence or wrong type must not
 * fail the status fetch itself.
 */
export function isDcpStatus(value: unknown): value is DcpStatus {
    return isRecord(value) && typeof value.enabled === "boolean"
}

function isDcpAllTimeStats(value: unknown): value is DcpAllTimeStats {
    return isRecord(value) && hasFiniteNumbers(value, DCP_ALL_TIME_NUMBER_FIELDS)
}

function isDcpStats(value: unknown): value is DcpStats {
    return (
        isRecord(value) &&
        hasFiniteNumbers(value, DCP_STATS_NUMBER_FIELDS) &&
        isDcpAllTimeStats(value.allTime)
    )
}

function isDcpContext(value: unknown): value is DcpContext {
    return (
        isRecord(value) &&
        hasFiniteNumbers(value, DCP_CONTEXT_NUMBER_FIELDS) &&
        typeof value.systemKnown === "boolean" &&
        typeof value.reportedFresh === "boolean"
    )
}

/**
 * Validate the `dcp.snapshot` payload before the model reads any field. Unknown
 * extra fields are allowed; every field the model consumes must be typed.
 */
export function isDcpSnapshot(value: unknown): value is DcpSnapshot {
    if (!isRecord(value)) {
        return false
    }
    if (typeof value.manualMode !== "boolean" || typeof value.canCompress !== "boolean") {
        return false
    }
    if (value.blockedReason !== undefined && typeof value.blockedReason !== "string") {
        return false
    }
    return isDcpContext(value.context) && isDcpStats(value.stats)
}

/** Validate a live result before the panel reports before/after numbers. */
export function isCompressResult(value: unknown): value is CompressResultPayload {
    if (!isRecord(value)) {
        return false
    }
    if (typeof value.sessionID !== "string" || typeof value.dryRun !== "boolean") {
        return false
    }
    if (value.dryRun) {
        return isCompressPlan(value.plan)
    }
    if (
        !isStopReason(value.stopped) ||
        !isFiniteNumber(value.before) ||
        !isFiniteNumber(value.after)
    ) {
        return false
    }
    if (value.chunks !== undefined && !isFiniteNumber(value.chunks)) {
        return false
    }
    if (value.rounds !== undefined && !isFiniteNumber(value.rounds)) {
        return false
    }
    return true
}

function parseJson(text: string | undefined): unknown {
    if (text === undefined || text.length === 0) {
        return null
    }
    try {
        return JSON.parse(text)
    } catch {
        return null
    }
}

/** A dry-run plan whose timeout alone is outside the GUI bound, for a distinct error. */
function outOfRangePlanTimeout(value: unknown): boolean {
    if (!isRecord(value) || value.dryRun !== true || !isRecord(value.plan)) {
        return false
    }
    return (
        isFiniteNumber(value.plan.timeoutMinutes) &&
        !isCompressTimeoutInRange(value.plan.timeoutMinutes)
    )
}

/**
 * A typed RPC failure is a raw `Failure` body: `{ type, message, data }`.
 * Failure bodies are deliberately not unwrapped like success output: they match
 * the `_tag: "RpcError"` body `cli/rpc-client.ts` maps, not the `{ output }`
 * result envelope. An enveloped failure body is still accepted because the
 * Desktop host has wrapped results before. The direct response is authoritative;
 * never infer a failure type from HTTP status alone.
 */
function readCompressFailureKind(
    response: ServerResponseLike<unknown>,
): CompressTypedFailureKind | null {
    for (const body of [response.json, parseJson(response.text)]) {
        for (const candidate of [body, isRecord(body) ? body.output : undefined]) {
            if (!isRecord(candidate) || typeof candidate.type !== "string") {
                continue
            }
            const kind = COMPRESS_ERROR_TYPES[candidate.type]
            if (kind !== undefined) {
                return kind
            }
        }
    }
    return null
}

function compressFailure(
    kind: CompressFailureKind,
    message: string,
    sent: boolean,
): CompressFailure {
    return { ok: false, kind, message, sent }
}

async function invokeCompress(
    server: RpcServerLike,
    target: GuiTarget,
    input: CompressRequestPayload,
    requestDryRun: boolean,
): Promise<CompressResult<CompressResultPayload>> {
    if (!server.IsLive()) {
        return compressFailure("offline", RPC_MESSAGES.offline, false)
    }

    let response: ServerResponseLike<unknown>
    try {
        response = await server.RpcAsync("dcp", "compress", input, {
            server: target.server,
            directory: target.directory,
            timeout: RPC_MAX_TIMEOUT_SECONDS,
        })
    } catch {
        return compressFailure("fetch", RPC_MESSAGES.fetch, true)
    }

    if (response.status === 0) {
        return compressFailure("offline", RPC_MESSAGES.offline, true)
    }

    if (!response.ok) {
        if (response.status === 404) {
            return compressFailure("unavailable", RPC_MESSAGES.unavailable, true)
        }
        const typed = readCompressFailureKind(response)
        if (typed !== null) {
            return compressFailure(typed, COMPRESS_ERROR_MESSAGES[typed], true)
        }
        return compressFailure("response", httpFailureMessage(response.status), true)
    }

    const output = readRpcEnvelope(response.json)
    if (!isCompressResult(output)) {
        if (requestDryRun && outOfRangePlanTimeout(output)) {
            return compressFailure("invalid", COMPRESS_PLAN_TIMEOUT_MESSAGE, true)
        }
        return compressFailure("invalid", RPC_MESSAGES.invalid, true)
    }
    // A response whose dryRun flag disagrees with the request is a protocol
    // mismatch: reject it here so no caller reads plan, stopped, before or after
    // from the wrong shape.
    if (output.dryRun !== requestDryRun) {
        return compressFailure("invalid", RPC_MESSAGES.invalid, true)
    }
    return { ok: true, data: output }
}

export function compressRequest(
    sessionID: string,
    instruction: string,
    timeoutMinutes: number,
    dryRun: boolean,
): CompressRequestPayload {
    const trimmed = instruction.trim()
    return {
        sessionID,
        ...(trimmed.length > 0 ? { instruction } : {}),
        timeoutMinutes,
        dryRun,
    }
}

export function requestCompressDryRun(
    server: RpcServerLike,
    target: GuiTarget,
    instruction: string,
    timeoutMinutes: number,
): Promise<CompressResult<CompressResultPayload>> {
    return invokeCompress(
        server,
        target,
        compressRequest(target.sessionId, instruction, timeoutMinutes, true),
        true,
    )
}

export function requestCompressRun(
    server: RpcServerLike,
    target: GuiTarget,
    instruction: string,
    timeoutMinutes: number,
): Promise<CompressResult<CompressResultPayload>> {
    if (!isCompressTimeoutInRange(timeoutMinutes)) {
        return Promise.resolve(compressFailure("invalid", COMPRESS_PLAN_TIMEOUT_MESSAGE, false))
    }
    return invokeCompress(
        server,
        target,
        compressRequest(target.sessionId, instruction, timeoutMinutes, false),
        false,
    )
}

type DcpMethod = "status" | "snapshot" | "manual"

export function httpFailureMessage(status: number): string {
    return `DCP request failed (HTTP ${status}).`
}

async function invokeRpc<T>(
    server: RpcServerLike,
    method: DcpMethod,
    input: unknown,
    target: GuiTarget,
    isValidOutput: (value: unknown) => boolean,
): Promise<RpcResult<T>> {
    if (!server.IsLive()) {
        return { ok: false, kind: "offline", message: RPC_MESSAGES.offline }
    }

    let response: ServerResponseLike<unknown>
    try {
        response = await server.RpcAsync<unknown, unknown>("dcp", method, input, {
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

    const output = readRpcEnvelope(response.json)
    if (!isValidOutput(output)) {
        return { ok: false, kind: "invalid", message: RPC_MESSAGES.invalid }
    }

    return { ok: true, data: output as unknown as T }
}

export function fetchStatus(
    server: RpcServerLike,
    target: GuiTarget,
): Promise<RpcResult<DcpStatus>> {
    return invokeRpc<DcpStatus>(server, "status", {}, target, isDcpStatus)
}

export function fetchSnapshot(
    server: RpcServerLike,
    target: GuiTarget,
): Promise<RpcResult<DcpSnapshot>> {
    return invokeRpc<DcpSnapshot>(
        server,
        "snapshot",
        { sessionID: target.sessionId },
        target,
        isDcpSnapshot,
    )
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
        isRecord,
    )
}
