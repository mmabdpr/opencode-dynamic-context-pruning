import type {
    ContextBarViewModel,
    ContextViewModel,
    ManualViewModel,
    OobResultViewModel,
    OobViewModel,
    PanelMessageViewModel,
    PanelViewModel,
    StatsViewModel,
} from "./model"
import { MAX_OOB_TIMEOUT_SECONDS, MIN_OOB_TIMEOUT_SECONDS } from "./oob"

export type GuiProps = Record<string, unknown>
export type GuiNode = unknown
export type GuiChild = unknown

/** The host editor object `ui.field` needs. The renderer never reads its text. */
export interface GuiEditor {
    Text(): string
}

export interface GuiUi {
    col(props: GuiProps, children?: GuiChild[]): GuiNode
    row(props: GuiProps, children?: GuiChild[]): GuiNode
    box(props: GuiProps, children?: GuiChild[]): GuiNode
    text(content: string, props?: GuiProps): GuiNode
    badge(props: GuiProps): GuiNode
    button(props: GuiProps): GuiNode
    switch(props: GuiProps): GuiNode
    field(props: GuiProps): GuiNode
    progressBar(props: GuiProps): GuiNode
    collapsible(props: GuiProps, children?: GuiChild[]): GuiNode
}

export interface PanelActions {
    refresh(): unknown
    setManualMode(enabled: boolean): unknown
    previewOob(): unknown
    requestOobRun(): unknown
    cancelOobConfirm(): unknown
    runOob(): unknown
    setAllTimeOpen(open: boolean): unknown
}

export interface PanelEditors {
    instruction: GuiEditor
    timeout: GuiEditor
}

/** The payload `ui.switch` sends on `onChange` (contract 1.22 `UiEvent`). */
export interface SwitchChangeEvent {
    checked?: boolean
}

/** The payload `ui.collapsible` sends on `onToggle` (contract 1.22 `UiEvent`). */
export interface ToggleEvent {
    open?: boolean
}

interface MessageColors {
    fill: string
    border: string
    color: string
}

function messageColors(tone: PanelMessageViewModel["tone"]): MessageColors {
    if (tone === "danger") {
        return { fill: "status-danger-bg", border: "status-danger", color: "status-danger-strong" }
    }
    if (tone === "warning") {
        return {
            fill: "status-warning-bg",
            border: "status-warning",
            color: "status-warning",
        }
    }
    return { fill: "bg-weak", border: "border-base", color: "text-base" }
}

function renderMessage(
    ui: GuiUi,
    message: PanelMessageViewModel,
    narrow: boolean,
    key: string,
): GuiChild {
    const colors = messageColors(message.tone)
    return ui.box(
        {
            key,
            w: "full",
            minW: 0,
            shrink: true,
            pad: narrow ? 8 : 12,
            radius: 6,
            fill: colors.fill,
            border: colors.border,
            borderWidth: 1,
        },
        [ui.text(message.text, { w: "full", size: 12, color: colors.color, wrap: true })],
    )
}

function renderBar(ui: GuiUi, bar: ContextBarViewModel, narrow: boolean): GuiChild {
    const detail = narrow ? bar.valueText : bar.detail
    return ui.col({ key: `bar-${bar.key}`, w: "full", minW: 0, shrink: true, gap: 3 }, [
        ui.row({ w: "full", minW: 0, shrink: true, justify: "between", gap: 8 }, [
            ui.text(bar.label, {
                size: 12,
                color: "text-base",
                minW: 0,
                shrink: true,
                noWrap: true,
                truncate: true,
            }),
            ui.text(detail, {
                size: 11,
                color: "text-weak",
                mono: true,
                tabular: true,
                minW: 0,
                shrink: true,
                noWrap: true,
                truncate: true,
            }),
        ]),
        ui.progressBar({
            w: "full",
            minW: 0,
            value: bar.percent === null ? 0 : bar.percent,
            max: 100,
            tone: bar.tone,
            height: 6,
            label: `${bar.label}: ${detail}`,
        }),
    ])
}

