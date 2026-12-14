import assert from "node:assert/strict"
import test from "node:test"
import { jsx } from "@opentui/solid/jsx-runtime"
import { resolveElementFactory } from "../lib/tui/element"
import { formatDuration, formatRatio, pct } from "../lib/tui/format"
import type { ElementFactory, Theme, ViewApi } from "../lib/tui/types"
import {
    activePrunedCount,
    breakdownTotal,
    contextBreakdownRows,
    contextSystemLabel,
    frameAvailableHeight,
    manualToggleView,
    panelView,
    progressBarWidths,
    resizeBodyHeight,
} from "../lib/tui/view-model"
import { ActionRow, Card, DcpFrame, Metric, Progress, PromptRow, StatusPill } from "../lib/tui/ui"
import { ContextDialog, PanelDialog, StatsDialog, StatusDialog } from "../lib/tui/dialogs"

/**
 * The TUI views receive an injected element factory. Production uses the
 * OpenTUI JSX runtime; this suite records the tree instead, so components and
 * their event handlers run fully in-process with no terminal or native FFI.
 */

interface FakeNode {
    type: string
    props: Record<string, any>
}

const factory: ElementFactory = (type, props) => ({ type, props: props ?? {} })

function fakeTheme(): Theme {
    return {
        primary: "#111111",
        accent: "#222222",
        text: "#333333",
        textMuted: "#444444",
        background: "#555555",
        backgroundElement: "#666666",
        borderSubtle: "#777777",
        selectedListItemText: "#888888",
        success: "#999999",
        warning: "#aaaaaa",
        error: "#bbbbbb",
    } as unknown as Theme
}

function fakeApi(height = 40) {
    const state = {
        resizeHandlers: [] as Array<() => void>,
        removedHandlers: [] as Array<() => void>,
        cleared: 0,
    }
    const api = {
        theme: { current: fakeTheme() },
        renderer: {
            height,
            on: (_event: string, handler: () => void) => {
                state.resizeHandlers.push(handler)
            },
            off: (_event: string, handler: () => void) => {
                state.removedHandlers.push(handler)
            },
        },
        ui: {
            dialog: {
                clear: () => {
                    state.cleared++
                },
            },
        },
    }
    return { api: api as unknown as ViewApi, state }
}

function childrenOf(node: FakeNode): any[] {
    const value = node.props.children
    if (Array.isArray(value)) {
        return value.flat()
    }
    if (value === undefined || value === null) {
        return []
    }
    return [value]
}

function walk(node: any, visit: (node: FakeNode) => void): void {
    if (!node || typeof node !== "object" || typeof node.type !== "string") {
        return
    }
    visit(node)
    for (const child of childrenOf(node)) {
        walk(child, visit)
    }
}

function nodes(root: any): FakeNode[] {
    const found: FakeNode[] = []
    walk(root, (node) => found.push(node))
    return found
}

function findNode(root: any, predicate: (node: FakeNode) => boolean): FakeNode {
    const found = nodes(root).find(predicate)
    assert.ok(found, "expected a matching view node")
    return found
}

function contents(node: FakeNode): string {
    const value = node.props.children
    if (typeof value === "string") {
        return value
    }
    return childrenOf(node)
        .map((child) => {
            if (typeof child === "string") {
                return child
            }
            if (!child || typeof child !== "object" || typeof child.type !== "string") {
                return ""
            }
            return contents(child)
        })
        .join("")
}

function hasText(root: any, text: string): boolean {
    return nodes(root).some((node) => node.type === "text" && contents(node).includes(text))
}

function findText(root: any, text: string): FakeNode {
    return findNode(root, (node) => node.type === "text" && contents(node) === text)
}

function findButton(root: any, label: string): FakeNode {
    return findNode(
        root,
        (node) =>
            node.type === "box" &&
            typeof node.props.onMouseUp === "function" &&
            contents(node).includes(label),
    )
}

