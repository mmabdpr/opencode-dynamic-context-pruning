import { z, type ToolDescriptor, type ToolExecutionContext } from "./tool-spec"
import type { ToolContext } from "./types"
import { countTokens } from "../token-utils"
import { rangeFormat } from "../prompts/extensions/tool"
import { formatMessageRef, formatBlockRef, type IdFormat } from "../message-ids"
import { finalizeSession, prepareSession, type NotificationEntry } from "./pipeline"
import {
    appendProtectedPromptInfo,
    appendProtectedTools,
    appendProtectedUserMessages,
} from "./protected-content"
import {
    appendMissingBlockSummaries,
    injectBlockPlaceholders,
    parseBlockPlaceholders,
    resolveRanges,
    validateArgs,
    validateNonOverlapping,
    validateSummaryPlaceholders,
} from "./range-utils"
import {
    COMPRESSED_BLOCK_HEADER,
    allocateBlockId,
    allocateRunId,
    applyCompressionState,
    trimOptionalInstruction,
    wrapCompressedSummary,
} from "./state"
import type { CompressRangeToolArgs } from "./types"

function buildSchema(format: IdFormat) {
    return z.object({
        topic: z
            .string()
            .describe("Short label (3-5 words) for display - e.g., 'Auth System Exploration'"),
        content: z
            .array(
                z.object({
                    startId: z
                        .string()
                        .describe(
                            `Message or block ID marking the beginning of range (e.g. ${formatMessageRef(1, format)}, ${formatBlockRef(2, format)})`,
                        ),
                    endId: z
                        .string()
                        .describe(
                            `Message or block ID marking the end of range (e.g. ${formatMessageRef(12, format)}, ${formatBlockRef(5, format)})`,
                        ),
                    summary: z
                        .string()
                        .describe("Complete technical summary replacing all content in range"),
                }),
            )
            .describe(
                "One or more ranges to compress, each with start/end boundaries and a summary",
            ),
    })
}

function runContext(toolCtx: ToolExecutionContext) {
    return {
        sessionID: toolCtx.sessionID,
        ask: toolCtx.ask,
        metadata: (input: { title: string }) => {
            void toolCtx.progress({ title: input.title })
        },
    }
}

