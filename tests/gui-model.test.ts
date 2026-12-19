import test from "node:test"
import assert from "node:assert/strict"
import {
    AGENT_REQUIRED_TEXT,
    AGENT_WARNING_TEXT,
    buildContextModel,
    buildManualModel,
    buildNotice,
    buildOobViewModel,
    buildPanelViewModel,
    buildStatsModel,
    COMPRESSION_UNAVAILABLE_TEXT,
    compressionNote,
    createInitialState,
    DCP_UNAVAILABLE_TEXT,
    DISABLED_TEXT,
    EMPTY_DATA_TEXT,
    formatDuration,
    formatNumber,
    formatTimestamp,
    formatTokenEstimate,
    IDLE_TEXT,
    IN_CONTEXT_TOOL_COUNT_LABEL,
    isEmptySnapshot,
    LOADING_TEXT,
    MANUAL_HELP_TEXT,
    NO_SESSION_TEXT,
    phaseBadge,
    safeNonNegative,
    sameTarget,
    staleLabel,
    statusSecondary,
    SYSTEM_UNKNOWN_TEXT,
    TOOL_COUNT_LABEL,
    VERIFY_FAILED_TEXT,
    canMutateManual,
    canRefreshPanel,
    oobGateFor,
} from "../gui/model.ts"
import type { PanelState } from "../gui/model.ts"
import type { DcpContext, DcpSnapshot, DcpStatus, GuiTarget } from "../gui/rpc.ts"
import type { OobPreview, OobState } from "../gui/oob.ts"
import { RPC_MESSAGES } from "../gui/rpc.ts"

const target: GuiTarget = {
    server: "srv-a",
    directory: "/work/project",
    sessionId: "ses_abc",
}

function contextFixture(overrides: Partial<DcpContext> = {}): DcpContext {
    return {
        system: 300,
        user: 200,
        assistant: 100,
        tools: 400,
        summaries: 500,
        toolCount: 6,
        toolsInContextCount: 4,
        prunedTokens: 700,
        prunedToolCount: 2,
        prunedMessageCount: 1,
        total: 999,
        reportedTotal: 1200,
        liveTotal: 1000,
        systemKnown: true,
        reportedFresh: true,
        ...overrides,
    }
}

function zeroContext(): DcpContext {
    return {
        system: 0,
        user: 0,
        assistant: 0,
        tools: 0,
        summaries: 0,
        toolCount: 0,
        toolsInContextCount: 0,
        prunedTokens: 0,
        prunedToolCount: 0,
        prunedMessageCount: 0,
        total: 0,
        reportedTotal: 0,
        liveTotal: 0,
        systemKnown: true,
        reportedFresh: true,
    }
}

function snapshotFixture(overrides: Partial<DcpSnapshot> = {}): DcpSnapshot {
    return {
        manualMode: false,
        canCompress: true,
        context: contextFixture(),
        stats: {
            sessionTokens: 700,
            sessionSummaryTokens: 500,
            sessionDurationMs: 2500,
            sessionTools: 2,
            sessionMessages: 1,
            allTime: {
                totalTokens: 9000,
                totalTools: 18,
                totalMessages: 7,
                sessionCount: 3,
            },
        },
        ...overrides,
    }
}

function stateFixture(overrides: Partial<PanelState> = {}): PanelState {
    return { ...createInitialState(4), ...overrides }
}

function readyState(overrides: Partial<PanelState> = {}): PanelState {
    return stateFixture({
        phase: "ready",
        target,
        status: { enabled: true, version: "4.0.0", commit: "4f87ac8" },
        snapshot: snapshotFixture(),
        updatedAt: 123456,
        ...overrides,
    })
}

