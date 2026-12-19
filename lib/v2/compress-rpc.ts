import type { PluginConfig } from "../config"
import { compressPermission } from "../compress-permission"
import {
    OOB_CLEANUP_TIMEOUT_MS,
    OOB_DEFAULT_INSTRUCTION,
    OOB_WALL_CLOCK_MS,
    OobPermissionDeniedError,
    OobPersistenceError,
    OobPublicationBlockedError,
    OobTargetLocationError,
    OobWriteRevokedError,
    projectContextTokens,
    type OutOfBandAgentInput,
    type OutOfBandResult,
    type OutOfBandRuntime,
    type OutOfBandSessionApi,
    type OutOfBandToolHost,
    type OobSerialize,
    type RemoveChild,
} from "../compress/oob"
import {
    activeOobRunError,
    createCompressionAdmissionGuard,
    isOobLockedError,
    OOB_LOCK_HEARTBEAT_MS,
    type CompressionAdmissionGuard,
    type OobActiveRunRegistry,
    type OobLockHandle,
    type OobSessionLock,
} from "../compress/oob-lock"
import { logCompressionSkipped, observeOobRun, type BoundaryLogger } from "./observability"
import type { SessionState, StorageOptions, WithParts } from "../state"
import type {
    CompressErrorEvent,
    CompressInput,
    CompressPlan,
    CompressProgressEvent,
    CompressResult,
    CompressRoundEvent,
} from "./rpc"

/**
 * The Node timer limit in minutes. A caller can pass any number, but the RPC
 * handler owns the deadline, so it must stay inside `setTimeout`'s range.
 */
export const MAX_TIMEOUT_MINUTES = Math.floor(2_147_483_647 / 60_000)
const DEFAULT_TIMEOUT_MINUTES = OOB_WALL_CLOCK_MS / 60_000

/**
 * Stable text for the broadcast channel. Error events and failure replies must
 * never embed raw SDK errors, upstream URLs, authorization headers, or other
 * caller/worker content.
 */
export const COMPRESS_PUBLIC_ERRORS = {
    loadFailed: "The target session could not be loaded for compression.",
    subagentDenied: "Out-of-band compression is disabled in subagents.",
    lockFailed: "The out-of-band compression lock could not be acquired.",
    runFailed: "The out-of-band compression run failed.",
    persistFailed: "The compressed session state could not be saved.",
} as const

export function normalizeTimeoutMinutes(value: number | undefined): number {
    if (value === undefined || !Number.isFinite(value) || value <= 0) {
        return DEFAULT_TIMEOUT_MINUTES
    }
    return Math.min(value, MAX_TIMEOUT_MINUTES)
}

type DeadlineOutcome<T> =
    | { kind: "value"; value: T }
    | { kind: "error"; error: unknown }
    | { kind: "timeout" }

/**
 * Race one await against the caller's remaining budget. The RPC owns the
 * deadline, so a stalled loader or save must not strand the lock.
 */
function withinDeadline<T>(promise: Promise<T>, remainingMs: number): Promise<DeadlineOutcome<T>> {
    return new Promise((resolve) => {
        // This timer settles an awaited promise, so it must stay referenced.
        // Unref'ing it let the event loop drain before the deadline fired,
        // leaving the RPC await permanently pending (Node 20 test runner).
        const timer = setTimeout(() => resolve({ kind: "timeout" }), Math.max(1, remainingMs))
        promise.then(
            (value) => {
                clearTimeout(timer)
                resolve({ kind: "value", value })
            },
            (error) => {
                clearTimeout(timer)
                resolve({ kind: "error", error })
            },
        )
    })
}

function remainingMs(deadline: number, now: () => number): number {
    return Math.max(1, deadline - now())
}

/** Default monotonic clock; a wall-clock jump must never extend the budget. */
function monotonicNow(): number {
    return performance.now()
}

