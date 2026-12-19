import { fetchSnapshot, fetchStatus, RPC_MESSAGES, setManualMode as sendManualMode } from "./rpc"
import type { DcpSnapshot, DcpStatus, GuiTarget, RpcFailure, RpcServerLike } from "./rpc"
import { canMutateManual, createInitialState, sameTarget, VERIFY_FAILED_TEXT } from "./model"
import type { PanelError, PanelState } from "./model"

export interface Activation {
    target: GuiTarget
    server: RpcServerLike
    agentMissing: boolean
}

export interface ControllerDependencies {
    now: () => number
    onChange: () => void
}

export interface PanelController {
    getState(): PanelState
    activate(activation: Activation | null): Promise<void>
    refresh(): Promise<void>
    setManualMode(enabled: boolean): Promise<void>
    setAllTimeOpen(open: boolean): void
    connectionChanged(connected: boolean): Promise<void>
}

export function createController(deps: ControllerDependencies): PanelController {
    let state = createInitialState()
    let current: { target: GuiTarget; server: RpcServerLike } | null = null
    let activeRun: Promise<void> | null = null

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
        }
        notify()
        return Promise.resolve()
    }

    return {
        getState: () => state,
        activate,
        refresh,
        setManualMode,
        setAllTimeOpen,
        connectionChanged,
    }
}