function renderContextCard(ui: GuiUi, context: ContextViewModel, narrow: boolean): GuiChild {
    const children: GuiChild[] = [
        ui.text("Context", { size: 14, weight: "bold", color: "text-strong" }),
        ui.text(context.headline, { w: "full", size: 12, color: "text-base", wrap: true }),
    ]
    if (context.systemNote !== null) {
        children.push(
            ui.text(context.systemNote, {
                w: "full",
                size: 11,
                color: "status-warning",
                wrap: true,
            }),
        )
    }
    children.push(
        ui.col(
            { w: "full", minW: 0, shrink: true, gap: 8 },
            context.bars.map((bar) => renderBar(ui, bar, narrow)),
        ),
    )
    if (!narrow) {
        children.push(
            ui.col({ w: "full", minW: 0, shrink: true, gap: 4 }, [
                ui.row({ w: "full", minW: 0, shrink: true, justify: "between", gap: 8 }, [
                    ui.text(context.toolCounts.inContextLabel, {
                        size: 11,
                        color: "text-weak",
                        minW: 0,
                        shrink: true,
                        noWrap: true,
                        truncate: true,
                    }),
                    ui.text(context.toolCounts.inContextValue, {
                        size: 11,
                        color: "text-base",
                        mono: true,
                        tabular: true,
                        minW: 0,
                        shrink: true,
                        noWrap: true,
                        truncate: true,
                    }),
                ]),
                ui.row({ w: "full", minW: 0, shrink: true, justify: "between", gap: 8 }, [
                    ui.text(context.toolCounts.seenLabel, {
                        size: 11,
                        color: "text-weak",
                        minW: 0,
                        shrink: true,
                        noWrap: true,
                        truncate: true,
                    }),
                    ui.text(context.toolCounts.seenValue, {
                        size: 11,
                        color: "text-base",
                        mono: true,
                        tabular: true,
                        minW: 0,
                        shrink: true,
                        noWrap: true,
                        truncate: true,
                    }),
                ]),
            ]),
        )
    }
    if (context.reportedLabel !== null) {
        children.push(
            ui.text(context.reportedLabel, {
                w: "full",
                size: 11,
                color: "text-weak",
                wrap: true,
            }),
        )
    }
    if (context.historyLabel !== null) {
        children.push(
            ui.text(context.historyLabel, {
                w: "full",
                size: 11,
                color: "text-weak",
                wrap: true,
            }),
        )
    }
    return ui.col(
        {
            key: "context-card",
            w: "full",
            minW: 0,
            shrink: true,
            pad: narrow ? 8 : 12,
            gap: 8,
            fill: "surface-1",
            border: "border-base",
            borderWidth: 1,
            radius: 6,
        },
        children,
    )
}

function renderStatRow(ui: GuiUi, label: string, value: string): GuiChild {
    return ui.row({ w: "full", minW: 0, shrink: true, justify: "between", gap: 8 }, [
        ui.text(label, {
            size: 12,
            color: "text-weak",
            minW: 0,
            shrink: true,
            noWrap: true,
            truncate: true,
        }),
        ui.text(value, {
            size: 12,
            color: "text-strong",
            mono: true,
            tabular: true,
            minW: 0,
            shrink: true,
            noWrap: true,
            truncate: true,
        }),
    ])
}

function renderStatsCard(ui: GuiUi, stats: StatsViewModel, narrow: boolean): GuiChild {
    return ui.col(
        {
            key: "session-stats-card",
            w: "full",
            minW: 0,
            shrink: true,
            pad: narrow ? 8 : 12,
            gap: 6,
            fill: "surface-1",
            border: "border-base",
            borderWidth: 1,
            radius: 6,
        },
        [
            ui.text("This session", { size: 14, weight: "bold", color: "text-strong" }),
            renderStatRow(ui, "Estimated tokens pruned", stats.tokens),
            renderStatRow(ui, "Active summary tokens", stats.summaryTokens),
            renderStatRow(ui, "Tools pruned", stats.tools),
            renderStatRow(ui, "Messages pruned", stats.messages),
            renderStatRow(ui, "Compression time", stats.duration),
        ],
    )
}