test("createInitialState returns sensible defaults and accepts a generation", () => {
    const initial = createInitialState()
    assert.equal(initial.phase, "idle")
    assert.equal(initial.target, null)
    assert.equal(initial.status, null)
    assert.equal(initial.snapshot, null)
    assert.equal(initial.updatedAt, null)
    assert.equal(initial.stale, false)
    assert.equal(initial.error, null)
    assert.equal(initial.refreshing, false)
    assert.equal(initial.pendingTrailing, false)
    assert.equal(initial.manualPending, false)
    assert.equal(initial.manualFailure, null)
    assert.equal(initial.allTimeOpen, false)
    assert.equal(initial.agentMissing, false)
    assert.equal(initial.generation, 0)

    assert.equal(createInitialState(7).generation, 7)
})

test("sameTarget compares server, directory and session id", () => {
    assert.equal(sameTarget(null, target), false)
    assert.equal(sameTarget(target, null), false)
    assert.equal(sameTarget(null, null), false)
    assert.equal(sameTarget(target, { ...target, server: "other" }), false)
    assert.equal(sameTarget(target, { ...target, directory: "/other" }), false)
    assert.equal(sameTarget(target, { ...target, sessionId: "ses_other" }), false)
    assert.equal(sameTarget(target, { ...target }), true)
})

test("canMutateManual requires a ready snapshot without pending work or staleness", () => {
    assert.equal(canMutateManual(readyState()), true)
    assert.equal(canMutateManual(readyState({ phase: "idle" })), false)
    assert.equal(canMutateManual(readyState({ target: null })), false)
    assert.equal(canMutateManual(readyState({ snapshot: null })), false)
    assert.equal(canMutateManual(readyState({ agentMissing: true })), false)
    assert.equal(canMutateManual(readyState({ refreshing: true })), false)
    assert.equal(canMutateManual(readyState({ stale: true })), false)
    assert.equal(canMutateManual(readyState({ manualPending: true })), false)
})

test("canRefreshPanel requires a target and allows refresh through state changes", () => {
    assert.equal(canRefreshPanel(readyState()), true)
    assert.equal(canRefreshPanel(readyState({ target: null })), false)
    assert.equal(canRefreshPanel(readyState({ agentMissing: true })), true)
    assert.equal(canRefreshPanel(readyState({ refreshing: true })), false)
    assert.equal(canRefreshPanel(readyState({ manualPending: true })), false)
})

test("safeNonNegative clamps invalid and negative numbers to zero", () => {
    assert.equal(safeNonNegative(12), 12)
    assert.equal(safeNonNegative(0), 0)
    assert.equal(safeNonNegative(-5), 0)
    assert.equal(safeNonNegative(Number.NaN), 0)
    assert.equal(safeNonNegative(Number.POSITIVE_INFINITY), 0)
})

test("number and token formatting stay deterministic", () => {
    assert.equal(formatNumber(1234.6), "1,235")
    assert.equal(formatNumber(-50), "0")
    assert.equal(formatNumber(1000000), "1,000,000")
    assert.equal(formatTokenEstimate(999), "~999")
    assert.equal(formatTokenEstimate(Number.NaN), "~0")
})

test("formatDuration covers milliseconds, seconds, minutes and hours", () => {
    assert.equal(formatDuration(-10), "0 ms")
    assert.equal(formatDuration(0), "0 ms")
    assert.equal(formatDuration(999), "999 ms")
    assert.equal(formatDuration(1000), "1.0 s")
    assert.equal(formatDuration(1500), "1.5 s")
    assert.equal(formatDuration(60000), "1m 0s")
    assert.equal(formatDuration(125000), "2m 5s")
    assert.equal(formatDuration(3600000), "1h 0m 0s")
    assert.equal(formatDuration(7325000), "2h 2m 5s")
})

test("formatTimestamp returns UTC time or unknown for invalid values", () => {
    assert.equal(formatTimestamp(Number.NaN), "unknown")
    assert.equal(formatTimestamp(Number.POSITIVE_INFINITY), "unknown")
    assert.equal(formatTimestamp(-1), "unknown")
    assert.equal(formatTimestamp(1e20), "unknown")
    assert.equal(formatTimestamp(Date.UTC(2026, 11, 18, 13, 5, 9)), "13:05:09 UTC")
    assert.equal(formatTimestamp(Date.UTC(2026, 11, 18, 3, 4, 5)), "03:04:05 UTC")
})

