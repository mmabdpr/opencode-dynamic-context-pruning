import type { Plugin } from "@opencode/plugin"
import { getConfig, resolveLoggingConfig, type ConfigOptions, type PluginConfig } from "../config"
import { Logger, type LoggerDependencies } from "../logger"
import { PromptStore, type PromptStoreOptions } from "../prompts/store"
import { createCompressMessageDescriptor } from "../compress/message"
import { createCompressRangeDescriptor } from "../compress/range"
import { attachCompressionDuration } from "../compress/state"
import { createCommandExecuteHandler, createSystemPromptHandler, type CommandHost } from "../hooks"
import {
    applyHistoryDerivedState,
    applyPersistedState,
    carryVolatileSessionState,
    createSessionState,
    ensureSessionInitialized,
    checkSession,
    loadSessionStateResult,
    PersistedBaselineChangedError,
    saveSessionState,
    sessionStateOutranks,
    stageSessionState,
    syncToolCache,
    type SessionState,
    type StagedProjection,
    type StorageOptions,
    type WithParts,
} from "../state"
import { assignMessageRefs } from "../message-ids"
import { applyPendingManualTrigger } from "../commands/manual"
import {
    buildPriorityMap,
    buildToolIdList,
    injectCompressNudges,
    injectMessageIds,
    injectExtendedSubAgentResults,
    prune,
    stripHallucinations,
    syncCompressionBlocks,
} from "../messages"
import { cleanResponsesEvent, cleanResponsesStream } from "../messages/utils"
import { countTokens, getCurrentParams } from "../token-utils"
import { isMessageCompacted, countTurns } from "../state/utils"
import { recentContextMessages } from "../compress/context-window"
import { matchesGlob } from "../protected-patterns"
import { history, project } from "./messages"
import { analyzeContextTokens } from "../commands/context"
import { captureSessionStats, mergeStatsReport } from "../commands/stats"
import { loadAllSessionStats } from "../state"
import {
    createAgentOutOfBandTool,
    createOutOfBandRuntime,
    createOutOfBandTools,
    DCP_NOTICE_PREFIX,
    isolateOutOfBandTools,
    notifyOverLimit as notifyOutOfBandOverLimit,
    OobPermissionDeniedError,
    OobPublicationBlockedError,
    OobTargetLocationError,
    OobWriteRevokedError,
    removeDcpNotices,
    runOutOfBandAgent,
    type OutOfBandResult,
    type OutOfBandSessionApi,
    type OutOfBandToolHost,
    type RemoveChild,
} from "../compress/oob"
import { createOobGate, isCompressionCommand, type OobGateEntry } from "../compress/oob-guard"
import {
    CompressionInProgressError,
    OOB_LOCK_HEARTBEAT_MS,
    OOB_LOCK_LEASE_MS,
    activeOobRunError,
    createCompressionAdmissionGuard,
    createMemoryOobActiveRunRegistry,
    createOobActiveRunRegistry,
    createOobSessionLock,
    notifyIfOobLocked,
    type CompressionAdmission,
    type OobActiveRunRegistry,
    type OobLockHandle,
    type OobNoticeSession,
    type OobSessionLock,
} from "../compress/oob-lock"
import { rpc, type CompressInput } from "./rpc"
import { assertTargetLocation as assertTargetLocationIn } from "./location"
import {
    createCompressRpcHandler,
    createOutOfBandRunAdapter,
    type CompressEmit,
} from "./compress-rpc"
import { getPluginIdentity } from "../plugin-identity"
import { registerV2CommandHost, type V2CommandHost } from "./command-host"
import { resolvePluginLogging, type PluginLoggingOptions } from "../logging"
import {
    compressRpcOutcome,
    logCompressionSkipped,
    observeCompressionRun,
    observeOobRun,
    observeRpcCall,
} from "./observability"

// Extension point for future model-invisible V2 reports. Never use synthetic()
// here: its text would enter the model's context, unlike V1 ignored messages.
export async function report(logger: Logger, text: string, sessionID?: string) {
    logger.debug("V2 report (display pending)", { sessionID, text })
}

/**
 * Portable JSON Schema for the V2 tool registry. The shared compression
 * executors still own argument validation and error text; this schema only
 * describes the accepted shape across the plugin boundary.
 */
function toolSchema(
    properties: Record<string, unknown>,
    required: string[],
): Record<string, unknown> {
    return {
        type: "object",
        properties,
        required,
        additionalProperties: false,
    }
}

function compressInputSchema(mode: PluginConfig["compress"]["mode"]): Record<string, unknown> {
    const entry =
        mode === "message"
            ? {
                  messageId: {
                      type: "string",
                      description: "Raw message ID to compress.",
                  },
                  topic: {
                      type: "string",
                      description: "Short label (3-5 words) for this one message summary.",
                  },
                  summary: {
                      type: "string",
                      description: "Complete technical summary replacing that one message.",
                  },
              }
            : {
                  startId: {
                      type: "string",
                      description: "Message or block ID marking the beginning of the range.",
                  },
                  endId: {
                      type: "string",
                      description: "Message or block ID marking the end of the range.",
                  },
                  summary: {
                      type: "string",
                      description: "Complete technical summary replacing all content in range.",
                  },
              }
    return toolSchema(
        {
            topic: {
                type: "string",
                description: "Short label (3-5 words) for display.",
            },
            content: {
                type: "array",
                items: toolSchema(entry, Object.keys(entry)),
                description:
                    mode === "message"
                        ? "Batch of individual message summaries to create in one tool call."
                        : "One or more ranges to compress, each with start/end boundaries and a summary.",
            },
        },
        ["topic", "content"],
    )
}

export interface OobCommandRunDeps {
    run: () => Promise<OutOfBandResult>
    session: OobNoticeSession
    sessionID: string
    /** Called once the run settles; `completed` is false for an empty failure. */
    onSettled: (completed: boolean) => void
}

/**
 * Run an out-of-band command and translate a lost cross-process lock race into
 * the existing already-running notice. Extracted (and exported) so the
 * user-visible branch can be exercised without booting the whole plugin.
 * Returns undefined when the notice was sent, otherwise the run result.
 */
export async function runOobCommandWithLockNotice(
    deps: OobCommandRunDeps,
): Promise<OutOfBandResult | undefined> {
    let completed = false
    try {
        const result = await deps.run()
        completed = !(result.stopped === "failed" && result.chunks === 0)
        return result
    } catch (error) {
        if (await notifyIfOobLocked(error, deps.session, deps.sessionID, DCP_NOTICE_PREFIX)) {
            return
        }
        throw error
    } finally {
        deps.onSettled(completed)
    }
}

export interface SetupOptions {
    /** Injects the persistence seam for tests without changing production paths. */
    storage?: StorageOptions
    /** Injects the shared per-session lock for tests without changing production paths. */
    lock?: OobSessionLock
    /** Injects the persisted active-run registry for tests without real disk I/O. */
    runRegistry?: OobActiveRunRegistry
    /**
     * Injects construction of the default shared lock so tests can exercise the
     * fallback with a fake instead of constructing the real adapter.
     */
    createLock?: () => OobSessionLock
    /** Injects configuration I/O so tests never write a real default config. */
    config?: ConfigOptions
    /** Injects logger environment/home access so tests never probe the real home. */
    logger?: LoggerDependencies
    /**
     * Injects the structured metadata logger. Tests pass a runtime built with
     * an in-memory sink and fake clock/scheduler; production resolves the real
     * NDJSON sink under the XDG state directory.
     */
    logging?: PluginLoggingOptions
    /**
     * Injects prompt-store I/O and environment so registration tests never read
     * or write the real prompt directories. Production keeps the real adapters.
     */
    prompts?: PromptStoreOptions
    /** Injects the clock used to detect an expired queued lock admission. */
    now?: () => number
}

/**
 * Nominal brand for a staged publication fence. It is exported so declaration
 * emit can name it, but a fence value must still come from the factory: the
 * compiler rejects an ad-hoc `{}` where a fence is required.
 */
export const stagedPublicationFenceBrand: unique symbol = Symbol("dcp.stagedPublicationFence")

export interface StagedPublicationFence {
    /** Type-level proof that this value came from the fence factory. */
    readonly [stagedPublicationFenceBrand]: true
    /** Revoked when the run times out or exits before the load publishes. */
    signal?: AbortSignal
    /** Re-checks the lock, lease, and deadline at publication time. */
    assertOwnership?: () => void
}

/** The runtime parts of a fence, before it is branded. */
export interface StagedPublicationFenceOptions {
    /** Revoked when the run times out or exits before the load publishes. */
    signal?: AbortSignal
    /** Re-checks the lock, lease, and deadline at publication time. */
    assertOwnership?: () => void
}

