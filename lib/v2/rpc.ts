import { tool } from "@opencode-ai/plugin"

const z = tool.schema
const session = z.object({ sessionID: z.string() })
const stats = z.object({
    sessionTokens: z.number(),
    sessionSummaryTokens: z.number(),
    sessionDurationMs: z.number(),
    sessionTools: z.number(),
    sessionMessages: z.number(),
    allTime: z.object({
        totalTokens: z.number(),
        totalTools: z.number(),
        totalMessages: z.number(),
        sessionCount: z.number(),
    }),
})
const context = z.object({
    system: z.number(),
    user: z.number(),
    assistant: z.number(),
    tools: z.number(),
    summaries: z.number(),
    toolCount: z.number(),
    toolsInContextCount: z.number(),
    prunedTokens: z.number(),
    prunedToolCount: z.number(),
    prunedMessageCount: z.number(),
    total: z.number(),
    reportedTotal: z.number(),
    liveTotal: z.number(),
    systemKnown: z.boolean(),
    reportedFresh: z.boolean(),
})

/** Request to run an out-of-band compression inside the plugin process. */
export const compressInput = z.object({
    sessionID: z.string(),
    instruction: z.string().optional(),
    timeoutMinutes: z.number().optional(),
    dryRun: z.boolean().optional(),
})

/** Resolved target and effective limits, returned by a dry run. */
export const compressPlan = z.object({
    sessionID: z.string(),
    instruction: z.string(),
    timeoutMinutes: z.number(),
    permission: z.enum(["ask", "allow", "deny"]),
    before: z.number(),
})

/**
 * Final or partial outcome of an out-of-band compression. The worker report
 * and raw messages are intentionally absent so no transcript content leaves
 * the plugin process.
 */
export const compressResult = z.object({
    sessionID: z.string(),
    dryRun: z.boolean(),
    plan: compressPlan.optional(),
    stopped: z.enum(["completed", "timeout", "budget", "no-progress", "failed"]).optional(),
    chunks: z.number().optional(),
    rounds: z.number().optional(),
    before: z.number().optional(),
    after: z.number().optional(),
    blocks: z.number().optional(),
    blocksBefore: z.number().optional(),
    runId: z.string().optional(),
    childSessionID: z.string().optional(),
})

export const compressProgressEvent = z.object({
    sessionID: z.string(),
    phase: z.enum(["preparing", "locked", "persisting"]),
    message: z.string(),
})

export const compressRoundEvent = z.object({
    sessionID: z.string(),
    round: z.number(),
    runId: z.string(),
    childSessionID: z.string(),
})

export const compressErrorEvent = z.object({
    sessionID: z.string(),
    code: z.enum(["permission-denied", "already-running", "run-failed"]),
    message: z.string(),
})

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
            input: z.object({}),
            output: z.object({
                enabled: z.boolean(),
                version: z.string(),
                commit: z.string(),
            }),
        },
        snapshot: {
            input: session,
            output: z.object({
                manualMode: z.boolean(),
                canCompress: z.boolean(),
                blockedReason: z.string().optional(),
                context,
                stats,
            }),
        },
        manual: { input: session.extend({ enabled: z.boolean() }), output: z.object({}) },
        compress: {
            input: compressInput,
            output: compressResult,
            errors: {
                alreadyRunning: z.object({ sessionID: z.string() }),
                permissionDenied: z.object({ sessionID: z.string() }),
                runFailed: z.object({ sessionID: z.string() }),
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
