import { z } from "zod"
import type { Tool } from "@opencode/schema/tool"

/**
 * Neutral tool descriptor shared by the compression runtime and its hosts.
 *
 * The descriptor never depends on the legacy `tool()` helper. Hosts adapt it at
 * their edge: the V2 registry consumes the schema and executor directly.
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

/** Permission prompt accepted by the host. */
export interface AskInput {
    permission: string
    patterns: string[]
    always: string[]
    metadata: Record<string, unknown>
}

/**
 * The V2 tool context fields plus the one capability the host does not expose
 * on the context itself: an injected permission prompt. Host adapters forward
 * their runtime `callID` as `id`; a host that already authorized the call (for
 * example an out-of-band worker write) passes an inert `ask`.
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

/** Model-callable out-of-band compression tool name. */
export const COMPRESS_OUT_OF_BAND_TOOL_NAME = "compress_oob"

/**
 * JSON schema for the opt-in `compress_oob` tool. The only argument is an
 * optional free-form instruction forwarded verbatim to the out-of-band worker.
 */
export function createCompressOutOfBandInputSchema(): Record<string, unknown> {
    return {
        type: "object",
        properties: {
            instruction: {
                type: "string",
                description:
                    "Free-form instruction passed verbatim to each out-of-band compression worker. Omit to use the plugin's standard instruction.",
            },
        },
        additionalProperties: false,
    }
}
