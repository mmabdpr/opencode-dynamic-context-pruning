import type { ToolContext } from "../compress/types"
import { createCompressMessageDescriptor } from "../compress/message"
import { createCompressRangeDescriptor } from "../compress/range"
import { toLegacyTool, type ToolDefinition } from "./legacy-adapter"

/**
 * V1 registration boundary. The neutral descriptor modules stay free of the
 * legacy `tool()` helper; only this module (and the adapter it wraps) is
 * allowed to convert them back into V1 tool definitions.
 */
export function createCompressMessageTool(ctx: ToolContext): ToolDefinition {
    return toLegacyTool(createCompressMessageDescriptor(ctx))
}

export function createCompressRangeTool(ctx: ToolContext): ToolDefinition {
    return toLegacyTool(createCompressRangeDescriptor(ctx))
}
