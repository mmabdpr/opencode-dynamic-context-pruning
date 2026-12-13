import { z, type ToolDescriptor, type ToolExecutionContext } from "./tool-spec"
import type { ToolContext } from "./types"
import { countTokens } from "../token-utils"
import { messageFormat } from "../prompts/extensions/tool"
import { formatMessageRef, type IdFormat } from "../message-ids"
import { formatIssues, formatResult, resolveMessages, validateArgs } from "./message-utils"
import { finalizeSession, prepareSession, type NotificationEntry } from "./pipeline"
import { appendProtectedPromptInfo, appendProtectedTools } from "./protected-content"
import {
    allocateBlockId,
    allocateRunId,
    applyCompressionState,
    wrapCompressedSummary,
} from "./state"
import type { CompressMessageToolArgs } from "./types"
import { toLegacyTool, type ToolDefinition } from "../tools/legacy-adapter"

function buildSchema(format: IdFormat) {
    return z.object({
        topic: z
            .string()
            .describe(
                "Short label (3-5 words) for the overall batch - e.g., 'Closed Research Notes'",
            ),
        content: z
            .array(
                z.object({
                    messageId: z
                        .string()
                        .describe(
                            `Raw message ID to compress (e.g. ${formatMessageRef(1, format)})`,
                        ),
                    topic: z
                        .string()
                        .describe("Short label (3-5 words) for this one message summary"),
                    summary: z
                        .string()
                        .describe("Complete technical summary replacing that one message"),
                }),
            )
            .describe("Batch of individual message summaries to create in one tool call"),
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

export function createCompressMessageDescriptor(
    ctx: ToolContext,
): ToolDescriptor<ReturnType<typeof buildSchema>> {
    ctx.prompts.reload()
    const runtimePrompts = ctx.prompts.getRuntimePrompts()

    return {
        name: "compress",
        description: runtimePrompts.compressMessage + messageFormat(ctx.state.idFormat),
        input: buildSchema(ctx.state.idFormat),
        async execute(args, toolCtx) {
            const input = args as CompressMessageToolArgs
            validateArgs(input)
            const callId = toolCtx.id
            const run = runContext(toolCtx)

            const { rawMessages, searchContext } = await prepareSession(
                ctx,
                run,
                `Compress Message: ${input.topic}`,
            )
            const { plans, skippedIssues, skippedCount } = resolveMessages(
                input,
                searchContext,
                ctx.state,
                ctx.config,
            )

            if (plans.length === 0 && skippedCount > 0) {
                throw new Error(formatIssues(skippedIssues, skippedCount))
            }

            const notifications: NotificationEntry[] = []

            const preparedPlans: Array<{
                plan: (typeof plans)[number]
                summaryWithTools: string
            }> = []

            for (const plan of plans) {
                const summaryWithPromptInfo = appendProtectedPromptInfo(
                    plan.entry.summary,
                    plan.selection,
                    searchContext,
                    ctx.state,
                    ctx.config.compress.protectTags,
                )

                const summaryWithTools = await appendProtectedTools(
                    ctx.client,
                    ctx.state,
                    ctx.config.experimental.allowSubAgents,
                    summaryWithPromptInfo,
                    plan.selection,
                    searchContext,
                    ctx.config.compress.protectedTools,
                    ctx.config.protectedFilePatterns,
                )

                preparedPlans.push({
                    plan,
                    summaryWithTools,
                })
            }

            const runId = allocateRunId(ctx.state)

            for (const { plan, summaryWithTools } of preparedPlans) {
                const blockId = allocateBlockId(ctx.state)
                const storedSummary = wrapCompressedSummary(
                    blockId,
                    summaryWithTools,
                    ctx.state.idFormat,
                )
                const summaryTokens = countTokens(storedSummary)

                applyCompressionState(
                    ctx.state,
                    {
                        topic: plan.entry.topic,
                        batchTopic: input.topic,
                        startId: plan.entry.messageId,
                        endId: plan.entry.messageId,
                        mode: "message",
                        runId,
                        compressMessageId: toolCtx.messageID,
                        compressCallId: callId,
                        summaryTokens,
                    },
                    plan.selection,
                    plan.anchorMessageId,
                    blockId,
                    storedSummary,
                    [],
                )

                notifications.push({
                    blockId,
                    runId,
                    summary: summaryWithTools,
                    summaryTokens,
                })
            }

            await finalizeSession(ctx, run, rawMessages, notifications, input.topic)

            return { content: formatResult(plans.length, skippedIssues, skippedCount) }
        },
    }
}

export function createCompressMessageTool(ctx: ToolContext): ToolDefinition {
    return toLegacyTool(createCompressMessageDescriptor(ctx))
}
