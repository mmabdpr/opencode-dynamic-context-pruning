import { tool, type ToolDefinition } from "@opencode-ai/plugin"
import type { z } from "zod"
import type { ToolDescriptor } from "../compress/tool-spec"

export type { ToolDefinition }

/**
 * The only module allowed to touch the legacy V1 `tool()` helper. The shared
 * compression runtime exports neutral descriptors; the V1 entry converts them
 * here so the legacy surface keeps shrinking instead of spreading.
 */
export type ZodToolDescriptor = ToolDescriptor<z.ZodObject<z.ZodRawShape>>

export function toLegacyTool(descriptor: ZodToolDescriptor): ToolDefinition {
    return tool({
        description: descriptor.description,
        args: descriptor.input.shape,
        async execute(args, context) {
            const result = await descriptor.execute(args, {
                id: (context as unknown as { callID?: string }).callID,
                sessionID: context.sessionID,
                agent: context.agent,
                messageID: context.messageID,
                progress: async (update) => {
                    context.metadata({ title: update.title as string | undefined })
                },
                ask: (input) => context.ask(input),
            })
            return result.content as string
        },
    })
}
