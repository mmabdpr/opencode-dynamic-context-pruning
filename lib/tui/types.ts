import type { Plugin } from "@opencode/plugin/tui"
import type { buildStatsReport } from "../commands/stats"

type Color = Plugin.Context["theme"]["text"]["default"]

/**
 * Element factory injected into every view. Production resolves it to the
 * OpenTUI JSX runtime; unit tests resolve it to a recording fake so component
 * branches and event handlers can be exercised without a native renderer.
 */
export type ElementFactory = (type: string, props: Record<string, any>) => any

export type Theme = {
    primary: Color
    accent: Color
    text: Color
    textMuted: Color
    background: Color
    backgroundElement: Color
    borderSubtle: Color
    selectedListItemText: Color
    success: Color
    warning: Color
    error: Color
}
export type ThemeColor = keyof Theme
export type ViewApi = {
    theme: { readonly current: Theme }
    renderer: Pick<Plugin.Context["renderer"], "height" | "on" | "off">
    ui: { dialog: { clear(): void } }
}
export type StatsReport = Awaited<ReturnType<typeof buildStatsReport>>
