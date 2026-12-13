import type { BoxRenderable, ScrollBoxRenderable } from "@opentui/core"
import type { JSX } from "solid-js"
import { resolveElementFactory } from "./element"
import { pct } from "./format"
import { frameAvailableHeight, progressBarWidths, resizeBodyHeight } from "./view-model"
import type { ElementFactory, Theme, ThemeColor, ViewApi } from "./types"

export function DcpFrame(
    props: {
        api: ViewApi
        title?: string
        eyebrow: string
        children: JSX.Element
        onBack?: () => void
    },
    create?: ElementFactory,
) {
    const render = resolveElementFactory(create)
    const theme = props.api.theme.current
    let body: ScrollBoxRenderable | undefined
    let inner: BoxRenderable | undefined

    function available() {
        return frameAvailableHeight(props.api.renderer.height)
    }
    function resize() {
        if (body) body.height = resizeBodyHeight(inner?.height, available())
    }
    function release() {
        props.api.renderer.off("resize", resize)
    }

    const title = props.title
        ? render("text", {
              fg: theme.text,
              children: render("b", { children: props.title }),
          })
        : null

    return render("box", {
        paddingLeft: 3,
        paddingRight: 3,
        paddingBottom: 1,
        gap: 1,
        children: [
            render("box", {
                flexDirection: "row",
                justifyContent: "space-between",
                children: [
                    render("box", {
                        flexDirection: "column",
                        children: [
                            render("text", {
                                fg: theme.primary,
                                children: render("b", { children: props.eyebrow }),
                            }),
                            title,
                        ],
                    }),
                    render("text", {
                        fg: theme.textMuted,
                        onMouseUp: () => props.api.ui.dialog.clear(),
                        children: "esc",
                    }),
                ],
            }),
            render("box", { height: 1, border: ["bottom"], borderColor: theme.borderSubtle }),
            render("scrollbox", {
                height: available(),
                scrollY: true,
                ref: (element: ScrollBoxRenderable) => {
                    body = element
                    // Use the host renderer rather than a separate OpenTUI/Solid context.
                    props.api.renderer.on("resize", resize)
                    element.once("destroyed", release)
                    resize()
                },
                children: render("box", {
                    ref: (element: BoxRenderable) => {
                        inner = element
                    },
                    onSizeChange: resize,
                    children: props.children,
                }),
            }),
            render("box", {
                flexDirection: "row",
                justifyContent: "space-between",
                paddingTop: 1,
                children: [
                    props.onBack
                        ? FooterButton(
                              {
                                  theme,
                                  label: "back",
                                  variant: "muted",
                                  onClick: props.onBack,
                              },
                              render,
                          )
                        : render("box", {}),
                    FooterButton(
                        {
                            theme,
                            label: "close",
                            variant: "primary",
                            onClick: () => props.api.ui.dialog.clear(),
                        },
                        render,
                    ),
                ],
            }),
        ],
    })
}

function FooterButton(
    props: {
        theme: Theme
        label: string
        variant: "muted" | "primary"
        onClick: () => void
    },
    render: ElementFactory,
) {
    const primary = props.variant === "primary"
    return render("box", {
        paddingLeft: 2,
        paddingRight: 2,
        backgroundColor: primary ? props.theme.primary : props.theme.backgroundElement,
        onMouseUp: props.onClick,
        children: render("text", {
            fg: primary ? props.theme.selectedListItemText : props.theme.text,
            children: props.label,
        }),
    })
}

export function Card(
    props: { theme: Theme; title: string; children: JSX.Element },
    create?: ElementFactory,
) {
    const render = resolveElementFactory(create)
    const accent = props.theme.primary
    return render("box", {
        flexDirection: "column",
        paddingLeft: 2,
        paddingRight: 2,
        paddingTop: 1,
        paddingBottom: 1,
        backgroundColor: props.theme.backgroundElement,
        border: ["left"],
        borderColor: accent,
        gap: 1,
        children: [
            render("text", { fg: accent, children: render("b", { children: props.title }) }),
            props.children,
        ],
    })
}

