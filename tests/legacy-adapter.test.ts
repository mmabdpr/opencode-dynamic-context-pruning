import assert from "node:assert/strict"
import test from "node:test"
import type { ToolContext as LegacyContext, ToolDefinition } from "@opencode-ai/plugin"
import { z } from "zod"
import {
    toLegacyTool,
    type LegacyToolFactory,
    type LegacyToolFactoryInput,
    type ZodToolDescriptor,
} from "../lib/tools/legacy-adapter"
import { createCompressMessageTool, createCompressRangeTool } from "../lib/tools/legacy-tools"

function captureFactory() {
    const built: LegacyToolFactoryInput[] = []
    const factory: LegacyToolFactory = (input) => {
        built.push(input)
        return {
            description: input.description,
            args: input.args,
            execute: input.execute,
        } as unknown as ToolDefinition
    }
    return { built, factory }
}

function descriptor(execute: ZodToolDescriptor["execute"]): ZodToolDescriptor {
    return {
        name: "compress",
        description: "Test descriptor",
        input: z.object({ query: z.string() }),
        execute,
    }
}

function legacyContext(overrides: Partial<LegacyContext> = {}) {
    const metadata: Array<{ title?: string; metadata?: Record<string, any> }> = []
    const asked: any[] = []
    const context = {
        sessionID: "ses_test",
        messageID: "msg_test",
        agent: "build",
        directory: "/project",
        worktree: "/project",
        abort: new AbortController().signal,
        metadata: (input: { title?: string; metadata?: Record<string, any> }) => {
            metadata.push(input)
        },
        ask: async (input: any) => {
            asked.push(input)
        },
        ...overrides,
    } as LegacyContext
    return { context, metadata, asked }
}

test("adapts a neutral descriptor to the legacy context fields", async () => {
    const { built, factory } = captureFactory()
    const seen: Array<{ input: unknown; context: any }> = []
    const tool = toLegacyTool(
        descriptor(async (input, context) => {
            seen.push({ input, context })
            await context.progress({ title: "working" })
            await context.ask({
                permission: "compress",
                patterns: ["*"],
                always: [],
                metadata: { source: "test" },
            })
            return { content: "adapted-result" }
        }),
        factory,
    )

    assert.equal(built.length, 1)
    assert.equal(built[0]!.description, "Test descriptor")
    assert.deepEqual(Object.keys(built[0]!.args), ["query"])

    const { context, metadata, asked } = legacyContext({ callID: "call-42" } as any)
    const result = await (tool.execute as any)({ query: "hello" }, context)

    assert.equal(result, "adapted-result")
    assert.equal(seen.length, 1)
    assert.equal(seen[0]!.context.id, "call-42")
    assert.equal(seen[0]!.context.sessionID, "ses_test")
    assert.equal(seen[0]!.context.messageID, "msg_test")
    assert.equal(seen[0]!.context.agent, "build")
    assert.deepEqual(metadata, [{ title: "working" }])
    assert.deepEqual(asked, [
        {
            permission: "compress",
            patterns: ["*"],
            always: [],
            metadata: { source: "test" },
        },
    ])
})

test("falls back to an undefined id when the legacy host omits callID", async () => {
    const { factory } = captureFactory()
    const seen: any[] = []
    const tool = toLegacyTool(
        descriptor(async (_input, context) => {
            seen.push(context.id)
            await context.progress({})
            return { content: "no-call-id" }
        }),
        factory,
    )

    const { context, metadata } = legacyContext()
    const result = await (tool.execute as any)({ query: "hello" }, context)

    assert.equal(result, "no-call-id")
    assert.deepEqual(seen, [undefined])
    assert.deepEqual(metadata, [{ title: undefined }])
})

test("defaults to the package tool factory", () => {
    const tool = toLegacyTool(descriptor(async () => ({ content: "unused" })))

    assert.equal(tool.description, "Test descriptor")
    assert.deepEqual(Object.keys(tool.args), ["query"])
    assert.equal(typeof tool.execute, "function")
})

test("the V1 registration boundary builds both compression tools", () => {
    const prompts = {
        reload() {},
        getRuntimePrompts: () => ({
            compressMessage: "Message prompt",
            compressRange: "Range prompt",
        }),
    }
    const ctx = { prompts, state: { idFormat: "compact" } } as any

    const message = createCompressMessageTool(ctx)
    const range = createCompressRangeTool(ctx)

    assert.match(message.description, /^Message prompt/)
    assert.match(range.description, /^Range prompt/)
    assert.deepEqual(Object.keys(message.args), ["topic", "content"])
    assert.deepEqual(Object.keys(range.args), ["topic", "content"])
})