test("duration, ratio, and percentage formatting cover every threshold", () => {
    assert.equal(formatDuration(-10), "0 ms")
    assert.equal(formatDuration(0), "0 ms")
    assert.equal(formatDuration(999.6), "1.0 s")
    assert.equal(formatDuration(999), "999 ms")
    assert.equal(formatDuration(1_000), "1.0 s")
    assert.equal(formatDuration(45_000), "45.0 s")
    assert.equal(formatDuration(59_950), "60.0 s")
    assert.equal(formatDuration(60_000), "1m 0s")
    assert.equal(formatDuration(90_000), "1m 30s")
    assert.equal(formatDuration(3_600_000), "1h 0m 0s")
    assert.equal(formatDuration(3_723_000), "1h 2m 3s")

    assert.equal(formatRatio(0, 10), "0:1")
    assert.equal(formatRatio(-5, 10), "0:1")
    assert.equal(formatRatio(10, 0), "∞:1")
    assert.equal(formatRatio(10, -1), "∞:1")
    assert.equal(formatRatio(1, 100), "1:1")
    assert.equal(formatRatio(100, 3), "33:1")

    assert.equal(pct(1, 3), "33.3%")
    assert.equal(pct(3, 4), "75.0%")
    assert.equal(pct(5, 0), "0.0%")
})

test("view models compute frame, progress, breakdown, and panel data", () => {
    assert.equal(frameAvailableHeight(40), 19)
    assert.equal(frameAvailableHeight(4), 1)
    assert.equal(frameAvailableHeight(0), 1)
    assert.equal(frameAvailableHeight(100), 64)

    assert.equal(resizeBodyHeight(undefined, 10), 10)
    assert.equal(resizeBodyHeight(0, 10), 10)
    assert.equal(resizeBodyHeight(7, 10), 7)
    assert.equal(resizeBodyHeight(12, 10), 10)

    assert.deepEqual(progressBarWidths(1, 2, 32), { filled: 16, empty: 16 })
    assert.deepEqual(progressBarWidths(0, 0, 32), { filled: 0, empty: 32 })
    assert.deepEqual(progressBarWidths(3, 2, 32), { filled: 48, empty: 0 })
    assert.deepEqual(progressBarWidths(-1, 10, 32), { filled: 0, empty: 32 })

    assert.equal(breakdownTotal({ liveTotal: -5 } as any), 0)
    assert.equal(breakdownTotal({ liveTotal: 10 } as any), 10)
    assert.equal(activePrunedCount({ prunedToolCount: 2, prunedMessageCount: 3 } as any), 5)
    assert.equal(contextSystemLabel(true), "System")
    assert.equal(contextSystemLabel(false), "System (unknown)")

    const knownRows = contextBreakdownRows({
        systemKnown: true,
        system: 10,
        user: 20,
        assistant: 30,
        tools: 40,
        toolsInContextCount: 2,
        summaries: 0,
        liveTotal: 100,
    } as any)
    assert.deepEqual(knownRows, [
        { label: "System", value: 10 },
        { label: "User", value: 20 },
        { label: "Assistant", value: 30 },
        { label: "Tools (2)", value: 40 },
    ])

    const summaryRows = contextBreakdownRows({
        systemKnown: false,
        summaries: 50,
        toolsInContextCount: 1,
    } as any)
    assert.equal(summaryRows[0].label, "System (unknown)")
    assert.deepEqual(summaryRows[4], { label: "Summaries", value: 50 })

    assert.deepEqual(manualToggleView(true), { track: "success", glyph: "   ■" })
    assert.deepEqual(manualToggleView(false), { track: "error", glyph: "■   " })

    const populated = panelView({
        version: "3.2.2",
        commit: "abc1234",
        canCompress: true,
        blockedReason: "allowed",
        manualMode: true,
    })
    assert.equal(populated.version, "3.2.2")
    assert.equal(populated.commit, "abc1234")
    assert.equal(populated.compressionLabel, "enabled")
    assert.equal(populated.compressionAccent, "success")
    assert.equal(populated.blockedReason, "allowed")
    assert.equal(populated.manualTrack, "success")

    const fallback = panelView({ canCompress: false, manualMode: false })
    assert.equal(fallback.version, "unknown")
    assert.equal(fallback.commit, "unknown")
    assert.equal(fallback.compressionLabel, "disabled")
    assert.equal(fallback.compressionAccent, "warning")
    assert.equal(fallback.blockedReason, "Compression is denied by permissions.")
    assert.equal(fallback.manualTrack, "error")
})

