import { RPC_MESSAGES } from "./rpc"
import type {
    CompressPermission,
    DcpContext,
    DcpSnapshot,
    DcpStatus,
    GuiTarget,
    RpcFailureKind,
} from "./rpc"
import {
    canPreviewOob,
    canRequestOobRun,
    canRunOob,
    createOobState,
    OOB_STOP_TEXT,
    oobBlockedReason,
    oobFailureTone,
    oobStopTone,
} from "./oob"
import type { OobFailure, OobFailureKind, OobGate, OobState } from "./oob"

export type PanelPhase =
    | "idle"
    | "no-session"
    | "loading"
    | "offline"
    | "disabled"
    | "ready"
    | "error"

export interface PanelError {
    kind: RpcFailureKind
    message: string
}

export interface ManualFailure {
    kind: "rpc" | "unverified"
    message: string
}

export interface PanelState {
    phase: PanelPhase
    target: GuiTarget | null
    status: DcpStatus | null
    snapshot: DcpSnapshot | null
    updatedAt: number | null
    stale: boolean
    error: PanelError | null
    refreshing: boolean
    pendingTrailing: boolean
    manualPending: boolean
    manualFailure: ManualFailure | null
    oob: OobState
    allTimeOpen: boolean
    agentMissing: boolean
    generation: number
}

export type ReadyPanelState = PanelState & {
    target: GuiTarget
    snapshot: DcpSnapshot
}

export const MANUAL_HELP_TEXT =
    "Pauses automatic compression nudges for this session. Other automatic pruning may still run."
export const VERIFY_FAILED_TEXT = "Couldn't verify change · Refresh"
export const AGENT_REQUIRED_TEXT = "Select an agent to see DCP stats"
export const AGENT_WARNING_TEXT =
    "No agent selected for this session. Stats stay visible; manual mode and out-of-band compression are unavailable until an agent is selected."
export const SYSTEM_UNKNOWN_TEXT = "System unknown · estimate is partial"
export const COMPRESSION_UNAVAILABLE_TEXT = "Compression unavailable for this session"
export const EMPTY_DATA_TEXT = "No DCP data for this session yet."
export const LOADING_TEXT = "Loading DCP stats…"
export const NO_SESSION_TEXT = "Open a session to see DCP stats."
export const IDLE_TEXT = "Select a session to see DCP stats."
export const DISABLED_TEXT = "DCP controls are disabled."
export const DCP_UNAVAILABLE_TEXT = "DCP is unavailable."

export const IN_CONTEXT_TOOL_COUNT_LABEL = "In-context tool calls"
export const TOOL_COUNT_LABEL = "Tool calls seen"

export function createInitialState(generation = 0): PanelState {
    return {
        phase: "idle",
        target: null,
        status: null,
        snapshot: null,
        updatedAt: null,
        stale: false,
        error: null,
        refreshing: false,
        pendingTrailing: false,
        manualPending: false,
        manualFailure: null,
        oob: createOobState(),
        allTimeOpen: false,
        agentMissing: false,
        generation,
    }
}

export function sameTarget(left: GuiTarget | null, right: GuiTarget | null): boolean {
    if (left === null || right === null) {
        return false
    }
    return (
        left.server === right.server &&
        left.directory === right.directory &&
        left.sessionId === right.sessionId
    )
}

export function canMutateManual(state: PanelState): state is ReadyPanelState {
    return (
        state.phase === "ready" &&
        state.target !== null &&
        state.snapshot !== null &&
        !state.agentMissing &&
        !state.refreshing &&
        !state.stale &&
        !state.manualPending
    )
}

export function canRefreshPanel(state: PanelState): boolean {
    return state.target !== null && !state.refreshing && !state.manualPending
}

export function safeNonNegative(value: number): number {
    return Number.isFinite(value) && value > 0 ? value : 0
}

export function formatNumber(value: number): string {
    const rounded = Math.round(safeNonNegative(value))
    return String(rounded).replace(/\B(?=(\d{3})+(?!\d))/g, ",")
}

export function formatTokenEstimate(value: number): string {
    return `~${formatNumber(value)}`
}

