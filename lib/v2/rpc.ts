import type { Rpc } from "@opencode/plugin"

/**
 * V2 RPC schemas are portable JSON Schema documents (the host validates them
 * across the process boundary). They deliberately avoid the legacy V1 tool
 * schema helper.
 */
const object = (properties: Record<string, unknown>, required?: string[]) =>
    ({
        type: "object",
        properties,
        ...(required ? { required } : {}),
        additionalProperties: false,
    }) as const satisfies Rpc.PortableValueSchema

/**
 * Request schemas accept unknown keys. The legacy Zod objects stripped extra
 * properties instead of rejecting the request, and older/newer clients may
 * send fields this plugin does not know yet.
 */
const inputObject = (properties: Record<string, unknown>, required?: string[]) =>
    ({
        type: "object",
        properties,
        ...(required ? { required } : {}),
        additionalProperties: true,
    }) as const satisfies Rpc.PortableValueSchema

const string = { type: "string" } as const satisfies Rpc.PortableValueSchema
const number = { type: "number" } as const satisfies Rpc.PortableValueSchema
const boolean = { type: "boolean" } as const satisfies Rpc.PortableValueSchema

const sessionID = object({ sessionID: string }, ["sessionID"])
const sessionIDInput = inputObject({ sessionID: string }, ["sessionID"])

const stats = object(
    {
        sessionTokens: number,
        sessionSummaryTokens: number,
        sessionDurationMs: number,
        sessionTools: number,
        sessionMessages: number,
        allTime: object(
            {
                totalTokens: number,
                totalTools: number,
                totalMessages: number,
                sessionCount: number,
            },
            ["totalTokens", "totalTools", "totalMessages", "sessionCount"],
        ),
    },
    [
        "sessionTokens",
        "sessionSummaryTokens",
        "sessionDurationMs",
        "sessionTools",
        "sessionMessages",
        "allTime",
    ],
)

const context = object(
    {
        system: number,
        user: number,
        assistant: number,
        tools: number,
        summaries: number,
        toolCount: number,
        toolsInContextCount: number,
        prunedTokens: number,
        prunedToolCount: number,
        prunedMessageCount: number,
        total: number,
        reportedTotal: number,
        liveTotal: number,
        systemKnown: boolean,
        reportedFresh: boolean,
    },
    [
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
        "systemKnown",
        "reportedFresh",
    ],
)

/** Request to run an out-of-band compression inside the plugin process. */
export const compressInput = inputObject(
    {
        sessionID: string,
        instruction: string,
        timeoutMinutes: number,
        dryRun: boolean,
    },
    ["sessionID"],
)

const permission = {
    type: "string",
    enum: ["ask", "allow", "deny"],
} as const satisfies Rpc.PortableValueSchema

const stopReason = {
    type: "string",
    enum: ["completed", "timeout", "budget", "no-progress", "failed"],
} as const satisfies Rpc.PortableValueSchema

/** Resolved target and effective limits, returned by a dry run. */
export const compressPlan = object(
    {
        sessionID: string,
        instruction: string,
        timeoutMinutes: number,
        permission,
        before: number,
    },
    ["sessionID", "instruction", "timeoutMinutes", "permission", "before"],
)

/**
 * Final or partial outcome of an out-of-band compression. The worker report
 * and raw messages are intentionally absent so no transcript content leaves
 * the plugin process.
 */
export const compressResult = object(
    {
        sessionID: string,
        dryRun: boolean,
        plan: compressPlan,
        stopped: stopReason,
        chunks: number,
        rounds: number,
        before: number,
        after: number,
        blocks: number,
        blocksBefore: number,
        runId: string,
        childSessionID: string,
    },
    ["sessionID", "dryRun"],
)

const phase = {
    type: "string",
    enum: ["preparing", "locked", "persisting"],
} as const satisfies Rpc.PortableValueSchema

export const compressProgressEvent = object(
    {
        sessionID: string,
        phase,
        message: string,
    },
    ["sessionID", "phase", "message"],
)

export const compressRoundEvent = object(
    {
        sessionID: string,
        round: number,
        runId: string,
        childSessionID: string,
    },
    ["sessionID", "round", "runId", "childSessionID"],
)

const errorCode = {
    type: "string",
    enum: ["permission-denied", "already-running", "run-failed"],
} as const satisfies Rpc.PortableValueSchema

export const compressErrorEvent = object(
    {
        sessionID: string,
        code: errorCode,
        message: string,
    },
    ["sessionID", "code", "message"],
)

export type CompressPermission = "ask" | "allow" | "deny"
export type CompressStopReason = "completed" | "timeout" | "budget" | "no-progress" | "failed"

export interface CompressInput {
    sessionID: string
    instruction?: string
    timeoutMinutes?: number
    dryRun?: boolean
}

export interface CompressPlan {
    sessionID: string
    instruction: string
    timeoutMinutes: number
    permission: CompressPermission
    before: number
}

export interface CompressResult {
    sessionID: string
    dryRun: boolean
    plan?: CompressPlan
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

export interface CompressProgressEvent {
    sessionID: string
    phase: "preparing" | "locked" | "persisting"
    message: string
}

export interface CompressRoundEvent {
    sessionID: string
    round: number
    runId: string
    childSessionID: string
}

export interface CompressErrorEvent {
    sessionID: string
    code: "permission-denied" | "already-running" | "run-failed"
    message: string
}

export const rpc = {
    id: "dcp",
    methods: {
        status: {
            input: inputObject({}),
            output: object(
                {
                    enabled: boolean,
                    version: string,
                    commit: string,
                },
                ["enabled", "version", "commit"],
            ),
        },
        snapshot: {
            input: sessionIDInput,
            output: object(
                {
                    manualMode: boolean,
                    canCompress: boolean,
                    blockedReason: string,
                    context,
                    stats,
                },
                ["manualMode", "canCompress", "context", "stats"],
            ),
        },
        manual: {
            input: inputObject({ sessionID: string, enabled: boolean }, ["sessionID", "enabled"]),
            output: object({}),
        },
        compress: {
            input: compressInput,
            output: compressResult,
            errors: {
                alreadyRunning: sessionID,
                permissionDenied: sessionID,
                runFailed: sessionID,
            },
        },
    },
    events: {
        compressProgress: { schema: compressProgressEvent },
        compressRound: { schema: compressRoundEvent },
        compressResult: { schema: compressResult },
        compressError: { schema: compressErrorEvent },
    },
} as const