function rawStatus(overrides: Record<string, unknown> = {}): DcpStatus {
    return {
        enabled: true,
        version: "4.0.0",
        commit: "4f87ac812345",
        ...overrides,
    } as unknown as DcpStatus
}

test("statusSecondary includes a short commit when present", () => {
    assert.equal(statusSecondary(null), null)
    assert.equal(statusSecondary(undefined), null)
    assert.equal(statusSecondary(rawStatus()), "v4.0.0 · 4f87ac8")
    assert.equal(statusSecondary({ version: "4.0.0", commit: "" }), "v4.0.0")
    assert.equal(
        statusSecondary(rawStatus({ commit: "4f87ac8123456789abcdef0123456789abcdef01" })),
        "v4.0.0 · 4f87ac8",
    )
    assert.equal(statusSecondary(rawStatus({ commit: " 4F87AC8 " })), "v4.0.0 · 4F87AC8")
})

test("statusSecondary treats an unknown or non-hash commit as absent", () => {
    for (const commit of [
        "unknown",
        "UNKNOWN",
        "n/a",
        "abc123",
        "4f87ac",
        "4f87ac8-not-a-hash",
        "zzzzzzz",
        "4f87ac8123456789abcdef0123456789abcdef012",
    ]) {
        assert.equal(statusSecondary(rawStatus({ commit })), "v4.0.0", `commit ${commit}`)
    }
    assert.equal(statusSecondary({ version: "4.0.0", commit: null }), "v4.0.0")
    assert.equal(statusSecondary({ version: "4.0.0", commit: "unknown" }), "v4.0.0")
})

test("statusSecondary omits missing, null, empty and non-string commits", () => {
    for (const commit of [undefined, null, "", "   ", 42, false, {}, ["4f87ac8"]]) {
        assert.equal(statusSecondary(rawStatus({ commit })), "v4.0.0")
    }
    assert.equal(
        statusSecondary({ enabled: true, version: "4.0.0" } as unknown as DcpStatus),
        "v4.0.0",
    )
    assert.equal(statusSecondary(rawStatus({ commit: " 4f87ac812345 " })), "v4.0.0 · 4f87ac8")
})

test("statusSecondary falls back to DCP when version is absent or invalid", () => {
    for (const version of [undefined, null, "", "   ", 42, false, {}]) {
        assert.equal(statusSecondary(rawStatus({ version })), "DCP")
    }
    assert.equal(
        statusSecondary({ enabled: true, commit: "4f87ac8" } as unknown as DcpStatus),
        "DCP",
    )
})

test("buildPanelViewModel renders without throwing for incomplete status payloads", () => {
    for (const commit of [undefined, null, "", "   ", 42, false, {}]) {
        const model = buildPanelViewModel(readyState({ status: rawStatus({ commit }) }))
        assert.equal(model.header.secondary, "v4.0.0")
        assert.equal(model.body.kind, "data")
    }
    for (const version of [undefined, null, "", "   ", 42, false, {}]) {
        const model = buildPanelViewModel(readyState({ status: rawStatus({ version }) }))
        assert.equal(model.header.secondary, "DCP")
        assert.equal(model.body.kind, "data")
    }
})

test("staleLabel reports last update time only for stale data", () => {
    assert.equal(staleLabel(123456, false), null)
    assert.equal(staleLabel(null, true), "Last updated unknown · stale")
    assert.equal(
        staleLabel(Date.UTC(2026, 11, 18, 13, 5, 9), true),
        "Last updated 13:05:09 UTC · stale",
    )
})

