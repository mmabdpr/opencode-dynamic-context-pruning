import type { SessionState, ToolParameterEntry, WithParts } from "./types"
import type { Logger } from "../logger"
import { applyPendingCompressionDurations } from "../compress/timing"
import {
    loadManualModeSetting,
    loadSessionStateResult,
    persistedStateToken,
    saveSessionState,
    type PersistedSessionState,
    type SessionStateLoadResult,
    type StorageOptions,
} from "./persistence"
import { migrateForkStateForSession } from "./fork-migration"
import {
    isSubAgentSession,
    findLastCompactionTimestamp,
    countTurns,
    resetOnCompaction,
    createPruneMessagesState,
    loadPruneMessagesState,
    loadPruneMap,
    collectTurnNudgeAnchors,
} from "./utils"
import { getLastUserMessage } from "../messages/query"
import type { IdFormat } from "../message-ids"

/**
 * The persisted manual-mode setting captured by the baseline read that
 * initializes a session projection. The wrapper records that the read already
 * happened; `persisted` is undefined when the record carries no boolean
 * setting, so the refresh consumes the snapshot instead of reading again.
 */
export interface ManualModeBaseline {
    persisted: boolean | undefined
}

export const checkSession = async (
    client: any,
    state: SessionState,
    logger: Logger,
    messages: WithParts[],
    manualModeDefault: boolean,
    options?: StorageOptions,
    deferSave?: (task: () => Promise<void>) => void,
    manualModeBaseline?: ManualModeBaseline,
): Promise<void> => {
    const lastUserMessage = getLastUserMessage(messages)
    if (!lastUserMessage) {
        return
    }

    const lastSessionId = lastUserMessage.info.sessionID

    let baseline = manualModeBaseline
    if (state.sessionId === null || state.sessionId !== lastSessionId) {
        logger.info(`Session changed: ${state.sessionId} -> ${lastSessionId}`)
        baseline = await ensureSessionInitialized(
            client,
            state,
            lastSessionId,
            logger,
            messages,
            manualModeDefault,
            options,
        )
    }

    const lastCompactionTimestamp = findLastCompactionTimestamp(messages)
    if (lastCompactionTimestamp > state.lastCompaction) {
        state.lastCompaction = lastCompactionTimestamp
        resetOnCompaction(state)
        logger.info("Detected compaction - reset stale state", {
            timestamp: lastCompactionTimestamp,
        })

        const persist = () => {
            if (deferSave) {
                deferSave(() => saveSessionState(state, logger, undefined, options))
                return
            }
            void saveSessionState(state, logger, undefined, options)
        }
        persist()
    }

    state.currentTurn = countTurns(state, messages)
    await refreshManualMode(state, lastSessionId, logger, manualModeDefault, options, baseline)
}

export function createSessionState(idFormat: IdFormat = "xml"): SessionState {
    return {
        idFormat,
        sessionId: null,
        isSubAgent: false,
        manualMode: false,
        compressPermission: undefined,
        pendingManualTrigger: null,
        prune: {
            tools: new Map<string, number>(),
            messages: createPruneMessagesState(),
        },
        nudges: {
            contextLimitAnchors: new Set<string>(),
            turnNudgeAnchors: new Set<string>(),
            iterationNudgeAnchors: new Set<string>(),
        },
        stats: {
            pruneTokenCounter: 0,
            totalPruneTokens: 0,
        },
        compressionTiming: {
            startsByCallId: new Map<string, number>(),
            pendingByCallId: new Map(),
        },
        toolParameters: new Map<string, ToolParameterEntry>(),
        subAgentResultCache: new Map<string, string>(),
        toolIdList: [],
        messageIds: {
            byRawId: new Map<string, string>(),
            byRef: new Map<string, string>(),
            nextRef: 1,
        },
        lastCompaction: 0,
        currentTurn: 0,
        modelContextLimit: undefined,
        systemPromptTokens: undefined,
    }
}