/**
 * The handler's absolute deadline expired at a stage boundary or inside the
 * storage fence. It is a timeout partial, never a load/persist failure.
 */
class CompressDeadlineError extends Error {
    constructor() {
        super("The out-of-band compression deadline expired.")
        this.name = "CompressDeadlineError"
    }
}

export interface CompressEvents {
    compressProgress: CompressProgressEvent
    compressRound: CompressRoundEvent
    compressResult: CompressResult
    compressError: CompressErrorEvent
}

export type CompressEventName = keyof CompressEvents
export type CompressEmit = <Name extends CompressEventName>(
    name: Name,
    data: CompressEvents[Name],
) => Promise<void>

export type CompressFailureType = "alreadyRunning" | "permissionDenied" | "runFailed"

export type CompressFail<Failure> = (
    type: CompressFailureType,
    message: string,
    data: { sessionID: string },
) => Failure

export interface CompressRunRound {
    runId: string
    childSessionID: string
}

export interface CompressRunInput {
    sessionID: string
    state: SessionState
    messages: WithParts[]
    instruction: string
    timeoutMs: number
    /** Absolute monotonic deadline owned by the RPC handler. */
    deadlineAt?: number
    /** Monotonic clock shared with the handler. */
    now?: () => number
    lock: OobSessionLock
    onChildSessionCreated: (childSessionID: string) => void
    onChildSessionRemoved: (childSessionID: string) => void
    onRound: (round: CompressRunRound) => Promise<void> | void
}

export type RunOutOfBandAgent = (input: OutOfBandAgentInput) => Promise<OutOfBandResult>

export interface OutOfBandRunAdapterDeps {
    run: RunOutOfBandAgent
    session: OutOfBandSessionApi
    host: OutOfBandToolHost
    runtime: OutOfBandRuntime
    directory: string
    /** Persistence seam for the runner's cleanup save. */
    storage?: StorageOptions
    /** Disposes child sessions through the supported SDK surface. */
    removeChild?: RemoveChild
    /**
     * The plugin's per-session serial seam. RPC runs are outside that queue,
     * so the runner's final read and save must join it.
     */
    serialize?: OobSerialize
}

/**
 * Bind the RPC request to the plugin's own agent runner. The host's runtime is
 * wrapped only to forward round start events; every tool call still resolves
 * through the runtime the V2 tools are bound to.
 */
export function createOutOfBandRunAdapter(
    deps: OutOfBandRunAdapterDeps,
): (input: CompressRunInput) => Promise<OutOfBandResult> {
    return (input) =>
        deps.run({
            session: deps.session,
            host: {
                ...deps.host,
                runtime: createRoundObservingRuntime(deps.runtime, input.onRound),
            },
            state: input.state,
            messages: input.messages,
            sessionID: input.sessionID,
            directory: deps.directory,
            instruction: input.instruction,
            timeoutMs: input.timeoutMs,
            deadlineAt: input.deadlineAt,
            now: input.now,
            lock: input.lock,
            onChildSessionCreated: input.onChildSessionCreated,
            onChildSessionRemoved: input.onChildSessionRemoved,
            removeChild: deps.removeChild,
            storage: deps.storage,
            serialize: deps.serialize,
            // The RPC channel owns the outcome and error reporting. The legacy
            // synthetic notice carries raw error text and the worker report
            // into the public transcript, so RPC-driven runs suppress it.
            suppressSyntheticNotice: true,
        })
}