test("buildContextModel visualizes breakdown and guarded empty context", () => {
    const model = buildContextModel(contextFixture({ system: 2000 }))
    assert.equal(model.headline, "~1,000 tokens · current estimate")
    assert.equal(model.systemNote, null)
    assert.deepEqual(
        model.bars.map((bar) => ({
            key: bar.key,
            label: bar.label,
            tone: bar.tone,
            valueText: bar.valueText,
            percent: bar.percent,
        })),
        [
            {
                key: "system",
                label: "System",
                tone: "neutral",
                valueText: "~2,000",
                percent: 100,
            },
            { key: "user", label: "User", tone: "accent", valueText: "~200", percent: 20 },
            {
                key: "assistant",
                label: "Assistant",
                tone: "success",
                valueText: "~100",
                percent: 10,
            },
            { key: "tools", label: "Tools", tone: "warning", valueText: "~400", percent: 40 },
            {
                key: "summaries",
                label: "Summaries",
                tone: "danger",
                valueText: "~500",
                percent: 50,
            },
        ],
    )
    assert.equal(model.bars[0]?.detail, "~2,000 · 100%")
    assert.match(model.bars[0]?.valueText ?? "", /~2,000/)
    assert.deepEqual(model.toolCounts, {
        inContextLabel: IN_CONTEXT_TOOL_COUNT_LABEL,
        inContextValue: "4",
        seenLabel: TOOL_COUNT_LABEL,
        seenValue: "6",
    })
    assert.equal(model.reportedLabel, "Last API report: ~1,200 tokens")
    assert.equal(
        model.historyLabel,
        "In analyzed history: ~700 tokens pruned · 2 tool calls · 1 messages",
    )

    const partial = buildContextModel(
        contextFixture({
            systemKnown: false,
            reportedFresh: false,
            reportedTotal: 1500,
            toolCount: 1234,
        }),
    )
    assert.equal(partial.systemNote, SYSTEM_UNKNOWN_TEXT)
    assert.equal(partial.reportedLabel, "Last API report: ~1,500 tokens · stale")
    assert.equal(partial.toolCounts.seenValue, "1,234")

    const empty = buildContextModel(
        contextFixture({
            ...zeroContext(),
            systemKnown: false,
            reportedFresh: false,
            liveTotal: -5,
            reportedTotal: -1,
            prunedTokens: -1,
        }),
    )
    assert.equal(empty.headline, "~0 tokens · current estimate")
    for (const bar of empty.bars) {
        assert.equal(bar.percent, null)
        assert.equal(bar.valueText, "~0")
        assert.equal(bar.detail, "~0")
    }
    assert.equal(empty.reportedLabel, null)
    assert.equal(empty.historyLabel, null)
    assert.equal(empty.systemNote, SYSTEM_UNKNOWN_TEXT)
})

test("buildStatsModel formats session and all-time counts", () => {
    const stats = buildStatsModel(snapshotFixture())
    assert.deepEqual(stats, {
        tokens: "~700",
        summaryTokens: "~500",
        tools: "2",
        messages: "1",
        duration: "2.5 s",
        allTime: {
            tokens: "~9,000",
            tools: "18",
            messages: "7",
            sessions: "3",
        },
    })
})

test("isEmptySnapshot detects all-zero snapshots and ignores negative noise", () => {
    const zero = snapshotFixture({
        context: { ...zeroContext(), system: -1 },
        stats: {
            sessionTokens: 0,
            sessionSummaryTokens: 0,
            sessionDurationMs: 0,
            sessionTools: 0,
            sessionMessages: 0,
            allTime: { totalTokens: 0, totalTools: 0, totalMessages: 0, sessionCount: 0 },
        },
    })
    assert.equal(isEmptySnapshot(zero), true)
    assert.equal(isEmptySnapshot(snapshotFixture()), false)
})

test("compressionNote explains unavailable compression and optional reason", () => {
    assert.equal(compressionNote(snapshotFixture({ canCompress: true })), null)
    assert.equal(
        compressionNote(snapshotFixture({ canCompress: false })),
        COMPRESSION_UNAVAILABLE_TEXT,
    )
    assert.equal(
        compressionNote(snapshotFixture({ canCompress: false, blockedReason: "   " })),
        COMPRESSION_UNAVAILABLE_TEXT,
    )
    assert.equal(
        compressionNote(
            snapshotFixture({ canCompress: false, blockedReason: "  awaiting summary  " }),
        ),
        `${COMPRESSION_UNAVAILABLE_TEXT}: awaiting summary`,
    )
})