test("the element factory resolves to the injected renderer or the OpenTUI runtime", () => {
    assert.equal(resolveElementFactory(), jsx)
    assert.equal(resolveElementFactory(factory), factory)
})

test("DcpFrame renders both frame variants and wires resize lifecycle callbacks", () => {
    const { api, state } = fakeApi(40)
    let backs = 0
    const root = DcpFrame(
        {
            api,
            eyebrow: "DCP",
            title: "Panel",
            children: factory("text", { children: "body" }),
            onBack: () => {
                backs++
            },
        },
        factory,
    )

    assert.equal(root.type, "box")
    assert.ok(hasText(root, "DCP"))
    assert.ok(hasText(root, "Panel"))
    assert.ok(hasText(root, "body"))

    findText(root, "esc").props.onMouseUp()
    assert.equal(state.cleared, 1)
    findButton(root, "close").props.onMouseUp()
    assert.equal(state.cleared, 2)
    findButton(root, "back").props.onMouseUp()
    assert.equal(backs, 1)

    const back = findButton(root, "back")
    assert.equal(back.props.backgroundColor, "#666666")
    assert.equal(contents(findNode(back, (node) => node.type === "text")), "back")
    const close = findButton(root, "close")
    assert.equal(close.props.backgroundColor, "#111111")
    const closeText = findNode(close, (node) => node.type === "text")
    assert.equal(closeText.props.fg, "#888888")

    const scrollbox = findNode(root, (node) => node.type === "scrollbox")
    assert.equal(scrollbox.props.height, 19)
    const inner = findNode(
        root,
        (node) =>
            typeof node.props.onSizeChange === "function" && typeof node.props.ref === "function",
    )

    inner.props.onSizeChange()
    assert.equal(state.resizeHandlers.length, 0)

    let destroyed: (() => void) | undefined
    const scroll = {
        height: 1,
        once: (event: string, handler: () => void) => {
            assert.equal(event, "destroyed")
            destroyed = handler
        },
    }
    scrollbox.props.ref(scroll)
    assert.equal(scroll.height, 19)
    assert.equal(state.resizeHandlers.length, 1)

    inner.props.ref({ height: 0 })
    inner.props.onSizeChange()
    assert.equal(scroll.height, 19)

    inner.props.ref({ height: 7 })
    inner.props.onSizeChange()
    assert.equal(scroll.height, 7)

    api.renderer.height = 80
    state.resizeHandlers[0]()
    assert.equal(scroll.height, 7)

    inner.props.ref({ height: 60 })
    state.resizeHandlers[0]()
    assert.equal(scroll.height, 49)

    assert.ok(destroyed)
    destroyed()
    assert.equal(state.removedHandlers.length, 1)
})

test("DcpFrame omits the title and back button when they are not provided", () => {
    const { api, state } = fakeApi(4)
    const root = DcpFrame({ api, eyebrow: "DCP", children: null as any }, factory)

    assert.equal(hasText(root, "back"), false)
    const scrollbox = findNode(root, (node) => node.type === "scrollbox")
    assert.equal(scrollbox.props.height, 1)
    findButton(root, "close").props.onMouseUp()
    assert.equal(state.cleared, 1)
})

