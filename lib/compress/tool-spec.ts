import { z } from "zod"
import type { Tool } from "@opencode/schema/tool"

/**
 * Neutral tool descriptor shared by the compression runtime and its hosts.
 *
 * The descriptor never depends on the legacy V1 `tool()` helper. Hosts adapt
 * it at their edge: the V2 registry consumes the schema and executor directly,
 * and the V1 entry converts it in `lib/tools/legacy-adapter.ts`.
 */
export interface ToolDescriptor<
    Input extends Tool.ValueSchema = Tool.ValueSchema,
    Output extends Tool.ValueSchema | undefined = undefined,
> {
    readonly name: string
    readonly description: string
    readonly input: Input
    readonly execute: (
        input: unknown,
        context: ToolExecutionContext,
    ) => Promise<Tool.Result<Output>>
}

/** Permission prompt accepted by the legacy V1 host. */
export interface AskInput {
    permission: string
    patterns: string[]
    always: string[]
    metadata: Record<string, unknown>
}

/**
 * The V2 tool context fields plus the one capability V2 no longer exposes on
 * the context itself: an injected permission prompt. V1 adapters forward their
 * runtime `callID` as `id`; hosts that already authorized the call (for
 * example an out-of-band worker write) pass an inert `ask`.
 */
export interface ToolExecutionContext {
    readonly id?: string
    readonly sessionID: string
    readonly agent: string
    readonly messageID: string
    readonly progress: (update: any) => Promise<void>
    readonly ask: (input: AskInput) => Promise<void>
}

export { z }