test("manual model shows confirmation state and failures without canCompress gate", () => {
    const off = buildManualModel(
        readyState({ snapshot: snapshotFixture({ manualMode: false, canCompress: false }) }),
        snapshotFixture({ manualMode: false, canCompress: false }),
    )
    assert.equal(off.checked, false)
    assert.equal(off.stateText, "Off")
    assert.equal(off.disabled, false)
    assert.equal(off.help, MANUAL_HELP_TEXT)
    assert.equal(off.failure, null)

    const onSnapshot = snapshotFixture({ manualMode: true })
    const pending = buildManualModel(
        readyState({
            snapshot: onSnapshot,
            manualPending: true,
            manualFailure: { kind: "unverified", message: VERIFY_FAILED_TEXT },
        }),
        onSnapshot,
    )
    assert.equal(pending.checked, true)
    assert.equal(pending.stateText, "On")
    assert.equal(pending.disabled, true)
    assert.equal(pending.pending, true)
    assert.deepEqual(pending.failure, {
        kind: "unverified",
        message: VERIFY_FAILED_TEXT,
        tone: "warning",
    })

    const rpcFailure = buildManualModel(
        readyState({
            snapshot: onSnapshot,
            manualFailure: { kind: "rpc", message: "Couldn't update manual mode: offline" },
        }),
        onSnapshot,
    )
    assert.equal(rpcFailure.failure?.tone, "danger")
    assert.equal(rpcFailure.failure?.kind, "rpc")
})

test("phaseBadge maps phase semantics", () => {
    assert.deepEqual(phaseBadge("ready"), { text: "DCP available", tone: "success" })
    assert.deepEqual(phaseBadge("disabled"), { text: "Controls disabled", tone: "warning" })
    assert.deepEqual(phaseBadge("offline"), { text: "DCP unavailable", tone: "danger" })
    assert.deepEqual(phaseBadge("error"), { text: "DCP unavailable", tone: "danger" })
    assert.equal(phaseBadge("idle"), null)
    assert.equal(phaseBadge("no-session"), null)
    assert.equal(phaseBadge("loading"), null)
})

test("buildNotice only reports errors when stale data is retained", () => {
    const failure = { kind: "fetch" as const, message: "Couldn't reach DCP" }
    const snapshot = snapshotFixture()
    assert.equal(buildNotice(readyState()), null)
    assert.equal(buildNotice(readyState({ error: failure, snapshot: null })), null)
    assert.equal(buildNotice(readyState({ error: failure, phase: "ready" })), null)
    assert.deepEqual(buildNotice(readyState({ error: failure, phase: "offline" })), {
        tone: "danger",
        text: "Couldn't reach DCP",
    })
    assert.deepEqual(buildNotice(readyState({ error: failure, phase: "error", snapshot })), {
        tone: "danger",
        text: "Couldn't reach DCP",
    })
})

