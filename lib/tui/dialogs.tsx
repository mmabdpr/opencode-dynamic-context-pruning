import type { analyzeContextTokens } from "../commands/context"
import { formatTokenCount } from "../ui/utils"
import { resolveElementFactory } from "./element"
import { formatDuration, formatRatio } from "./format"
import { ActionRow, Card, DcpFrame, Metric, Progress, PromptRow, StatusPill } from "./ui"
import {
    activePrunedCount,
    breakdownTotal,
    contextBreakdownRows,
    manualToggleView,
    panelView,
} from "./view-model"
import type { ElementFactory, StatsReport, ViewApi } from "./types"

export function StatusDialog(
    props: {
        api: ViewApi
        title: string
        eyebrow: string
        message: string
    },
    create?: ElementFactory,
) {
    const render = resolveElementFactory(create)
    return DcpFrame(
        {
            api: props.api,
            title: props.title,
            eyebrow: props.eyebrow,
            children: render("box", {
                paddingTop: 1,
                paddingBottom: 1,
                children: render("text", {
                    fg: props.api.theme.current.textMuted,
                    children: props.message,
                }),
            }),
        },
        render,
    )
}

export function ContextDialog(
    props: {
        api: ViewApi
        breakdown: ReturnType<typeof analyzeContextTokens>
        onBack: () => void
    },
    create?: ElementFactory,
) {
    const render = resolveElementFactory(create)
    const theme = props.api.theme.current
    const breakdown = props.breakdown
    const total = breakdownTotal(breakdown)
    const rows = contextBreakdownRows(breakdown)
    return DcpFrame(
        {
            api: props.api,
            title: "Context",
            eyebrow: "DCP",
            onBack: props.onBack,
            children: [
                Card(
                    {
                        theme,
                        title: "Current",
                        children: [
                            Metric(
                                {
                                    theme,
                                    label: "Live context estimate",
                                    value: `~${formatTokenCount(total)}`,
                                    hint: "tokens",
                                },
                                render,
                            ),
                            Metric(
                                {
                                    theme,
                                    label: "Last API report",
                                    value: `~${formatTokenCount(breakdown.reportedTotal)}`,
                                    hint: breakdown.reportedFresh ? "tokens" : "stale tokens",
                                },
                                render,
                            ),
                            Metric(
                                {
                                    theme,
                                    label: "Tools in context",
                                    value: `${breakdown.toolsInContextCount}`,
                                },
                                render,
                            ),
                            Metric(
                                {
                                    theme,
                                    label: "Active pruned targets",
                                    value: `${activePrunedCount(breakdown)}`,
                                },
                                render,
                            ),
                            Metric(
                                {
                                    theme,
                                    label: "Tokens pruned",
                                    value: `~${formatTokenCount(breakdown.prunedTokens)}`,
                                    hint: "tokens",
                                },
                                render,
                            ),
                        ],
                    },
                    render,
                ),
                Card(
                    {
                        theme,
                        title: "Breakdown",
                        children: rows.map((row) =>
                            Progress(
                                {
                                    theme,
                                    label: row.label,
                                    value: row.value,
                                    total,
                                    color: "primary",
                                    detail: `~${formatTokenCount(row.value)} tokens`,
                                },
                                render,
                            ),
                        ),
                    },
                    render,
                ),
            ],
        },
        render,
    )
}

export function StatsDialog(
    props: { api: ViewApi; report: StatsReport; onBack: () => void },
    create?: ElementFactory,
) {
    const render = resolveElementFactory(create)
    const theme = props.api.theme.current
    const ratio = formatRatio(props.report.sessionTokens, props.report.sessionSummaryTokens)
    return DcpFrame(
        {
            api: props.api,
            title: "Stats",
            eyebrow: "DCP",
            onBack: props.onBack,
            children: [
                Card(
                    {
                        theme,
                        title: "Session",
                        children: [
                            Metric(
                                {
                                    theme,
                                    label: "Tokens saved",
                                    value: `~${formatTokenCount(props.report.sessionTokens)}`,
                                    hint: "tokens",
                                },
                                render,
                            ),
                            Metric(
                                {
                                    theme,
                                    label: "Summary size",
                                    value: `~${formatTokenCount(props.report.sessionSummaryTokens)}`,
                                    hint: "tokens",
                                },
                                render,
                            ),
                            Metric({ theme, label: "Compression ratio", value: ratio }, render),
                            Metric(
                                {
                                    theme,
                                    label: "Compression time",
                                    value: formatDuration(props.report.sessionDurationMs),
                                },
                                render,
                            ),
                            Metric(
                                {
                                    theme,
                                    label: "Tools pruned",
                                    value: `${props.report.sessionTools}`,
                                },
                                render,
                            ),
                            Metric(
                                {
                                    theme,
                                    label: "Messages pruned",
                                    value: `${props.report.sessionMessages}`,
                                },
                                render,
                            ),
                        ],
                    },
                    render,
                ),
                Card(
                    {
                        theme,
                        title: "All time",
                        children: [
                            Metric(
                                {
                                    theme,
                                    label: "Tokens saved",
                                    value: `~${formatTokenCount(props.report.allTime.totalTokens)}`,
                                    hint: "tokens",
                                },
                                render,
                            ),
                            Metric(
                                {
                                    theme,
                                    label: "Tools pruned",
                                    value: `${props.report.allTime.totalTools}`,
                                },
                                render,
                            ),
                            Metric(
                                {
                                    theme,
                                    label: "Messages pruned",
                                    value: `${props.report.allTime.totalMessages}`,
                                },
                                render,
                            ),
                            Metric(
                                {
                                    theme,
                                    label: "Sessions with DCP history",
                                    value: `${props.report.allTime.sessionCount}`,
                                },
                                render,
                            ),
                        ],
                    },
                    render,
                ),
            ],
        },
        render,
    )
}

