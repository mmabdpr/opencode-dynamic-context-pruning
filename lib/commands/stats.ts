/**
 * DCP Stats command handler.
 * Shows pruning statistics for the current session and all-time totals.
 */

import type { Logger } from "../logger"
import type { PruneMessagesState, SessionState, WithParts } from "../state"
import { sendIgnoredMessage } from "../ui/notification"
import { formatTokenCount } from "../ui/utils"
import {
    loadAllSessionStats,
    type AggregatedStats,
    type StorageOptions,
} from "../state/persistence"
import { getCurrentParams } from "../token-utils"

export interface StatsCommandContext {
    client: any
    state: SessionState
    logger: Logger
    sessionId: string
    messages: WithParts[]
    /** Storage seam for unit tests; defaults to the real filesystem. */
    storage?: StorageOptions
    /** Defer read-only all-time scan and output until after session serial work. */
    deferAfterSerial?: (task: () => Promise<void>) => void
}

export interface SessionStatsSummary {
    sessionTokens: number
    sessionSummaryTokens: number
    sessionTools: number
    sessionMessages: number
    sessionDurationMs: number
}

export interface StatsReport extends SessionStatsSummary {
    allTime: AggregatedStats
}

export function formatStatsMessage(
    sessionTokens: number,
    sessionSummaryTokens: number,
    sessionTools: number,
    sessionMessages: number,
    sessionDurationMs: number,
    allTime: AggregatedStats,
): string {
    const lines: string[] = []

    lines.push("╭───────────────────────────────────────────────────────────╮")
    lines.push("│                    DCP Statistics                         │")
    lines.push("╰───────────────────────────────────────────────────────────╯")
    lines.push("")
    lines.push("Compression:")
    lines.push("─".repeat(60))
    lines.push(
        `  Tokens in|out:    ~${formatTokenCount(sessionTokens)} | ~${formatTokenCount(sessionSummaryTokens)}`,
    )
    lines.push(`  Ratio:            ${formatCompressionRatio(sessionTokens, sessionSummaryTokens)}`)
    lines.push(`  Time:             ${formatCompressionTime(sessionDurationMs)}`)
    lines.push(`  Messages:         ${sessionMessages}`)
    lines.push(`  Tools:            ${sessionTools}`)
    lines.push("")
    lines.push("All-time:")
    lines.push("─".repeat(60))
    lines.push(`  Tokens saved:    ~${formatTokenCount(allTime.totalTokens)}`)
    lines.push(`  Tools pruned:     ${allTime.totalTools}`)
    lines.push(`  Messages pruned:  ${allTime.totalMessages}`)
    lines.push(`  Sessions:         ${allTime.sessionCount}`)

    return lines.join("\n")
}

function formatCompressionRatio(inputTokens: number, outputTokens: number): string {
    if (inputTokens <= 0) {
        return "0:1"
    }

    if (outputTokens <= 0) {
        return "∞:1"
    }

    const ratio = Math.max(1, Math.round(inputTokens / outputTokens))
    return `${ratio}:1`
}

function formatCompressionTime(ms: number): string {
    const safeMs = Math.max(0, Math.round(ms))
    if (safeMs < 1000) {
        return `${safeMs} ms`
    }

    const totalSeconds = safeMs / 1000
    if (totalSeconds < 60) {
        return `${totalSeconds.toFixed(1)} s`
    }

    const wholeSeconds = Math.floor(totalSeconds)
    const hours = Math.floor(wholeSeconds / 3600)
    const minutes = Math.floor((wholeSeconds % 3600) / 60)
    const seconds = wholeSeconds % 60

    if (hours > 0) {
        return `${hours}h ${minutes}m ${seconds}s`
    }

    return `${minutes}m ${seconds}s`
}