function renderManualCard(
    ui: GuiUi,
    manual: ManualViewModel,
    actions: PanelActions,
    narrow: boolean,
): GuiChild {
    const children: GuiChild[] = [
        ui.row({ w: "full", minW: 0, shrink: true, justify: "between", align: "center", gap: 8 }, [
            ui.row({ minW: 0, shrink: true, grow: 1, gap: 6, align: "center", wrap: true }, [
                ui.text("Manual mode", {
                    size: 14,
                    weight: "bold",
                    color: "text-strong",
                    minW: 0,
                    shrink: true,
                    noWrap: true,
                    truncate: true,
                }),
                ui.text(manual.stateText, {
                    size: 11,
                    color: "text-weak",
                    label: "Manual mode state",
                    minW: 0,
                    shrink: true,
                    noWrap: true,
                    truncate: true,
                }),
            ]),
            ui.switch({
                checked: manual.checked,
                disabled: manual.disabled,
                label: "Manual mode",
                onChange: (event: SwitchChangeEvent) => {
                    void actions.setManualMode(event.checked === true)
                },
            }),
        ]),
        ui.text(manual.help, { w: "full", size: 11, color: "text-weak", wrap: true }),
    ]
    if (manual.pending) {
        children.push(ui.text("Saving…", { size: 11, color: "text-muted" }))
    }
    if (manual.failure !== null) {
        children.push(
            ui.text(manual.failure.message, {
                w: "full",
                size: 11,
                color: manual.failure.tone === "warning" ? "status-warning" : "status-danger",
                wrap: true,
            }),
        )
    }
    return ui.col(
        {
            key: "manual-card",
            w: "full",
            minW: 0,
            shrink: true,
            pad: narrow ? 8 : 12,
            gap: 8,
            fill: "surface-1",
            border: "border-base",
            borderWidth: 1,
            radius: 6,
        },
        children,
    )
}

function oobResultColor(tone: OobResultViewModel["tone"]): string {
    if (tone === "success") {
        return "status-success"
    }
    return tone === "danger" ? "status-danger" : "status-warning"
}

function renderOobResult(ui: GuiUi, result: OobResultViewModel): GuiChild {
    const children: GuiChild[] = [
        ui.text("Last out-of-band result", { size: 12, weight: "bold", color: "text-strong" }),
        ui.text(result.stopText, {
            w: "full",
            size: 11,
            color: oobResultColor(result.tone),
            wrap: true,
            label: "Stop reason",
        }),
        renderStatRow(ui, "Context before", result.before),
        renderStatRow(ui, "Context after", result.after),
        renderStatRow(ui, "Token delta", result.delta),
    ]
    if (result.rounds !== null) {
        children.push(renderStatRow(ui, "Rounds", result.rounds))
    }
    if (result.chunks !== null) {
        children.push(renderStatRow(ui, "Chunks", result.chunks))
    }
    children.push(
        ui.text("The context snapshot is refreshed separately after a run.", {
            w: "full",
            size: 11,
            color: "text-weak",
            wrap: true,
        }),
    )
    return ui.col({ key: "oob-result", w: "full", minW: 0, shrink: true, gap: 4 }, children)
}