export function PanelDialog(
    props: {
        api: ViewApi
        manualMode: boolean
        canCompress: boolean
        blockedReason?: string
        version?: string
        commit?: string
        onContext: () => void
        onStats: () => void
        onManual: (enabled: boolean) => void
    },
    create?: ElementFactory,
) {
    const render = resolveElementFactory(create)
    const theme = props.api.theme.current
    const view = panelView({
        version: props.version,
        commit: props.commit,
        canCompress: props.canCompress,
        blockedReason: props.blockedReason,
        manualMode: props.manualMode,
    })
    const prompt = view.canCompress
        ? PromptRow(
              {
                  theme,
                  command: "/dcp-compress [focus]",
                  description: "Ask the model to compress",
                  accent: "primary",
              },
              render,
          )
        : render("text", { fg: theme.textMuted, children: view.blockedReason })

    return DcpFrame(
        {
            api: props.api,
            eyebrow: "DCP",
            children: [
                Card(
                    {
                        theme,
                        title: "Plugin",
                        children: [
                            StatusPill(
                                {
                                    theme,
                                    label: "Version",
                                    value: view.version,
                                    accent: "primary",
                                },
                                render,
                            ),
                            StatusPill(
                                {
                                    theme,
                                    label: "Commit",
                                    value: view.commit,
                                    accent: "textMuted",
                                },
                                render,
                            ),
                        ],
                    },
                    render,
                ),
                Card(
                    {
                        theme,
                        title: "Views",
                        children: render("box", {
                            flexDirection: "column",
                            gap: 1,
                            children: [
                                ActionRow(
                                    {
                                        theme,
                                        title: "Context",
                                        detail: "Token usage",
                                        onClick: props.onContext,
                                    },
                                    render,
                                ),
                                ActionRow(
                                    {
                                        theme,
                                        title: "Stats",
                                        detail: "Savings",
                                        onClick: props.onStats,
                                    },
                                    render,
                                ),
                            ],
                        }),
                    },
                    render,
                ),
                Card({ theme, title: "Prompt", children: prompt }, render),
                Card(
                    {
                        theme,
                        title: "Session State",
                        children: [
                            ManualModeToggle(
                                {
                                    api: props.api,
                                    enabled: props.manualMode,
                                    onToggle: props.onManual,
                                },
                                render,
                            ),
                            StatusPill(
                                {
                                    theme,
                                    label: "Compression command",
                                    value: view.compressionLabel,
                                    accent: view.compressionAccent,
                                },
                                render,
                            ),
                        ],
                    },
                    render,
                ),
            ],
        },
        render,
    )
}

function ManualModeToggle(
    props: {
        api: ViewApi
        enabled: boolean
        onToggle: (enabled: boolean) => void
    },
    render: ElementFactory,
) {
    const theme = props.api.theme.current
    const view = manualToggleView(props.enabled)
    return render("box", {
        flexDirection: "row",
        justifyContent: "space-between",
        paddingLeft: 1,
        paddingRight: 1,
        children: [
            render("box", {
                width: 22,
                children: render("text", {
                    fg: theme.primary,
                    children: render("b", { children: "Manual mode" }),
                }),
            }),
            render("box", {
                backgroundColor: theme[view.track],
                paddingLeft: 1,
                paddingRight: 1,
                onMouseUp: () => props.onToggle(!props.enabled),
                children: render("text", {
                    fg: theme.background,
                    children: view.glyph,
                }),
            }),
        ],
    })
}