export function createCompressRangeDescriptor(
    ctx: ToolContext,
): ToolDescriptor<ReturnType<typeof buildSchema>> {
    ctx.prompts.reload()
    const runtimePrompts = ctx.prompts.getRuntimePrompts()

    return {
        name: "compress",
        description: [
            trimOptionalInstruction(runtimePrompts.compressRange),
            rangeFormat(ctx.state.idFormat),
        ]
            .filter((part): part is string => Boolean(part))
            .join(""),
        input: buildSchema(ctx.state.idFormat),
        async execute(args, toolCtx) {
            const input = args as CompressRangeToolArgs
            validateArgs(input)
            const callId = toolCtx.id
            const run = runContext(toolCtx)

            // Out-of-band writers must not touch the shared state object until
            // the run still owns the lock at commit time. Work against a clone
            // and publish it only in finalizeSession.
            ctx.assertOwnership?.()
            const staged = Boolean(ctx.assertOwnership)
            const workingState = staged ? structuredClone(ctx.state) : ctx.state
            const workingCtx: ToolContext = staged ? { ...ctx, state: workingState } : ctx
            const { rawMessages, searchContext } = await prepareSession(
                workingCtx,
                run,
                `Compress Range: ${input.topic}`,
            )
            ctx.assertOwnership?.()
            const resolvedPlans = resolveRanges(input, searchContext, workingState)
            validateNonOverlapping(resolvedPlans)

            const notifications: NotificationEntry[] = []
            const preparedPlans: Array<{
                entry: (typeof resolvedPlans)[number]["entry"]
                selection: (typeof resolvedPlans)[number]["selection"]
                anchorMessageId: string
                finalSummary: string
                consumedBlockIds: number[]
            }> = []
            let totalCompressedMessages = 0

            for (const plan of resolvedPlans) {
                const parsedPlaceholders = parseBlockPlaceholders(
                    plan.entry.summary,
                    workingState.idFormat,
                )
                const missingBlockIds = validateSummaryPlaceholders(
                    parsedPlaceholders,
                    plan.selection.requiredBlockIds,
                    plan.selection.startReference,
                    plan.selection.endReference,
                    searchContext.summaryByBlockId,
                )

                const injected = injectBlockPlaceholders(
                    plan.entry.summary,
                    parsedPlaceholders,
                    searchContext.summaryByBlockId,
                    plan.selection.startReference,
                    plan.selection.endReference,
                )

                const summaryWithUsers = appendProtectedUserMessages(
                    injected.expandedSummary,
                    plan.selection,
                    searchContext,
                    workingState,
                    ctx.config.compress.protectUserMessages,
                )

                const summaryWithPromptInfo = appendProtectedPromptInfo(
                    summaryWithUsers,
                    plan.selection,
                    searchContext,
                    workingState,
                    ctx.config.compress.protectTags,
                )

                const summaryWithTools = await appendProtectedTools(
                    ctx.client,
                    workingState,
                    ctx.config.experimental.allowSubAgents,
                    summaryWithPromptInfo,
                    plan.selection,
                    searchContext,
                    ctx.config.compress.protectedTools,
                    ctx.config.protectedFilePatterns,
                )

                const completedSummary = appendMissingBlockSummaries(
                    summaryWithTools,
                    missingBlockIds,
                    searchContext.summaryByBlockId,
                    injected.consumedBlockIds,
                    workingState.idFormat,
                )

                preparedPlans.push({
                    entry: plan.entry,
                    selection: plan.selection,
                    anchorMessageId: plan.anchorMessageId,
                    finalSummary: completedSummary.expandedSummary,
                    consumedBlockIds: completedSummary.consumedBlockIds,
                })
            }

            for (const preparedPlan of preparedPlans) {
                const selectedTokens = [...preparedPlan.selection.messageTokenById.values()].reduce(
                    (sum, value) => sum + value,
                    0,
                )
                // resolveRanges only requires block IDs present in the search
                // context, so every required block has a known token count.
                const blockTokens = preparedPlan.selection.requiredBlockIds.reduce(
                    (sum, blockId) =>
                        sum + searchContext.summaryByBlockId.get(blockId)!.summaryTokens,
                    0,
                )
                const inputTokens = selectedTokens + blockTokens
                if (inputTokens >= 1000) {
                    const summaryTokens = countTokens(
                        wrapCompressedSummary(1, preparedPlan.finalSummary, workingState.idFormat),
                    )
                    if (summaryTokens >= inputTokens) {
                        throw new Error(
                            `Compressed summary is too large: ${summaryTokens} tokens for ${inputTokens} tokens of content. Provide a shorter summary.`,
                        )
                    }
                }
            }

            const runId = allocateRunId(workingState)

            for (const preparedPlan of preparedPlans) {
                const blockId = allocateBlockId(workingState)
                const storedSummary = wrapCompressedSummary(
                    blockId,
                    preparedPlan.finalSummary,
                    workingState.idFormat,
                )
                const summaryTokens = countTokens(storedSummary)

                const applied = applyCompressionState(
                    workingState,
                    {
                        topic: input.topic,
                        batchTopic: input.topic,
                        startId: preparedPlan.entry.startId,
                        endId: preparedPlan.entry.endId,
                        mode: "range",
                        runId,
                        compressMessageId: toolCtx.messageID,
                        compressCallId: callId,
                        summaryTokens,
                        now: workingCtx.now,
                    },
                    preparedPlan.selection,
                    preparedPlan.anchorMessageId,
                    blockId,
                    storedSummary,
                    preparedPlan.consumedBlockIds,
                )

                totalCompressedMessages += applied.messageIds.length

                notifications.push({
                    blockId,
                    runId,
                    summary: preparedPlan.finalSummary,
                    summaryTokens,
                })
            }

            await finalizeSession(
                ctx,
                run,
                rawMessages,
                notifications,
                input.topic,
                staged ? workingState : undefined,
            )

            return {
                content: `Compressed ${totalCompressedMessages} messages into ${COMPRESSED_BLOCK_HEADER}.`,
            }
        },
    }
}