test("buildPanelViewModel covers body states and guards", () => {
    const status: DcpStatus = { enabled: true, version: "4.0.0", commit: "4f87ac8" }
    const ready = buildPanelViewModel(readyState({ allTimeOpen: true }))
    assert.deepEqual(ready.header, {
        badge: { text: "DCP available", tone: "success" },
        secondary: "v4.0.0 · 4f87ac8",
    })
    assert.equal(ready.staleLabel, null)
    assert.equal(ready.notice, null)
    assert.equal(ready.allTimeOpen, true)
    assert.equal(ready.canRefresh, true)
    assert.equal(ready.body.kind, "data")
    if (ready.body.kind === "data") {
        assert.equal(ready.body.compressionNote, null)
        assert.equal(ready.body.emptyMessage, null)
    }

    const disabled = buildPanelViewModel(
        stateFixture({ phase: "disabled", target, status, updatedAt: 1 }),
    )
    assert.equal(disabled.header.badge?.text, "Controls disabled")
    assert.deepEqual(disabled.body, {
        kind: "message",
        tone: "warning",
        text: DISABLED_TEXT,
    })

    const emptyData = buildPanelViewModel(
        readyState({
            snapshot: snapshotFixture({
                manualMode: true,
                canCompress: false,
                blockedReason: "waiting",
                context: zeroContext(),
                stats: {
                    sessionTokens: 0,
                    sessionSummaryTokens: 0,
                    sessionDurationMs: 0,
                    sessionTools: 0,
                    sessionMessages: 0,
                    allTime: {
                        totalTokens: 0,
                        totalTools: 0,
                        totalMessages: 0,
                        sessionCount: 0,
                    },
                },
            }),
        }),
    )
    assert.equal(emptyData.body.kind, "data")
    if (emptyData.body.kind === "data") {
        assert.equal(emptyData.body.emptyMessage, EMPTY_DATA_TEXT)
        assert.equal(emptyData.body.compressionNote, `${COMPRESSION_UNAVAILABLE_TEXT}: waiting`)
        assert.equal(emptyData.body.manual.stateText, "On")
    }

    const loading = buildPanelViewModel(stateFixture({ phase: "loading", target }))
    assert.deepEqual(loading.body, { kind: "loading", text: LOADING_TEXT })
    assert.equal(loading.header.badge, null)

    assert.deepEqual(buildPanelViewModel(stateFixture({ phase: "idle" })).body, {
        kind: "message",
        tone: "neutral",
        text: IDLE_TEXT,
    })
    assert.deepEqual(buildPanelViewModel(stateFixture({ phase: "no-session" })).body, {
        kind: "message",
        tone: "neutral",
        text: NO_SESSION_TEXT,
    })
    assert.deepEqual(
        buildPanelViewModel(
            stateFixture({
                phase: "idle",
                target,
                agentMissing: true,
            }),
        ).body,
        { kind: "message", tone: "neutral", text: AGENT_REQUIRED_TEXT },
    )
    const agentlessReady = buildPanelViewModel(readyState({ agentMissing: true }))
    assert.equal(agentlessReady.body.kind, "data")
    assert.equal(agentlessReady.agentWarning, AGENT_WARNING_TEXT)
    assert.equal(agentlessReady.canRefresh, true)
    assert.equal(agentlessReady.header.badge?.text, "DCP available")
    if (agentlessReady.body.kind === "data") {
        assert.equal(agentlessReady.body.manual.disabled, true)
        assert.equal(agentlessReady.body.oob.inputsDisabled, true)
        assert.equal(agentlessReady.body.oob.canPreview, false)
        assert.equal(
            agentlessReady.body.oob.blockedText,
            "Select an agent to compress out of band.",
        )
    }
    assert.equal(buildPanelViewModel(readyState()).agentWarning, null)
    assert.deepEqual(
        buildPanelViewModel(stateFixture({ phase: "idle", target: null, agentMissing: true })).body,
        { kind: "message", tone: "neutral", text: IDLE_TEXT },
    )
    assert.deepEqual(
        buildPanelViewModel(stateFixture({ phase: "ready", target, snapshot: null })).body,
        { kind: "message", tone: "danger", text: DCP_UNAVAILABLE_TEXT },
    )

    const offlineWithError = buildPanelViewModel(
        readyState({
            phase: "offline",
            stale: true,
            updatedAt: null,
            error: { kind: "offline", message: RPC_MESSAGES.offline },
        }),
    )
    assert.equal(offlineWithError.header.badge?.text, "DCP unavailable")
    assert.equal(offlineWithError.staleLabel, "Last updated unknown · stale")
    assert.deepEqual(offlineWithError.notice, {
        tone: "danger",
        text: RPC_MESSAGES.offline,
    })
    assert.equal(offlineWithError.body.kind, "data")
    if (offlineWithError.body.kind === "data") {
        assert.equal(offlineWithError.body.manual.disabled, true)
        assert.ok(offlineWithError.body.context.headline.includes("~1,000 tokens"))
    }

    const errorWithData = buildPanelViewModel(
        readyState({
            phase: "error",
            error: { kind: "response", message: "DCP request failed (HTTP 500)." },
        }),
    )
    assert.equal(errorWithData.body.kind, "data")
    if (errorWithData.body.kind === "data") {
        assert.equal(errorWithData.body.manual.disabled, true)
    }
    assert.deepEqual(errorWithData.notice, {
        tone: "danger",
        text: "DCP request failed (HTTP 500).",
    })

    assert.deepEqual(buildPanelViewModel(stateFixture({ phase: "offline", target })).body, {
        kind: "message",
        tone: "danger",
        text: RPC_MESSAGES.offline,
    })
    assert.deepEqual(
        buildPanelViewModel(
            stateFixture({
                phase: "offline",
                target,
                error: { kind: "fetch", message: RPC_MESSAGES.fetch },
            }),
        ).body,
        { kind: "message", tone: "danger", text: RPC_MESSAGES.fetch },
    )
    assert.deepEqual(buildPanelViewModel(stateFixture({ phase: "error", target })).body, {
        kind: "message",
        tone: "danger",
        text: DCP_UNAVAILABLE_TEXT,
    })
    assert.deepEqual(
        buildPanelViewModel(
            stateFixture({
                phase: "error",
                target,
                error: { kind: "response", message: "DCP request failed (HTTP 500)." },
            }),
        ).body,
        { kind: "message", tone: "danger", text: "DCP request failed (HTTP 500)." },
    )
})

