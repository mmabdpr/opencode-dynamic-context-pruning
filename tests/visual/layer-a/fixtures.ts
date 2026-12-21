import type {
    CompressPlanPayload,
    CompressResultPayload,
    DcpContext,
    DcpSnapshot,
    DcpStats,
    DcpStatus,
    ServerResponseLike,
} from "../../../gui/rpc.ts"

export const FIXED_CLOCK = 1_700_000_000_000
export const TEST_HEAD = "0123456789abcdef0123456789abcdef01234567"

export interface LayerASession {
    id: string
    serverId: string
    directory: string
    title: string
    agent?: string
    busy: boolean
    version: number
    messagesVersion: number
    cost: number
    parentId?: string
}

export const SESSION_A: LayerASession = {
    id: "ses_a",
    serverId: "srv-a",
    directory: "/work/a",
    title: "Session A",
    agent: "build",
    busy: false,
    version: 1,
    messagesVersion: 1,
    cost: 0,
}

export const AGENTLESS_SESSION_B: LayerASession = {
    id: "ses_b",
    serverId: "srv-b",
    directory: "/work/b",
    title: "Session B",
    busy: false,
    version: 1,
    messagesVersion: 1,
    cost: 0,
}

export const AGENT_SESSION_B: LayerASession = {
    ...AGENTLESS_SESSION_B,
    agent: "build",
}

export const DEFAULT_STATUS: DcpStatus = {
    enabled: true,
    version: "4.0.0",
    commit: "abcdef1234567890",
}

export const BASE_CONTEXT: DcpContext = {
    system: 100,
    user: 200,
    assistant: 300,
    tools: 400,
    summaries: 500,
    toolCount: 6,
    toolsInContextCount: 4,
    prunedTokens: 700,
    prunedToolCount: 2,
    prunedMessageCount: 1,
    total: 999,
    reportedTotal: 1200,
    liveTotal: 1500,
    systemKnown: true,
    reportedFresh: true,
}

export const BASE_STATS: DcpStats = {
    sessionTokens: 700,
    sessionSummaryTokens: 500,
    sessionDurationMs: 2500,
    sessionTools: 2,
    sessionMessages: 1,
    allTime: {
        totalTokens: 9000,
        totalTools: 18,
        totalMessages: 7,
        sessionCount: 3,
    },
}

export interface SnapshotOptions {
    manualMode?: boolean
    canCompress?: boolean
    blockedReason?: string
    context?: Partial<DcpContext>
    stats?: Partial<Omit<DcpStats, "allTime">> & { allTime?: Partial<DcpStats["allTime"]> }
}

export function snapshotFixture(options: SnapshotOptions = {}): DcpSnapshot {
    const snapshot: DcpSnapshot = {
        manualMode: options.manualMode ?? false,
        canCompress: options.canCompress ?? true,
        context: { ...BASE_CONTEXT, ...(options.context ?? {}) },
        stats: {
            ...BASE_STATS,
            ...(options.stats ?? {}),
            allTime: {
                ...BASE_STATS.allTime,
                ...(options.stats?.allTime ?? {}),
            },
        },
    }
    if (options.blockedReason !== undefined) snapshot.blockedReason = options.blockedReason
    return snapshot
}

export function emptySnapshotFixture(): DcpSnapshot {
    return snapshotFixture({
        context: {
            system: 0,
            user: 0,
            assistant: 0,
            tools: 0,
            summaries: 0,
            toolCount: 0,
            toolsInContextCount: 0,
            prunedTokens: 0,
            prunedToolCount: 0,
            prunedMessageCount: 0,
            total: 0,
            reportedTotal: 0,
            liveTotal: 0,
            systemKnown: true,
            reportedFresh: true,
        },
        stats: {
            sessionTokens: 0,
            sessionSummaryTokens: 0,
            sessionDurationMs: 0,
            sessionTools: 0,
            sessionMessages: 0,
            allTime: { totalTokens: 0, totalTools: 0, totalMessages: 0, sessionCount: 0 },
        },
    })
}

export function statusResponse(
    overrides: Partial<DcpStatus> = {},
): ServerResponseLike<{ output: DcpStatus }> {
    return { ok: true, status: 200, json: { output: { ...DEFAULT_STATUS, ...overrides } } }
}

export function snapshotResponse(
    options: SnapshotOptions = {},
): ServerResponseLike<{ output: DcpSnapshot }> {
    return { ok: true, status: 200, json: { output: snapshotFixture(options) } }
}

export function emptySnapshotResponse(): ServerResponseLike<{ output: DcpSnapshot }> {
    return { ok: true, status: 200, json: { output: emptySnapshotFixture() } }
}

export function manualResponse(): ServerResponseLike<{ output: Record<string, unknown> }> {
    return { ok: true, status: 200, json: { output: {} } }
}

export function planResponse(
    overrides: Partial<CompressPlanPayload> = {},
): ServerResponseLike<{ output: CompressResultPayload }> {
    const plan: CompressPlanPayload = {
        sessionID: "ses_a",
        instruction: "summarize stale tool output",
        timeoutMinutes: 4,
        permission: "allow",
        before: 1500,
        ...overrides,
    }
    return { ok: true, status: 200, json: { output: { sessionID: "ses_a", dryRun: true, plan } } }
}

export function runResponse(
    overrides: Partial<CompressResultPayload> = {},
): ServerResponseLike<{ output: CompressResultPayload }> {
    return {
        ok: true,
        status: 200,
        json: {
            output: {
                sessionID: "ses_a",
                dryRun: false,
                stopped: "completed",
                before: 1500,
                after: 900,
                chunks: 3,
                rounds: 1,
                ...overrides,
            },
        },
    }
}

export function runFailureResponse(): ServerResponseLike<unknown> {
    return { ok: false, status: 409, json: { type: "runFailed", message: "compression failed" } }
}

export function httpFailureResponse(status = 500): ServerResponseLike<unknown> {
    return { ok: false, status, text: "server error" }
}