export function formatDuration(ms: number): string {
    const safe = Math.round(safeNonNegative(ms))
    if (safe < 1000) {
        return `${safe} ms`
    }
    const seconds = safe / 1000
    if (seconds < 60) {
        return `${seconds.toFixed(1)} s`
    }
    const wholeSeconds = Math.floor(seconds)
    const minutes = Math.floor(wholeSeconds / 60)
    const secs = wholeSeconds % 60
    if (minutes < 60) {
        return `${minutes}m ${secs}s`
    }
    const hours = Math.floor(minutes / 60)
    const remainderMinutes = minutes % 60
    return `${hours}h ${remainderMinutes}m ${secs}s`
}

export function formatTimestamp(timestamp: number): string {
    if (!Number.isFinite(timestamp) || timestamp < 0) {
        return "unknown"
    }
    const date = new Date(timestamp)
    if (Number.isNaN(date.getTime())) {
        return "unknown"
    }
    return `${padTwo(date.getUTCHours())}:${padTwo(date.getUTCMinutes())}:${padTwo(
        date.getUTCSeconds(),
    )} UTC`
}

function padTwo(value: number): string {
    return String(value).padStart(2, "0")
}

export const DCP_STATUS_FALLBACK_LABEL = "DCP"

/** A commit the panel can show: a full or abbreviated hexadecimal git hash. */
const STATUS_COMMIT_PATTERN = /^[0-9a-f]{7,40}$/i

export interface StatusSecondaryInput {
    readonly version?: unknown
    readonly commit?: unknown
}

function statusText(value: unknown): string | null {
    if (typeof value !== "string") {
        return null
    }
    const trimmed = value.trim()
    return trimmed.length > 0 ? trimmed : null
}

/**
 * The panel's second line. `lib/plugin-identity.ts` reports the commit as
 * "unknown" when no git metadata is available, so only a hexadecimal hash is
 * treated as identity; anything else renders the version alone.
 */
export function statusSecondary(status: StatusSecondaryInput | null | undefined): string | null {
    if (status === null || status === undefined) {
        return null
    }
    const version = statusText(status.version)
    if (version === null) {
        return DCP_STATUS_FALLBACK_LABEL
    }
    const commit = statusText(status.commit)
    if (commit === null || !STATUS_COMMIT_PATTERN.test(commit)) {
        return `v${version}`
    }
    return `v${version} · ${commit.slice(0, 7)}`
}

export function staleLabel(updatedAt: number | null, stale: boolean): string | null {
    if (!stale) {
        return null
    }
    return `Last updated ${updatedAt === null ? "unknown" : formatTimestamp(updatedAt)} · stale`
}

export type BarTone = "neutral" | "accent" | "success" | "warning" | "danger"
export type BarKey = "system" | "user" | "assistant" | "tools" | "summaries"

export interface ContextBarViewModel {
    key: BarKey
    label: string
    tone: BarTone
    valueText: string
    detail: string
    percent: number | null
}

export interface ContextViewModel {
    headline: string
    systemNote: string | null
    bars: ContextBarViewModel[]
    toolCounts: {
        inContextLabel: string
        inContextValue: string
        seenLabel: string
        seenValue: string
    }
    reportedLabel: string | null
    historyLabel: string | null
}

const CONTEXT_BARS: ReadonlyArray<{
    key: BarKey
    label: string
    tone: BarTone
}> = [
    { key: "system", label: "System", tone: "neutral" },
    { key: "user", label: "User", tone: "accent" },
    { key: "assistant", label: "Assistant", tone: "success" },
    { key: "tools", label: "Tools", tone: "warning" },
    { key: "summaries", label: "Summaries", tone: "danger" },
]

