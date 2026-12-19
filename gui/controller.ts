import {
    fetchSnapshot,
    fetchStatus,
    RPC_MESSAGES,
    requestCompressDryRun,
    requestCompressRun,
    setManualMode as sendManualMode,
} from "./rpc"
import type {
    CompressFailure,
    DcpSnapshot,
    DcpStatus,
    GuiTarget,
    RpcFailure,
    RpcFailureKind,
    RpcServerLike,
} from "./rpc"
import {
    canMutateManual,
    createInitialState,
    oobGateFor,
    sameTarget,
    VERIFY_FAILED_TEXT,
} from "./model"
import type { PanelError, PanelState } from "./model"
import {
    canPreviewOob,
    canRequestOobRun,
    canRunOob,
    normalizeOobInstruction,
    oobFailure,
    resolveOobTimeout,
} from "./oob"
import type { OobFailure } from "./oob"
import { DISABLED_HOST_DIAGNOSTICS } from "./host-console"
import type { HostDiagnosticPort, HostDiagnosticReason } from "./host-console"

export interface Activation {
    target: GuiTarget
    server: RpcServerLike
    agentMissing: boolean
}

export interface ControllerDependencies {
    now: () => number
    onChange: () => void
    /** Best-effort host-console diagnostics; omitted in pure unit harnesses. */
    diagnostics?: HostDiagnosticPort
}

export interface PanelController {
    getState(): PanelState
    activate(activation: Activation | null): Promise<void>
    refresh(): Promise<void>
    setManualMode(enabled: boolean): Promise<void>
    setOobInputs(instruction: string, timeout: string): void
    previewOob(): Promise<void>
    requestOobRun(): void
    cancelOobConfirm(): void
    runOob(): Promise<void>
    setAllTimeOpen(open: boolean): void
    connectionChanged(connected: boolean): Promise<void>
}

export function runFailure(failure: CompressFailure): OobFailure {
    switch (failure.kind) {
        case "permission-denied":
            return oobFailure("permission-denied")
        case "already-running":
            return oobFailure("already-running")
        case "run-failed":
            return oobFailure("run-failed")
        case "unavailable":
            return oobFailure("not-started", `Compression did not start: ${failure.message}`)
        case "offline":
        case "invalid":
            // An unsent request cannot still be running, so an invalid input
            // stays not-started; only a sent request with no result is unknown.
            return failure.sent
                ? oobFailure("unknown-outcome")
                : oobFailure("not-started", `${failure.message} Compression did not start.`)
        default:
            return oobFailure("unknown-outcome")
    }
}

/**
 * Map a transport failure to the fixed diagnostic reason vocabulary. The
 * failure message can contain host text, so it is never copied.
 */
export function refreshFailureReason(kind: RpcFailureKind): HostDiagnosticReason {
    switch (kind) {
        case "offline":
        case "unavailable":
        case "fetch":
            return "unavailable"
        case "response":
        case "invalid":
            return "internal"
    }
}