/**
 * Produce the only value accepted where a publication fence is required. The
 * brand carries no runtime behavior; it stops an unbranded literal or a
 * caller-supplied overlay from silently weakening the ownership token that
 * gates a staged save and its cache publication.
 */
export function createStagedPublicationFence(
    fence: StagedPublicationFenceOptions,
): StagedPublicationFence {
    return { ...fence, [stagedPublicationFenceBrand]: true }
}

/**
 * Fail closed unless this staged projection may still become the live cache:
 * the run's token must not be aborted, the caller's ownership assertion (lock,
 * lease, deadline) must still pass, and an older projection must never replace
 * a newer cached one.
 */
function assertStagedPublication(
    sessions: Map<string, SessionState>,
    sessionID: string,
    state: SessionState,
    fence: StagedPublicationFence,
): void {
    if (fence.signal?.aborted) {
        throw new OobWriteRevokedError()
    }
    fence.assertOwnership?.()
    const cached = sessions.get(sessionID)
    if (cached && cached !== state && sessionStateOutranks(cached, state)) {
        throw new OobWriteRevokedError()
    }
}

/**
 * Persist a staged projection's migration only after the publication fence
 * still allows it. The fence is asserted first, so a revoked or outranked
 * loader hands nothing to the save callback.
 *
 * The save callback itself is a guarded read-modify-write: it re-reads the
 * session record while holding the per-file publication guard and refuses
 * (typed PersistedBaselineChangedError, no write) unless that record still
 * carries the baseline token captured by the staged read. Asserting the fence
 * and running the save are separate steps; the atomicity that matters is the
 * baseline revalidation and the write it gates sharing one publication-guard
 * section, so no concurrent publisher can commit between them (R-0009).
 */
export async function persistStagedSessionState(
    sessions: Map<string, SessionState>,
    sessionID: string,
    staged: StagedProjection,
    fence: StagedPublicationFence,
    persist: () => Promise<void>,
): Promise<void> {
    assertStagedPublication(sessions, sessionID, staged.state, fence)
    if (staged.needsSave) {
        await persist()
    }
}

/**
 * Publish a staged loader projection into the live session cache only after a
 * current ownership and revision check. A loader that resolves after its run
 * ended fails with the typed revocation instead of overwriting the next
 * holder's state, and an older projection never replaces a newer cached one.
 * Exported so the fence is unit-testable without booting the plugin.
 */
export function publishStagedSessionState(
    sessions: Map<string, SessionState>,
    sessionID: string,
    state: SessionState,
    fence: StagedPublicationFence,
): void {
    assertStagedPublication(sessions, sessionID, state, fence)
    sessions.set(sessionID, state)
}

/**
 * Resolve the shared per-session lock from the injectable seams. Tests pass a
 * fake instance, factory, or default factory, so no unit test ever constructs
 * the real adapter. Production omits every seam and gets `createOobSessionLock`.
 */
export function resolveOobLock(
    options: Pick<SetupOptions, "lock" | "createLock">,
    createDefaultLock: () => OobSessionLock = createOobSessionLock,
): OobSessionLock {
    return options.lock ?? (options.createLock ?? createDefaultLock)()
}

function defaultOobRunRegistry(directory: string): OobActiveRunRegistry {
    return createOobActiveRunRegistry({ directory })
}

/**
 * Resolve the persisted active-run registry from the injectable seams. An
 * explicit registry wins. When the lock was injected or built by a test
 * factory without a registry, pair it with an in-memory registry in the same
 * directory so unit harnesses never perform filesystem reads; production
 * omits every seam and keeps the filesystem registry next to the real lock.
 */
export function resolveOobRunRegistry(
    options: Pick<SetupOptions, "runRegistry" | "lock" | "createLock">,
    lock: OobSessionLock,
    createDefaultRegistry: (directory: string) => OobActiveRunRegistry = defaultOobRunRegistry,
): OobActiveRunRegistry {
    if (options.runRegistry) {
        return options.runRegistry
    }
    if (options.lock || options.createLock) {
        return createMemoryOobActiveRunRegistry({ directory: lock.directory })
    }
    return createDefaultRegistry(lock.directory)
}

