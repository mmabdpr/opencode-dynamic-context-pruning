import type { CompressionTimingState } from "../compress/timing"
import type { IdFormat } from "../message-ids"

// Local structural message DTOs. The pruning pipeline only needs the subset of
// fields below; lib/v2/messages.ts projects native @opencode/ai messages into
// this shape. Keeping the DTOs local avoids a runtime dependency on the V1 SDK
// types while preserving the exact fields shared call sites read and mutate.

export interface TextPartDto {
    id: string
    sessionID: string
    messageID: string
    type: "text"
    text: string
    synthetic?: boolean
    ignored?: boolean
    time?: {
        start: number
        end?: number
    }
    metadata?: Record<string, unknown>
}

export interface SubtaskPartDto {
    id: string
    sessionID: string
    messageID: string
    type: "subtask"
    prompt: string
    description: string
    agent: string
    model?: {
        providerID: string
        modelID: string
    }
    command?: string
}

export interface ReasoningPartDto {
    id: string
    sessionID: string
    messageID: string
    type: "reasoning"
    text: string
    metadata?: Record<string, unknown>
    time: {
        start: number
        end?: number
    }
}

export interface FilePartDto {
    id: string
    sessionID: string
    messageID: string
    type: "file"
    mime: string
    filename?: string
    url: string
    source?: unknown
}

export interface ToolStatePendingDto {
    status: "pending"
    input: Record<string, unknown>
    raw: string
}

export interface ToolStateRunningDto {
    status: "running"
    input: Record<string, unknown>
    title?: string
    metadata?: Record<string, unknown>
    time: {
        start: number
    }
}

export interface ToolStateCompletedDto {
    status: "completed"
    input: Record<string, unknown>
    output: string
    title: string
    metadata: Record<string, unknown>
    time: {
        start: number
        end: number
        compacted?: number
    }
    attachments?: FilePartDto[]
}

export interface ToolStateErrorDto {
    status: "error"
    input: Record<string, unknown>
    error: string
    metadata?: Record<string, unknown>
    time: {
        start: number
        end: number
    }
}

export type ToolStateDto =
    | ToolStatePendingDto
    | ToolStateRunningDto
    | ToolStateCompletedDto
    | ToolStateErrorDto

export interface ToolPartDto {
    id: string
    sessionID: string
    messageID: string
    type: "tool"
    callID: string
    tool: string
    state: ToolStateDto
    metadata?: Record<string, unknown>
}

export interface StepStartPartDto {
    id: string
    sessionID: string
    messageID: string
    type: "step-start"
    snapshot?: string
}

export interface StepFinishPartDto {
    id: string
    sessionID: string
    messageID: string
    type: "step-finish"
    reason: string
    snapshot?: string
    cost: number
    tokens: {
        total?: number
        input: number
        output: number
        reasoning: number
        cache: {
            read: number
            write: number
        }
    }
}

export interface SnapshotPartDto {
    id: string
    sessionID: string
    messageID: string
    type: "snapshot"
    snapshot: string
}

export interface PatchPartDto {
    id: string
    sessionID: string
    messageID: string
    type: "patch"
    hash: string
    files: string[]
}

export interface AgentPartDto {
    id: string
    sessionID: string
    messageID: string
    type: "agent"
    name: string
    source?: {
        value: string
        start: number
        end: number
    }
}

export interface RetryPartDto {
    id: string
    sessionID: string
    messageID: string
    type: "retry"
    attempt: number
    error: unknown
    time: {
        created: number
    }
}

export interface CompactionPartDto {
    id: string
    sessionID: string
    messageID: string
    type: "compaction"
    auto: boolean
    overflow?: boolean
    tail_start_id?: string
}

export type PartDto =
    | TextPartDto
    | SubtaskPartDto
    | ReasoningPartDto
    | FilePartDto
    | ToolPartDto
    | StepStartPartDto
    | StepFinishPartDto
    | SnapshotPartDto
    | PatchPartDto
    | AgentPartDto
    | RetryPartDto
    | CompactionPartDto