test("presentational components render their variants", () => {
    const theme = fakeTheme()
    const card = Card(
        { theme, title: "Card title", children: factory("text", { children: "card body" }) },
        factory,
    )
    assert.equal(card.props.borderColor, "#111111")
    assert.equal(card.props.backgroundColor, "#666666")
    assert.ok(contents(card).includes("Card title"))
    assert.ok(contents(card).includes("card body"))

    const metric = Metric({ theme, label: "Label", value: "Value" }, factory)
    assert.ok(contents(metric).includes("Label"))
    assert.ok(contents(metric).includes("Value"))
    assert.equal(hasText(metric, "hint"), false)

    const hinted = Metric({ theme, label: "Label", value: "Value", hint: "hint" }, factory)
    assert.ok(hasText(hinted, "hint"))

    const half = Progress(
        { theme, label: "Half", value: 1, total: 2, color: "success", detail: "detail" },
        factory,
    )
    assert.ok(hasText(half, "50.0%"))
    assert.ok(hasText(half, "█".repeat(16)))
    assert.ok(hasText(half, "░".repeat(16)))

    const full = Progress(
        { theme, label: "Full", value: 2, total: 2, color: "success", detail: "detail" },
        factory,
    )
    assert.ok(hasText(full, "100.0%"))
    assert.ok(hasText(full, "█".repeat(32)))
    assert.ok(
        nodes(full).some((node) => node.type === "text" && contents(node) === ""),
        "the empty bar renders an empty string",
    )

    const overflow = Progress(
        { theme, label: "Overflow", value: 3, total: 2, color: "success", detail: "detail" },
        factory,
    )
    assert.ok(hasText(overflow, "150.0%"))
    assert.ok(hasText(overflow, "█".repeat(48)))

    const empty = Progress(
        { theme, label: "Empty", value: 0, total: 0, color: "success", detail: "detail" },
        factory,
    )
    assert.ok(hasText(empty, "0.0%"))
    assert.ok(hasText(empty, "░".repeat(32)))

    const prompt = PromptRow({ theme, command: "/cmd", description: "run it" }, factory)
    assert.ok(contents(prompt).includes("/cmd"))
    assert.equal(findText(prompt, "/cmd").props.fg, "#222222")

    const accented = PromptRow(
        { theme, command: "/cmd", description: "run it", accent: "warning" },
        factory,
    )
    assert.equal(findText(accented, "/cmd").props.fg, "#aaaaaa")

    const pill = StatusPill({ theme, label: "Version", value: "1.0.0", accent: "success" }, factory)
    assert.equal(findText(pill, "1.0.0").props.fg, "#999999")

    let clicks = 0
    const action = ActionRow(
        {
            theme,
            title: "Context",
            detail: "Token usage",
            onClick: () => {
                clicks++
            },
        },
        factory,
    )
    action.props.onMouseUp()
    assert.equal(clicks, 1)
    assert.ok(contents(action).includes("open"))
})

function breakdown(overrides: Record<string, unknown> = {}) {
    return {
        system: 1_000,
        user: 2_000,
        assistant: 3_000,
        tools: 4_000,
        summaries: 0,
        toolCount: 2,
        toolsInContextCount: 3,
        prunedTokens: 500,
        prunedToolCount: 2,
        prunedMessageCount: 3,
        total: 10_000,
        reportedTotal: 12_000,
        liveTotal: 10_000,
        systemKnown: true,
        reportedFresh: true,
        ...overrides,
    } as any
}