export function buildContextModel(context: DcpContext): ContextViewModel {
    const total = safeNonNegative(context.liveTotal)
    const bars = CONTEXT_BARS.map((definition) => {
        const tokens = safeNonNegative(context[definition.key])
        const valueText = formatTokenEstimate(tokens)
        const percent =
            total === 0 ? null : Math.min(100, Math.max(0, Math.round((tokens / total) * 100)))
        const detail = percent === null ? valueText : `${valueText} · ${percent}%`
        return {
            key: definition.key,
            label: definition.label,
            tone: definition.tone,
            valueText,
            detail,
            percent,
        }
    })

    const prunedTokens = safeNonNegative(context.prunedTokens)
    const prunedTools = safeNonNegative(context.prunedToolCount)
    const prunedMessages = safeNonNegative(context.prunedMessageCount)
    const historyCount = prunedTokens + prunedTools + prunedMessages
    const reported = safeNonNegative(context.reportedTotal)

    return {
        headline: `${formatTokenEstimate(total)} tokens · current estimate`,
        systemNote: context.systemKnown ? null : SYSTEM_UNKNOWN_TEXT,
        bars,
        toolCounts: {
            inContextLabel: IN_CONTEXT_TOOL_COUNT_LABEL,
            inContextValue: formatNumber(context.toolsInContextCount),
            seenLabel: TOOL_COUNT_LABEL,
            seenValue: formatNumber(context.toolCount),
        },
        reportedLabel:
            reported > 0
                ? `Last API report: ${formatTokenEstimate(reported)} tokens${
                      context.reportedFresh ? "" : " · stale"
                  }`
                : null,
        historyLabel:
            historyCount > 0
                ? `In analyzed history: ${formatTokenEstimate(
                      prunedTokens,
                  )} tokens pruned · ${formatNumber(prunedTools)} tool calls · ${formatNumber(
                      prunedMessages,
                  )} messages`
                : null,
    }
}

export interface StatsViewModel {
    tokens: string
    summaryTokens: string
    tools: string
    messages: string
    duration: string
    allTime: {
        tokens: string
        tools: string
        messages: string
        sessions: string
    }
}

export function buildStatsModel(snapshot: DcpSnapshot): StatsViewModel {
    const { stats } = snapshot
    return {
        tokens: formatTokenEstimate(stats.sessionTokens),
        summaryTokens: formatTokenEstimate(stats.sessionSummaryTokens),
        tools: formatNumber(stats.sessionTools),
        messages: formatNumber(stats.sessionMessages),
        duration: formatDuration(stats.sessionDurationMs),
        allTime: {
            tokens: formatTokenEstimate(stats.allTime.totalTokens),
            tools: formatNumber(stats.allTime.totalTools),
            messages: formatNumber(stats.allTime.totalMessages),
            sessions: formatNumber(stats.allTime.sessionCount),
        },
    }
}

export function isEmptySnapshot(snapshot: DcpSnapshot): boolean {
    const { context, stats } = snapshot
    const values = [
        context.system,
        context.user,
        context.assistant,
        context.tools,
        context.summaries,
        context.toolCount,
        context.toolsInContextCount,
        context.prunedTokens,
        context.prunedToolCount,
        context.prunedMessageCount,
        context.total,
        context.reportedTotal,
        context.liveTotal,
        stats.sessionTokens,
        stats.sessionSummaryTokens,
        stats.sessionDurationMs,
        stats.sessionTools,
        stats.sessionMessages,
        stats.allTime.totalTokens,
        stats.allTime.totalTools,
        stats.allTime.totalMessages,
        stats.allTime.sessionCount,
    ]
    return values.every((value) => safeNonNegative(value) === 0)
}

export function compressionNote(snapshot: DcpSnapshot): string | null {
    if (snapshot.canCompress) {
        return null
    }
    const reason = (snapshot.blockedReason ?? "").trim()
    return reason.length > 0
        ? `${COMPRESSION_UNAVAILABLE_TEXT}: ${reason}`
        : COMPRESSION_UNAVAILABLE_TEXT
}

export interface ManualFailureViewModel {
    kind: "rpc" | "unverified"
    message: string
    tone: "warning" | "danger"
}

export interface ManualViewModel {
    checked: boolean
    stateText: "On" | "Off"
    disabled: boolean
    pending: boolean
    failure: ManualFailureViewModel | null
    help: string
}

export function buildManualModel(state: PanelState, snapshot: DcpSnapshot): ManualViewModel {
    const failure =
        state.manualFailure === null
            ? null
            : {
                  kind: state.manualFailure.kind,
                  message: state.manualFailure.message,
                  tone:
                      state.manualFailure.kind === "unverified"
                          ? ("warning" as const)
                          : ("danger" as const),
              }
    return {
        checked: snapshot.manualMode,
        stateText: snapshot.manualMode ? "On" : "Off",
        disabled: !canMutateManual(state),
        pending: state.manualPending,
        failure,
        help: MANUAL_HELP_TEXT,
    }
}