export function Metric(
    props: { theme: Theme; label: string; value: string; hint?: string },
    create?: ElementFactory,
) {
    const render = resolveElementFactory(create)
    return render("box", {
        flexDirection: "row",
        gap: 2,
        children: [
            render("box", {
                width: 24,
                children: render("text", { fg: props.theme.textMuted, children: props.label }),
            }),
            render("box", {
                flexDirection: "row",
                gap: 1,
                flexGrow: 1,
                children: [
                    render("text", {
                        fg: props.theme.text,
                        children: render("b", { children: props.value }),
                    }),
                    props.hint
                        ? render("text", { fg: props.theme.textMuted, children: props.hint })
                        : null,
                ],
            }),
        ],
    })
}

export function Progress(
    props: {
        theme: Theme
        label: string
        value: number
        total: number
        color: ThemeColor
        detail: string
    },
    create?: ElementFactory,
) {
    const render = resolveElementFactory(create)
    const { filled, empty } = progressBarWidths(props.value, props.total, 32)
    return render("box", {
        flexDirection: "column",
        gap: 0,
        children: [
            render("box", {
                flexDirection: "row",
                gap: 2,
                children: [
                    render("box", {
                        width: 20,
                        children: render("text", {
                            fg: props.theme.text,
                            children: props.label,
                        }),
                    }),
                    render("box", {
                        flexDirection: "row",
                        gap: 1,
                        flexGrow: 1,
                        children: [
                            render("text", {
                                fg: props.theme.text,
                                children: render("b", { children: pct(props.value, props.total) }),
                            }),
                            render("text", {
                                fg: props.theme.textMuted,
                                children: props.detail,
                            }),
                        ],
                    }),
                ],
            }),
            render("box", {
                flexDirection: "row",
                children: [
                    render("text", {
                        fg: props.theme[props.color],
                        children: "█".repeat(filled),
                    }),
                    render("text", {
                        fg: props.theme.borderSubtle,
                        children: "░".repeat(empty),
                    }),
                ],
            }),
        ],
    })
}

export function PromptRow(
    props: { theme: Theme; command: string; description: string; accent?: ThemeColor },
    create?: ElementFactory,
) {
    const render = resolveElementFactory(create)
    const accent = props.theme[props.accent ?? "accent"]
    return render("box", {
        flexDirection: "row",
        gap: 2,
        children: [
            render("box", {
                width: 22,
                children: render("text", {
                    fg: accent,
                    children: render("b", { children: props.command }),
                }),
            }),
            render("box", {
                flexGrow: 1,
                children: render("text", {
                    fg: props.theme.text,
                    children: props.description,
                }),
            }),
        ],
    })
}

export function StatusPill(
    props: { theme: Theme; label: string; value: string; accent: ThemeColor },
    create?: ElementFactory,
) {
    const render = resolveElementFactory(create)
    const accent = props.theme[props.accent]
    return render("box", {
        flexDirection: "row",
        justifyContent: "space-between",
        paddingLeft: 1,
        paddingRight: 1,
        children: [
            render("box", {
                width: 22,
                children: render("text", {
                    fg: props.theme.primary,
                    children: render("b", { children: props.label }),
                }),
            }),
            render("text", {
                fg: accent,
                children: render("b", { children: props.value }),
            }),
        ],
    })
}

export function ActionRow(
    props: { theme: Theme; title: string; detail: string; onClick: () => void },
    create?: ElementFactory,
) {
    const render = resolveElementFactory(create)
    const accent = props.theme.primary
    return render("box", {
        flexDirection: "row",
        justifyContent: "space-between",
        paddingLeft: 1,
        paddingRight: 1,
        onMouseUp: props.onClick,
        children: [
            render("box", {
                flexDirection: "row",
                gap: 2,
                children: [
                    render("box", {
                        width: 12,
                        children: render("text", {
                            fg: accent,
                            children: render("b", { children: props.title }),
                        }),
                    }),
                    render("text", { fg: props.theme.text, children: props.detail }),
                ],
            }),
            render("box", {
                paddingLeft: 2,
                paddingRight: 2,
                backgroundColor: accent,
                children: render("text", {
                    fg: props.theme.selectedListItemText,
                    children: "open",
                }),
            }),
        ],
    })
}
