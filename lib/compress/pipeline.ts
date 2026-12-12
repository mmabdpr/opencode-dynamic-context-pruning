import type { WithParts } from "../state"
import { ensureSessionInitialized, refreshManualMode } from "../state"
import { saveSessionState } from "../state/persistence"
import { assignMessageRefs } from "../message-ids"
import { isIgnoredUserMessage } from "../messages/query"
import { deduplicate, purgeErrors } from "../strategies"
import { getCurrentParams, getCurrentTokenUsage } from "../token-utils"
import { sendCompressNotification } from "../ui/notification"
import type { ToolContext } from "./types"
import { buildSearchContext, fetchSessionMessages } from "./search"
import { scopeCompressionMessages } from "./context-window"
import type { SearchContext } from "./types"
import { applyPendingCompressionDurations } from "./timing"

interface RunContext {
    ask(input: {
        permission: string
        patterns: string[]
        always: string[]
        metadata: Record<string, unknown>
    }): Promise<void>
    metadata(input: { title: string }): void
    sessionID: string
}

export interface NotificationEntry {
    blockId: number
    runId: number
    summary: string
    summaryTokens: number
}

export interface PreparedSession {
    rawMessages: WithParts[]
    searchContext: SearchContext
}

export async function prepareSession(
    ctx: ToolContext,
    toolCtx: RunContext,
    title: string,
): Promise<PreparedSession> {
    await refreshManualMode(
        ctx.state,
        toolCtx.sessionID,
        ctx.logger,
        ctx.config.manualMode.enabled,
        ctx.storage,
    )

    if (
        ctx.state.manualMode &&
        ctx.state.manualMode !== "compress-pending" &&
        !ctx.state.manualModeBypass
    ) {
        throw new Error(
            "Manual mode: compress blocked. Do not retry until `<compress triggered manually>` appears in user context.",
        )
    }

    await toolCtx.ask({
        permission: "compress",
        patterns: ["*"],
        always: ["*"],
        metadata: {},
    })

    toolCtx.metadata({ title })

    const rawMessages = ctx.fetchSessionMessages
        ? await ctx.fetchSessionMessages(toolCtx.sessionID)
        : await fetchSessionMessages(ctx.client, toolCtx.sessionID)

    await ensureSessionInitialized(
        ctx.client,
        ctx.state,
        toolCtx.sessionID,
        ctx.logger,
        rawMessages,
        ctx.config.manualMode.enabled,
        ctx.storage,
    )

    assignMessageRefs(ctx.state, rawMessages)

    deduplicate(ctx.state, ctx.logger, ctx.config, rawMessages)
    purgeErrors(ctx.state, ctx.logger, ctx.config, rawMessages)

    const scopedMessages = scopeCompressionMessages(ctx.state, rawMessages, ctx.activeMessageIds)

    return {
        rawMessages,
        searchContext: buildSearchContext(ctx.state, scopedMessages),
    }
}

export async function finalizeSession(
    ctx: ToolContext,
    toolCtx: RunContext,
    rawMessages: WithParts[],
    entries: NotificationEntry[],
    batchTopic: string | undefined,
): Promise<void> {
    if (ctx.state.manualMode === "compress-pending") {
        ctx.state.manualMode = false
        await refreshManualMode(
            ctx.state,
            toolCtx.sessionID,
            ctx.logger,
            ctx.config.manualMode.enabled,
            ctx.storage,
        )
    }
    // A suspended write may resume after the run timed out or the lock moved
    // to another process. Re-check ownership before the commit, then validate
    // the exact target again: a target that left this workspace belongs to
    // another process, so this process must not save over it.
    ctx.assertOwnership?.()
    if (ctx.validateTarget) {
        await ctx.validateTarget(toolCtx.sessionID)
    }
    applyPendingCompressionDurations(ctx.state)
    try {
        await saveSessionState(ctx.state, ctx.logger, undefined, ctx.storage)
    } catch (error) {
        // If the write was cancelled because ownership moved, surface the
        // typed revocation instead of the transport's abort error.
        ctx.assertOwnership?.()
        ctx.onPersistenceError?.(error)
        throw error
    }

    const params = getCurrentParams(ctx.state, rawMessages, ctx.logger)
    const sessionMessageIds = rawMessages
        .filter((msg) => !isIgnoredUserMessage(msg))
        .map((msg) => msg.info.id)

    await sendCompressNotification(
        ctx.client,
        ctx.logger,
        ctx.config,
        ctx.state,
        toolCtx.sessionID,
        entries,
        batchTopic,
        sessionMessageIds,
        params,
    )
}