function oobFixture(overrides: Partial<OobState> = {}): OobState {
    return { ...createInitialState().oob, ...overrides }
}

function previewFixture(overrides: Partial<OobPreview> = {}): OobPreview {
    return {
        instruction: "Keep the API notes",
        timeoutMinutes: 4,
        permission: "allow",
        before: 12000,
        ...overrides,
    }
}

test("oobGateFor reflects readiness, snapshot eligibility and known blocks", () => {
    assert.deepEqual(oobGateFor(readyState()), {
        ready: true,
        hasTarget: true,
        hasSnapshot: true,
        agentMissing: false,
        refreshing: false,
        stale: false,
        canCompress: true,
        blockedReason: null,
    })
    assert.deepEqual(oobGateFor(stateFixture()), {
        ready: false,
        hasTarget: false,
        hasSnapshot: false,
        agentMissing: false,
        refreshing: false,
        stale: false,
        canCompress: false,
        blockedReason: null,
    })
    const blocked = oobGateFor(
        readyState({
            snapshot: snapshotFixture({ canCompress: false, blockedReason: "waiting" }),
            stale: true,
        }),
    )
    assert.equal(blocked.canCompress, false)
    assert.equal(blocked.blockedReason, "waiting")
    assert.equal(blocked.stale, true)
})

test("buildOobViewModel defaults to an available, non-running card", () => {
    const view = buildOobViewModel(readyState())
    assert.deepEqual(view, {
        blockedText: null,
        inputsDisabled: false,
        inputError: null,
        canPreview: true,
        previewPending: false,
        preview: null,
        previewFailure: null,
        canRequestRun: false,
        confirmPending: false,
        canRun: false,
        runPending: false,
        failure: null,
        result: null,
    })
})

test("buildOobViewModel describes preview permission, timeout and projected context", () => {
    const allow = buildOobViewModel(readyState({ oob: oobFixture({ preview: previewFixture() }) }))
    assert.deepEqual(allow.preview, {
        instruction: "Keep the API notes",
        timeout: "4m 0s",
        permission: "allow",
        permissionText: "Permission: allow — this panel can start a run after confirmation.",
        before: "~12,000",
    })
    assert.equal(allow.canRequestRun, true)
    assert.equal(allow.canRun, false)

    const ask = buildOobViewModel(
        readyState({ oob: oobFixture({ preview: previewFixture({ permission: "ask" }) }) }),
    )
    assert.equal(ask.canRequestRun, false)
    assert.equal(
        ask.preview?.permissionText,
        'Permission: ask — out-of-band runs need "allow"; this panel will not prompt or override it.',
    )

    const deny = buildOobViewModel(
        readyState({ oob: oobFixture({ preview: previewFixture({ permission: "deny" }) }) }),
    )
    assert.equal(deny.canRequestRun, false)
    assert.equal(
        deny.preview?.permissionText,
        "Permission: deny — out-of-band runs cannot start for this session.",
    )
})