function renderOobCard(
    ui: GuiUi,
    oob: OobViewModel,
    actions: PanelActions,
    editors: PanelEditors,
    narrow: boolean,
): GuiChild {
    const children: GuiChild[] = [
        ui.text("Compress out of band", { size: 14, weight: "bold", color: "text-strong" }),
        ui.text(
            "Runs inside the DCP plugin process. This panel sends at most a 240-second run, never queues or retries, and cannot cancel a run once it starts. The host's own compaction action is separate.",
            { w: "full", size: 11, color: "text-weak", wrap: true },
        ),
    ]
    if (oob.blockedText !== null) {
        children.push(
            ui.text(oob.blockedText, {
                w: "full",
                size: 11,
                color: "status-warning",
                wrap: true,
            }),
        )
    }
    children.push(
        ui.field({
            key: "oob-instruction",
            w: "full",
            minW: 0,
            shrink: true,
            editor: editors.instruction,
            label: "Instruction (optional)",
            placeholder: "Instruction for the compression agent",
            disabled: oob.inputsDisabled,
        }),
        ui.field({
            key: "oob-timeout",
            w: "full",
            minW: 0,
            shrink: true,
            editor: editors.timeout,
            label: `Timeout in seconds (${MIN_OOB_TIMEOUT_SECONDS}–${MAX_OOB_TIMEOUT_SECONDS})`,
            disabled: oob.inputsDisabled,
            invalid: oob.inputError !== null,
        }),
    )
    if (oob.inputError !== null) {
        children.push(
            ui.text(oob.inputError, {
                w: "full",
                size: 11,
                color: "status-danger",
                wrap: true,
            }),
        )
    }
    const buttons: GuiChild[] = [
        ui.button({
            key: "oob-preview",
            text: "Preview",
            variant: "neutral",
            size: "small",
            disabled: !oob.canPreview,
            onPress: () => {
                void actions.previewOob()
            },
        }),
    ]
    if (oob.confirmPending) {
        buttons.push(
            ui.button({
                key: "oob-confirm-back",
                text: "Back",
                variant: "ghost",
                size: "small",
                onPress: () => {
                    actions.cancelOobConfirm()
                },
            }),
            ui.button({
                key: "oob-confirm",
                text: "Confirm run",
                variant: "danger",
                size: "small",
                disabled: !oob.canRun,
                onPress: () => {
                    void actions.runOob()
                },
            }),
        )
    } else {
        buttons.push(
            ui.button({
                key: "oob-run",
                text: "Run compression",
                variant: "primary",
                size: "small",
                disabled: !oob.canRequestRun,
                onPress: () => {
                    actions.requestOobRun()
                },
            }),
        )
    }
    children.push(
        ui.row({ w: "full", minW: 0, shrink: true, gap: 8, align: "center", wrap: true }, buttons),
    )
    if (oob.previewPending) {
        children.push(ui.text("Resolving the compression plan…", { size: 11, color: "text-muted" }))
    }
    if (oob.preview !== null) {
        children.push(
            ui.col({ key: "oob-preview-details", w: "full", minW: 0, shrink: true, gap: 4 }, [
                ui.text("Preview only — nothing has run yet.", {
                    w: "full",
                    size: 11,
                    color: "text-weak",
                    wrap: true,
                }),
                ui.text(`Resolved instruction: ${oob.preview.instruction}`, {
                    w: "full",
                    size: 11,
                    color: "text-base",
                    wrap: true,
                }),
                ui.text(`Timeout: ${oob.preview.timeout}`, {
                    size: 11,
                    color: "text-base",
                }),
                ui.text(`Projected context before: ${oob.preview.before}`, {
                    size: 11,
                    color: "text-base",
                }),
                ui.text(oob.preview.permissionText, {
                    w: "full",
                    size: 11,
                    color: oob.preview.permission === "allow" ? "text-weak" : "status-warning",
                    wrap: true,
                }),
            ]),
        )
    }
    if (oob.previewFailure !== null) {
        children.push(
            ui.text(oob.previewFailure.message, {
                w: "full",
                size: 11,
                color: oob.previewFailure.tone === "warning" ? "status-warning" : "status-danger",
                wrap: true,
            }),
        )
    }
    if (oob.runPending) {
        children.push(
            ui.progressBar({
                key: "oob-progress",
                w: "full",
                minW: 0,
                indeterminate: true,
                tone: "accent",
                height: 6,
                label: "Out-of-band compression running",
            }),
            ui.text(
                "Compression is running. No phase or round detail is streamed, and this panel cannot cancel the run.",
                { w: "full", size: 11, color: "text-weak", wrap: true },
            ),
        )
    }
    if (oob.failure !== null) {
        children.push(
            ui.text(oob.failure.message, {
                w: "full",
                size: 11,
                color: oob.failure.tone === "warning" ? "status-warning" : "status-danger",
                wrap: true,
            }),
        )
    }
    if (oob.result !== null) {
        children.push(renderOobResult(ui, oob.result))
    }
    return ui.col(
        {
            key: "oob-card",
            w: "full",
            minW: 0,
            shrink: true,
            pad: narrow ? 8 : 12,
            gap: 8,
            fill: "surface-1",
            border: "border-base",
            borderWidth: 1,
            radius: 6,
        },
        children,
    )
}

function renderAllTime(
    ui: GuiUi,
    allTime: StatsViewModel["allTime"],
    open: boolean,
    actions: PanelActions,
    narrow: boolean,
): GuiChild {
    return ui.collapsible(
        {
            key: "all-time",
            w: "full",
            minW: 0,
            shrink: true,
            title: "All-time DCP stats",
            open,
            onToggle: (event: ToggleEvent) => {
                void actions.setAllTimeOpen(event.open === true)
            },
        },
        [
            ui.col({ w: "full", minW: 0, shrink: true, gap: 4, pad: narrow ? 4 : 0 }, [
                renderStatRow(ui, "Estimated tokens pruned", allTime.tokens),
                renderStatRow(ui, "Tools pruned", allTime.tools),
                renderStatRow(ui, "Messages pruned", allTime.messages),
                renderStatRow(ui, "Sessions with recorded pruning", allTime.sessions),
            ]),
        ],
    )
}

