import test from "node:test"
import assert from "node:assert/strict"
import {
    buildPanelViewModel,
    EMPTY_DATA_TEXT,
    MANUAL_HELP_TEXT,
    VERIFY_FAILED_TEXT,
} from "../gui/model.ts"
import type { PanelState } from "../gui/model.ts"
import type { DcpContext, DcpSnapshot, DcpStatus, GuiTarget } from "../gui/rpc.ts"
import { RPC_MESSAGES } from "../gui/rpc.ts"
import { renderPanel } from "../gui/render.ts"
import type { GuiUi, PanelActions } from "../gui/render.ts"

interface TestNode {
    kind: string
    props: Record<string, unknown>
    content?: unknown
    children: TestNode[]
}

function createFakeUi(): { ui: GuiUi; nodes: TestNode[] } {
    const nodes: TestNode[] = []
    const make = (
        kind: string,
        props: Record<string, unknown> = {},
        content?: unknown,
        children: TestNode[] = [],
    ): TestNode => {
        const node: TestNode = { kind, props, content, children }
        nodes.push(node)
        return node
    }
    const ui: GuiUi = {
        col: (props, children = []) => make("col", props, undefined, children as TestNode[]),
        row: (props, children = []) => make("row", props, undefined, children as TestNode[]),
        box: (props, children = []) => make("box", props, undefined, children as TestNode[]),
        text: (content, props = {}) => make("text", props, content),
        badge: (props) => make("badge", props, props.text),
        button: (props) => make("button", props, props.text),
        switch: (props) => make("switch", props),
        progressBar: (props) => make("progressBar", props),
        collapsible: (props, children = []) =>
            make("collapsible", props, undefined, children as TestNode[]),
    }
    return { ui, nodes }
}

function children(root: TestNode): TestNode[] {
    const list: TestNode[] = []
    const walk = (node: TestNode): void => {
        for (const child of node.children) {
            list.push(child)
            walk(child)
        }
    }
    walk(root)
    return list
}

function texts(root: TestNode): string[] {
    return children(root)
        .filter((node) => node.kind === "text")
        .map((node) => String(node.content ?? ""))
}

function byKey(root: TestNode, key: string): TestNode {
    const found = children(root).find((node) => node.props.key === key)
    assert.ok(found, `missing node key ${key}`)
    return found!
}

function byKind(root: TestNode, kind: string): TestNode[] {
    return children(root).filter((node) => node.kind === kind)
}

const target: GuiTarget = {
    server: "srv-a",
    directory: "/work/project",
    sessionId: "ses_abc",
}

const status: DcpStatus = { enabled: true, version: "4.0.0", commit: "4f87ac8" }