test("buildOobViewModel exposes explicit confirm, pending and blocked states", () => {
    const confirm = buildOobViewModel(
        readyState({ oob: oobFixture({ preview: previewFixture(), confirmPending: true }) }),
    )
    assert.equal(confirm.confirmPending, true)
    assert.equal(confirm.canRequestRun, false)
    assert.equal(confirm.canRun, true)

    const previewing = buildOobViewModel(readyState({ oob: oobFixture({ previewPending: true }) }))
    assert.equal(previewing.inputsDisabled, true)
    assert.equal(previewing.canPreview, false)

    const running = buildOobViewModel(
        readyState({ oob: oobFixture({ preview: previewFixture(), runPending: true }) }),
    )
    assert.equal(running.inputsDisabled, true)
    assert.equal(running.canPreview, false)
    assert.equal(running.canRun, false)

    const invalid = buildOobViewModel(
        readyState({ oob: oobFixture({ inputError: "Enter 1 to 240." }) }),
    )
    assert.equal(invalid.inputError, "Enter 1 to 240.")

    const blocked = buildOobViewModel(
        readyState({
            snapshot: snapshotFixture({ canCompress: false, blockedReason: "waiting for input" }),
        }),
    )
    assert.equal(
        blocked.blockedText,
        "Out-of-band compression is unavailable for this session: waiting for input",
    )
    assert.equal(blocked.inputsDisabled, true)
})

test("buildOobViewModel maps failure kinds to warning and danger tones", () => {
    const denied = buildOobViewModel(
        readyState({
            oob: oobFixture({
                failure: {
                    kind: "permission-denied",
                    message: "Permission denied.",
                },
            }),
        }),
    )
    assert.deepEqual(denied.failure, {
        kind: "permission-denied",
        message: "Permission denied.",
        tone: "danger",
    })

    const running = buildOobViewModel(
        readyState({
            oob: oobFixture({
                failure: {
                    kind: "already-running",
                    message: "Another run holds the lock.",
                },
            }),
        }),
    )
    assert.equal(running.failure?.tone, "warning")

    const unknown = buildOobViewModel(
        readyState({
            oob: oobFixture({
                previewFailure: { kind: "unknown-outcome", message: "Outcome unknown." },
            }),
        }),
    )
    assert.equal(unknown.previewFailure?.tone, "warning")
})

test("buildOobViewModel reports before, after, delta and only returned rounds and chunks", () => {
    const completed = buildOobViewModel(
        readyState({
            oob: oobFixture({
                result: {
                    stopped: "completed",
                    before: 12000,
                    after: 8000,
                    chunks: 2,
                    rounds: 1,
                },
            }),
        }),
    )
    assert.deepEqual(completed.result, {
        stopText: "Completed",
        tone: "success",
        before: "~12,000",
        after: "~8,000",
        delta: "−4,000 tokens",
        rounds: "1",
        chunks: "2",
    })

    const increased = buildOobViewModel(
        readyState({
            oob: oobFixture({
                result: {
                    stopped: "timeout",
                    before: 8000,
                    after: 8500,
                    chunks: null,
                    rounds: null,
                },
            }),
        }),
    )
    assert.equal(increased.result?.delta, "+500 tokens")
    assert.equal(increased.result?.rounds, null)
    assert.equal(increased.result?.chunks, null)
    assert.equal(increased.result?.tone, "warning")
    assert.equal(increased.result?.stopText, "Stopped at the time limit (partial result)")

    const failed = buildOobViewModel(
        readyState({
            oob: oobFixture({
                result: {
                    stopped: "failed",
                    before: 10,
                    after: 10,
                    chunks: 0,
                    rounds: 0,
                },
            }),
        }),
    )
    assert.equal(failed.result?.tone, "danger")
    assert.equal(failed.result?.delta, "−0 tokens")
})