export async function setup(ctx: Plugin.Context, options: SetupOptions = {}) {
    const warnings = {
        tui: {
            showToast: async (input: { body: { message: string } }) => {
                console.warn(`DCP: ${input.body.message}`)
            },
        },
    }
    const config = getConfig(
        { directory: ctx.location.directory, client: warnings },
        options.config,
    )
    if (!config.enabled) {
        await ctx.rpc.register(
            { ...rpc, methods: { status: rpc.methods.status } },
            { status: async () => ({ enabled: false, ...getPluginIdentity() }) },
        )
        return
    }
    const logger = new Logger(config.debug, options.logger)
    const loggingPolicy = resolveLoggingConfig(config, options.logging?.env ?? process.env)
    const logging = resolvePluginLogging(loggingPolicy, options.logging)
    const structuredLog = logging.logger
    // The state leaf receives the same structured logger through its storage
    // seam, so load/save/refusal/migration outcomes reach the shared sink.
    const stateStorage: StorageOptions = { ...options.storage, log: structuredLog }
    const prompts = new PromptStore(
        logger,
        ctx.location.directory,
        config.experimental.customPrompts,
        "compact",
        options.prompts,
    )
    const sessions = new Map<string, SessionState>()
    const queues = new Map<string, Promise<unknown>>()
    const limits = new Map<string, number>()
    const compressionGate = createOobGate()
    // One in-process compression at a time per session, shared by every entry
    // point (in-band tool, compress_oob, command paths, RPC) and across plugin
    // setup instances in this process, so a contender is discarded immediately
    // instead of queueing on serial(sessionID) and running back-to-back once
    // the active compression finishes. Setup cleanup never clears live slots:
    // each slot is retired only when its owner settles.
    const compressionAdmission = createCompressionAdmissionGuard()
    const oobSessions = new Set<string>()
    const activeContextIds = new Map<string | null, Set<string>>()
    const fullContext = new Map<string, WithParts[]>()
    const partialContextWarned = new Set<string>()

    function mergeContextMessages(
        cached: WithParts[] | undefined,
        historyMessages: WithParts[],
    ): WithParts[] {
        if (!cached?.length) {
            return historyMessages
        }
        const historyIds = new Set(historyMessages.map((message) => message.info.id))
        return [...cached.filter((message) => !historyIds.has(message.info.id)), ...historyMessages]
    }
    const oobLock = resolveOobLock(options)
    const oobRunRegistry = resolveOobRunRegistry(options, oobLock)
    const now = options.now ?? (() => Date.now())

    /**
     * A command claims the shared lock before it enters the session queue.
     * Another process cannot reclaim that lock while its heartbeat is fresh,
     * but heartbeats only start with the runner. If the queue wait outlives
     * the lease, the handle is stale: another process may already be running.
     * Measure from the handle's own acquisition metadata, never from a clock
     * sampled after `tryAcquire()` resolves: a slow acquisition must not
     * reset the lease baseline and admit a handle another process can reclaim.
     */
    function admissionLeaseExpired(handle: OobLockHandle): boolean {
        return now() - handle.metadata.heartbeatAt > OOB_LOCK_LEASE_MS
    }

    /**
     * Fail-closed ownership check between asynchronous preparation and the
     * runner. `renew` is strict: it reads the lock under the reclaim mutex and
     * fails when the mutex cannot be obtained, when ownership cannot be
     * verified, or when the renewed lease cannot cover the runner's first
     * scheduled refresh. The cached-flag `heartbeat` path is deliberately not
     * used here: another process may already have reclaimed the lock.
     *
     * Admission invariant: the boolean returned here is measured from the
     * heartbeat the refresh actually wrote, after the reclaim mutex was
     * released. A runner may start only from that measurement, and no awaited
     * work may run between this call and the runner invocation.
     */
    async function renewAdmissionLease(handle: OobLockHandle): Promise<boolean> {
        try {
            return await handle.renew(OOB_LOCK_HEARTBEAT_MS)
        } catch {
            return false
        }
    }
    const oobRuntime = createOutOfBandRuntime()
    // Worker writes must save through the plugin's injected adapter and a
    // failed save must surface instead of being swallowed.
    const oobWriteStorage: StorageOptions = { ...stateStorage, throwOnError: true }
    // The pinned @opencode/plugin 2.0.4 adapter exposes create/get/prompt/
    // wait/context/synthetic/interrupt but no session removal method. Build an
    // explicit adapter for the OOB runner instead of casting ctx.session, and
    // dispose children through the supported interrupt/abort surface.
    const oobSessionApi: OutOfBandSessionApi = {
        create: (input) => ctx.session.create(input),
        prompt: (input) => ctx.session.prompt(input),
        wait: (input) => ctx.session.wait(input),
        context: (input) => ctx.session.context(input),
        get: (input) => ctx.session.get(input),
        synthetic: (input) => ctx.session.synthetic(input),
        interrupt: (input) => ctx.session.interrupt(input),
    }
    const removeOobChild: RemoveChild = async (sessionID) => {
        await ctx.session.interrupt({ sessionID })
    }
    // Shared by every OOB entry point (command, RPC, agent tool) so hook
    // isolation recognizes a child even before its metadata is visible.
    const rememberOobChild = (sessionID: string): void => {
        oobSessions.add(sessionID)
    }
    const forgetOobChild = (sessionID: string): void => {
        oobSessions.delete(sessionID)
    }

    async function isOutOfBandSession(sessionID: string): Promise<boolean> {
        if (oobSessions.has(sessionID)) {
            return true
        }
        try {
            const session = await ctx.session.get({ sessionID })
            if ((session?.metadata as Record<string, unknown> | undefined)?.dcpOob === true) {
                oobSessions.add(sessionID)
                return true
            }
        } catch {
            // If the lookup fails, fall through to normal handling.
        }
        return false
    }
    const aliases: Record<string, string> = {
        task: "subagent",
        bash: "shell",
        apply_patch: "patch",
    }
    for (const list of [
        config.compress.protectedTools,
        config.commands.protectedTools,
        config.strategies.deduplication.protectedTools,
        config.strategies.purgeErrors.protectedTools,
    ]) {
        for (const name of [...list])
            if (aliases[name] && !list.includes(aliases[name]!)) list.push(aliases[name]!)
    }

    /**
     * Per-session critical section. This is a plain promise queue with NO
     * reentrancy: an independently dispatched worker tool callback must be able
     * to acquire it normally. Callers that need a nested write must either run
     * inline inside an explicit section they already hold (worker write body) or
     * release the section before starting work that waits on another process
     * (the command paths release it before the runner).
     */
    function serial<T>(sessionID: string, operation: () => Promise<T>): Promise<T> {
        const pending = (queues.get(sessionID) ?? Promise.resolve())
            .catch(() => {})
            .then(() => operation())
        queues.set(sessionID, pending)
        void pending
            .finally(() => {
                if (queues.get(sessionID) === pending) queues.delete(sessionID)
            })
            .catch(() => {})
        return pending
    }

    /**
     * Entry fence for a write-capable load that is about to join the session's
     * critical section. Cancellation and deadline/lease revocation are checked
     * only once the section is actually held, so a load queued behind an
     * in-band publisher cannot begin writing on stale authorization.
     */
    function assertSerialWriteEntry(
        loadOptions: { signal?: AbortSignal; assertOwnership?: () => void } | undefined,
    ): void {
        if (loadOptions?.signal?.aborted) {
            throw new OobWriteRevokedError()
        }
        loadOptions?.assertOwnership?.()
    }

    interface PendingAutomaticSaves {
        defer: (task: () => Promise<void>) => void
        settled: () => Promise<void>
    }

    /**
     * Automatic saves (anchor cleanup and compaction resets) must never outlive
     * the serial section that triggered them: a write that is still pending
     * when the section resolves can land after another publisher's read. Each
     * section collects those saves, runs them in order, and awaits settlement
     * before the queue entry resolves. A failure is logged rather than
     * surfacing as an unhandled rejection.
     */
    function collectAutomaticSaves(): PendingAutomaticSaves {
        let tail: Promise<void> = Promise.resolve()
        return {
            defer: (task) => {
                tail = tail.then(task).catch((error: any) => {
                    logger.warn("Failed to save automatic session state", {
                        error: error?.message ?? String(error),
                    })
                })
            },
            settled: () => tail,
        }
    }

    /**
     * Wraps one serial-section body so its automatic saves are collected and
     * settled before the section resolves, on every exit path including a
     * thrown body. Keeping the wrapper out of the body preserves the existing
     * indentation of the long hook implementations.
     */
    function withAutomaticSaves<T>(
        body: (saves: PendingAutomaticSaves) => Promise<T>,
    ): () => Promise<T> {
        return async () => {
            const saves = collectAutomaticSaves()
            try {
                return await body(saves)
            } finally {
                await saves.settled()
            }
        }
    }

    const client = {
        session: {
            get: async ({ path }: { path: { id: string } }) => ({
                data: await ctx.session.get({ sessionID: path.id }),
            }),
            messages: async ({ path }: { path: { id: string } }) => {
                const [entries, session] = await Promise.all([
                    ctx.session.context({ sessionID: path.id }),
                    ctx.session.get({ sessionID: path.id }),
                ])
                return {
                    data: mergeContextMessages(fullContext.get(path.id), history(entries, session)),
                }
            },
            prompt: async (input: {
                path: { id: string }
                body: { parts: Array<{ text: string }> }
            }) =>
                report(logger, input.body.parts.map((part) => part.text).join("\n"), input.path.id),
        },
        tui: {
            showToast: async (input: { body: { message: string } }) =>
                report(logger, input.body.message),
        },
    }

    type SessionRecord = Awaited<ReturnType<typeof ctx.session.get>>
    type AgentRecord = Awaited<ReturnType<typeof ctx.agent.get>>["data"]
    type ContextEntries = Awaited<ReturnType<typeof ctx.session.context>>

    /**
     * The publication token of a write-capable compression load. Its signal
     * is revoked on timeout or run exit; `assertOwnership` re-checks the lock,
     * the deadline, and (through the RPC handler) the lease at the moment the
     * staged projection would become the live cache.
     */
    type CompressionLoadFence = StagedPublicationFence

    /**
     * Write-capable compression load. It initializes a throwaway state off
     * the cache, persists only through the fenced storage adapter, and joins
     * the live cache at the end under the ownership and revision check above.
     * The fence runs before the save, so a revoked or outranked loader writes
     * nothing.
     */
    async function stageResolved(
        sessionID: string,
        session: SessionRecord,
        entries: ContextEntries,
        agent: AgentRecord,
        storage: StorageOptions | undefined,
        fence: CompressionLoadFence,
        deferSave?: (task: () => Promise<void>) => void,
    ) {
        const messages = mergeContextMessages(fullContext.get(sessionID), history(entries, session))
        const staged = await stageSessionState(
            client,
            sessionID,
            logger,
            messages,
            config.manualMode.enabled,
            Boolean(session.parentID),
            storage,
        )
        if (staged.kind === "read-failed") {
            // An unreadable state file is not an empty one. Fail closed with
            // the same typed no-write outcome the read-only plan reports.
            throw new OobPublicationBlockedError("validation-failed")
        }
        const state = staged.state
        // Replacing the live cache must not drop its in-memory-only fields,
        // for example a manual trigger pending before this load started.
        const cached = sessions.get(sessionID)
        if (cached) {
            carryVolatileSessionState(state, cached)
        }
        // The staged read's own baseline token is the only baseline this save
        // validates. saveSessionState re-reads the record under the per-file
        // publication guard and refuses if it moved, so a concurrent non-OOB
        // publisher that committed during the migration wins instead of being
        // overwritten by the projection staged before it (R-0009).
        await persistStagedSessionState(sessions, sessionID, staged, fence, async () => {
            try {
                await saveSessionState(state, logger, undefined, {
                    ...storage,
                    throwOnError: true,
                    expectedPersistedBaseline: { token: staged.baselineToken },
                })
            } catch (error) {
                if (error instanceof PersistedBaselineChangedError) {
                    throw new OobPublicationBlockedError("validation-failed")
                }
                throw error
            }
        })
        await checkSession(
            client,
            state,
            logger,
            messages,
            config.manualMode.enabled,
            storage,
            deferSave,
            staged.manualModeBaseline,
        )
        state.compressPermission = compressPermissionFor(agent, session)
        publishStagedSessionState(sessions, sessionID, state, fence)
        return { state, entries, session, messages }
    }

    async function loadResolved(
        sessionID: string,
        session: SessionRecord,
        entries: ContextEntries,
        agent: AgentRecord,
        reload: boolean,
        storageOverride: StorageOptions | undefined,
        deferSave?: (task: () => Promise<void>) => void,
        fence?: CompressionLoadFence,
    ) {
        const storage = storageOverride ?? stateStorage
        if (fence) {
            return stageResolved(sessionID, session, entries, agent, storage, fence, deferSave)
        }
        let state = sessions.get(sessionID)
        if (!state) {
            state = createSessionState("compact")
            sessions.set(sessionID, state)
        }
        const messages = mergeContextMessages(fullContext.get(sessionID), history(entries, session))
        const baseline = await ensureSessionInitialized(
            client,
            state,
            sessionID,
            logger,
            messages,
            config.manualMode.enabled,
            storage,
            reload,
        )
        await checkSession(
            client,
            state,
            logger,
            messages,
            config.manualMode.enabled,
            storage,
            deferSave,
            baseline,
        )
        state.compressPermission = compressPermissionFor(agent, session)
        return { state, entries, session, messages }
    }

    function selectAgent(
        session: SessionRecord,
        entries: ContextEntries,
        agentID?: string,
    ): string {
        const selected =
            agentID ??
            session.agent ??
            entries.findLast((entry) => entry.type === "assistant")?.agent
        if (!selected) throw new Error("DCP commands require a session with a selected agent")
        return selected
    }

    async function load(
        sessionID: string,
        agentID?: string,
        reload = false,
        storageOverride?: StorageOptions,
        deferSave?: (task: () => Promise<void>) => void,
    ) {
        const [session, entries] = await Promise.all([
            ctx.session.get({ sessionID }),
            ctx.session.context({ sessionID }),
        ])
        const selected = selectAgent(session, entries, agentID)
        const { data: agent } = await ctx.agent.get({ agentID: selected })
        return loadResolved(sessionID, session, entries, agent, reload, storageOverride, deferSave)
    }

    interface CompressionTargetExpectation {
        permission: "ask" | "allow" | "deny"
        allowSubAgents: boolean
    }

    /**
     * Loads a target that this process will compress. The exact session record
     * is fetched, location-validated, and permission/subagent-checked on that
     * record before the write-capable loader can look up an agent or persist
     * migrated/compaction state. This closes the window where a target moves or
     * revokes permission between the preflight plan and the write-capable load.
     *
     * The publication fence is a required argument, not an optional overlay:
     * every write-capable load must name the ownership token that guards its
     * save and cache publication, so a future caller cannot publish unfenced.
     * Snapshot and manual keep using the shared loader unchanged.
     */
    async function loadCompressionTarget(
        sessionID: string,
        agentID: string | undefined,
        reload: boolean,
        storageOverride: StorageOptions | undefined,
        fence: CompressionLoadFence,
        expected?: CompressionTargetExpectation,
        deferSave?: (task: () => Promise<void>) => void,
    ) {
        const session = await ctx.session.get({ sessionID })
        // A record for another id must never be initialized or saved while
        // this request holds the requested session's lock. Reject it before
        // any context lookup, agent lookup, or state initialization.
        if (session.id !== sessionID) {
            throw new OobTargetLocationError(
                "The target session record does not match the requested session.",
            )
        }
        assertTargetLocation(session)
        const entries = await ctx.session.context({ sessionID })
        const selected = selectAgent(session, entries, agentID)
        const { data: agent } = await ctx.agent.get({ agentID: selected })
        if (expected) {
            if (compressPermissionFor(agent, session) !== expected.permission) {
                throw new OobPermissionDeniedError("permission")
            }
            if (session.parentID && !expected.allowSubAgents) {
                throw new OobPermissionDeniedError("subagent")
            }
        }
        // The fence is the single source of the run's cancellation signal and
        // ownership assertion: storage writes cannot be handed a weaker fence
        // than the one that guards publication. Callers pass the session's
        // storage, so composing it with the fence keeps one adapter for the
        // entire write-capable load.
        const storage: StorageOptions = {
            ...storageOverride,
            signal: fence.signal,
            assertOwnership: fence.assertOwnership,
        }
        // Every compression load stages off-cache and replaces the cache only
        // after the fence still holds.
        return loadResolved(sessionID, session, entries, agent, reload, storage, deferSave, fence)
    }

    function compressPermissionFor(
        agent: { permissions?: Array<{ action: string; resource: string; effect: string }> },
        session: { permissions?: Array<{ action: string; resource: string; effect: string }> },
    ): "ask" | "allow" | "deny" {
        const rule = [...(agent.permissions ?? []), ...(session.permissions ?? [])].findLast(
            (candidate) =>
                matchesGlob("compress", candidate.action) && matchesGlob("*", candidate.resource),
        )
        return config.compress.permission === "deny"
            ? "deny"
            : rule?.effect === "deny"
              ? "deny"
              : config.compress.permission === "ask" || rule?.effect === "ask"
                ? "ask"
                : "allow"
    }

    function assertTargetLocation(session: {
        location?: { directory?: string; workspaceID?: string }
    }): void {
        assertTargetLocationIn(session.location, ctx.location)
    }

    async function verifyCompressTarget(sessionID: string): Promise<SessionRecord> {
        const session = await ctx.session.get({ sessionID })
        assertTargetLocation(session)
        return session
    }

    /**
     * Fetch the messages a write will consume and validate the exact session
     * record they came from. The legacy range tool re-fetches the session, so
     * this closes the window where a target moves between the run's load and
     * the write's own read.
     */
    async function fetchValidatedTargetMessages(sessionID: string): Promise<WithParts[]> {
        const session = await ctx.session.get({ sessionID })
        assertTargetLocation(session)
        const entries = await ctx.session.context({ sessionID })
        return mergeContextMessages(fullContext.get(sessionID), history(entries, session))
    }

    /**
     * Read-only plan load. It must not call ensureSessionInitialized or
     * checkSession because those paths can persist migrated state, pending
     * durations, or compaction resets. Only persisted prune state is applied
     * to a throwaway state object.
     */
    async function loadPlan(sessionID: string): Promise<{
        state: SessionState
        messages: WithParts[]
    }> {
        const session = await ctx.session.get({ sessionID })
        assertTargetLocation(session)
        const entries = await ctx.session.context({ sessionID })
        const selected = selectAgent(session, entries)
        const { data: agent } = await ctx.agent.get({ agentID: selected })
        const messages = mergeContextMessages(fullContext.get(sessionID), history(entries, session))
        const state = createSessionState("compact")
        // Publish the identity and subagent eligibility of the exact fetched
        // record, never the request's sessionID. Cleanup validation compares
        // this state against the target so a record whose id changed (or that
        // now carries a parentID) can never be persisted.
        state.sessionId = session.id
        state.isSubAgent = Boolean(session.parentID)
        // Seed the projection from the same copied ref allocation the writer
        // preserves across a staged publication. Without it a warm cache whose
        // refs differ from raw history order would advertise one ref while the
        // write path resolves it to another message. The copy is local to this
        // throwaway state and is never saved.
        const cached = sessions.get(sessionID)
        if (cached) {
            state.messageIds = {
                byRawId: new Map(cached.messageIds.byRawId),
                byRef: new Map(cached.messageIds.byRef),
                nextRef: cached.messageIds.nextRef,
            }
        }
        // Derive the same compaction watermark, turn count, and nudge anchors
        // the write-capable load builds. Without it a completed compaction
        // leaves this plan at lastCompaction 0, so overview publishes a
        // revision the writer rejects and candidate scope still contains
        // archived messages.
        applyHistoryDerivedState(state, messages)
        // A missing file is a genuinely empty state. A failed read or parse
        // must never be published as empty over committed state: report the
        // existing typed no-write outcome and let cleanup skip its save.
        const persisted = await loadSessionStateResult(sessionID, logger, stateStorage)
        if (persisted.kind === "failed") {
            throw new OobPublicationBlockedError("validation-failed")
        }
        if (persisted.kind === "loaded") {
            applyPersistedState(state, persisted.state)
            // Persisted blocks change which messages count as compacted, so
            // the turn count must come from the fresh record exactly as the
            // staged write load derives it.
            state.currentTurn = countTurns(state, messages)
        }
        state.compressPermission = compressPermissionFor(agent, session)
        return { state, messages }
    }

    function allowed(state: SessionState) {
        if (state.isSubAgent && !config.experimental.allowSubAgents)
            throw new Error("DCP compression is disabled in subagents")
        if (state.compressPermission === "deny") throw new Error("DCP compression is denied")
    }

    // permission.assert exists from OpenCode 2.0.29; the plugin types used here predate it.
    const permission = ctx.permission as typeof ctx.permission & {
        assert?: (input: {
            sessionID: string
            agent?: string
            action: string
            resources: string[]
            save?: string[]
            source?: { type: "tool"; messageID: string; id: string }
        }) => Promise<void>
    }

    await ctx.model.transform((editor) => {
        limits.clear()
        for (const model of editor.list())
            limits.set(`${model.providerID}/${model.id}`, model.limit.context)
    })
    // Models echo DCP's tags at the end of their replies. V2 has no hook for finished text,
    // so the reply is cleaned on the wire; only the Responses API sends it whole.
    await ctx.session.hook("http.response", (event) => {
        if (!event.response.body) return
        if (!new URL(event.request.url).pathname.endsWith("/responses")) return
        event.response = new Response(cleanResponsesStream(event.response.body), event.response)
    })
    // experimental.ws.receive exists from OpenCode 2.0.6; the plugin types used here predate it.
    const sockets = ctx.session as unknown as {
        hook(
            name: "experimental.ws.receive",
            callback: (event: { frame: string }) => void,
        ): Promise<unknown>
    }
    await sockets.hook("experimental.ws.receive", (event) => {
        event.frame = cleanResponsesEvent(event.frame)
    })
    for (const kind of ["context", "compaction"] as const)
        await ctx.session.hook(kind, async (event) => {
            const outOfBand = await isOutOfBandSession(event.sessionID)
            isolateOutOfBandTools(event.tools ?? {}, outOfBand)
            if (outOfBand) {
                return
            }
            const runHook = withAutomaticSaves(async (saves) => {
                const { state, entries, session, messages } = await load(
                    event.sessionID,
                    event.agent,
                    false,
                    undefined,
                    saves.defer,
                )
                if (state.isSubAgent && !config.experimental.allowSubAgents) {
                    delete event.tools?.compress
                    return
                }
                if (state.compressPermission === "deny") delete event.tools?.compress
                state.modelContextLimit = limits.get(`${event.model.providerID}/${event.model.id}`)
                state.systemPromptTokens = countTokens(
                    event.system.map((part) => part.text).join("\n"),
                )
                const view = project(event.messages, entries, {
                    ...session,
                    agent: event.agent,
                    model: event.model,
                })
                const entryIds = new Set(entries.map((entry) => entry.id))
                const missingFromContext = event.messages.filter(
                    (message) => message.id && !entryIds.has(message.id),
                ).length
                if (missingFromContext > 0 && !partialContextWarned.has(event.sessionID)) {
                    partialContextWarned.add(event.sessionID)
                    logger.warn("DCP is projecting native messages missing from session.context", {
                        sessionID: event.sessionID,
                        missing: missingFromContext,
                        native: event.messages.length,
                        context: entries.length,
                    })
                }
                if (kind === "context") {
                    const tail = view.messages
                        .filter((message) => !entryIds.has(message.info.id))
                        .map((message) => structuredClone(message))
                    if (tail.length > 0) {
                        fullContext.set(event.sessionID, tail)
                    } else {
                        fullContext.delete(event.sessionID)
                    }
                }
                removeDcpNotices(view.messages)
                stripHallucinations(view.messages, state.idFormat)
                assignMessageRefs(state, view.messages)
                // Compaction may select only a prefix; block origins can be in the retained tail.
                const syncMessages = new Map<string, WithParts>()
                for (const message of messages) syncMessages.set(message.info.id, message)
                for (const message of view.messages) syncMessages.set(message.info.id, message)
                syncCompressionBlocks(state, logger, [...syncMessages.values()])
                syncToolCache(state, config, logger, view.messages)
                buildToolIdList(state, view.messages)
                prune(state, logger, config, view.messages, view.summaryBase)
                activeContextIds.set(
                    event.sessionID,
                    new Set(view.messages.map((message) => message.info.id)),
                )
                await injectExtendedSubAgentResults(
                    client,
                    state,
                    logger,
                    view.messages,
                    config.experimental.allowSubAgents,
                )
                const priorities = buildPriorityMap(config, state, view.messages)
                prompts.reload()
                injectCompressNudges(
                    state,
                    config,
                    logger,
                    view.messages,
                    prompts.getRuntimePrompts(),
                    priorities,
                    kind === "context",
                    saves.defer,
                    stateStorage,
                )
                injectMessageIds(state, config, view.messages, priorities)
                applyPendingManualTrigger(state, view.messages, logger)
                event.messages = view.restore()
                const system = { system: event.system.map((part) => part.text) }
                await createSystemPromptHandler(
                    state,
                    logger,
                    config,
                    prompts,
                )(
                    {
                        sessionID: event.sessionID,
                        model: { limit: { context: state.modelContextLimit ?? 0 } },
                    },
                    system,
                )
                event.system = system.system.map((text, index) => ({
                    ...event.system[index],
                    type: "text",
                    text,
                }))
                if (structuredLog.isEnabled("info")) {
                    let summaryParts = 0
                    for (const message of view.messages) {
                        summaryParts += message.parts.length
                    }
                    structuredLog.info("dcp.context.summary", {
                        sessionId: event.sessionID,
                        counts: { messages: view.messages.length, parts: summaryParts },
                    })
                }
            })
            return serial(event.sessionID, runHook)
        })

    const define = (state: SessionState) =>
        (config.compress.mode === "message"
            ? createCompressMessageDescriptor
            : createCompressRangeDescriptor)({
            client,
            state,
            logger,
            config,
            prompts,
            storage: stateStorage,
            activeMessageIds: activeContextIds.get(state.sessionId),
        })
    const oobHost: OutOfBandToolHost = {
        config,
        logger,
        runtime: oobRuntime,
        lock: oobLock,
        activeRuns: oobRunRegistry,
        storage: oobWriteStorage,
        serialize: serial,
        loadTarget: async (sessionID, loadOptions) => {
            // Projection/reload loads are read-only: they must never
            // initialize, migrate, or save state. Write-capable loads carry the
            // run's ownership token into the storage adapter and re-check the
            // exact target record's permission/subagent eligibility first.
            // Automatic saves triggered by the load belong to this section;
            // settle them before the caller proceeds with the run, even when
            // the load itself throws.
            const load = withAutomaticSaves(async (saves) => {
                if (loadOptions?.readOnly) {
                    return loadPlan(sessionID)
                }
                assertSerialWriteEntry(loadOptions)
                return loadCompressionTarget(
                    sessionID,
                    undefined,
                    false,
                    stateStorage,
                    createStagedPublicationFence({
                        signal: loadOptions?.signal,
                        assertOwnership: loadOptions?.assertOwnership,
                    }),
                    {
                        permission: "allow",
                        allowSubAgents: config.experimental.allowSubAgents,
                    },
                    saves.defer,
                )
            })
            // Write-capable loads and their deferred automatic saves join the
            // session's critical section, the same one an in-band command
            // publishes in. Read-only projections stay outside it. A caller
            // that already holds the section (the worker write body) passes
            // `alreadySerialized` so it runs inline instead of queueing behind
            // itself.
            const loaded =
                loadOptions?.readOnly || loadOptions?.alreadySerialized
                    ? await load()
                    : await serial(sessionID, load)
            const params = getCurrentParams(loaded.state, loaded.messages, logger)
            if (params.providerId && params.modelId) {
                const limit = limits.get(`${params.providerId}/${params.modelId}`)
                if (limit) {
                    loaded.state.modelContextLimit = limit
                }
            }
            const activeIds = activeContextIds.get(sessionID)
            const messages = activeIds
                ? loaded.messages.filter(
                      (message) =>
                          activeIds.has(message.info.id) &&
                          !isMessageCompacted(loaded.state, message),
                  )
                : recentContextMessages(loaded.state, loaded.messages)
            return { state: loaded.state, messages, allMessages: loaded.messages }
        },
        legacyFor: (state: SessionState, hooks) =>
            createCompressRangeDescriptor({
                client,
                state,
                logger,
                config,
                prompts,
                activeMessageIds: activeContextIds.get(state.sessionId),
                storage: hooks.storage,
                fetchSessionMessages: fetchValidatedTargetMessages,
                validateTarget: async (sessionID: string) => {
                    await verifyCompressTarget(sessionID)
                },
                assertOwnership: hooks.assertOwnership,
                manualModeBypass: hooks.manualModeBypass,
                onPersistenceError: hooks.onPersistenceError,
            }),
    }
    const oobToolDefinitions = createOutOfBandTools(oobHost)
    const agentOobTool = createAgentOutOfBandTool({
        ...oobHost,
        lock: oobLock,
        serialize: serial,
        session: oobSessionApi,
        directory: ctx.location.directory,
        removeChild: removeOobChild,
        onChildSessionCreated: rememberOobChild,
        onChildSessionRemoved: forgetOobChild,
        admissionLeaseExpired,
        renewAdmissionLease,
        admission: compressionAdmission,
        run: (agentInput) =>
            observeOobRun(structuredLog, agentInput.sessionID, now, () =>
                runOutOfBandAgent(agentInput),
            ),
    })

    type OobGateAdmission = Extract<OobGateEntry, { ok: true }>

    async function announceOobGateRejection(
        sessionID: string,
        entry: Exclude<OobGateEntry, { ok: true }>,
    ): Promise<void> {
        const message =
            entry.reason === "active"
                ? `${DCP_NOTICE_PREFIX}compression request ignored: an out-of-band compression is already running for this session.`
                : `${DCP_NOTICE_PREFIX}compression request ignored: an identical out-of-band compression completed recently; retry in ${Math.max(1, Math.ceil(entry.retryAfterMs / 1000))}s.`
        await ctx.session.synthetic({
            sessionID,
            text: message,
            description: "DCP command output",
            resume: false,
        })
    }

    async function runAdmittedOutOfBandCommand(input: {
        sessionID: string
        instruction: string
        state: SessionState
        messages: WithParts[]
        entry: OobGateAdmission
        /** A no-op-release view; the admission owner releases the real handle. */
        lockHandle?: OobLockHandle
    }): Promise<OutOfBandResult | undefined> {
        return runOobCommandWithLockNotice({
            run: () =>
                observeOobRun(structuredLog, input.sessionID, now, () =>
                    runOutOfBandAgent({
                        session: oobSessionApi,
                        host: oobHost,
                        state: input.state,
                        messages: input.messages,
                        sessionID: input.sessionID,
                        directory: ctx.location.directory,
                        instruction: input.instruction,
                        onChildSessionCreated: rememberOobChild,
                        onChildSessionRemoved: forgetOobChild,
                        removeChild: removeOobChild,
                        storage: oobWriteStorage,
                        lockHandle: input.lockHandle,
                    }),
                ),
            session: oobSessionApi,
            sessionID: input.sessionID,
            onSettled: (completed) => {
                input.entry.release(completed)
            },
        })
    }

    function releasePromptReservationWhenTurnSettles(
        sessionID: string,
        reservation: CompressionAdmission,
    ): void {
        const release = () => reservation.release()
        void Promise.resolve()
            .then(() => ctx.session.wait({ sessionID }))
            .then(release, release)
    }

    await ctx.tool.transform((editor) => {
        if (config.compress.permission !== "deny") {
            const definition = define(createSessionState("compact"))
            editor.add({
                name: "compress",
                description: definition.description,
                input: compressInputSchema(config.compress.mode),
                options: { codemode: false, permission: "compress" },
                execute: async (input, context) => {
                    const admission = compressionAdmission.tryEnterInBandTool(context.sessionID)
                    if (!admission) {
                        logCompressionSkipped(structuredLog, context.sessionID, "conflict")
                        throw new CompressionInProgressError(context.sessionID)
                    }
                    const runTool = withAutomaticSaves(async (saves) => {
                        const { state } = await load(
                            context.sessionID,
                            context.agent,
                            false,
                            undefined,
                            saves.defer,
                        )
                        allowed(state)
                        const started = Date.now()
                        const result = await define(state).execute(input, {
                            id: context.id,
                            sessionID: context.sessionID,
                            agent: context.agent,
                            messageID: context.messageID,
                            progress: context.progress,
                            ask: async () => {
                                allowed(state)
                                if (state.compressPermission !== "ask") return
                                if (!permission.assert)
                                    throw new Error(
                                        "DCP: compress permission 'ask' requires OpenCode 2.0.29 or newer. Compression was not performed.",
                                    )
                                await permission.assert({
                                    sessionID: context.sessionID,
                                    agent: context.agent,
                                    action: "compress",
                                    resources: ["*"],
                                    save: ["*"],
                                    source: {
                                        type: "tool",
                                        messageID: context.messageID,
                                        id: context.id,
                                    },
                                })
                            },
                        })
                        attachCompressionDuration(
                            state.prune.messages,
                            context.messageID,
                            context.id,
                            Date.now() - started,
                        )
                        await saves.settled()
                        await saveSessionState(state, logger, undefined, stateStorage)
                        return result
                    })
                    try {
                        return await observeCompressionRun(
                            structuredLog,
                            context.sessionID,
                            now,
                            () => serial(context.sessionID, runTool),
                        )
                    } finally {
                        admission.release()
                    }
                },
            })
        }
        for (const entry of oobToolDefinitions) {
            editor.add({
                name: entry.name,
                description: entry.description,
                input: entry.input,
                output: entry.output,
                options: { codemode: false, permission: "dcp_oob" },
                execute: (input, context) =>
                    entry.execute(input, {
                        id: context.id,
                        sessionID: context.sessionID,
                        agent: context.agent,
                        messageID: context.messageID,
                        progress: context.progress,
                        ask: async () => {},
                    }),
            })
        }
        if (config.compress.outOfBandTool && config.compress.permission !== "deny") {
            editor.add({
                name: agentOobTool.name,
                description: agentOobTool.description,
                input: agentOobTool.input,
                output: agentOobTool.output,
                options: { codemode: false, permission: "compress" },
                execute: (input, context) =>
                    agentOobTool.execute(input, {
                        id: context.id,
                        sessionID: context.sessionID,
                        agent: context.agent,
                        messageID: context.messageID,
                        progress: context.progress,
                        ask: async () => {},
                    }),
            })
        }
    })
    const commandHost: V2CommandHost = {
        runOutOfBand: async ({ sessionID, instruction }) => {
            // A persisted active record (including one left by a previous
            // process with an orphaned dcpOob child) rejects immediately before
            // admission, lock, load, or child creation.
            const activeRunError = await activeOobRunError(oobRunRegistry, sessionID)
            if (activeRunError) {
                logCompressionSkipped(structuredLog, sessionID, "conflict")
                throw activeRunError
            }
            // Fail-fast admission before entering the per-target serial queue:
            // a second request must never wait behind a run it can never start
            // (one compression per session). The shared in-process admission,
            // gate, and cross-process lock are all claimed here, then the run
            // itself stays serialized.
            const admission = compressionAdmission.tryEnter(sessionID)
            if (!admission) {
                logCompressionSkipped(structuredLog, sessionID, "conflict")
                throw new CompressionInProgressError(sessionID)
            }
            const entry = compressionGate.enterOob(sessionID, instruction)
            if (!entry.ok) {
                logCompressionSkipped(structuredLog, sessionID, "conflict")
                admission.release()
                await announceOobGateRejection(sessionID, entry)
                return
            }
            let lockHandle: OobLockHandle
            try {
                lockHandle = await oobLock.tryAcquire(sessionID)
            } catch (error) {
                entry.release(false)
                admission.release()
                if (await notifyIfOobLocked(error, oobSessionApi, sessionID, DCP_NOTICE_PREFIX)) {
                    logCompressionSkipped(structuredLog, sessionID, "conflict")
                    return
                }
                logCompressionSkipped(structuredLog, sessionID, "unavailable")
                throw error
            }
            try {
                // Probe the same strict renewal the final admission uses before
                // any write-capable preparation. A busy reclaim mutex or a lease
                // that cannot be renewed must reject here, before the target
                // load can migrate/reset state and before the deferred save can
                // write. The post-preparation renewal below stays as the final
                // check against a takeover that starts during that work.
                if (admissionLeaseExpired(lockHandle) || !(await renewAdmissionLease(lockHandle))) {
                    logCompressionSkipped(structuredLog, sessionID, "conflict")
                    await announceOobGateRejection(sessionID, { ok: false, reason: "active" })
                    return
                }
                const prepared = await serial(
                    sessionID,
                    withAutomaticSaves(async (saves) => {
                        // The early probe can go stale while this callback waits
                        // for the per-target serial queue. Re-probe inside the
                        // queue immediately before the write-capable load so a
                        // mutex that became busy (or a lease that can no longer
                        // be renewed) rejects before any load or reset write.
                        if (
                            admissionLeaseExpired(lockHandle) ||
                            !(await renewAdmissionLease(lockHandle))
                        ) {
                            logCompressionSkipped(structuredLog, sessionID, "conflict")
                            await announceOobGateRejection(sessionID, {
                                ok: false,
                                reason: "active",
                            })
                            return undefined
                        }
                        const { state, messages } = await load(
                            sessionID,
                            undefined,
                            false,
                            undefined,
                            saves.defer,
                        )
                        await saves.settled()
                        const params = getCurrentParams(state, messages, logger)
                        if (params.providerId && params.modelId) {
                            const limit = limits.get(`${params.providerId}/${params.modelId}`)
                            if (limit) {
                                state.modelContextLimit = limit
                            }
                        }
                        return { state, messages }
                    }),
                )
                if (!prepared) {
                    return
                }
                // The session section ends here. The strict renewal is the last
                // await before the runner, and the runner must not hold the
                // section: a worker write tool dispatched by the server is a
                // separate async context and must be able to queue for it.
                if (!(await renewAdmissionLease(lockHandle))) {
                    logCompressionSkipped(structuredLog, sessionID, "conflict")
                    await announceOobGateRejection(sessionID, { ok: false, reason: "active" })
                    return
                }
                // The runner must not release the real handle: this frame owns
                // exactly-once release in the finally below. Delegating the
                // other members keeps them unchanged by this branch.
                const runnerHandle: OobLockHandle = {
                    ...lockHandle,
                    release: async () => {},
                }
                return await runAdmittedOutOfBandCommand({
                    sessionID,
                    instruction,
                    state: prepared.state,
                    messages: prepared.messages,
                    entry,
                    lockHandle: runnerHandle,
                })
            } finally {
                // Hold the process admission until the real lock cleanup has
                // settled, then release the gate entry and admission from one
                // outer finally even if the lock release throws. Both releases
                // are idempotent: when the admitted command already settled
                // they are no-ops; a load failure still frees them here.
                try {
                    await lockHandle.release()
                } finally {
                    entry.release(false)
                    admission.release()
                }
            }
        },
    }
    if (config.commands.enabled)
        await ctx.command.transform((editor) => {
            for (const name of ["dcp", "dcp-compress"])
                editor.add({
                    name,
                    description: name === "dcp" ? "DCP commands" : "Trigger DCP manual compression",
                    execute: async (invocation) => {
                        try {
                            // Resolve OOB admission and the shared cross-process
                            // lock before entering the per-target serial queue.
                            // A second compression request must fail closed here
                            // instead of waiting behind a run it can never start.
                            const isCompression = isCompressionCommand(name, invocation.prompt.text)
                            let admitted:
                                | {
                                      entry: OobGateAdmission
                                      admission: CompressionAdmission
                                      lockHandle: OobLockHandle
                                  }
                                | undefined
                            let realLock: OobLockHandle | undefined
                            let retainedPrompt: CompressionAdmission | undefined
                            if (isCompression) {
                                const activeRunError = await activeOobRunError(
                                    oobRunRegistry,
                                    invocation.sessionID,
                                )
                                if (activeRunError) {
                                    logCompressionSkipped(
                                        structuredLog,
                                        invocation.sessionID,
                                        "conflict",
                                    )
                                    throw activeRunError
                                }
                                const admission = compressionAdmission.tryEnter(
                                    invocation.sessionID,
                                )
                                if (!admission) {
                                    logCompressionSkipped(
                                        structuredLog,
                                        invocation.sessionID,
                                        "conflict",
                                    )
                                    throw new CompressionInProgressError(invocation.sessionID)
                                }
                                const entry = compressionGate.enterOob(
                                    invocation.sessionID,
                                    invocation.prompt.text,
                                )
                                if (!entry.ok) {
                                    logCompressionSkipped(
                                        structuredLog,
                                        invocation.sessionID,
                                        "conflict",
                                    )
                                    admission.release()
                                    await announceOobGateRejection(invocation.sessionID, entry)
                                    return
                                }
                                try {
                                    const handle = await oobLock.tryAcquire(invocation.sessionID)
                                    realLock = handle
                                    // Nothing between the successful
                                    // acquisition and the release scope below
                                    // may sample a clock or otherwise throw:
                                    // the handle must never be stranded.
                                    admitted = {
                                        entry,
                                        admission,
                                        lockHandle: {
                                            ...handle,
                                            release: async () => {},
                                        },
                                    }
                                } catch (error) {
                                    entry.release(false)
                                    admission.release()
                                    if (
                                        await notifyIfOobLocked(
                                            error,
                                            oobSessionApi,
                                            invocation.sessionID,
                                            DCP_NOTICE_PREFIX,
                                        )
                                    ) {
                                        logCompressionSkipped(
                                            structuredLog,
                                            invocation.sessionID,
                                            "conflict",
                                        )
                                        return
                                    }
                                    logCompressionSkipped(
                                        structuredLog,
                                        invocation.sessionID,
                                        "unavailable",
                                    )
                                    throw error
                                }
                            }
                            let deferredAfterSerial: (() => Promise<void>) | undefined
                            let deferredRun:
                                | {
                                      sessionID: string
                                      instruction: string
                                      state: SessionState
                                      messages: WithParts[]
                                  }
                                | undefined
                            const runCommand = withAutomaticSaves(async (saves) => {
                                // The early probe can go stale while this
                                // callback waits for the per-target serial
                                // queue. Re-probe inside the queue immediately
                                // before the write-capable load so a mutex that
                                // became busy (or a lease that can no longer be
                                // renewed) rejects before any load or reset
                                // write.
                                if (
                                    admitted &&
                                    (admissionLeaseExpired(admitted.lockHandle) ||
                                        !(await renewAdmissionLease(admitted.lockHandle)))
                                ) {
                                    logCompressionSkipped(
                                        structuredLog,
                                        invocation.sessionID,
                                        "conflict",
                                    )
                                    await announceOobGateRejection(invocation.sessionID, {
                                        ok: false,
                                        reason: "active",
                                    })
                                    return
                                }
                                const { state, messages } = await load(
                                    invocation.sessionID,
                                    undefined,
                                    false,
                                    undefined,
                                    saves.defer,
                                )
                                // Settle the deferred compaction reset before the
                                // runner loads the target, exactly as the
                                // delegated host does. A reset that lands after
                                // the worker's read could erase its new block.
                                await saves.settled()
                                // The target load and the deferred reset are both
                                // async. Re-prove the lease before any command
                                // work so a takeover during either one cannot
                                // launch a second run.
                                if (admitted && !(await renewAdmissionLease(admitted.lockHandle))) {
                                    logCompressionSkipped(
                                        structuredLog,
                                        invocation.sessionID,
                                        "conflict",
                                    )
                                    await announceOobGateRejection(invocation.sessionID, {
                                        ok: false,
                                        reason: "active",
                                    })
                                    return
                                }
                                const params = getCurrentParams(state, messages, logger)
                                if (params.providerId && params.modelId) {
                                    const limit = limits.get(
                                        `${params.providerId}/${params.modelId}`,
                                    )
                                    if (limit) {
                                        state.modelContextLimit = limit
                                    }
                                }
                                const permission = state.compressPermission as
                                    | "ask"
                                    | "allow"
                                    | "deny"
                                if (
                                    name === "dcp-compress" ||
                                    invocation.prompt.text.trim().split(/\s+/)[0] === "compress"
                                )
                                    allowed(state)
                                const output = { parts: [] }
                                const admittedRun = admitted
                                const runOutOfBand: CommandHost["runOutOfBand"] = admittedRun
                                    ? async ({ sessionID, instruction }) => {
                                          // Capture the admitted run instead of
                                          // starting it here: the outer frame
                                          // releases the session section before
                                          // the runner so a worker write tool
                                          // dispatched by the server can queue
                                          // for it normally.
                                          deferredRun ??= {
                                              sessionID,
                                              instruction,
                                              state,
                                              messages,
                                          }
                                          // Truthy means the request was
                                          // accepted; the outer frame starts
                                          // the actual run after releasing the
                                          // session section.
                                          return { accepted: true }
                                      }
                                    : undefined
                                await createCommandExecuteHandler(
                                    client,
                                    state,
                                    logger,
                                    config,
                                    ctx.location.directory,
                                    { global: { compress: permission }, agents: {} },
                                    {
                                        modelLimit: state.modelContextLimit,
                                        notifyOverLimit: async ({
                                            sessionID,
                                            live,
                                            limit,
                                            mode,
                                        }) => {
                                            await notifyOutOfBandOverLimit({
                                                session: oobSessionApi,
                                                sessionID,
                                                logger,
                                                live,
                                                limit,
                                                mode,
                                            })
                                        },
                                        sendMessage: async ({ sessionID, text }) => {
                                            await ctx.session.synthetic({
                                                sessionID,
                                                text: `${DCP_NOTICE_PREFIX}\n${text}`,
                                                description: "DCP command output",
                                                resume: false,
                                            })
                                        },
                                        runOutOfBand,
                                        deferAfterSerial: (task) => {
                                            deferredAfterSerial = task
                                        },
                                    },
                                    stateStorage,
                                )(
                                    {
                                        command: name,
                                        sessionID: invocation.sessionID,
                                        arguments: invocation.prompt.text,
                                    },
                                    output,
                                )
                                state.compressPermission = permission
                                const pending = state.pendingManualTrigger
                                if (!pending) return
                                allowed(state)
                                state.pendingManualTrigger = null
                                return pending.prompt
                            })
                            try {
                                // Probe strict admission before the
                                // write-capable preparation inside the serial
                                // section: a busy reclaim mutex or an
                                // unprovable lease must reject before the
                                // target load or its deferred reset can write.
                                // The post-preparation renewal remains the
                                // final check for a takeover during that work.
                                if (
                                    admitted &&
                                    (admissionLeaseExpired(admitted.lockHandle) ||
                                        !(await renewAdmissionLease(admitted.lockHandle)))
                                ) {
                                    logCompressionSkipped(
                                        structuredLog,
                                        invocation.sessionID,
                                        "conflict",
                                    )
                                    await announceOobGateRejection(invocation.sessionID, {
                                        ok: false,
                                        reason: "active",
                                    })
                                    return
                                }
                                const promptTask = serial(invocation.sessionID, runCommand)
                                const prompt = await promptTask
                                if (deferredAfterSerial) {
                                    await deferredAfterSerial()
                                }
                                if (deferredRun && admitted) {
                                    // The section is released. The strict
                                    // renewal is the last await before the
                                    // runner, and the runner is started outside
                                    // the session queue.
                                    if (!(await renewAdmissionLease(admitted.lockHandle))) {
                                        logCompressionSkipped(
                                            structuredLog,
                                            deferredRun.sessionID,
                                            "conflict",
                                        )
                                        await announceOobGateRejection(deferredRun.sessionID, {
                                            ok: false,
                                            reason: "active",
                                        })
                                        return
                                    }
                                    await runAdmittedOutOfBandCommand({
                                        sessionID: deferredRun.sessionID,
                                        instruction: deferredRun.instruction,
                                        state: deferredRun.state,
                                        messages: deferredRun.messages,
                                        entry: admitted.entry,
                                        lockHandle: admitted.lockHandle,
                                    })
                                }
                                if (prompt) {
                                    const reservation = admitted!.admission
                                    reservation.retainForPrompt()
                                    retainedPrompt = reservation
                                    try {
                                        await ctx.session.prompt({
                                            sessionID: invocation.sessionID,
                                            text: prompt,
                                            delivery: invocation.delivery,
                                        })
                                    } catch (error) {
                                        reservation.cancelPromptRetention()
                                        retainedPrompt = undefined
                                        throw error
                                    }
                                }
                            } finally {
                                // Hold the process admission until the real lock
                                // cleanup has settled, then release the gate
                                // entry and admission from this one outer
                                // finally even if the lock release throws. A
                                // retained manual-prompt reservation hands off
                                // only to its in-band compress tool call, or is
                                // released when that prompt's turn settles
                                // without using the tool.
                                try {
                                    if (realLock) await realLock.release()
                                } finally {
                                    if (admitted) {
                                        admitted.entry.release(false)
                                        if (retainedPrompt) {
                                            releasePromptReservationWhenTurnSettles(
                                                invocation.sessionID,
                                                retainedPrompt,
                                            )
                                        } else {
                                            admitted.admission.release()
                                        }
                                    }
                                }
                            }
                        } catch (error: any) {
                            if (error instanceof CompressionInProgressError) {
                                throw error
                            }
                            const message = error?.message ?? String(error)
                            logger.error("DCP command failed", {
                                command: name,
                                sessionID: invocation.sessionID,
                                error: message,
                            })
                            try {
                                await ctx.session.synthetic({
                                    sessionID: invocation.sessionID,
                                    text: `DCP internal notice: DCP command failed: ${message}`,
                                    description: "DCP command error",
                                    resume: false,
                                })
                            } catch (sendError: any) {
                                logger.error("Failed to report DCP command error", {
                                    error: sendError?.message ?? String(sendError),
                                })
                            }
                        }
                    },
                })
        })
    let emitCompressEvent: CompressEmit = async () => {}
    const compressRpc = createCompressRpcHandler({
        config,
        verifyTarget: verifyCompressTarget,
        load: async (sessionID, loadOptions) => {
            // Reload persisted state under the acquired lock so a later holder
            // never overwrites what a previous process already saved. The
            // signal cancels a stalled loader's writes if the RPC deadline
            // expires before the load returns.
            // Settle automatic saves before the write-capable load returns so
            // no pending write can land between the runner's final read and
            // its serialized save, including when the load itself throws.
            const load = withAutomaticSaves(async (saves) => {
                assertSerialWriteEntry(loadOptions)
                const { state, messages } = await loadCompressionTarget(
                    sessionID,
                    undefined,
                    true,
                    stateStorage,
                    createStagedPublicationFence({
                        signal: loadOptions.signal,
                        assertOwnership: loadOptions.assertOwnership,
                    }),
                    {
                        permission: loadOptions.expectedPermission,
                        allowSubAgents: config.experimental.allowSubAgents,
                    },
                    saves.defer,
                )
                return { state, messages }
            })
            // The reload and every automatic save it defers run inside the
            // session's critical section, so an in-band command cannot publish
            // a newer state between this read and those writes.
            return await serial(sessionID, load)
        },
        loadPlan,
        lock: oobLock,
        activeRuns: oobRunRegistry,
        admission: compressionAdmission,
        logger: structuredLog,
        emit: (name, data) => emitCompressEvent(name, data),
        onChildSessionCreated: rememberOobChild,
        onChildSessionRemoved: forgetOobChild,
        run: createOutOfBandRunAdapter({
            run: runOutOfBandAgent,
            session: oobSessionApi,
            host: oobHost,
            runtime: oobRuntime,
            directory: ctx.location.directory,
            storage: oobWriteStorage,
            removeChild: removeOobChild,
            // RPC runs are outside `serial`; the runner's final read and save
            // and every worker write join the session's existing critical
            // section so an in-band save cannot land between them. A
            // main-agent compress tool dispatched while the OOB lock is held
            // is therefore ordered with the worker apply instead of
            // interleaving: if it lands first, the worker's revision fence
            // rejects the stale write; if the worker lands first, the tool
            // loads the published block. The OOB lock only gates OOB entry
            // points, so the tool is never refused by it.
            serialize: serial,
        }),
    })
    const registration = await ctx.rpc.register(rpc, {
        status: () =>
            observeRpcCall(structuredLog, "status", now, async () => ({
                enabled: config.commands.enabled,
                ...getPluginIdentity(),
            })),
        snapshot: (input) => {
            const { sessionID } = input as { sessionID: string }
            const runSnapshot = withAutomaticSaves(async (saves) => {
                const { state, messages } = await load(
                    sessionID,
                    undefined,
                    false,
                    undefined,
                    saves.defer,
                )
                await saves.settled()
                syncCompressionBlocks(state, logger, messages)
                return {
                    manualMode: !!state.manualMode,
                    canCompress:
                        state.compressPermission !== "deny" &&
                        (!state.isSubAgent || config.experimental.allowSubAgents),
                    context: analyzeContextTokens(state, messages),
                    sessionStats: captureSessionStats(state),
                }
            })
            return observeRpcCall(
                structuredLog,
                "snapshot",
                now,
                async () => {
                    const snapshot = await serial(sessionID, runSnapshot)
                    const allTime = await loadAllSessionStats(logger, stateStorage)
                    return {
                        manualMode: snapshot.manualMode,
                        canCompress: snapshot.canCompress,
                        context: snapshot.context,
                        stats: mergeStatsReport(snapshot.sessionStats, allTime),
                    }
                },
                sessionID,
            )
        },
        manual: (input) => {
            const { sessionID, enabled } = input as { sessionID: string; enabled: boolean }
            const runManual = withAutomaticSaves(async (saves) => {
                const { state } = await load(sessionID, undefined, false, undefined, saves.defer)
                await saves.settled()
                state.manualMode = enabled ? "active" : false
                await saveSessionState(state, logger, undefined, stateStorage)
                return {}
            })
            return observeRpcCall(
                structuredLog,
                "manual",
                now,
                () => serial(sessionID, runManual),
                sessionID,
            )
        },
        compress: (input, context) => {
            const { sessionID } = input as CompressInput
            return observeRpcCall(
                structuredLog,
                "compress",
                now,
                () => compressRpc(input as CompressInput, context.error),
                sessionID,
                compressRpcOutcome,
            )
        },
    })
    // Publish the command host only once every fallible registration has
    // succeeded. A late rejection (command transform or RPC) must not leave a
    // host registered for this directory. The returned disposer is
    // identity-conditional, so this instance's cleanup cannot remove a newer
    // setup's host for the same directory.
    const disposeCommandHost = registerV2CommandHost(ctx.location.directory, commandHost)
    emitCompressEvent = (name, data) => registration.events.emit(name, data as never)
    logger.info("DCP V2 initialized")
    structuredLog.info("dcp.plugin.start", { outcome: "started" })
    return () => {
        sessions.clear()
        limits.clear()
        fullContext.clear()
        partialContextWarned.clear()
        compressionGate.clear()
        oobRuntime.runs.clear()
        oobSessions.clear()
        disposeCommandHost()
        structuredLog.info("dcp.plugin.stop", { outcome: "completed" })
        void logging.close()
    }
}
