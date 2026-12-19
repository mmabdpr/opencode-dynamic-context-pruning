import { COMPRESS_MAX_TIMEOUT_SECONDS } from "./rpc"
import type { CompressPermission, CompressStopReason } from "./rpc"

/** The GUI sends an explicit timeout, so it never inherits the 30-minute server default. */
export const DEFAULT_OOB_TIMEOUT_SECONDS = COMPRESS_MAX_TIMEOUT_SECONDS
/** The host `RpcAsync` request bound is 300 seconds; leave room for the response. */
export const MAX_OOB_TIMEOUT_SECONDS = COMPRESS_MAX_TIMEOUT_SECONDS
/** Whole seconds only; one second is the smallest run this panel can request. */
export const MIN_OOB_TIMEOUT_SECONDS = 1
/** Shared copy so validation text and the timeout field label cannot drift. */
export const OOB_TIMEOUT_RANGE_MESSAGE = `Enter a whole number of seconds from ${MIN_OOB_TIMEOUT_SECONDS} to ${MAX_OOB_TIMEOUT_SECONDS}.`

export type OobFailureKind =
    | "permission-denied"
    | "already-running"
    | "run-failed"
    | "unknown-outcome"
    | "not-started"
    | "preview-failed"

export interface OobFailure {
    kind: OobFailureKind
    message: string
}

export interface OobPreview {
    instruction: string
    timeoutMinutes: number
    permission: CompressPermission
    before: number
}

export interface OobResult {
    stopped: CompressStopReason
    before: number
    after: number
    chunks: number | null
    rounds: number | null
}

export interface OobState {
    instruction: string
    timeout: string
    inputError: string | null
    preview: OobPreview | null
    previewPending: boolean
    previewFailure: OobFailure | null
    confirmPending: boolean
    runPending: boolean
    failure: OobFailure | null
    result: OobResult | null
}

export interface OobGate {
    ready: boolean
    hasTarget: boolean
    hasSnapshot: boolean
    agentMissing: boolean
    refreshing: boolean
    stale: boolean
    canCompress: boolean
    blockedReason: string | null
}

export type OobTimeoutResolution =
    | { ok: true; seconds: number; minutes: number }
    | { ok: false; message: string }

export function createOobState(): OobState {
    return {
        instruction: "",
        timeout: String(DEFAULT_OOB_TIMEOUT_SECONDS),
        inputError: null,
        preview: null,
        previewPending: false,
        previewFailure: null,
        confirmPending: false,
        runPending: false,
        failure: null,
        result: null,
    }
}

/** Blank means the capped GUI default; anything else must be whole seconds in 1..240. */
export function resolveOobTimeout(raw: string): OobTimeoutResolution {
    const trimmed = raw.trim()
    if (trimmed.length === 0) {
        return {
            ok: true,
            seconds: DEFAULT_OOB_TIMEOUT_SECONDS,
            minutes: DEFAULT_OOB_TIMEOUT_SECONDS / 60,
        }
    }
    if (!/^\d+$/.test(trimmed)) {
        return { ok: false, message: OOB_TIMEOUT_RANGE_MESSAGE }
    }
    const seconds = Number(trimmed)
    if (seconds < MIN_OOB_TIMEOUT_SECONDS || seconds > MAX_OOB_TIMEOUT_SECONDS) {
        return { ok: false, message: OOB_TIMEOUT_RANGE_MESSAGE }
    }
    return { ok: true, seconds, minutes: seconds / 60 }
}

/** The server treats blank or whitespace-only instructions as "use the default". */
export function normalizeOobInstruction(raw: string): string {
    return raw.trim()
}

/** Why the panel cannot preview or run right now; `null` when it can. */
export function oobBlockedReason(gate: OobGate): string | null {
    if (!gate.ready || !gate.hasTarget || !gate.hasSnapshot) {
        return "Open a session with DCP available to compress out of band."
    }
    if (gate.agentMissing) {
        return "Select an agent to compress out of band."
    }
    if (gate.refreshing) {
        return "Refreshing DCP stats…"
    }
    if (gate.stale) {
        return "Refresh DCP stats before compressing out of band."
    }
    if (!gate.canCompress || hasKnownBlock(gate.blockedReason)) {
        const reason = (gate.blockedReason ?? "").trim()
        return reason.length > 0
            ? `Out-of-band compression is unavailable for this session: ${reason}`
            : "Out-of-band compression is unavailable for this session."
    }
    return null
}

function hasKnownBlock(blockedReason: string | null): boolean {
    return blockedReason !== null && blockedReason.trim().length > 0
}

export function canPreviewOob(oob: OobState, gate: OobGate): boolean {
    return oobBlockedReason(gate) === null && !oob.previewPending && !oob.runPending
}

export function canRequestOobRun(oob: OobState, gate: OobGate): boolean {
    return (
        canPreviewOob(oob, gate) &&
        oob.preview !== null &&
        oob.preview.permission === "allow" &&
        !oob.confirmPending
    )
}

export function canRunOob(oob: OobState, gate: OobGate): boolean {
    return (
        canPreviewOob(oob, gate) &&
        oob.preview !== null &&
        oob.preview.permission === "allow" &&
        oob.confirmPending
    )
}

export const OOB_FAILURE_TEXT = {
    "permission-denied":
        'Permission denied: out-of-band compression requires "allow" for this session. It was not started and nothing was queued.',
    "already-running":
        "Another out-of-band compression is already running for this session. Nothing was queued and the panel will not retry.",
    "run-failed":
        "The out-of-band compression run failed. Check the refreshed snapshot before trying again; the panel will not retry.",
    "unknown-outcome":
        "Outcome unknown: the response was lost before it arrived. The run may still be active; check the session before trying again. The panel will not retry or resubmit.",
    "not-started": "Compression did not start.",
    "preview-failed": "The compression preview failed.",
} as const

export function oobFailure(kind: OobFailureKind, detail?: string): OobFailure {
    if (kind === "not-started" || kind === "preview-failed") {
        return { kind, message: detail ?? OOB_FAILURE_TEXT[kind] }
    }
    return { kind, message: OOB_FAILURE_TEXT[kind] }
}

export function oobFailureTone(kind: OobFailureKind): "warning" | "danger" {
    return kind === "already-running" || kind === "unknown-outcome" ? "warning" : "danger"
}

export const OOB_STOP_TEXT: Readonly<Record<CompressStopReason, string>> = {
    completed: "Completed",
    timeout: "Stopped at the time limit (partial result)",
    budget: "Stopped at the token budget (partial result)",
    "no-progress": "Stopped with no progress",
    failed: "Run failed",
}

export function oobStopTone(stopped: CompressStopReason): "success" | "warning" | "danger" {
    if (stopped === "completed") {
        return "success"
    }
    return stopped === "failed" ? "danger" : "warning"
}
