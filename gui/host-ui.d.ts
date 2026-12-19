// Type-only surface for the host-provided Desktop UI module (`@opencode/ui`).
//
// Contract: 1.22. Only the node factories the panel renderer uses are listed,
// transcribed on 2026-12-18 from the host's generated declarations:
//   https://opencode.ai/docs/build/plugins/gui
//   https://raw.githubusercontent.com/anomalyco/opencode/dev/packages/desktop/plugins/types/ui.d.ts
// The prop and event shapes live in gui/host-plugin.d.ts.
// tests/gui-host-contract.test.ts keeps this factory list in sync with
// gui/render.ts. No @opencode/ui typings package is installed locally; README
// records the remaining caveat.

interface UiLibrary {
    /** A container with no direction of its own: children stack on top of each other. */
    box(props: UiBoxProps, children?: UiNode[]): UiNode
    /** A horizontal stack. */
    row(props: UiBoxProps, children?: UiNode[]): UiNode
    /** A vertical stack. */
    col(props: UiBoxProps, children?: UiNode[]): UiNode
    /** Text. */
    text(content: string | number, props?: UiTextProps): UiNode
    /** Desktop's compact badge. */
    badge(props: UiBadgeProps): UiNode
    /** The app's own button. */
    button(props: UiButtonProps): UiNode
    /** The app's own switch. */
    switch(props: UiSwitchProps): UiNode
    /** The app's own text field. */
    field(props: UiFieldProps): UiNode
    /** A themed linear progress track. */
    progressBar(props: UiProgressBarProps): UiNode
    /** An expandable disclosure section. */
    collapsible(props: UiCollapsibleProps, children?: UiNode[]): UiNode
}

declare const ui: UiLibrary
export = ui
