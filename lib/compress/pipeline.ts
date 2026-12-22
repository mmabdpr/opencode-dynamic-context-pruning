import type { SessionState, WithParts } from "../state"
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

function assertManualModeAllowsCompression(
    state: SessionState,
    manualModeBypass: boolean | undefined,
): void {
    if (state.manualMode && state.manualMode !== "compress-pending" && !manualModeBypass) {
        throw new Error(
            "Manual mode: compress blocked. Do not retry until `<compress triggered manually>` appears in user context.",
        )
    }
}

export async function prepareSession(
    ctx: ToolContext,
    toolCtx: RunContext,
    title: string,
): Promise<PreparedSession> {
    assertManualModeAllowsCompression(ctx.state, ctx.manualModeBypass)

    const rawMessages = ctx.fetchSessionMessages
        ? await ctx.fetchSessionMessages(toolCtx.sessionID)
        : await fetchSessionMessages(ctx.client, toolCtx.sessionID)

    const baseline = await ensureSessionInitialized(
        ctx.client,
        ctx.state,
        toolCtx.sessionID,
        ctx.logger,
        rawMessages,
        ctx.config.manualMode.enabled,
        ctx.storage,
    )

    await refreshManualMode(
        ctx.state,
        toolCtx.sessionID,
        ctx.logger,
        ctx.config.manualMode.enabled,
        ctx.storage,
        baseline,
    )

    assertManualModeAllowsCompression(ctx.state, ctx.manualModeBypass)

    await toolCtx.ask({
        permission: "compress",
        patterns: ["*"],
        always: ["*"],
        metadata: {},
    })

    toolCtx.metadata({ title })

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
    stagedState?: SessionState,
): Promise<void> {
    // A suspended write may resume after the run timed out or the lock moved
    // to another process. No shared state (including the manual-mode marker)
    // may change until ownership is proven, and the exact target must still be
    // this workspace immediately before publication.
    ctx.assertOwnership?.()
    if (ctx.validateTarget) {
        await ctx.validateTarget(toolCtx.sessionID)
    }
    ctx.assertOwnership?.()
    // Out-of-band writers build their changes on a clone and publish them only
    // here, under the ownership token, so a lost run cannot leak half-applied
    // state into the shared object an ordinary tool is also using.
    if (stagedState) {
        // A user may have toggled manual mode while this write was suspended.
        // The shared value is authoritative; never restore the clone's older
        // copy over it.
        stagedState.manualMode = ctx.state.manualMode
        Object.assign(ctx.state, stagedState)
    }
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
    applyPendingCompressionDurations(ctx.state)
    const storage = ctx.assertOwnership
        ? {
              ...ctx.storage,
              assertOwnership: () => {
                  ctx.storage?.assertOwnership?.()
                  ctx.assertOwnership?.()
              },
          }
        : ctx.storage
    try {
        await saveSessionState(ctx.state, ctx.logger, undefined, storage)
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
