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

/** The subset of the legacy V1 context this adapter reads. */
export interface LegacyToolContext {
    sessionID: string
    messageID: string
    agent: string
    /** Older V1 hosts pass the runtime call id here. */
    callID?: string
    metadata(input: { title?: string; metadata?: Record<string, any> }): void
    ask(input: {
        permission: string
        patterns: string[]
        always: string[]
        metadata: Record<string, unknown>
    }): Promise<void>
}

/** Injected factory seam so the adapter is unit-testable without the package. */
export interface LegacyToolFactoryInput {
    description: string
    args: z.ZodRawShape
    execute(args: any, context: LegacyToolContext): Promise<any>
}

export interface LegacyToolFactory {
    (input: LegacyToolFactoryInput): ToolDefinition
}

const defaultFactory: LegacyToolFactory = (input) => tool(input as any) as ToolDefinition

export function toLegacyTool(
    descriptor: ZodToolDescriptor,
    factory: LegacyToolFactory = defaultFactory,
): ToolDefinition {
    return factory({
        description: descriptor.description,
        args: descriptor.input.shape,
        async execute(args, context) {
            const result = await descriptor.execute(args, {
                id: context.callID,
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
