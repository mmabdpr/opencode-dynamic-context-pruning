import type { ToolDescriptor, ToolExecutionContext } from "../../lib/compress/tool-spec"
import { createCompressMessageDescriptor } from "../../lib/compress/message"
import { createCompressRangeDescriptor } from "../../lib/compress/range"
import type { ToolContext } from "../../lib/compress/types"

/**
 * Test-only adapter for the neutral compression descriptors. The production V1
 * registration boundary was removed with the legacy plugin API; these suites
 * still exercise the same descriptor behavior through the historical
 * `execute(args, context)` call shape.
 */
export interface DescriptorToolContext {
    sessionID: string
    messageID: string
    agent?: string
    callID?: string
    metadata?(input: { title?: string }): void
    ask?(input: {
        permission: string
        patterns: string[]
        always: string[]
        metadata: Record<string, unknown>
    }): Promise<void>
}

export function toDescriptorTool<T extends ToolDescriptor<any>>(descriptor: T) {
    return {
        description: descriptor.description,
        args: (descriptor.input as { shape: Record<string, unknown> }).shape,
        async execute(args: unknown, context: DescriptorToolContext) {
            const result = await descriptor.execute(args, {
                id: context.callID,
                sessionID: context.sessionID,
                agent: context.agent ?? "assistant",
                messageID: context.messageID,
                progress: async (update) => {
                    context.metadata?.({ title: update.title as string | undefined })
                },
                ask: context.ask ?? (async () => {}),
            } satisfies ToolExecutionContext)
            return result.content as string
        },
    }
}

export function createCompressMessageTool(ctx: ToolContext) {
    return toDescriptorTool(createCompressMessageDescriptor(ctx))
}

export function createCompressRangeTool(ctx: ToolContext) {
    return toDescriptorTool(createCompressRangeDescriptor(ctx))
}