export function resetSessionState(state: SessionState): void {
    state.sessionId = null
    state.isSubAgent = false
    state.manualMode = false
    state.compressPermission = undefined
    state.pendingManualTrigger = null
    state.prune = {
        tools: new Map<string, number>(),
        messages: createPruneMessagesState(),
    }
    state.nudges = {
        contextLimitAnchors: new Set<string>(),
        turnNudgeAnchors: new Set<string>(),
        iterationNudgeAnchors: new Set<string>(),
    }
    state.stats = {
        pruneTokenCounter: 0,
        totalPruneTokens: 0,
    }
    state.toolParameters.clear()
    state.subAgentResultCache.clear()
    state.toolIdList = []
    state.messageIds = {
        byRawId: new Map<string, string>(),
        byRef: new Map<string, string>(),
        nextRef: 1,
    }
    state.lastCompaction = 0
    state.currentTurn = 0
    state.modelContextLimit = undefined
    state.systemPromptTokens = undefined
}

/**
 * Derive the part of a session state that depends only on the target history:
 * the compaction watermark, the current turn count, and the turn-nudge
 * anchors. Read-only plans and write-capable loads must call this on the same
 * message list so both reconstruct an identical target revision and message
 * scope. It never reads or writes storage.
 */
export function applyHistoryDerivedState(state: SessionState, messages: WithParts[]): void {
    state.lastCompaction = findLastCompactionTimestamp(messages)
    state.currentTurn = countTurns(state, messages)
    state.nudges.turnNudgeAnchors = collectTurnNudgeAnchors(messages)
}

/**
 * Read the persisted record a load derives its projection from and, only when
 * that record has no committed state, remap the parent's state into it.
 *
 * The returned token identifies the exact record this read observed. A caller
 * that later persists the result passes it back as the expected persisted
 * baseline, so the save re-reads the file under the per-file publication guard
 * and refuses unless the record is still that same one. The read that built
 * the projection and the write it feeds therefore form one guarded
 * read-modify-write instead of a stale snapshot overwriting a concurrent
 * publisher's commit (R-0009).
 *
 * An inconclusive read is a typed no-write outcome, never an empty baseline:
 * a failed probe must not be mistaken for a session that has no state.
 */
type SessionBaselineRead =
    | { kind: "read-failed" }
    | {
          kind: "baseline"
          state: PersistedSessionState | null
          token: string | null
          migrated: boolean
      }

async function readSessionBaseline(
    client: any,
    sessionId: string,
    messages: WithParts[],
    logger: Logger,
    isSubAgent: boolean,
    options?: StorageOptions,
): Promise<SessionBaselineRead> {
    const persisted: SessionStateLoadResult = await loadSessionStateResult(
        sessionId,
        logger,
        options,
    )
    if (persisted.kind === "failed") {
        return { kind: "read-failed" }
    }

    let baseline = persisted.kind === "loaded" ? persisted.state : null
    // Capture the token before the migration replaces the baseline: it must
    // identify the record that was actually on disk when this load started.
    const token = persistedStateToken(baseline)
    let migrated = false

    if ((baseline === null || isEmptyPersistedState(baseline)) && !isSubAgent) {
        const forkState = await migrateForkStateForSession(
            client,
            sessionId,
            messages,
            logger,
            options,
        )
        if (forkState) {
            baseline = forkState
            migrated = true
        }
    }

    return { kind: "baseline", state: baseline, token, migrated }
}

/**
 * Snapshot the persisted manual-mode setting from the baseline read, keeping
 * the absence of a boolean setting distinct from a caller that has no baseline
 * snapshot at all.
 */
function manualModeBaseline(persisted: PersistedSessionState | null): ManualModeBaseline {
    if (persisted === null) {
        return { persisted: undefined }
    }
    return {
        persisted: typeof persisted.manualMode === "boolean" ? persisted.manualMode : undefined,
    }
}

/**
 * Declare the six-argument overload first so initializer-role callers that
 * ignore the projection snapshot keep their Promise<void> contract instead of
 * being shadowed by the optional-argument baseline overload.
 */
