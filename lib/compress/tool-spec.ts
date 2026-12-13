import { tool } from "@opencode-ai/plugin"

/**
 * The only module in the shared compression layer that imports the legacy V1
 * plugin helper. Compression tools describe their arguments with `z` and build
 * their definition through `defineTool`, so the V2 bridge and the shared code
 * no longer depend on `@opencode-ai/plugin` directly.
 */
export const z: typeof tool.schema = tool.schema
export const defineTool: typeof tool = tool
export type ToolDefinition = ReturnType<typeof tool>