export interface UserMessageDto {
    id: string
    sessionID: string
    role: "user"
    time: {
        created: number
    }
    agent: string
    model: {
        providerID: string
        modelID: string
        variant?: string
    }
    summary?: {
        title?: string
        body?: string
    }
    system?: string
    tools?: Record<string, boolean>
}

export interface AssistantMessageDto {
    id: string
    sessionID: string
    role: "assistant"
    time: {
        created: number
        completed?: number
    }
    parentID?: string
    modelID: string
    providerID: string
    mode?: string
    agent: string
    path?: {
        cwd: string
        root: string
    }
    summary?: boolean
    cost?: number
    tokens: {
        total?: number
        input: number
        output: number
        reasoning: number
        cache: {
            read: number
            write: number
        }
    }
    error?: unknown
    finish?: string
    variant?: string
}

export type MessageDto = UserMessageDto | AssistantMessageDto

export interface WithParts {
    info: MessageDto
    parts: PartDto[]
}

export type ToolStatus = "pending" | "running" | "completed" | "error"

export interface ToolParameterEntry {
    tool: string
    parameters: any
    metadata?: Record<string, unknown>
    status?: ToolStatus
    error?: string
    turn: number
    tokenCount?: number
}

export interface SessionStats {
    pruneTokenCounter: number
    totalPruneTokens: number
}

export interface PrunedMessageEntry {
    tokenCount: number
    allBlockIds: number[]
    activeBlockIds: number[]
}

export type CompressionMode = "range" | "message"

export interface CompressionBlock {
    blockId: number
    runId: number
    active: boolean
    deactivatedByUser: boolean
    compressedTokens: number
    summaryTokens: number
    durationMs: number
    mode?: CompressionMode
    topic: string
    batchTopic?: string
    startId: string
    endId: string
    anchorMessageId: string
    compressMessageId: string
    compressCallId?: string
    includedBlockIds: number[]
    consumedBlockIds: number[]
    parentBlockIds: number[]
    directMessageIds: string[]
    directToolIds: string[]
    effectiveMessageIds: string[]
    effectiveToolIds: string[]
    createdAt: number
    deactivatedAt?: number
    deactivatedByBlockId?: number
    summary: string
}

export interface PruneMessagesState {
    byMessageId: Map<string, PrunedMessageEntry>
    blocksById: Map<number, CompressionBlock>
    activeBlockIds: Set<number>
    activeByAnchorMessageId: Map<string, number>
    nextBlockId: number
    nextRunId: number
}

export interface Prune {
    tools: Map<string, number>
    messages: PruneMessagesState
}

export interface PendingManualTrigger {
    sessionId: string
    prompt: string
}

export interface MessageIdState {
    byRawId: Map<string, string>
    byRef: Map<string, string>
    nextRef: number
}

export interface Nudges {
    contextLimitAnchors: Set<string>
    turnNudgeAnchors: Set<string>
    iterationNudgeAnchors: Set<string>
}

export interface SessionState {
    idFormat: IdFormat
    sessionId: string | null
    isSubAgent: boolean
    manualMode: false | "active" | "compress-pending"
    /**
     * Internal bypass for an out-of-band worker write. It is deliberately
     * separate from `manualMode`: snapshot and persistence only ever observe
     * the user's real manual choice (or the configured default), never this
     * transient marker.
     */
    manualModeBypass: boolean
    compressPermission: "ask" | "allow" | "deny" | undefined
    pendingManualTrigger: PendingManualTrigger | null
    prune: Prune
    nudges: Nudges
    stats: SessionStats
    compressionTiming: CompressionTimingState
    toolParameters: Map<string, ToolParameterEntry>
    subAgentResultCache: Map<string, string>
    toolIdList: string[]
    messageIds: MessageIdState
    lastCompaction: number
    currentTurn: number
    modelContextLimit: number | undefined
    systemPromptTokens: number | undefined
}