function renderLoading(ui: GuiUi, text: string, narrow: boolean): GuiChild {
    return ui.box(
        {
            key: "panel-loading",
            w: "full",
            minW: 0,
            shrink: true,
            pad: narrow ? 8 : 12,
            radius: 6,
            fill: "surface-1",
            border: "border-base",
            borderWidth: 1,
        },
        [ui.text(text, { w: "full", size: 12, color: "text-weak", wrap: true })],
    )
}

function renderHeader(
    ui: GuiUi,
    view: PanelViewModel,
    actions: PanelActions,
    narrow: boolean,
): GuiChild {
    const titleChildren: GuiChild[] = [
        ui.text("DCP", {
            size: 16,
            weight: "bold",
            color: "text-strong",
            minW: 0,
            shrink: true,
            noWrap: true,
            truncate: true,
        }),
    ]
    if (view.header.badge !== null) {
        titleChildren.push(
            ui.badge({ text: view.header.badge.text, variant: view.header.badge.tone }),
        )
    }
    const headerChildren: GuiChild[] = [
        ui.row({ minW: 0, shrink: true, gap: 8, align: "center", wrap: true }, titleChildren),
    ]
    if (!narrow && view.header.secondary !== null) {
        headerChildren.push(
            ui.text(view.header.secondary, {
                w: "full",
                size: 11,
                color: "text-weak",
                mono: true,
                minW: 0,
                shrink: true,
                noWrap: true,
                truncate: true,
            }),
        )
    }
    return ui.row(
        { w: "full", minW: 0, shrink: true, justify: "between", align: "center", gap: 8 },
        [
            ui.col({ minW: 0, shrink: true, grow: 1, gap: 4 }, headerChildren),
            ui.button({
                text: "Refresh",
                variant: "neutral",
                size: "small",
                disabled: !view.canRefresh,
                onPress: () => {
                    void actions.refresh()
                },
            }),
        ],
    )
}

function renderDataBody(
    ui: GuiUi,
    body: Extract<PanelViewModel["body"], { kind: "data" }>,
    view: PanelViewModel,
    actions: PanelActions,
    editors: PanelEditors,
    narrow: boolean,
): GuiChild[] {
    const children: GuiChild[] = []
    if (body.compressionNote !== null) {
        children.push(
            renderMessage(
                ui,
                { tone: "warning", text: body.compressionNote },
                narrow,
                "compression-note",
            ),
        )
    }
    if (body.emptyMessage !== null) {
        children.push(
            renderMessage(ui, { tone: "neutral", text: body.emptyMessage }, narrow, "empty-data"),
        )
    }
    children.push(renderContextCard(ui, body.context, narrow))
    children.push(renderStatsCard(ui, body.stats, narrow))
    children.push(renderManualCard(ui, body.manual, actions, narrow))
    children.push(renderOobCard(ui, body.oob, actions, editors, narrow))
    children.push(renderAllTime(ui, body.stats.allTime, view.allTimeOpen, actions, narrow))
    return children
}

export function renderPanel(
    ui: GuiUi,
    view: PanelViewModel,
    actions: PanelActions,
    editors: PanelEditors,
    width: number,
): GuiNode {
    const narrow = width < 280
    const children: GuiChild[] = [renderHeader(ui, view, actions, narrow)]
    if (view.staleLabel !== null) {
        children.push(
            ui.text(view.staleLabel, {
                w: "full",
                size: 11,
                color: "status-warning",
                wrap: true,
            }),
        )
    }
    if (view.notice !== null) {
        children.push(renderMessage(ui, view.notice, narrow, "panel-notice"))
    }
    if (view.agentWarning !== null) {
        children.push(
            renderMessage(
                ui,
                { tone: "warning", text: view.agentWarning },
                narrow,
                "agent-warning",
            ),
        )
    }
    switch (view.body.kind) {
        case "loading":
            children.push(renderLoading(ui, view.body.text, narrow))
            break
        case "message":
            children.push(renderMessage(ui, view.body, narrow, "panel-message"))
            break
        case "data":
            children.push(...renderDataBody(ui, view.body, view, actions, editors, narrow))
            break
    }
    return ui.col(
        {
            key: "dcp-panel",
            w: "full",
            h: "full",
            minW: 0,
            shrink: true,
            fill: "bg-base",
            scrollY: true,
            pad: narrow ? 10 : 16,
            gap: narrow ? 8 : 12,
        },
        children,
    )
}