export function createController(deps: ControllerDependencies): PanelController {
    const diagnostics = deps.diagnostics ?? DISABLED_HOST_DIAGNOSTICS
    let state = createInitialState()
    let current: { target: GuiTarget; server: RpcServerLike } | null = null
    let activeRun: Promise<void> | null = null
    /** Bumped whenever the preview inputs or the target change; previews are revision-scoped. */
    let inputRevision = 0
    /** Identifies the one live run this panel sent; independent of refresh generations. */
    let pendingRun: number | null = null
    let runSequence = 0

    const notify = (): void => {
        deps.onChange()
    }

    const cancelActiveRun = (): void => {
        activeRun = null
    }

    const failRefresh = (failure: RpcFailure, statusCandidate: DcpStatus | null): void => {
        const snapshot = state.snapshot
        const status = statusCandidate ?? state.status
        const error: PanelError = { kind: failure.kind, message: failure.message }
        state = {
            ...state,
            phase: failure.kind === "offline" ? "offline" : "error",
            status,
            snapshot,
            updatedAt: snapshot === null ? null : state.updatedAt,
            stale: snapshot !== null,
            error,
            manualFailure: null,
        }
        diagnostics.emit("warn", "dcp.gui.refresh", {
            outcome: "failed",
            reason: refreshFailureReason(failure.kind),
        })
        notify()
    }

    const finishDisabled = (status: DcpStatus): void => {
        state = {
            ...state,
            phase: "disabled",
            status,
            snapshot: null,
            updatedAt: deps.now(),
            stale: false,
            error: null,
            manualFailure: null,
        }
        diagnostics.emit("info", "dcp.gui.refresh", {
            outcome: "skipped",
            reason: "disabled",
        })
        notify()
    }

    const finishReady = (status: DcpStatus, snapshot: DcpSnapshot): void => {
        state = {
            ...state,
            phase: "ready",
            status,
            snapshot,
            updatedAt: deps.now(),
            stale: false,
            error: null,
            manualFailure: null,
        }
        diagnostics.emit("info", "dcp.gui.refresh", { outcome: "completed" })
        notify()
    }

    async function runRefreshLoop(): Promise<void> {
        while (true) {
            const target = state.target!
            const active = current!
            const generation = state.generation
            const losesSnapshot = state.snapshot === null
            state = {
                ...state,
                refreshing: true,
                pendingTrailing: false,
                phase: losesSnapshot ? "loading" : state.phase,
                error: losesSnapshot ? null : state.error,
            }
            notify()

            const statusResult = await fetchStatus(active.server, target)
            if (state.generation !== generation) {
                return
            }
            if (!statusResult.ok) {
                failRefresh(statusResult, null)
            } else if (!statusResult.data.enabled) {
                finishDisabled(statusResult.data)
            } else {
                const snapshotResult = await fetchSnapshot(active.server, target)
                if (state.generation !== generation) {
                    return
                }
                if (!snapshotResult.ok) {
                    failRefresh(snapshotResult, statusResult.data)
                } else {
                    finishReady(statusResult.data, snapshotResult.data)
                }
            }

            if (state.pendingTrailing) {
                continue
            }
            state = { ...state, refreshing: false }
            notify()
            activeRun = null
            return
        }
    }

    function refresh(): Promise<void> {
        if (state.target === null || state.agentMissing) {
            return Promise.resolve()
        }
        if (state.manualPending) {
            return Promise.resolve()
        }
        if (activeRun !== null) {
            if (!state.pendingTrailing) {
                state = { ...state, pendingTrailing: true }
                notify()
            }
            return activeRun
        }
        const run = runRefreshLoop()
        activeRun = run
        return run
    }

    function activate(activation: Activation | null): Promise<void> {
        if (activation === null || activation.agentMissing) {
            cancelActiveRun()
            pendingRun = null
            inputRevision += 1
            if (activation === null) {
                current = null
                state = { ...createInitialState(state.generation + 1), phase: "no-session" }
            } else {
                current = { target: activation.target, server: activation.server }
                state = {
                    ...createInitialState(state.generation + 1),
                    target: activation.target,
                    agentMissing: true,
                }
            }
            notify()
            return Promise.resolve()
        }
        current = { target: activation.target, server: activation.server }
        if (sameTarget(state.target, activation.target)) {
            if (state.agentMissing) {
                state = { ...state, agentMissing: false }
            }
            return refresh()
        }
        cancelActiveRun()
        pendingRun = null
        inputRevision += 1
        state = {
            ...createInitialState(state.generation + 1),
            target: activation.target,
        }
        return refresh()
    }

    async function runManual(
        generation: number,
        target: GuiTarget,
        enabled: boolean,
        server: RpcServerLike,
    ): Promise<void> {
        const writeResult = await sendManualMode(server, target, enabled)
        if (state.generation !== generation) {
            return
        }
        if (!writeResult.ok) {
            state = {
                ...state,
                manualPending: false,
                manualFailure: {
                    kind: "rpc",
                    message: `Couldn't update manual mode: ${writeResult.message}`,
                },
            }
            notify()
            return
        }
        const verifyResult = await fetchSnapshot(server, target)
        if (state.generation !== generation) {
            return
        }
        if (!verifyResult.ok || verifyResult.data.manualMode !== enabled) {
            state = {
                ...state,
                manualPending: false,
                manualFailure: {
                    kind: "unverified",
                    message: VERIFY_FAILED_TEXT,
                },
            }
            notify()
            return
        }
        state = {
            ...state,
            phase: "ready",
            snapshot: verifyResult.data,
            updatedAt: deps.now(),
            stale: false,
            error: null,
            manualPending: false,
            manualFailure: null,
        }
        notify()
    }

    function setManualMode(enabled: boolean): Promise<void> {
        if (!canMutateManual(state)) {
            return Promise.resolve()
        }
        const active = current!
        const target = state.target
        const generation = state.generation
        state = { ...state, manualPending: true, manualFailure: null }
        notify()
        return runManual(generation, target, enabled, active.server)
    }

    function previewFailure(failure: CompressFailure): OobFailure {
        if (
            failure.kind === "permission-denied" ||
            failure.kind === "already-running" ||
            failure.kind === "run-failed"
        ) {
            return oobFailure(failure.kind)
        }
        return oobFailure("preview-failed", failure.message)
    }

    async function runPreview(
        generation: number,
        revision: number,
        target: GuiTarget,
        server: RpcServerLike,
        instruction: string,
        timeoutMinutes: number,
    ): Promise<void> {
        const result = await requestCompressDryRun(server, target, instruction, timeoutMinutes)
        if (state.generation !== generation) {
            return
        }
        if (inputRevision !== revision) {
            state = { ...state, oob: { ...state.oob, previewPending: false } }
            notify()
            return
        }
        if (!result.ok) {
            state = {
                ...state,
                oob: {
                    ...state.oob,
                    previewPending: false,
                    previewFailure: previewFailure(result),
                },
            }
            notify()
            return
        }
        const plan = result.data.plan!
        state = {
            ...state,
            oob: {
                ...state.oob,
                previewPending: false,
                preview: {
                    instruction: plan.instruction,
                    timeoutMinutes: plan.timeoutMinutes,
                    permission: plan.permission,
                    before: plan.before,
                },
            },
        }
        notify()
    }

    function previewOob(): Promise<void> {
        if (!canPreviewOob(state.oob, oobGateFor(state))) {
            return Promise.resolve()
        }
        const timeout = resolveOobTimeout(state.oob.timeout)
        if (!timeout.ok) {
            state = {
                ...state,
                oob: {
                    ...state.oob,
                    inputError: timeout.message,
                    preview: null,
                    confirmPending: false,
                },
            }
            notify()
            return Promise.resolve()
        }
        const target = state.target!
        const active = current!
        const generation = state.generation
        const revision = inputRevision
        const instruction = normalizeOobInstruction(state.oob.instruction)
        state = {
            ...state,
            oob: {
                ...state.oob,
                inputError: null,
                preview: null,
                previewFailure: null,
                previewPending: true,
                confirmPending: false,
                failure: null,
            },
        }
        notify()
        return runPreview(generation, revision, target, active.server, instruction, timeout.minutes)
    }

    function setOobInputs(instruction: string, timeout: string): void {
        if (state.oob.instruction === instruction && state.oob.timeout === timeout) {
            return
        }
        inputRevision += 1
        state = {
            ...state,
            oob: {
                ...state.oob,
                instruction,
                timeout,
                inputError: null,
                preview: null,
                previewFailure: null,
                confirmPending: false,
            },
        }
        notify()
    }

    function requestOobRun(): void {
        if (!canRequestOobRun(state.oob, oobGateFor(state))) {
            return
        }
        state = { ...state, oob: { ...state.oob, confirmPending: true } }
        notify()
    }

    function cancelOobConfirm(): void {
        if (!state.oob.confirmPending) {
            return
        }
        state = { ...state, oob: { ...state.oob, confirmPending: false } }
        notify()
    }

    async function runOob(): Promise<void> {
        const preview = state.oob.preview
        if (preview === null || !canRunOob(state.oob, oobGateFor(state))) {
            return
        }
        const target = state.target!
        const active = current!
        const runId = ++runSequence
        pendingRun = runId
        state = {
            ...state,
            oob: {
                ...state.oob,
                previewPending: false,
                confirmPending: false,
                runPending: true,
                failure: null,
                result: null,
            },
        }
        notify()
        const result = await requestCompressRun(
            active.server,
            target,
            preview.instruction,
            preview.timeoutMinutes,
        )
        if (pendingRun !== runId) {
            return
        }
        pendingRun = null
        if (!result.ok) {
            state = {
                ...state,
                oob: {
                    ...state.oob,
                    runPending: false,
                    preview: null,
                    previewFailure: null,
                    failure: runFailure(result),
                },
            }
            notify()
            await refresh()
            return
        }
        const data = result.data
        state = {
            ...state,
            oob: {
                ...state.oob,
                runPending: false,
                preview: null,
                previewFailure: null,
                failure: null,
                result: {
                    stopped: data.stopped!,
                    before: data.before!,
                    after: data.after!,
                    chunks: data.chunks ?? null,
                    rounds: data.rounds ?? null,
                },
            },
        }
        notify()
        await refresh()
    }

    function setAllTimeOpen(open: boolean): void {
        state = { ...state, allTimeOpen: open }
        notify()
    }

    function connectionChanged(connected: boolean): Promise<void> {
        if (connected) {
            if (state.target === null || state.agentMissing) {
                return Promise.resolve()
            }
            return refresh()
        }
        if (state.target === null || state.agentMissing) {
            return Promise.resolve()
        }
        cancelActiveRun()
        const snapshot = state.snapshot
        state = {
            ...state,
            generation: state.generation + 1,
            phase: "offline",
            error: { kind: "offline", message: RPC_MESSAGES.offline },
            stale: snapshot !== null,
            updatedAt: snapshot === null ? null : state.updatedAt,
            refreshing: false,
            pendingTrailing: false,
            manualPending: false,
            manualFailure: null,
            oob: {
                ...state.oob,
                preview: null,
                previewPending: false,
                previewFailure: null,
                confirmPending: false,
            },
        }
        notify()
        return Promise.resolve()
    }

    return {
        getState: () => state,
        activate,
        refresh,
        setManualMode,
        setOobInputs,
        previewOob,
        requestOobRun,
        cancelOobConfirm,
        runOob,
        setAllTimeOpen,
        connectionChanged,
    }
}