export interface OobFailureViewModel {
    kind: OobFailureKind
    message: string
    tone: "warning" | "danger"
}

export interface OobPreviewViewModel {
    instruction: string
    timeout: string
    permission: CompressPermission
    permissionText: string
    before: string
}

export interface OobResultViewModel {
    stopText: string
    tone: "success" | "warning" | "danger"
    before: string
    after: string
    delta: string
    rounds: string | null
    chunks: string | null
}

export interface OobViewModel {
    blockedText: string | null
    inputsDisabled: boolean
    inputError: string | null
    canPreview: boolean
    previewPending: boolean
    preview: OobPreviewViewModel | null
    previewFailure: OobFailureViewModel | null
    canRequestRun: boolean
    confirmPending: boolean
    canRun: boolean
    runPending: boolean
    failure: OobFailureViewModel | null
    result: OobResultViewModel | null
}

export function oobGateFor(state: PanelState): OobGate {
    return {
        ready: state.phase === "ready",
        hasTarget: state.target !== null,
        hasSnapshot: state.snapshot !== null,
        agentMissing: state.agentMissing,
        refreshing: state.refreshing,
        stale: state.stale,
        canCompress: state.snapshot?.canCompress === true,
        blockedReason: state.snapshot?.blockedReason ?? null,
    }
}

function oobPermissionText(permission: CompressPermission): string {
    if (permission === "allow") {
        return "Permission: allow — this panel can start a run after confirmation."
    }
    if (permission === "ask") {
        return 'Permission: ask — out-of-band runs need "allow"; this panel will not prompt or override it.'
    }
    return "Permission: deny — out-of-band runs cannot start for this session."
}

function oobFailureViewModel(failure: OobFailure | null): OobFailureViewModel | null {
    if (failure === null) {
        return null
    }
    return {
        kind: failure.kind,
        message: failure.message,
        tone: oobFailureTone(failure.kind),
    }
}

function oobDeltaText(before: number, after: number): string {
    const delta = before - after
    return delta >= 0 ? `−${formatNumber(delta)} tokens` : `+${formatNumber(-delta)} tokens`
}

function oobPreviewViewModel(state: OobState): OobPreviewViewModel | null {
    const preview = state.preview
    if (preview === null) {
        return null
    }
    return {
        instruction: preview.instruction,
        timeout: formatDuration(Math.round(preview.timeoutMinutes * 60_000)),
        permission: preview.permission,
        permissionText: oobPermissionText(preview.permission),
        before: formatTokenEstimate(preview.before),
    }
}

function oobResultViewModel(result: OobState["result"]): OobResultViewModel | null {
    if (result === null) {
        return null
    }
    return {
        stopText: OOB_STOP_TEXT[result.stopped],
        tone: oobStopTone(result.stopped),
        before: formatTokenEstimate(result.before),
        after: formatTokenEstimate(result.after),
        delta: oobDeltaText(result.before, result.after),
        rounds: result.rounds === null ? null : formatNumber(result.rounds),
        chunks: result.chunks === null ? null : formatNumber(result.chunks),
    }
}

export function buildOobViewModel(state: PanelState): OobViewModel {
    const gate = oobGateFor(state)
    const blockedText = oobBlockedReason(gate)
    return {
        blockedText,
        inputsDisabled: state.oob.previewPending || state.oob.runPending || blockedText !== null,
        inputError: state.oob.inputError,
        canPreview: canPreviewOob(state.oob, gate),
        previewPending: state.oob.previewPending,
        preview: oobPreviewViewModel(state.oob),
        previewFailure: oobFailureViewModel(state.oob.previewFailure),
        canRequestRun: canRequestOobRun(state.oob, gate),
        confirmPending: state.oob.confirmPending,
        canRun: canRunOob(state.oob, gate),
        runPending: state.oob.runPending,
        failure: oobFailureViewModel(state.oob.failure),
        result: oobResultViewModel(state.oob.result),
    }
}