test("status and context dialogs present live, stale, and summary states", () => {
    const { api } = fakeApi()
    const status = StatusDialog(
        { api, title: "DCP", eyebrow: "Disabled", message: "DCP is disabled." },
        factory,
    )
    assert.ok(hasText(status, "DCP"))
    assert.ok(hasText(status, "Disabled"))
    assert.ok(hasText(status, "DCP is disabled."))

    const fresh = ContextDialog({ api, breakdown: breakdown(), onBack: () => {} }, factory)
    assert.ok(hasText(fresh, "Context"))
    assert.ok(hasText(fresh, "System"))
    assert.ok(hasText(fresh, "Summaries") === false)
    assert.ok(hasText(fresh, "~10K tokens"))
    assert.ok(hasText(fresh, "~12K tokens"))
    assert.ok(hasText(fresh, "5"))
    assert.ok(hasText(fresh, "~500 tokens"))

    const stale = ContextDialog(
        {
            api,
            breakdown: breakdown({
                systemKnown: false,
                reportedFresh: false,
                summaries: 5_000,
                liveTotal: 0,
            }),
            onBack: () => {},
        },
        factory,
    )
    assert.ok(hasText(stale, "System (unknown)"))
    assert.ok(hasText(stale, "stale tokens"))
    assert.ok(hasText(stale, "Summaries"))
    assert.ok(hasText(stale, "0.0%"))
})

test("stats dialog formats session and lifetime values", () => {
    const { api } = fakeApi()
    let backs = 0
    const report = {
        sessionTokens: 10_000,
        sessionSummaryTokens: 2_500,
        sessionTools: 4,
        sessionMessages: 5,
        sessionDurationMs: 65_000,
        allTime: {
            totalTokens: 1_000_000,
            totalTools: 40,
            totalMessages: 50,
            sessionCount: 6,
        },
    } as any
    const dialog = StatsDialog(
        {
            api,
            report,
            onBack: () => {
                backs++
            },
        },
        factory,
    )
    assert.ok(hasText(dialog, "4:1"))
    assert.ok(hasText(dialog, "1m 5s"))
    assert.ok(hasText(dialog, "~10K"))
    assert.ok(hasText(dialog, "~2.5K"))
    assert.ok(hasText(dialog, "~1000K tokens"))
    assert.ok(hasText(dialog, "40"))
    assert.ok(hasText(dialog, "6"))
    findButton(dialog, "back").props.onMouseUp()
    assert.equal(backs, 1)
})

test("panel dialog covers enabled, disabled, manual, and default states", () => {
    const enabledFixture = fakeApi()
    const toggles: boolean[] = []
    const actions: string[] = []
    const enabled = PanelDialog(
        {
            api: enabledFixture.api,
            version: "3.2.2",
            commit: "abc1234",
            manualMode: false,
            canCompress: true,
            onContext: () => actions.push("context"),
            onStats: () => actions.push("stats"),
            onManual: (value) => toggles.push(value),
        },
        factory,
    )
    assert.ok(hasText(enabled, "3.2.2"))
    assert.ok(hasText(enabled, "abc1234"))
    assert.ok(hasText(enabled, "/dcp-compress [focus]"))
    assert.ok(hasText(enabled, "enabled"))
    assert.ok(hasText(enabled, "■   "))
    assert.equal(hasText(enabled, "Compression is denied by permissions."), false)

    findButton(enabled, "Context").props.onMouseUp()
    findButton(enabled, "Stats").props.onMouseUp()
    findButton(enabled, "■   ").props.onMouseUp()
    assert.deepEqual(actions, ["context", "stats"])
    assert.deepEqual(toggles, [true])

    const disabledFixture = fakeApi()
    const disabled = PanelDialog(
        {
            api: disabledFixture.api,
            manualMode: true,
            canCompress: false,
            blockedReason: "Denied by policy.",
            onContext: () => {},
            onStats: () => {},
            onManual: (value) => toggles.push(value),
        },
        factory,
    )
    assert.ok(hasText(disabled, "unknown"))
    assert.ok(hasText(disabled, "Denied by policy."))
    assert.ok(hasText(disabled, "disabled"))
    assert.ok(hasText(disabled, "   ■"))
    findButton(disabled, "   ■").props.onMouseUp()
    assert.deepEqual(toggles, [true, false])

    const fallback = PanelDialog(
        {
            api: fakeApi().api,
            manualMode: false,
            canCompress: false,
            onContext: () => {},
            onStats: () => {},
            onManual: () => {},
        },
        factory,
    )
    assert.ok(hasText(fallback, "Compression is denied by permissions."))
})
