import type { Plugin } from "@opencode/plugin/tui"
import type { buildStatsReport } from "../commands/stats"

type Color = Plugin.Context["theme"]["text"]["default"]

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