export async function handleStatsCommand(ctx: StatsCommandContext): Promise<void> {
    const { client, state, logger, sessionId, messages, storage, deferAfterSerial } = ctx
    const summary = captureSessionStats(state)

    const finish = async () => {
        const allTime = await loadAllSessionStats(logger, storage)
        const report = mergeStatsReport(summary, allTime)
        const message = formatStatsMessage(
            report.sessionTokens,
            report.sessionSummaryTokens,
            report.sessionTools,
            report.sessionMessages,
            report.sessionDurationMs,
            report.allTime,
        )

        const params = getCurrentParams(state, messages, logger)
        await sendIgnoredMessage(client, sessionId, message, params, logger)

        logger.info("Stats command executed", {
            sessionTokens: report.sessionTokens,
            sessionSummaryTokens: report.sessionSummaryTokens,
            sessionTools: report.sessionTools,
            sessionMessages: report.sessionMessages,
            sessionDurationMs: report.sessionDurationMs,
            allTimeTokens: report.allTime.totalTokens,
            allTimeTools: report.allTime.totalTools,
            allTimeMessages: report.allTime.totalMessages,
        })
    }

    if (deferAfterSerial) {
        deferAfterSerial(finish)
        return
    }

    await finish()
}

interface DurationEntry {
    displayId: number
    durationMs: number
}

/**
 * Sum active compression durations using the same grouping and ordering as
 * `getActiveCompressionTargets` without building targets: range blocks clamp
 * individually at zero, message runs take one zero-seeded maximum per runId,
 * and entries sum in legacy display-ID order.
 */
function activeCompressionDurationMs(messagesState: PruneMessagesState): number {
    const entries: DurationEntry[] = []
    const messageRuns = new Map<number, DurationEntry>()

    for (const blockId of messagesState.activeBlockIds) {
        const block = messagesState.blocksById.get(blockId)
        if (!block || !block.active) {
            continue
        }
        if (block.mode === "message") {
            const existing = messageRuns.get(block.runId)
            if (existing) {
                existing.displayId = Math.min(existing.displayId, block.blockId)
                existing.durationMs = Math.max(existing.durationMs, block.durationMs)
                continue
            }
            messageRuns.set(block.runId, {
                displayId: block.blockId,
                durationMs: Math.max(0, block.durationMs),
            })
            continue
        }
        entries.push({
            displayId: block.blockId,
            durationMs: Math.max(0, block.durationMs),
        })
    }

    for (const entry of messageRuns.values()) {
        entries.push(entry)
    }
    entries.sort((a, b) => a.displayId - b.displayId)

    let totalDurationMs = 0
    for (const entry of entries) {
        totalDurationMs += entry.durationMs
    }
    return totalDurationMs
}

export function captureSessionStats(state: SessionState): SessionStatsSummary {
    const sessionTokens = state.stats.totalPruneTokens
    const sessionSummaryTokens = Array.from(state.prune.messages.blocksById.values()).reduce(
        (total, block) => (block.active ? total + block.summaryTokens : total),
        0,
    )
    const sessionDurationMs = activeCompressionDurationMs(state.prune.messages)

    const prunedToolIds = new Set<string>(state.prune.tools.keys())
    for (const block of state.prune.messages.blocksById.values()) {
        if (block.active) {
            for (const toolId of block.effectiveToolIds) {
                prunedToolIds.add(toolId)
            }
        }
    }
    const sessionTools = prunedToolIds.size

    let sessionMessages = 0
    for (const entry of state.prune.messages.byMessageId.values()) {
        if (entry.activeBlockIds.length > 0) {
            sessionMessages++
        }
    }

    return {
        sessionTokens,
        sessionSummaryTokens,
        sessionTools,
        sessionMessages,
        sessionDurationMs,
    }
}

export function mergeStatsReport(
    summary: SessionStatsSummary,
    allTime: AggregatedStats,
): StatsReport {
    return {
        sessionTokens: summary.sessionTokens,
        sessionSummaryTokens: summary.sessionSummaryTokens,
        sessionTools: summary.sessionTools,
        sessionMessages: summary.sessionMessages,
        sessionDurationMs: summary.sessionDurationMs,
        allTime,
    }
}

export async function buildStatsReport(
    state: SessionState,
    logger: Logger,
    storage?: StorageOptions,
): Promise<StatsReport> {
    const summary = captureSessionStats(state)

    // All-time stats from storage files
    const allTime = await loadAllSessionStats(logger, storage)

    return mergeStatsReport(summary, allTime)
}