export function ensureSessionInitialized(
    client: any,
    state: SessionState,
    sessionId: string,
    logger: Logger,
    messages: WithParts[],
    manualModeEnabled: boolean,
): Promise<void>
export function ensureSessionInitialized(
    client: any,
    state: SessionState,
    sessionId: string,
    logger: Logger,
    messages: WithParts[],
    manualModeEnabled: boolean,
    options?: StorageOptions,
    reload?: boolean,
): Promise<ManualModeBaseline | undefined>
export async function ensureSessionInitialized(
    client: any,
    state: SessionState,
    sessionId: string,
    logger: Logger,
    messages: WithParts[],
    manualModeEnabled: boolean,
    options?: StorageOptions,
    reload = false,
): Promise<ManualModeBaseline | undefined | void> {
    if (state.sessionId === sessionId && !reload) {
        return undefined
    }

    // logger.info("session ID = " + sessionId)
    // logger.info("Initializing session state", { sessionId: sessionId })

    resetSessionState(state)
    state.manualMode = manualModeEnabled ? "active" : false
    state.sessionId = sessionId

    const isSubAgent = await isSubAgentSession(client, sessionId)
    state.isSubAgent = isSubAgent
    // logger.info("isSubAgent = " + isSubAgent)

    applyHistoryDerivedState(state, messages)

    const read = await readSessionBaseline(client, sessionId, messages, logger, isSubAgent, options)
    if (read.kind === "read-failed") {
        // An unreadable record is not an empty one: refuse to initialize over
        // it so an eventual save cannot replace committed prune state.
        return undefined
    }

    const { state: persisted, token, migrated } = read
    if (persisted === null) {
        return manualModeBaseline(null)
    }

    applyPersistedState(state, persisted)

    const applied = applyPendingCompressionDurations(state)
    if (applied > 0 || migrated) {
        // Revalidate the baseline the projection was built from under the
        // per-file publication guard; a concurrent publisher that committed
        // in the meantime wins and this save is refused (R-0009).
        await saveSessionState(state, logger, undefined, {
            ...options,
            expectedPersistedBaseline: { token },
        })
    }
    return manualModeBaseline(persisted)
}

export interface StagedProjection {
    state: SessionState
    /**
     * The persisted record this projection was built from, as the token a
     * guarded save must revalidate. `null` means the target had no record
     * when it was staged. The save re-reads the record under the per-file
     * publication guard and refuses unless it still carries this token, so
     * the read that informed the projection and the write it feeds are one
     * guarded read-modify-write (R-0009).
     */
    baselineToken: string | null
    /**
     * Initialization applied a fork migration that the write-capable caller
     * must persist once it still owns the target. (A fresh staged state never
     * carries pending compression durations: those timings live only in the
     * live cache, never in persisted state.)
     */
    needsSave: boolean
    /** Persisted manual-mode snapshot captured by this same baseline read. */
    manualModeBaseline: ManualModeBaseline
}

export type StagedSessionStateResult =
    | ({ kind: "staged" } & StagedProjection)
    | { kind: "read-failed" }

/**
 * Build a session state for a compression load without touching the live
 * cache. The staged object is a throwaway projection: a loader that resumes
 * after its run ended can only mutate this copy, never the shared state an
 * in-band publisher may be reading. The caller publishes it after a current
 * ownership and revision check.
 *
 * `isSubAgent` comes from the exact session record the caller already
 * validated, so a write-capable load and a read-only plan agree without a
 * second, fail-open session lookup.
 *
 * A failed read is reported as a typed no-write outcome instead of an empty
 * projection: staging emptiness would let the eventual save replace committed
 * prune state. The read-only plan fails closed on the same condition.
 */
export async function stageSessionState(
    client: any,
    sessionId: string,
    logger: Logger,
    messages: WithParts[],
    manualModeEnabled: boolean,
    isSubAgent: boolean,
    options?: StorageOptions,
): Promise<StagedSessionStateResult> {
    const state = createSessionState("compact")
    state.manualMode = manualModeEnabled ? "active" : false
    state.sessionId = sessionId
    state.isSubAgent = isSubAgent
    applyHistoryDerivedState(state, messages)

    const read = await readSessionBaseline(client, sessionId, messages, logger, isSubAgent, options)
    if (read.kind === "read-failed") {
        return { kind: "read-failed" }
    }
    const { state: baseline, token, migrated } = read
    const baselineSnapshot = manualModeBaseline(baseline)

    if (baseline !== null) {
        applyPersistedState(state, baseline)
        // Applying persisted prune state changes which messages count as
        // compacted, so the turn count must be recomputed from the fresh
        // record exactly as the read-only plan does.
        state.currentTurn = countTurns(state, messages)
    }

    return {
        kind: "staged",
        state,
        baselineToken: token,
        needsSave: migrated,
        manualModeBaseline: baselineSnapshot,
    }
}