export interface CompressRpcDeps {
    config: PluginConfig
    /**
     * Confirms the target belongs to this plugin's directory/workspace and
     * returns the exact validated session record. Subagent status is derived
     * from its parentID so a failed secondary lookup cannot allow a subagent.
     */
    verifyTarget: (sessionID: string) => Promise<{ parentID?: string }>
    /** Write-capable loader used by a real run. */
    load: (
        sessionID: string,
        options: {
            signal?: AbortSignal
            /**
             * Publication fence carried into the write-capable loader. It must
             * fail before any migration/compaction save once the held lock is
             * no longer owned.
             */
            assertOwnership?: () => void
            /**
             * Permission resolved on the exact record the loader fetches. The
             * loader must validate it before initializing or persisting state.
             */
            expectedPermission: "ask" | "allow" | "deny"
        },
    ) => Promise<{ state: SessionState; messages: WithParts[] }>
    /** Read-only loader used by a dry run; must not persist migrated state. */
    loadPlan: (sessionID: string) => Promise<{ state: SessionState; messages: WithParts[] }>
    lock: OobSessionLock
    /**
     * Persisted per-target active run registry. A record from an earlier
     * plugin process (including a resumed orphaned child) rejects immediately
     * with the same failure as an active in-process admission.
     */
    activeRuns?: OobActiveRunRegistry
    run: (input: CompressRunInput) => Promise<OutOfBandResult>
    emit: CompressEmit
    /**
     * Shared in-process compression admission. Every entry point in one plugin
     * setup shares this guard; a handler constructed alone gets its own so
     * concurrent requests on the same handler still fail fast.
     */
    admission?: CompressionAdmissionGuard
    /** Monotonic clock for the single request deadline (injected in tests). */
    now?: () => number
    /** Bound for awaiting the real lock release in the finally (tests). */
    releaseTimeoutMs?: number
    /**
     * Metadata-only boundary logger. Calls are synchronous and enqueue-only;
     * none is awaited and none is placed inside a product critical section
     * beyond the call site that already owns it.
     */
    logger?: BoundaryLogger
    onChildSessionCreated: (childSessionID: string) => void
    onChildSessionRemoved: (childSessionID: string) => void
}

/**
 * Deliver an event without letting transport delivery gate the run. Clients
 * may reject, throw synchronously, or never settle, so nothing here is
 * awaited and every failure is discarded.
 */
function emitBestEffort<Name extends CompressEventName>(
    emit: CompressEmit,
    name: Name,
    data: CompressEvents[Name],
): void {
    try {
        void Promise.resolve(emit(name, data)).catch(() => {})
    } catch {
        // Event delivery is advisory and must never affect the run.
    }
}

/**
 * Report each registered worker round without replacing the shared runtime.
 * The wrapper delegates every operation to the plugin runtime the V2 tools are
 * bound to, so child tool calls keep resolving their run.
 */
export function createRoundObservingRuntime(
    runtime: OutOfBandRuntime,
    onRound: (round: CompressRunRound) => Promise<void> | void,
): OutOfBandRuntime {
    return {
        runs: runtime.runs,
        register(run) {
            runtime.register(run)
            try {
                void Promise.resolve(
                    onRound({ runId: run.runId, childSessionID: run.childSessionID }),
                ).catch(() => {
                    // Progress reporting must never break the run itself.
                })
            } catch {
                // Progress reporting must never break the run itself.
            }
        },
        revoke(childSessionID, status) {
            runtime.revoke(childSessionID, status)
        },
        findActiveForTarget(targetSessionID) {
            return runtime.findActiveForTarget(targetSessionID)
        },
    }
}

/**
 * The handler owns the real lock handle. The run sees a pass-through whose
 * release is a no-op, so the lock is released exactly once in the outer
 * finally after the run, persistence, and result emission have settled.
 */
export function createHeldLock(directory: string, handle: OobLockHandle): OobSessionLock {
    const held: OobLockHandle = {
        sessionID: handle.sessionID,
        lockPath: handle.lockPath,
        metadata: handle.metadata,
        isHeld: () => handle.isHeld(),
        freshFor: (minRemainingMs) => handle.freshFor(minRemainingMs),
        leaseRemainingMs: () => handle.leaseRemainingMs(),
        heartbeat: () => handle.heartbeat(),
        renew: (minRemainingMs, signal) => handle.renew(minRemainingMs, signal),
        release: async () => {},
    }
    return {
        directory,
        tryAcquire: async () => held,
    }
}

