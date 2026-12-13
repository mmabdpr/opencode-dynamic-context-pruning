import type { PluginConfig } from "../config"
import type { Logger } from "../logger"
import type { PromptStore } from "../prompts/store"
import type {
    CompressionBlock,
    CompressionMode,
    SessionState,
    StorageOptions,
    WithParts,
} from "../state"

export interface ToolContext {
    client: any
    state: SessionState
    logger: Logger
    config: PluginConfig
    prompts: PromptStore
    /** Message IDs currently visible to the model; omit to use the recent-context fallback. */
    activeMessageIds?: Set<string>
    /** Persistence seam; defaults to the real filesystem. */
    storage?: StorageOptions
    /** Injected clock (epoch milliseconds); defaults to Date.now. */
    now?: () => number
    /**
     * Fetches the messages for a write and validates the exact session record
     * they came from. OOB writes use this to fail closed when the target left
     * the workspace between the run's load and the legacy write.
     */
    fetchSessionMessages?: (sessionID: string) => Promise<WithParts[]>
    /** Re-validates the target immediately before the legacy writer persists. */
    validateTarget?: (sessionID: string) => Promise<void>
    /**
     * Re-checks that the out-of-band run that started this write still owns
     * the session lock. A suspended write that resumes after a timeout or lock
     * hand-off must fail before touching the target.
     */
    assertOwnership?: () => void
    /**
     * Grants this single authorized write a manual-mode bypass. Kept off
     * SessionState so an ordinary compress tool sharing the same state can
     * never observe or inherit it.
     */
    manualModeBypass?: boolean
    /** Notified when a worker-write persistence attempt fails. */
    onPersistenceError?: (error: unknown) => void
}

export interface CompressRangeEntry {
    startId: string
    endId: string
    summary: string
}

export interface CompressRangeToolArgs {
    topic: string
    content: CompressRangeEntry[]
}

export interface CompressMessageEntry {
    messageId: string
    topic: string
    summary: string
}

export interface CompressMessageToolArgs {
    topic: string
    content: CompressMessageEntry[]
}

export interface BoundaryReference {
    kind: "message" | "compressed-block"
    rawIndex: number
    messageId?: string
    blockId?: number
    anchorMessageId?: string
}

export interface SearchContext {
    rawMessages: WithParts[]
    rawMessagesById: Map<string, WithParts>
    rawIndexById: Map<string, number>
    summaryByBlockId: Map<number, CompressionBlock>
}

export interface SelectionResolution {
    startReference: BoundaryReference
    endReference: BoundaryReference
    messageIds: string[]
    messageTokenById: Map<string, number>
    toolIds: string[]
    requiredBlockIds: number[]
}

export interface ResolvedMessageCompression {
    entry: CompressMessageEntry
    selection: SelectionResolution
    anchorMessageId: string
}

export interface ResolvedRangeCompression {
    index: number
    entry: CompressRangeEntry
    selection: SelectionResolution
    anchorMessageId: string
}

export interface ResolvedMessageCompressionsResult {
    plans: ResolvedMessageCompression[]
    skippedIssues: string[]
    skippedCount: number
}

export interface ParsedBlockPlaceholder {
    raw: string
    blockId: number
    startIndex: number
    endIndex: number
}

export interface InjectedSummaryResult {
    expandedSummary: string
    consumedBlockIds: number[]
}

export interface AppliedCompressionResult {
    compressedTokens: number
    messageIds: string[]
    newlyCompressedMessageIds: string[]
    newlyCompressedToolIds: string[]
}

export interface CompressionStateInput {
    topic: string
    batchTopic: string
    startId: string
    endId: string
    mode: CompressionMode
    runId: number
    compressMessageId: string
    compressCallId?: string
    summaryTokens: number
    /** Injected clock (epoch milliseconds); defaults to Date.now. */
    now?: () => number
}