/**
 * Copy the in-memory-only fields of the live cached projection into a staged
 * one before it replaces it. Persisted fields are re-read from storage by the
 * staged load, but these exist only in memory: dropping them would lose a
 * pending manual trigger, the internal manual-mode marker, tool parameters,
 * subagent results, compression timings, and the message-ref allocation state
 * later messages must not reuse.
 */
export function carryVolatileSessionState(staged: SessionState, cached: SessionState): void {
    if (cached.manualMode === "compress-pending") {
        staged.manualMode = "compress-pending"
    }
    staged.pendingManualTrigger = cached.pendingManualTrigger
    staged.toolParameters = new Map([...cached.toolParameters, ...staged.toolParameters])
    staged.subAgentResultCache = new Map([
        ...cached.subAgentResultCache,
        ...staged.subAgentResultCache,
    ])
    staged.toolIdList = [...cached.toolIdList, ...staged.toolIdList]
    staged.messageIds = {
        byRawId: new Map([...cached.messageIds.byRawId, ...staged.messageIds.byRawId]),
        byRef: new Map([...cached.messageIds.byRef, ...staged.messageIds.byRef]),
        nextRef: Math.max(cached.messageIds.nextRef, staged.messageIds.nextRef),
    }
    staged.compressionTiming = {
        startsByCallId: new Map([
            ...cached.compressionTiming.startsByCallId,
            ...staged.compressionTiming.startsByCallId,
        ]),
        pendingByCallId: new Map([
            ...cached.compressionTiming.pendingByCallId,
            ...staged.compressionTiming.pendingByCallId,
        ]),
    }
    staged.modelContextLimit ??= cached.modelContextLimit
    staged.systemPromptTokens ??= cached.systemPromptTokens
}

/**
 * Compare two projections of one session. A state whose compaction watermark
 * or block sequence has advanced must never be replaced by an older snapshot.
 */
export function sessionStateOutranks(candidate: SessionState, staged: SessionState): boolean {
    if (candidate.lastCompaction !== staged.lastCompaction) {
        return candidate.lastCompaction > staged.lastCompaction
    }
    return candidate.prune.messages.nextBlockId > staged.prune.messages.nextBlockId
}

export function isEmptyPersistedState(persisted: PersistedSessionState): boolean {
    return (
        Object.keys(persisted.prune.messages?.byMessageId ?? {}).length === 0 &&
        Object.keys(persisted.prune.messages?.blocksById ?? {}).length === 0 &&
        Object.keys(persisted.prune.tools ?? {}).length === 0
    )
}

export function applyPersistedState(state: SessionState, persisted: PersistedSessionState): void {
    if (typeof persisted.manualMode === "boolean") {
        state.manualMode = persisted.manualMode ? "active" : false
    }

    state.prune.tools = loadPruneMap(persisted.prune.tools)
    state.prune.messages = loadPruneMessagesState(persisted.prune.messages)
    state.nudges.contextLimitAnchors = new Set<string>(persisted.nudges.contextLimitAnchors)
    state.nudges.turnNudgeAnchors = new Set<string>([
        ...state.nudges.turnNudgeAnchors,
        ...(persisted.nudges.turnNudgeAnchors || []),
    ])
    state.nudges.iterationNudgeAnchors = new Set<string>(
        persisted.nudges.iterationNudgeAnchors || [],
    )
    state.stats = {
        pruneTokenCounter: persisted.stats?.pruneTokenCounter || 0,
        totalPruneTokens: persisted.stats?.totalPruneTokens || 0,
    }
}

export async function refreshManualMode(
    state: SessionState,
    sessionId: string,
    logger: Logger,
    manualModeDefault: boolean,
    options?: StorageOptions,
    baseline?: ManualModeBaseline,
): Promise<void> {
    if (state.manualMode === "compress-pending") {
        return
    }

    const persisted = baseline
        ? baseline.persisted
        : await loadManualModeSetting(sessionId, logger, options)
    const enabled = persisted ?? manualModeDefault
    state.manualMode = enabled ? "active" : false
}