function resultFor(sessionID: string, result: OutOfBandResult): CompressResult {
    return {
        sessionID,
        dryRun: false,
        stopped: result.stopped,
        chunks: result.chunks,
        rounds: result.rounds,
        before: result.before,
        after: result.after,
        blocks: result.blocks,
        blocksBefore: result.blocksBefore,
        runId: result.runId,
        childSessionID: result.childSessionID,
    }
}

function reportFailure<Failure>(
    emit: CompressEmit,
    fail: CompressFail<Failure>,
    sessionID: string,
    code: CompressErrorEvent["code"],
    message: string,
    type: CompressFailureType,
): Failure {
    emitBestEffort(emit, "compressError", { sessionID, code, message })
    return fail(type, message, { sessionID })
}

export function createCompressRpcHandler(deps: CompressRpcDeps) {
    const admission = deps.admission ?? createCompressionAdmissionGuard()

    async function compressAdmitted<Failure>(
        input: CompressInput,
        fail: CompressFail<Failure>,
    ): Promise<CompressResult | Failure> {
        const sessionID = input.sessionID
        const instruction =
            input.instruction && input.instruction.trim()
                ? input.instruction
                : OOB_DEFAULT_INSTRUCTION
        const timeoutMinutes = normalizeTimeoutMinutes(input.timeoutMinutes)
        // One monotonic deadline for the whole request. It is handed to the
        // runner verbatim, so work loads never get a second, wall-clock-derived
        // budget and cleanup gets its own separate bound.
        const now = deps.now ?? monotonicNow
        let deadline = now() + timeoutMinutes * 60_000

        let target: { parentID?: string }
        const targetOutcome = await withinDeadline(
            deps.verifyTarget(sessionID),
            remainingMs(deadline, now),
        )
        if (targetOutcome.kind !== "value") {
            return reportFailure(
                deps.emit,
                fail,
                sessionID,
                "run-failed",
                COMPRESS_PUBLIC_ERRORS.loadFailed,
                "runFailed",
            )
        }
        target = targetOutcome.value

        // Preflight is read-only: validate permission and subagent eligibility
        // from the planner load, which never initializes or persists state.
        let planned: { state: SessionState; messages: WithParts[] }
        const planOutcome = await withinDeadline(
            deps.loadPlan(sessionID),
            remainingMs(deadline, now),
        )
        if (planOutcome.kind !== "value") {
            return reportFailure(
                deps.emit,
                fail,
                sessionID,
                "run-failed",
                COMPRESS_PUBLIC_ERRORS.loadFailed,
                "runFailed",
            )
        }
        planned = planOutcome.value
        const permission = compressPermission(planned.state, deps.config)
        const before = projectContextTokens(
            planned.state,
            planned.messages,
            0,
        ).projectedContextTokens
        const plan: CompressPlan = {
            sessionID,
            instruction,
            timeoutMinutes,
            permission,
            before,
        }

        if (input.dryRun) {
            emitBestEffort(deps.emit, "compressProgress", {
                sessionID,
                phase: "preparing",
                message: "Resolved the target session and compression plan.",
            })
            const output: CompressResult = { sessionID, dryRun: true, plan }
            // The raw instruction belongs only in the direct response. Keep the
            // broadcast result free of the plan and caller text.
            emitBestEffort(deps.emit, "compressResult", { sessionID, dryRun: true })
            return output
        }

        // Subagent status comes from the exact record location validation ran
        // on, never from cached state: the state lookup fails open, so a
        // transient secondary failure must not admit a known subagent.
        if (target.parentID && !deps.config.experimental.allowSubAgents) {
            logCompressionSkipped(deps.logger, sessionID, "permission")
            return reportFailure(
                deps.emit,
                fail,
                sessionID,
                "permission-denied",
                COMPRESS_PUBLIC_ERRORS.subagentDenied,
                "permissionDenied",
            )
        }

        if (permission !== "allow") {
            logCompressionSkipped(deps.logger, sessionID, "permission")
            const message = `Out-of-band compression requires the "allow" compress permission for this session (current: ${permission}).`
            return reportFailure(
                deps.emit,
                fail,
                sessionID,
                "permission-denied",
                message,
                "permissionDenied",
            )
        }

        // The caller's verified baseline and block count, returned unchanged
        // when the absolute deadline expires before a stage starts. No load or
        // save runs after this point.
        const timeoutPartial = (): CompressResult => {
            logCompressionSkipped(deps.logger, sessionID, "timeout")
            const blocks = planned.state.prune.messages.activeBlockIds.size
            const output: CompressResult = {
                sessionID,
                dryRun: false,
                stopped: "timeout",
                chunks: 0,
                rounds: 0,
                before,
                after: before,
                blocks,
                blocksBefore: blocks,
            }
            emitBestEffort(deps.emit, "compressResult", output)
            return output
        }

        emitBestEffort(deps.emit, "compressProgress", {
            sessionID,
            phase: "preparing",
            message: "Acquiring the per-session out-of-band compression lock.",
        })

        let held: OobLockHandle
        // Keep the acquisition promise so a handle that settles after the
        // deadline race already returned is released instead of orphaned until
        // lease recovery.
        const acquirePromise = Promise.resolve().then(() => deps.lock.tryAcquire(sessionID))
        try {
            const lockOutcome = await withinDeadline(acquirePromise, remainingMs(deadline, now))
            if (lockOutcome.kind === "timeout") {
                // Each acquisition promise has exactly one continuation, so
                // this releases the late handle once without any shared flag.
                void acquirePromise.then(
                    async (late) => {
                        try {
                            await late.release()
                        } catch {
                            // The late handle may already be gone; nothing to do.
                        }
                    },
                    () => {
                        // Acquisition failed after the deadline; no handle.
                    },
                )
                // A verified baseline already exists. The deadline expiring
                // before the lock was acquired is a timeout partial, not a
                // generic failure: report the caller's plan metrics and never
                // start a load, worker, or write.
                return timeoutPartial()
            }
            if (lockOutcome.kind === "error") {
                throw lockOutcome.error
            }
            held = lockOutcome.value
        } catch (error) {
            if (isOobLockedError(error)) {
                logCompressionSkipped(deps.logger, sessionID, "conflict")
                const message = `An out-of-band compression is already running for session ${sessionID}.`
                return reportFailure(
                    deps.emit,
                    fail,
                    sessionID,
                    "already-running",
                    message,
                    "alreadyRunning",
                )
            }
            logCompressionSkipped(deps.logger, sessionID, "unavailable")
            return reportFailure(
                deps.emit,
                fail,
                sessionID,
                "run-failed",
                COMPRESS_PUBLIC_ERRORS.lockFailed,
                "runFailed",
            )
        }

        const assertHeld = () => {
            // The persistence adapter calls this fence before directory
            // preparation and again immediately before `writeFile`. A load
            // that starts before the deadline but writes after it must fail as
            // a timeout partial, not as a revoked or persistence failure.
            if (now() >= deadline) {
                throw new CompressDeadlineError()
            }
            if (!held.isHeld()) {
                throw new OobWriteRevokedError()
            }
        }

        try {
            // A handle acquired before the run must still be inside its lease
            // at the moment it is used. An already-stale handle may belong to a
            // lock another process can reclaim, so fail closed before any
            // write-capable stage and let the finally release it once.
            if (!held.freshFor(0)) {
                logCompressionSkipped(deps.logger, sessionID, "conflict")
                const message = `An out-of-band compression is already running for session ${sessionID}.`
                return reportFailure(
                    deps.emit,
                    fail,
                    sessionID,
                    "already-running",
                    message,
                    "alreadyRunning",
                )
            }
            // The caller may request any timeout, but the lease can only prove
            // ownership up to its remaining lifetime. Cap the work deadline so
            // pre-run work cannot outlive the lease and let a reclaimer start.
            deadline = Math.min(deadline, now() + held.leaseRemainingMs())
            emitBestEffort(deps.emit, "compressProgress", {
                sessionID,
                phase: "locked",
                message: "Lock acquired; starting the out-of-band compression agent.",
            })
            // Check the absolute deadline before starting each stage: a fast
            // post-lock stage can resolve after the deadline race already
            // returned, and must not begin more work or write.
            if (now() >= deadline) {
                return timeoutPartial()
            }
            // Re-read the read-only plan only now that the lock is held and
            // check permission before the write-capable loader can migrate,
            // reset, or save anything. A target that lost permission between
            // planning and the lock must produce zero writes.
            const lockedPlan = await withinDeadline(
                deps.loadPlan(sessionID),
                remainingMs(deadline, now),
            )
            if (lockedPlan.kind === "timeout") {
                // The post-lock plan ran out of the absolute deadline. Return
                // the caller's verified partial and start no further stage.
                return timeoutPartial()
            }
            if (lockedPlan.kind !== "value") {
                // A rejection that settles after the absolute deadline but
                // before the timer callback is a timeout, not a load failure.
                if (now() >= deadline) {
                    return timeoutPartial()
                }
                return reportFailure(
                    deps.emit,
                    fail,
                    sessionID,
                    "run-failed",
                    COMPRESS_PUBLIC_ERRORS.loadFailed,
                    "runFailed",
                )
            }
            const lockedPermission = compressPermission(lockedPlan.value.state, deps.config)
            if (lockedPermission !== permission || lockedPermission !== "allow") {
                logCompressionSkipped(deps.logger, sessionID, "permission")
                const message = `Out-of-band compression requires the "allow" compress permission for this session (current: ${lockedPermission}).`
                return reportFailure(
                    deps.emit,
                    fail,
                    sessionID,
                    "permission-denied",
                    message,
                    "permissionDenied",
                )
            }
            // The post-lock plan can resolve after the deadline; do not start
            // the write-capable load in that case.
            if (now() >= deadline) {
                return timeoutPartial()
            }
            // Load the current persisted state only now that permission and the
            // lock are both held. A contender must never migrate, reset, or
            // save prune state before learning the lock is already running.
            let current: { state: SessionState; messages: WithParts[] }
            const loadAbort = new AbortController()
            const loadOutcome = await withinDeadline(
                deps.load(sessionID, {
                    signal: loadAbort.signal,
                    assertOwnership: assertHeld,
                    expectedPermission: permission,
                }),
                remainingMs(deadline, now),
            )
            if (
                loadOutcome.kind === "error" &&
                loadOutcome.error instanceof CompressDeadlineError
            ) {
                // The storage fence stopped the load's write after the
                // deadline. Return the verified partial without another load.
                return timeoutPartial()
            }
            if (loadOutcome.kind === "timeout") {
                // The write-capable load did not settle inside the deadline.
                // Cancel it so it cannot persist later, and report the
                // caller's verified baseline without starting the runner.
                loadAbort.abort()
                return timeoutPartial()
            }
            if (
                loadOutcome.kind === "error" &&
                loadOutcome.error instanceof OobPermissionDeniedError
            ) {
                // The exact record used for initialization revoked permission
                // (or became a subagent) after the read-only plan. No state was
                // initialized or saved.
                const subagent = loadOutcome.error.reason === "subagent"
                logCompressionSkipped(deps.logger, sessionID, "permission")
                return reportFailure(
                    deps.emit,
                    fail,
                    sessionID,
                    "permission-denied",
                    subagent
                        ? COMPRESS_PUBLIC_ERRORS.subagentDenied
                        : `Out-of-band compression requires the "allow" compress permission for this session (current: deny).`,
                    "permissionDenied",
                )
            }
            if (loadOutcome.kind !== "value") {
                // A stalled loader may still save migrated state; cancel it so
                // nothing commits after the lock is released.
                loadAbort.abort()
                // A rejection that settles after the absolute deadline but
                // before the timer callback is a timeout, not a load failure.
                if (now() >= deadline) {
                    return timeoutPartial()
                }
                return reportFailure(
                    deps.emit,
                    fail,
                    sessionID,
                    "run-failed",
                    COMPRESS_PUBLIC_ERRORS.loadFailed,
                    "runFailed",
                )
            }
            current = loadOutcome.value
            const reloadedPermission = compressPermission(current.state, deps.config)
            if (reloadedPermission !== "allow") {
                logCompressionSkipped(deps.logger, sessionID, "permission")
                const message = `Out-of-band compression requires the "allow" compress permission for this session (current: ${reloadedPermission}).`
                return reportFailure(
                    deps.emit,
                    fail,
                    sessionID,
                    "permission-denied",
                    message,
                    "permissionDenied",
                )
            }
            // The load may have completed after the deadline without touching
            // the fence. Do not start the runner in that case.
            if (now() >= deadline) {
                return timeoutPartial()
            }
            // The write-capable load and its deferred reset settlement are both
            // asynchronous. Prove the acquired lease is still ours, and that
            // the renewed lease covers the runner's first scheduled refresh,
            // immediately before the runner starts. The renewal itself must
            // stay inside the RPC deadline: a stalled reclaim mutex would
            // otherwise block the response and the release that follows it.
            // Aborting the signal prevents a renewal that loses the race from
            // refreshing the lock after the caller was told it timed out.
            const renewAbort = new AbortController()
            const renewOutcome = await withinDeadline(
                Promise.resolve().then(() => held.renew(OOB_LOCK_HEARTBEAT_MS, renewAbort.signal)),
                remainingMs(deadline, now),
            )
            if (renewOutcome.kind === "timeout") {
                renewAbort.abort()
                return timeoutPartial()
            }
            const renewed = renewOutcome.kind === "value" && renewOutcome.value
            // A renewal that settled only after the deadline (whether it
            // reported success or failure) is an expiry: return the caller's
            // verified baseline, never a generic already-running failure.
            if (now() >= deadline) {
                renewAbort.abort()
                return timeoutPartial()
            }
            if (!renewed) {
                const message = `An out-of-band compression is already running for session ${sessionID}.`
                return reportFailure(
                    deps.emit,
                    fail,
                    sessionID,
                    "already-running",
                    message,
                    "alreadyRunning",
                )
            }
            // No awaited work sits between the measured renewal above and the
            // runner call below: admission is decided from that measurement.
            let round = 0
            let result: OutOfBandResult
            try {
                result = await observeOobRun(deps.logger, sessionID, now, () =>
                    deps.run({
                        sessionID,
                        state: current.state,
                        messages: current.messages,
                        instruction,
                        timeoutMs: remainingMs(deadline, now),
                        deadlineAt: deadline,
                        now,
                        lock: createHeldLock(deps.lock.directory, held),
                        onChildSessionCreated: deps.onChildSessionCreated,
                        onChildSessionRemoved: deps.onChildSessionRemoved,
                        onRound: ({ runId, childSessionID }) => {
                            round += 1
                            emitBestEffort(deps.emit, "compressRound", {
                                sessionID,
                                round,
                                runId,
                                childSessionID,
                            })
                        },
                    }),
                )
            } catch (error) {
                if (isOobLockedError(error)) {
                    const message = `An out-of-band compression is already running for session ${sessionID}.`
                    return reportFailure(
                        deps.emit,
                        fail,
                        sessionID,
                        "already-running",
                        message,
                        "alreadyRunning",
                    )
                }
                if (error instanceof OobTargetLocationError) {
                    // The target left this workspace before the run started. Its
                    // state belongs to another plugin process, so the caller
                    // must not persist this process's state either.
                    return reportFailure(
                        deps.emit,
                        fail,
                        sessionID,
                        "run-failed",
                        COMPRESS_PUBLIC_ERRORS.loadFailed,
                        "runFailed",
                    )
                }
                if (error instanceof OobPermissionDeniedError) {
                    // Cleanup observed revoked permission (or a subagent) on
                    // the exact record; nothing was published.
                    const subagent = error.reason === "subagent"
                    return reportFailure(
                        deps.emit,
                        fail,
                        sessionID,
                        "permission-denied",
                        subagent
                            ? COMPRESS_PUBLIC_ERRORS.subagentDenied
                            : `Out-of-band compression requires the "allow" compress permission for this session (current: deny).`,
                        "permissionDenied",
                    )
                }
                if (error instanceof OobPublicationBlockedError) {
                    // The runner could not re-validate the target, so it never
                    // published. The handler has no persistence path of its own.
                    return reportFailure(
                        deps.emit,
                        fail,
                        sessionID,
                        "run-failed",
                        COMPRESS_PUBLIC_ERRORS.loadFailed,
                        "runFailed",
                    )
                }
                if (error instanceof OobPersistenceError) {
                    // A worker write failed to persist. Never report success.
                    return reportFailure(
                        deps.emit,
                        fail,
                        sessionID,
                        "run-failed",
                        COMPRESS_PUBLIC_ERRORS.persistFailed,
                        "runFailed",
                    )
                }
                return reportFailure(
                    deps.emit,
                    fail,
                    sessionID,
                    "run-failed",
                    COMPRESS_PUBLIC_ERRORS.runFailed,
                    "runFailed",
                )
            }

            // A failed run (including an observed lock takeover) must never be
            // reported as success; the runner already skipped its cleanup save.
            if (result.stopped === "failed") {
                return reportFailure(
                    deps.emit,
                    fail,
                    sessionID,
                    "run-failed",
                    COMPRESS_PUBLIC_ERRORS.runFailed,
                    "runFailed",
                )
            }

            // The runner is the single final publisher. There is deliberately
            // no handler-side save: a blocked, timed-out, denied, or revoked
            // validation cannot be turned into a persist here.
            const output = resultFor(sessionID, result)
            emitBestEffort(deps.emit, "compressResult", output)
            return output
        } finally {
            // Release exactly once, under a bounded cleanup wait. A stalled
            // adapter must not strand the caller, and a rejecting release must
            // never replace the outcome already mapped above.
            await withinDeadline(
                Promise.resolve().then(() => held.release()),
                Math.max(1, deps.releaseTimeoutMs ?? OOB_CLEANUP_TIMEOUT_MS),
            )
        }
    }

    return async function compress<Failure>(
        input: CompressInput,
        fail: CompressFail<Failure>,
    ): Promise<CompressResult | Failure> {
        // A persisted record means the previous run (possibly an orphaned
        // dcpOob child resumed after a server restart) still owns this target.
        // Reject before admission, lock, load, or child creation; the message
        // names the record path for the documented manual reclaim.
        const activeRunError = await activeOobRunError(deps.activeRuns, input.sessionID)
        if (activeRunError) {
            logCompressionSkipped(deps.logger, input.sessionID, "conflict")
            return fail("alreadyRunning", activeRunError.message, {
                sessionID: input.sessionID,
            })
        }
        const granted = admission.tryEnter(input.sessionID)
        if (!granted) {
            // The caller learns immediately that this session is busy; a
            // discarded request must not broadcast a compressError event or
            // perform any side effect.
            logCompressionSkipped(deps.logger, input.sessionID, "conflict")
            return fail(
                "alreadyRunning",
                `An out-of-band compression is already running for session ${input.sessionID}.`,
                { sessionID: input.sessionID },
            )
        }
        try {
            return await compressAdmitted(input, fail)
        } finally {
            granted.release()
        }
    }
}