export interface PanelBadge {
    text: string
    tone: "success" | "warning" | "danger"
}

export function phaseBadge(phase: PanelPhase): PanelBadge | null {
    switch (phase) {
        case "ready":
            return { text: "DCP available", tone: "success" }
        case "disabled":
            return { text: "Controls disabled", tone: "warning" }
        case "offline":
        case "error":
            return { text: "DCP unavailable", tone: "danger" }
        default:
            return null
    }
}

export interface PanelMessageViewModel {
    tone: "neutral" | "warning" | "danger"
    text: string
}

export interface PanelHeaderViewModel {
    badge: PanelBadge | null
    secondary: string | null
}

export type PanelBodyViewModel =
    | { kind: "loading"; text: string }
    | { kind: "message"; tone: "neutral" | "warning" | "danger"; text: string }
    | {
          kind: "data"
          context: ContextViewModel
          stats: StatsViewModel
          manual: ManualViewModel
          oob: OobViewModel
          compressionNote: string | null
          emptyMessage: string | null
      }

export interface PanelViewModel {
    header: PanelHeaderViewModel
    staleLabel: string | null
    notice: PanelMessageViewModel | null
    agentWarning: string | null
    body: PanelBodyViewModel
    allTimeOpen: boolean
    canRefresh: boolean
}

export function buildNotice(state: PanelState): PanelMessageViewModel | null {
    if (state.error === null || state.snapshot === null) {
        return null
    }
    if (state.phase !== "offline" && state.phase !== "error") {
        return null
    }
    return { tone: "danger", text: state.error.message }
}

function buildDataBody(state: PanelState, snapshot: DcpSnapshot): PanelBodyViewModel {
    return {
        kind: "data",
        context: buildContextModel(snapshot.context),
        stats: buildStatsModel(snapshot),
        manual: buildManualModel(state, snapshot),
        oob: buildOobViewModel(state),
        compressionNote: compressionNote(snapshot),
        emptyMessage: isEmptySnapshot(snapshot) ? EMPTY_DATA_TEXT : null,
    }
}

function buildBody(state: PanelState): PanelBodyViewModel {
    if (state.agentMissing && state.target !== null && state.phase === "idle") {
        return { kind: "message", tone: "neutral", text: AGENT_REQUIRED_TEXT }
    }
    switch (state.phase) {
        case "loading":
            return { kind: "loading", text: LOADING_TEXT }
        case "ready":
            if (state.snapshot !== null) {
                return buildDataBody(state, state.snapshot)
            }
            return { kind: "message", tone: "danger", text: DCP_UNAVAILABLE_TEXT }
        case "idle":
            return { kind: "message", tone: "neutral", text: IDLE_TEXT }
        case "no-session":
            return { kind: "message", tone: "neutral", text: NO_SESSION_TEXT }
        case "disabled":
            return { kind: "message", tone: "warning", text: DISABLED_TEXT }
        case "offline":
            if (state.snapshot !== null) {
                return buildDataBody(state, state.snapshot)
            }
            return {
                kind: "message",
                tone: "danger",
                text: state.error === null ? RPC_MESSAGES.offline : state.error.message,
            }
        case "error":
            if (state.snapshot !== null) {
                return buildDataBody(state, state.snapshot)
            }
            return {
                kind: "message",
                tone: "danger",
                text: state.error === null ? DCP_UNAVAILABLE_TEXT : state.error.message,
            }
    }
}

export function buildPanelViewModel(state: PanelState): PanelViewModel {
    const body = buildBody(state)
    const agentDraft = body.kind === "message" && body.text === AGENT_REQUIRED_TEXT
    return {
        header: {
            badge: phaseBadge(state.phase),
            secondary: statusSecondary(state.status),
        },
        staleLabel: staleLabel(state.updatedAt, state.stale),
        notice: buildNotice(state),
        agentWarning:
            state.agentMissing && state.target !== null && !agentDraft ? AGENT_WARNING_TEXT : null,
        body,
        allTimeOpen: state.allTimeOpen,
        canRefresh: canRefreshPanel(state),
    }
}
