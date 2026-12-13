import type { analyzeContextTokens } from "../commands/context"
import type { ThemeColor } from "./types"

// header (1-2) + divider (1) + footer (2) + gaps (3) + bottom padding (1)
const FRAME_OVERHEAD = 9

/**
 * Scrollable body height for the current renderer height. The dialog never
 * claims more than three quarters of the terminal and always leaves room for
 * the frame chrome.
 */
export function frameAvailableHeight(rendererHeight: number): number {
    return Math.max(10, rendererHeight - Math.floor(rendererHeight / 4) - 2) - FRAME_OVERHEAD
}

/**
 * Height a rendered body may occupy. A measured inner height wins unless it is
 * zero, and the body never grows past the available viewport.
 */
export function resizeBodyHeight(innerHeight: number | undefined, available: number): number {
    const measured = innerHeight || available
    return Math.min(measured, available)
}

export function progressBarWidths(
    value: number,
    total: number,
    width: number,
): { filled: number; empty: number } {
    const filled = total > 0 ? Math.max(0, Math.round((value / total) * width)) : 0
    return { filled, empty: Math.max(0, width - filled) }
}

export interface BreakdownRow {
    label: string
    value: number
}

export function breakdownTotal(breakdown: ReturnType<typeof analyzeContextTokens>): number {
    return Math.max(0, breakdown.liveTotal)
}

export function activePrunedCount(breakdown: ReturnType<typeof analyzeContextTokens>): number {
    return breakdown.prunedToolCount + breakdown.prunedMessageCount
}

export function contextSystemLabel(known: boolean): string {
    return known ? "System" : "System (unknown)"
}

export function contextBreakdownRows(
    breakdown: ReturnType<typeof analyzeContextTokens>,
): BreakdownRow[] {
    const rows: BreakdownRow[] = [
        { label: contextSystemLabel(breakdown.systemKnown), value: breakdown.system },
        { label: "User", value: breakdown.user },
        { label: "Assistant", value: breakdown.assistant },
        { label: `Tools (${breakdown.toolsInContextCount})`, value: breakdown.tools },
    ]
    if (breakdown.summaries > 0) {
        rows.push({ label: "Summaries", value: breakdown.summaries })
    }
    return rows
}

export interface PanelView {
    version: string
    commit: string
    canCompress: boolean
    compressionLabel: string
    compressionAccent: ThemeColor
    blockedReason: string
    manualTrack: ThemeColor
    manualGlyph: string
}

export function manualToggleView(enabled: boolean): { track: ThemeColor; glyph: string } {
    return {
        track: enabled ? "success" : "error",
        glyph: enabled ? "   ■" : "■   ",
    }
}

export function panelView(input: {
    version?: string
    commit?: string
    canCompress: boolean
    blockedReason?: string
    manualMode: boolean
}): PanelView {
    const toggle = manualToggleView(input.manualMode)
    return {
        version: input.version ?? "unknown",
        commit: input.commit ?? "unknown",
        canCompress: input.canCompress,
        compressionLabel: input.canCompress ? "enabled" : "disabled",
        compressionAccent: input.canCompress ? "success" : "warning",
        blockedReason: input.blockedReason ?? "Compression is denied by permissions.",
        manualTrack: toggle.track,
        manualGlyph: toggle.glyph,
    }
}