function fullContext(): DcpContext {
    return {
        system: 500,
        user: 200,
        assistant: 100,
        tools: 400,
        summaries: 300,
        toolCount: 6,
        toolsInContextCount: 4,
        prunedTokens: 700,
        prunedToolCount: 2,
        prunedMessageCount: 1,
        total: 999,
        reportedTotal: 1200,
        liveTotal: 1500,
        systemKnown: true,
        reportedFresh: true,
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
        context: fullContext(),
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

function readyState(overrides: Partial<PanelState> = {}): PanelState {
    return {
        phase: "ready",
        target,
        status,
        snapshot: snapshotFixture(),
        updatedAt: Date.UTC(2026, 11, 18, 13, 5, 9),
        stale: false,
        error: null,
        refreshing: false,
        pendingTrailing: false,
        manualPending: false,
        manualFailure: null,
        allTimeOpen: false,
        agentMissing: false,
        generation: 1,
        ...overrides,
    }
}

function stateFixture(overrides: Partial<PanelState> = {}): PanelState {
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
        allTimeOpen: false,
        agentMissing: false,
        generation: 0,
        ...overrides,
    }
}

function createActions(): {
    actions: PanelActions
    calls: { refresh: number; manual: boolean[]; allTime: boolean[] }
} {
    const calls = { refresh: 0, manual: [] as boolean[], allTime: [] as boolean[] }
    const actions: PanelActions = {
        refresh: () => {
            calls.refresh++
        },
        setManualMode: (enabled) => {
            calls.manual.push(enabled)
        },
        setAllTimeOpen: (open) => {
            calls.allTime.push(open)
        },
    }
    return { actions, calls }
}

test("wide ready panel renders stats, context breakdown, manual controls and collapsed all-time stats", () => {
    const { ui } = createFakeUi()
    const { actions, calls } = createActions()
    const view = buildPanelViewModel(readyState())
    const root = renderPanel(ui, view, actions, 320) as TestNode

    assert.equal(root.kind, "col")
    assert.equal(root.props.key, "dcp-panel")
    assert.equal(root.props.w, "full")
    assert.equal(root.props.h, "full")
    assert.equal(root.props.scrollY, true)
    assert.equal("scrollX" in root.props, false)
    assert.equal(root.props.fill, "bg-base")
    assert.equal(root.props.pad, 16)
    assert.equal(root.props.gap, 12)

    const text = texts(root)
    assert.ok(text.includes("DCP"))
    assert.ok(text.includes("v4.0.0 · 4f87ac8"))
    assert.ok(text.includes("~1,500 tokens · current estimate"))
    assert.ok(text.includes("System"))
    assert.ok(text.includes("User"))
    assert.ok(text.includes("Assistant"))
    assert.ok(text.includes("Tools"))
    assert.ok(text.includes("Summaries"))
    assert.ok(text.includes("~500 · 33%"))
    assert.ok(text.includes("In-context tool calls"))
    assert.ok(text.includes("Tool calls seen"))
    assert.ok(text.includes("Last API report: ~1,200 tokens"))
    assert.ok(text.includes("In analyzed history: ~700 tokens pruned · 2 tool calls · 1 messages"))
    assert.ok(text.includes("This session"))
    assert.ok(text.includes("Estimated tokens pruned"))
    assert.ok(text.includes("Active summary tokens"))
    assert.ok(text.includes("Tools pruned"))
    assert.ok(text.includes("Messages pruned"))
    assert.ok(text.includes("Compression time"))
    assert.ok(text.includes("2.5 s"))
    assert.ok(text.includes("Manual mode"))
    assert.ok(text.includes("Off"))
    assert.ok(text.includes(MANUAL_HELP_TEXT))
    assert.ok(text.includes("Sessions with recorded pruning"))
    assert.equal(
        text.some((line) => /OOB|capacity|savings|trend/i.test(line)),
        false,
    )
    assert.equal(
        text.some((line) => line.includes("/dcp")),
        false,
    )

    const badge = byKind(root, "badge")[0]
    assert.deepEqual(badge?.props, { text: "DCP available", variant: "success" })

    const bars = byKind(root, "progressBar")
    assert.equal(bars.length, 5)
    assert.deepEqual(
        bars.map((bar) => ({
            value: bar.props.value,
            max: bar.props.max,
            tone: bar.props.tone,
            height: bar.props.height,
        })),
        [
            { value: 33, max: 100, tone: "neutral", height: 6 },
            { value: 13, max: 100, tone: "accent", height: 6 },
            { value: 7, max: 100, tone: "success", height: 6 },
            { value: 27, max: 100, tone: "warning", height: 6 },
            { value: 20, max: 100, tone: "danger", height: 6 },
        ],
    )
    assert.equal(bars[0]?.props.label, "System: ~500 · 33%")
    assert.ok(byKey(root, "bar-system"))
    assert.ok(byKey(root, "context-card"))
    assert.ok(byKey(root, "session-stats-card"))
    assert.ok(byKey(root, "manual-card"))

    const collapsible = byKind(root, "collapsible")[0]
    assert.ok(collapsible)
    assert.equal(collapsible?.props.title, "All-time DCP stats")
    assert.equal(collapsible?.props.open, false)
    assert.equal(collapsible?.props.key, "all-time")
    assert.ok(texts(collapsible!).includes("~9,000"))
    assert.ok(texts(collapsible!).includes("18"))
    assert.ok(texts(collapsible!).includes("7"))
    assert.ok(texts(collapsible!).includes("3"))

    const refresh = byKind(root, "button")[0]
    assert.equal(refresh?.props.text, "Refresh")
    assert.equal(refresh?.props.disabled, false)
    ;(refresh?.props.onPress as () => void)()
    assert.equal(calls.refresh, 1)

    const toggle = byKind(root, "switch")[0]
    assert.equal(toggle?.props.checked, false)
    assert.equal(toggle?.props.disabled, false)
    assert.equal(toggle?.props.label, "Manual mode")
    ;(toggle?.props.onChange as (event: { checked?: boolean }) => void)({ checked: true })
    ;(toggle?.props.onChange as (event: { checked?: boolean }) => void)({ checked: false })
    ;(toggle?.props.onChange as (event: { checked?: boolean }) => void)({})
    assert.deepEqual(calls.manual, [true, false, false])
    ;(collapsible?.props.onToggle as (event: { open?: boolean }) => void)({ open: true })
    ;(collapsible?.props.onToggle as (event: { open?: boolean }) => void)({ open: false })
    assert.deepEqual(calls.allTime, [true, false])
})

test("narrow panel hides secondary details, keeps bars without percentages and adapts spacing", () => {
    const { ui } = createFakeUi()
    const { actions } = createActions()
    const partialContext: DcpContext = {
        ...zeroContext(),
        systemKnown: false,
        reportedFresh: false,
        toolCount: 12,
        toolsInContextCount: 3,
    }
    const state = readyState({
        snapshot: snapshotFixture({
            manualMode: true,
            canCompress: false,
            blockedReason: "  awaiting summary  ",
            context: partialContext,
        }),
        manualPending: false,
        manualFailure: { kind: "unverified", message: VERIFY_FAILED_TEXT },
        allTimeOpen: true,
        updatedAt: 10,
        stale: true,
    })
    const view = buildPanelViewModel(state)
    const root = renderPanel(ui, view, actions, 279) as TestNode
    const text = texts(root)

    assert.equal(root.props.pad, 10)
    assert.equal(root.props.gap, 8)
    assert.equal(text.includes("v4.0.0 · 4f87ac8"), false)
    assert.equal(text.includes("In-context tool calls"), false)
    assert.equal(text.includes("Tool calls seen"), false)
    assert.ok(text.includes("System unknown · estimate is partial"))
    assert.ok(text.includes("~0 tokens · current estimate"))
    assert.equal(
        text.some((line) => line.includes("%")),
        false,
    )
    assert.ok(text.includes("~0"))
    assert.ok(text.includes("On"))
    assert.ok(text.includes(MANUAL_HELP_TEXT))
    assert.ok(text.includes("Compression unavailable for this session: awaiting summary"))
    assert.ok(text.includes(VERIFY_FAILED_TEXT))
    assert.ok(text.includes("Last updated 00:00:00 UTC · stale"))

    const bars = byKind(root, "progressBar")
    assert.equal(bars.length, 5)
    assert.ok(bars.every((bar) => bar.props.value === 0))
    assert.ok(bars.every((bar) => !String(bar.props.label).includes("%")))

    const collapsible = byKind(root, "collapsible")[0]
    assert.equal(collapsible?.props.open, true)
    assert.equal(byKind(collapsible!, "col")[0]?.props.pad, 4)

    const manualCard = byKey(root, "manual-card")
    assert.equal(manualCard.props.pad, 8)
    assert.equal(byKey(root, "context-card").props.pad, 8)
    assert.equal(byKey(root, "session-stats-card").props.pad, 8)
    const failureLine = byKind(manualCard, "text").find((node) =>
        String(node.content).includes("verify change"),
    )
    assert.equal(failureLine?.props.color, "status-warning")
})

test("wide zero snapshot shows empty-data message, pending manual state and disabled refresh", () => {
    const { ui } = createFakeUi()
    const { actions } = createActions()
    const snapshot = snapshotFixture({
        manualMode: false,
        canCompress: true,
        context: zeroContext(),
        stats: {
            sessionTokens: 0,
            sessionSummaryTokens: 0,
            sessionDurationMs: 0,
            sessionTools: 0,
            sessionMessages: 0,
            allTime: { totalTokens: 0, totalTools: 0, totalMessages: 0, sessionCount: 0 },
        },
    })
    const state = readyState({
        status: null,
        snapshot,
        manualPending: true,
        manualFailure: { kind: "rpc", message: "Couldn't update manual mode: offline" },
        allTimeOpen: false,
    })
    const view = buildPanelViewModel(state)
    const root = renderPanel(ui, view, actions, 280) as TestNode
    const text = texts(root)

    assert.equal(root.props.pad, 16)
    assert.equal(text.includes("v4.0.0 · 4f87ac8"), false)
    assert.ok(text.includes(EMPTY_DATA_TEXT))
    assert.ok(text.includes("Saving…"))
    assert.ok(text.includes("Couldn't update manual mode: offline"))
    assert.equal(
        text.some((line) => line.includes("System unknown")),
        false,
    )
    assert.equal(
        text.some((line) => line.includes("Last API report")),
        false,
    )
    assert.equal(
        text.some((line) => line.includes("In analyzed history")),
        false,
    )

    const empty = byKey(root, "empty-data")
    assert.equal(empty.props.fill, "bg-weak")
    assert.equal(empty.props.border, "border-base")
    assert.equal(empty.children[0]?.props.color, "text-base")

    const refresh = byKind(root, "button")[0]
    assert.equal(refresh?.props.disabled, true)
    const toggle = byKind(root, "switch")[0]
    assert.equal(toggle?.props.checked, false)
    assert.equal(toggle?.props.disabled, true)
    const failureLine = byKind(byKey(root, "manual-card"), "text").find((node) =>
        String(node.content).includes("Couldn't update manual mode"),
    )
    assert.equal(failureLine?.props.color, "status-danger")
})

test("message and loading states render distinct semantic colors and placeholders", () => {
    const { ui } = createFakeUi()
    const { actions } = createActions()

    const idleRoot = renderPanel(
        ui,
        buildPanelViewModel(stateFixture({ phase: "idle" })),
        actions,
        320,
    ) as TestNode
    assert.ok(texts(idleRoot).includes("Select a session to see DCP stats."))
    assert.equal(byKind(idleRoot, "badge").length, 0)
    assert.equal(byKind(idleRoot, "button")[0]?.props.disabled, true)
    const idleMessage = byKey(idleRoot, "panel-message")
    assert.equal(idleMessage.props.fill, "bg-weak")
    assert.equal(idleMessage.props.border, "border-base")
    assert.equal(idleMessage.children[0]?.props.color, "text-base")

    const noSessionRoot = renderPanel(
        ui,
        buildPanelViewModel(stateFixture({ phase: "no-session" })),
        actions,
        260,
    ) as TestNode
    assert.ok(texts(noSessionRoot).includes("Open a session to see DCP stats."))
    assert.equal(byKey(noSessionRoot, "panel-message").props.pad, 8)

    const disabledRoot = renderPanel(
        ui,
        buildPanelViewModel(
            stateFixture({
                phase: "disabled",
                target,
                status: { enabled: false, version: "4.0.0", commit: "4f87ac8" },
                updatedAt: 1,
            }),
        ),
        actions,
        320,
    ) as TestNode
    assert.ok(texts(disabledRoot).includes("DCP controls are disabled."))
    assert.equal(texts(disabledRoot).includes("v4.0.0 · 4f87ac8"), true)
    assert.deepEqual(byKind(disabledRoot, "badge")[0]?.props, {
        text: "Controls disabled",
        variant: "warning",
    })
    const disabledMessage = byKey(disabledRoot, "panel-message")
    assert.equal(disabledMessage.props.fill, "status-warning-bg")
    assert.equal(disabledMessage.props.border, "status-warning")
    assert.equal(disabledMessage.children[0]?.props.color, "status-warning-strong")

    const offlineRoot = renderPanel(
        ui,
        buildPanelViewModel(
            readyState({
                phase: "offline",
                stale: true,
                error: { kind: "offline", message: RPC_MESSAGES.offline },
            }),
        ),
        actions,
        320,
    ) as TestNode
    assert.ok(texts(offlineRoot).includes(RPC_MESSAGES.offline))
    assert.equal(texts(offlineRoot).filter((line) => line.includes("stale")).length, 1)
    assert.deepEqual(byKind(offlineRoot, "badge")[0]?.props, {
        text: "DCP unavailable",
        variant: "danger",
    })
    assert.equal(byKey(offlineRoot, "panel-notice").props.fill, "status-danger-bg")
    assert.equal(byKey(offlineRoot, "panel-notice").props.border, "status-danger")
    assert.equal(
        byKey(offlineRoot, "panel-notice").children[0]?.props.color,
        "status-danger-strong",
    )
    assert.equal(
        byKind(offlineRoot, "box").some((node) => node.props.key === "panel-message"),
        false,
    )
    assert.ok(byKey(offlineRoot, "context-card"))
    assert.ok(texts(offlineRoot).includes("~1,500 tokens · current estimate"))
    assert.equal(byKind(offlineRoot, "switch")[0]?.props.disabled, true)

    const offlineNoData = renderPanel(
        ui,
        buildPanelViewModel(
            stateFixture({
                phase: "offline",
                target,
                error: { kind: "offline", message: RPC_MESSAGES.offline },
            }),
        ),
        actions,
        320,
    ) as TestNode
    assert.equal(byKey(offlineNoData, "panel-message").props.fill, "status-danger-bg")

    const errorRoot = renderPanel(
        ui,
        buildPanelViewModel(
            stateFixture({
                phase: "error",
                target,
                error: { kind: "response", message: "DCP request failed (HTTP 500)." },
            }),
        ),
        actions,
        320,
    ) as TestNode
    assert.ok(texts(errorRoot).includes("DCP request failed (HTTP 500)."))
    assert.deepEqual(byKind(errorRoot, "badge")[0]?.props, {
        text: "DCP unavailable",
        variant: "danger",
    })
    assert.equal(
        byKind(errorRoot, "box").some((node) => node.props.key === "panel-notice"),
        false,
    )

    const agentRoot = renderPanel(
        ui,
        buildPanelViewModel(
            stateFixture({
                phase: "idle",
                target,
                agentMissing: true,
            }),
        ),
        actions,
        320,
    ) as TestNode
    assert.ok(texts(agentRoot).includes("Select an agent to see DCP stats"))
    assert.equal(byKind(agentRoot, "button")[0]?.props.disabled, true)

    const loadingRoot = renderPanel(
        ui,
        buildPanelViewModel(stateFixture({ phase: "loading", target })),
        actions,
        320,
    ) as TestNode
    const loadingTexts = texts(loadingRoot)
    assert.deepEqual(loadingTexts, ["DCP", "Loading DCP stats…"])
    assert.equal(byKey(loadingRoot, "panel-loading").props.pad, 12)
    assert.equal(byKind(loadingRoot, "progressBar").length, 0)
    assert.equal(
        byKind(loadingRoot, "text").some((node) => node.content === "0"),
        false,
    )

    const narrowLoading = renderPanel(
        ui,
        buildPanelViewModel(stateFixture({ phase: "loading", target: target })),
        actions,
        279,
    ) as TestNode
    assert.equal(byKey(narrowLoading, "panel-loading").props.pad, 8)
})

test("compression warning note and empty data use warning/neutral boxes in narrow layouts", () => {
    const { ui } = createFakeUi()
    const { actions } = createActions()
    const snapshot = snapshotFixture({
        canCompress: false,
        blockedReason: "needs manual action",
        context: zeroContext(),
        stats: {
            sessionTokens: 0,
            sessionSummaryTokens: 0,
            sessionDurationMs: 0,
            sessionTools: 0,
            sessionMessages: 0,
            allTime: { totalTokens: 0, totalTools: 0, totalMessages: 0, sessionCount: 0 },
        },
    })
    const view = buildPanelViewModel(readyState({ snapshot }))
    const root = renderPanel(ui, view, actions, 200) as TestNode
    const compression = byKey(root, "compression-note")
    assert.equal(compression.props.fill, "status-warning-bg")
    assert.equal(compression.props.border, "status-warning")
    assert.equal(compression.props.pad, 8)
    assert.equal(compression.children[0]?.props.color, "status-warning-strong")
    const empty = byKey(root, "empty-data")
    assert.equal(empty.props.fill, "bg-weak")
    assert.equal(empty.children[0]?.content, EMPTY_DATA_TEXT)
})
