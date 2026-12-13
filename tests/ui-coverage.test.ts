import assert from "node:assert/strict"
import test from "node:test"
import type { PluginConfig } from "../lib/config"
import type { Logger } from "../lib/logger"
import { createSessionState } from "../lib/state"
import type { CompressionBlock, ToolParameterEntry, WithParts } from "../lib/state"
import {
    PRUNE_REASON_LABELS,
    buildCompressionSummary,
    buildDetailedMessage,
    buildMinimalMessage,
    formatCompressionMetrics,
    getCompressionLabel,
    sendCompressNotification,
    sendIgnoredMessage,
    sendUnifiedNotification,
    truncateExtractedSection,
    truncateToastBody,
    truncateToastSummary,
} from "../lib/ui/notification"
import {
    cacheSystemPromptTokens,
    extractParameterKey,
    formatPrunedItemsList,
    formatProgressBar,
    formatPruningResultForTool,
    formatStatsHeader,
    formatTokenCount,
    shortenPath,
    truncate,
} from "../lib/ui/utils"

/**
 * Notifications and UI formatters are exercised with injected client, logger,
 * and state fakes. No filesystem, clock, network, or SDK is touched.
 */

function fakeLogger() {
    const errors: Array<{ message: string; data: unknown }> = []
    const logger = {
        error: (message: string, data: unknown) => {
            errors.push({ message, data })
        },
        info: () => {},
        debug: () => {},
        warn: () => {},
    }
    return { logger: logger as unknown as Logger, errors }
}

function fakeConfig(overrides: {
    pruneNotification?: "off" | "minimal" | "detailed"
    pruneNotificationType?: "chat" | "toast"
    showCompression?: boolean
}): PluginConfig {
    return {
        pruneNotification: overrides.pruneNotification ?? "detailed",
        pruneNotificationType: overrides.pruneNotificationType ?? "chat",
        compress: { showCompression: overrides.showCompression ?? false },
    } as unknown as PluginConfig
}

function fakeClient(options: { promptError?: Error } = {}) {
    const toasts: any[] = []
    const prompts: any[] = []
    const client = {
        tui: {
            showToast: async (payload: any) => {
                toasts.push(payload)
            },
        },
        session: {
            prompt: async (payload: any) => {
                if (options.promptError) {
                    throw options.promptError
                }
                prompts.push(payload)
            },
        },
    }
    return { client, toasts, prompts }
}

function tool(toolName: string, parameters: any): ToolParameterEntry {
    return { tool: toolName, parameters, turn: 0 }
}

function compressionBlock(
    blockId: number,
    overrides: Partial<CompressionBlock> = {},
): CompressionBlock {
    return {
        blockId,
        runId: blockId,
        active: true,
        deactivatedByUser: false,
        compressedTokens: 1_000,
        summaryTokens: 100,
        durationMs: 0,
        mode: "message",
        topic: `Topic ${blockId}`,
        startId: "m1",
        endId: "m2",
        anchorMessageId: `a${blockId}`,
        compressMessageId: `c${blockId}`,
        includedBlockIds: [],
        consumedBlockIds: [],
        parentBlockIds: [],
        directMessageIds: [],
        directToolIds: [],
        effectiveMessageIds: [],
        effectiveToolIds: [],
        createdAt: blockId,
        summary: `Summary ${blockId}`,
        ...overrides,
    }
}

function userMessage(id: string, text: string): WithParts {
    return {
        info: {
            id,
            role: "user",
            sessionID: "ses_ui",
            agent: "assistant",
            time: { created: 1 },
        },
        parts: [
            {
                id: `${id}-part`,
                sessionID: "ses_ui",
                messageID: id,
                type: "text",
                text,
            },
        ],
    }
}

function assistantMessage(id: string, input: number): WithParts {
    return {
        info: {
            id,
            role: "assistant",
            sessionID: "ses_ui",
            agent: "assistant",
            time: { created: 2 },
            tokens: { input, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        },
        parts: [],
    }
}

test("extractParameterKey describes every supported tool parameter shape", () => {
    assert.equal(extractParameterKey("read", undefined), "")
    assert.equal(extractParameterKey("read", null), "")
    assert.equal(extractParameterKey("read", { filePath: "src/a.ts" }), "src/a.ts")
    assert.equal(
        extractParameterKey("read", { filePath: "src/a.ts", offset: 5, limit: 10 }),
        "src/a.ts (lines 5-15)",
    )
    assert.equal(
        extractParameterKey("read", { filePath: "src/a.ts", offset: 5 }),
        "src/a.ts (lines 5+)",
    )
    assert.equal(
        extractParameterKey("read", { filePath: "src/a.ts", limit: 20 }),
        "src/a.ts (lines 0-20)",
    )
    assert.equal(extractParameterKey("write", { filePath: "src/b.ts" }), "src/b.ts")
    assert.equal(extractParameterKey("edit", { filePath: "src/c.ts" }), "src/c.ts")
    assert.equal(extractParameterKey("multiedit", { filePath: "src/d.ts" }), "src/d.ts")
    assert.equal(extractParameterKey("write", {}), "")

    assert.equal(
        extractParameterKey("apply_patch", {
            patchText: "*** Update File: src/a.ts\n*** Add File: src/b.ts\n",
        }),
        "src/a.ts, src/b.ts",
    )
    assert.equal(
        extractParameterKey("apply_patch", { patchText: "*** Add File: only.ts\n" }),
        "only.ts",
    )
    assert.equal(
        extractParameterKey("apply_patch", {
            patchText:
                "*** Update File: one.ts\n*** Add File: two.ts\n*** Delete File: three.ts\n*** Update File: one.ts\n",
        }),
        "3 files: one.ts, two.ts...",
    )
    assert.equal(extractParameterKey("apply_patch", { patchText: "no markers" }), "patch")
    assert.equal(extractParameterKey("apply_patch", { patchText: 42 }), '{"patchText":42}')

    assert.equal(extractParameterKey("list", { path: "src" }), "src")
    assert.equal(extractParameterKey("list", {}), "(current directory)")
    assert.equal(
        extractParameterKey("glob", { pattern: "**/*.ts", path: "src" }),
        '"**/*.ts" in src',
    )
    assert.equal(extractParameterKey("glob", { pattern: "**/*.ts" }), '"**/*.ts"')
    assert.equal(extractParameterKey("glob", {}), "(unknown pattern)")
    assert.equal(extractParameterKey("grep", { pattern: "needle", path: "lib" }), '"needle" in lib')
    assert.equal(extractParameterKey("grep", { pattern: "needle" }), '"needle"')
    assert.equal(extractParameterKey("grep", {}), "(unknown pattern)")
    assert.equal(extractParameterKey("bash", { description: "run tests" }), "run tests")
    assert.equal(extractParameterKey("bash", { command: "x".repeat(60) }), `${"x".repeat(50)}...`)
    assert.equal(extractParameterKey("bash", { command: "ls" }), "ls")
    assert.equal(extractParameterKey("bash", {}), "")
    assert.equal(
        extractParameterKey("webfetch", { url: "https://example.com" }),
        "https://example.com",
    )
    assert.equal(extractParameterKey("webfetch", {}), "")
    assert.equal(extractParameterKey("websearch", { query: "coverage" }), '"coverage"')
    assert.equal(extractParameterKey("websearch", {}), "")
    assert.equal(extractParameterKey("codesearch", { query: "coverage" }), '"coverage"')
    assert.equal(extractParameterKey("codesearch", {}), "")
    assert.equal(
        extractParameterKey("todowrite", { todos: [{ content: "a" }, { content: "b" }] }),
        "2 todos",
    )
    assert.equal(extractParameterKey("todowrite", {}), "0 todos")
    assert.equal(extractParameterKey("todoread", {}), "read todo list")
    assert.equal(extractParameterKey("task", { description: "explore" }), "explore")
    assert.equal(extractParameterKey("task", {}), "")
    assert.equal(extractParameterKey("skill", { name: "docs" }), "docs")
    assert.equal(extractParameterKey("skill", {}), "")
    assert.equal(
        extractParameterKey("lsp", {
            operation: "definition",
            filePath: "a.ts",
            line: 3,
            character: 4,
        }),
        "definition a.ts:3:4",
    )
    assert.equal(extractParameterKey("lsp", { operation: "hover", filePath: "a.ts" }), "hover a.ts")
    assert.equal(extractParameterKey("lsp", { operation: "symbols" }), "symbols")
    assert.equal(extractParameterKey("lsp", {}), "lsp")
    assert.equal(
        extractParameterKey("question", {
            questions: [{ header: "One" }, { header: "Two" }, { header: "" }, { header: "Four" }],
        }),
        "4 questions: One, Two, Four (+1 more)",
    )
    assert.equal(
        extractParameterKey("question", { questions: [{ header: "Only" }] }),
        "1 question: Only",
    )
    assert.equal(extractParameterKey("question", { questions: [{}, {}] }), "2 questions")
    assert.equal(extractParameterKey("question", { questions: [] }), "question")
    assert.equal(extractParameterKey("question", { questions: "nope" }), "question")
    assert.equal(extractParameterKey("custom", {}), "")
    assert.equal(extractParameterKey("custom", []), "")
    assert.equal(extractParameterKey("custom", { toJSON: () => null }), "")
    assert.equal(
        extractParameterKey("custom", { value: "a".repeat(80) }),
        '{"value":"' + "a".repeat(40),
    )
})

test("UI formatters cover counters, truncation, and path shortening", () => {
    assert.equal(formatStatsHeader(1_000, 500), "▣ DCP | ~1.5K tokens saved total")
    assert.equal(formatStatsHeader(0, 0), "▣ DCP | ~0 tokens saved total")

    assert.equal(formatTokenCount(0), "0 tokens")
    assert.equal(formatTokenCount(999), "999 tokens")
    assert.equal(formatTokenCount(1_000), "1K tokens")
    assert.equal(formatTokenCount(1_500), "1.5K tokens")
    assert.equal(formatTokenCount(10_000), "10K tokens")
    assert.equal(formatTokenCount(10_500, true), "10.5K")
    assert.equal(formatTokenCount(2_000, true), "2K")

    assert.equal(truncate("short"), "short")
    assert.equal(truncate("a".repeat(61)), `${"a".repeat(57)}...`)
    assert.equal(truncate("a".repeat(10), 5), "aa...")

    assert.equal(shortenPath("/work/src/a.ts", "/work"), "src/a.ts")
    assert.equal(shortenPath("/work", "/work"), ".")
    assert.equal(shortenPath("/other/a.ts", "/work"), "/other/a.ts")
    assert.equal(shortenPath("x in /work/src/a.ts", "/work"), "x in src/a.ts")
    assert.equal(shortenPath("x in src/a.ts"), "x in src/a.ts")
    assert.equal(shortenPath("src/a.ts"), "src/a.ts")
})

test("progress bars mark empty, recent, pruned, and active spans", () => {
    assert.equal(formatProgressBar([], new Map(), [], 5), `│${"░".repeat(5)}│`)
    assert.equal(
        formatProgressBar(["m1", "m2", "m3"], new Map([["m2", 10]]), ["m1"], 6),
        "│⣿⣿░░██│",
    )
    assert.equal(formatProgressBar(["m1"], new Map(), ["m1"]), `│${"⣿".repeat(50)}│`)
    assert.equal(formatProgressBar(["m1"], new Map(), []), `│${"█".repeat(50)}│`)
})

test("pruned item lists and tool results describe known and unknown metadata", () => {
    const metadata = new Map<string, ToolParameterEntry>([
        ["t1", tool("read", { filePath: "/work/src/a.ts", offset: 1, limit: 2 })],
        ["t2", tool("custom", {})],
    ])
    assert.deepEqual(formatPrunedItemsList(["t1", "t2"], metadata, "/work"), [
        "→ read: src/a.ts (lines 1-3)",
        "→ custom",
    ])
    assert.deepEqual(formatPrunedItemsList(["missing"], metadata, "/work"), [
        "→ (1 tool with unknown metadata)",
    ])
    assert.deepEqual(formatPrunedItemsList(["missing", "absent"], metadata), [
        "→ (2 tools with unknown metadata)",
    ])
    assert.deepEqual(formatPrunedItemsList([], metadata), [])

    assert.equal(
        formatPruningResultForTool(["t1"], metadata, "/work"),
        [
            "Context pruning complete. Pruned 1 tool outputs.",
            "",
            "Semantically pruned (1):",
            "→ read: src/a.ts (lines 1-3)",
        ].join("\n"),
    )
    assert.equal(
        formatPruningResultForTool([], metadata),
        "Context pruning complete. Pruned 0 tool outputs.",
    )
})

test("cacheSystemPromptTokens records only a measured first request", () => {
    const measured = createSessionState()
    measured.systemPromptTokens = 42
    cacheSystemPromptTokens(measured, [])
    assert.equal(measured.systemPromptTokens, 42)

    const fresh = createSessionState()
    cacheSystemPromptTokens(fresh, [userMessage("u1", "hello"), assistantMessage("a1", 100)])
    assert.equal(typeof fresh.systemPromptTokens, "number")
    assert.ok((fresh.systemPromptTokens ?? 0) > 0)

    const compacted = createSessionState()
    compacted.lastCompaction = 1
    cacheSystemPromptTokens(compacted, [userMessage("u1", "hello"), assistantMessage("a1", 100)])
    assert.equal(compacted.systemPromptTokens, undefined)
})

test("minimal and detailed notification builders cover reasons and metadata", () => {
    const state = createSessionState()
    state.stats.totalPruneTokens = 1_000
    state.stats.pruneTokenCounter = 500
    assert.equal(
        buildMinimalMessage(state, "completion"),
        "▣ DCP | ~1.5K tokens saved total — Task Complete",
    )
    assert.equal(buildMinimalMessage(state, undefined), "▣ DCP | ~1.5K tokens saved total")
    assert.equal(PRUNE_REASON_LABELS.noise, "Noise Removal")
    assert.equal(PRUNE_REASON_LABELS.extraction, "Extraction")

    const metadata = new Map<string, ToolParameterEntry>([
        ["t1", tool("read", { filePath: "/work/a.ts" })],
        ["t2", tool("bash", { description: "run tests" })],
    ])
    assert.equal(
        buildDetailedMessage(state, "noise", ["t1", "t2", "missing"], metadata, "/work"),
        [
            "▣ DCP | ~1.5K tokens saved total",
            "",
            "▣ Pruning (~500 tokens) — Noise Removal",
            "→ read: a.ts",
            "→ bash: run tests",
            "→ (1 tool with unknown metadata)",
        ].join("\n"),
    )
    assert.equal(
        buildDetailedMessage(state, undefined, [], metadata, "/work"),
        "▣ DCP | ~1.5K tokens saved total",
    )
})

test("toast truncation helpers respect line and character budgets", () => {
    assert.equal(truncateToastBody("a\nb", 2), "a\nb")
    assert.equal(truncateToastBody("a\nb\nc", 3), "a\nb\nc")
    assert.equal(truncateToastBody("a\nb\nc\nd", 3), "a\nb\n... and 2 more")
    assert.equal(
        truncateToastBody(Array.from({ length: 13 }, (_, index) => String(index)).join("\n")),
        Array.from({ length: 11 }, (_, index) => String(index)).join("\n") + "\n... and 2 more",
    )

    assert.equal(truncateToastSummary("short"), "short")
    assert.equal(truncateToastSummary("abcdefgh", 5), "ab...")
    assert.equal(truncateToastSummary("a".repeat(601)).length, 600)

    assert.equal(truncateExtractedSection("no marker"), "no marker")
    assert.equal(
        truncateExtractedSection("body\n\n▣ Extracted\nshort"),
        "body\n\n▣ Extracted\nshort",
    )
    assert.equal(
        truncateExtractedSection("body\n\n▣ Extracted\n" + "x".repeat(20), 10),
        "body\n\n▣ Ext...",
    )
})

test("compression summary, labels, and metrics format every variant", () => {
    const state = createSessionState()
    state.prune.messages.blocksById.set(1, compressionBlock(1, { topic: "Topic A" }))

    assert.equal(
        buildCompressionSummary(
            [{ blockId: 1, runId: 2, summary: "only", summaryTokens: 5 }],
            state,
        ),
        "only",
    )
    assert.equal(
        buildCompressionSummary(
            [
                { blockId: 1, runId: 2, summary: "first", summaryTokens: 5 },
                { blockId: 9, runId: 2, summary: "second", summaryTokens: 5 },
            ],
            state,
        ),
        "### Topic A\nfirst\n\n### (unknown topic)\nsecond",
    )

    assert.equal(getCompressionLabel([]), "Compression")
    assert.equal(
        getCompressionLabel([{ blockId: 1, runId: 3, summary: "s", summaryTokens: 1 }]),
        "Compression #3",
    )
    assert.equal(formatCompressionMetrics(1_500, 0), "-1.5K removed")
    assert.equal(formatCompressionMetrics(1_500, 2_500), "-1.5K removed, +2.5K summary")
})

test("unified notifications skip empty input and disabled configuration", async () => {
    const { client, prompts, toasts } = fakeClient()
    const { logger } = fakeLogger()
    const state = createSessionState()

    assert.equal(
        await sendUnifiedNotification(
            client,
            logger,
            fakeConfig({}),
            state,
            "ses",
            [],
            new Map(),
            undefined,
            {},
            "/work",
        ),
        false,
    )
    assert.equal(
        await sendUnifiedNotification(
            client,
            logger,
            fakeConfig({ pruneNotification: "off" }),
            state,
            "ses",
            ["t1"],
            new Map(),
            undefined,
            {},
            "/work",
        ),
        false,
    )
    assert.deepEqual(prompts, [])
    assert.deepEqual(toasts, [])
})

test("unified notifications send detailed and minimal chat messages", async () => {
    const { client, prompts } = fakeClient()
    const { logger } = fakeLogger()
    const state = createSessionState()
    state.stats.totalPruneTokens = 2_000
    state.stats.pruneTokenCounter = 0
    const metadata = new Map<string, ToolParameterEntry>([
        ["t1", tool("read", { filePath: "/work/a.ts" })],
    ])

    assert.equal(
        await sendUnifiedNotification(
            client,
            logger,
            fakeConfig({}),
            state,
            "ses",
            ["t1"],
            metadata,
            "extraction",
            { agent: "build" },
            "/work",
        ),
        true,
    )
    assert.equal(prompts.length, 1)
    assert.equal(prompts[0].path.id, "ses")
    assert.equal(prompts[0].body.agent, "build")
    assert.equal(prompts[0].body.parts[0].ignored, true)
    assert.ok(prompts[0].body.parts[0].text.includes("▣ DCP | ~2K tokens saved total"))
    assert.ok(prompts[0].body.parts[0].text.includes("▣ Pruning (~0 tokens) — Extraction"))

    assert.equal(
        await sendUnifiedNotification(
            client,
            logger,
            fakeConfig({ pruneNotification: "minimal" }),
            state,
            "ses",
            ["t1"],
            metadata,
            undefined,
            {},
            "/work",
        ),
        true,
    )
    assert.equal(prompts[1].body.parts[0].text, "▣ DCP | ~2K tokens saved total")
})

test("unified toast notifications truncate long detailed bodies and keep minimal ones compact", async () => {
    const { client, toasts } = fakeClient()
    const { logger } = fakeLogger()
    const state = createSessionState()
    const ids = Array.from({ length: 20 }, (_, index) => `t${index}`)
    const metadata = new Map<string, ToolParameterEntry>(
        ids.map((id) => [id, tool("bash", { description: `command ${id}` })]),
    )

    assert.equal(
        await sendUnifiedNotification(
            client,
            logger,
            fakeConfig({ pruneNotificationType: "toast" }),
            state,
            "ses",
            ids,
            metadata,
            undefined,
            {},
            "/work",
        ),
        true,
    )
    assert.equal(toasts.length, 1)
    assert.equal(toasts[0].body.title, "DCP: Compress Notification")
    assert.equal(toasts[0].body.duration, 5_000)
    assert.ok(toasts[0].body.message.includes("... and"))

    assert.equal(
        await sendUnifiedNotification(
            client,
            logger,
            fakeConfig({ pruneNotification: "minimal", pruneNotificationType: "toast" }),
            state,
            "ses",
            ["t1"],
            new Map(),
            "noise",
            {},
            "/work",
        ),
        true,
    )
    assert.equal(toasts[1].body.message, "▣ DCP | ~0 tokens saved total — Noise Removal")
})

test("compression notifications skip disabled and empty batches", async () => {
    const { client, prompts, toasts } = fakeClient()
    const { logger } = fakeLogger()
    const state = createSessionState()

    assert.equal(
        await sendCompressNotification(
            client,
            logger,
            fakeConfig({ pruneNotification: "off" }),
            state,
            "ses",
            [],
            undefined,
            [],
            {},
        ),
        false,
    )
    assert.equal(
        await sendCompressNotification(
            client,
            logger,
            fakeConfig({}),
            state,
            "ses",
            [],
            undefined,
            [],
            {},
        ),
        false,
    )
    assert.deepEqual(prompts, [])
    assert.deepEqual(toasts, [])
})

test("compression chat notifications report blocks, deduplicate ids, and log missing blocks", async () => {
    const { client, prompts } = fakeClient()
    const { logger, errors } = fakeLogger()
    const state = createSessionState()
    state.stats.totalPruneTokens = 10_000
    state.stats.pruneTokenCounter = 500
    state.prune.messages.blocksById.set(
        1,
        compressionBlock(1, {
            compressedTokens: 12_000,
            summaryTokens: 2_500,
            topic: "Topic A",
            directMessageIds: ["m1", "m2"],
            directToolIds: ["tool1", "tool2"],
        }),
    )
    state.prune.messages.blocksById.set(
        2,
        compressionBlock(2, {
            compressedTokens: 3_000,
            summaryTokens: 0,
            topic: "Topic B",
            directMessageIds: ["m2", "m3"],
            directToolIds: ["tool2"],
        }),
    )
    state.prune.messages.activeBlockIds.add(1)
    state.prune.messages.byMessageId.set("m1", {
        tokenCount: 10,
        allBlockIds: [1],
        activeBlockIds: [1],
    })
    state.prune.messages.byMessageId.set("m2", {
        tokenCount: 10,
        allBlockIds: [1],
        activeBlockIds: [],
    })

    const entries = [
        { blockId: 1, runId: 7, summary: "first summary", summaryTokens: 2_500 },
        { blockId: 2, runId: 7, summary: "second summary", summaryTokens: 0 },
        { blockId: 9, runId: 7, summary: "missing", summaryTokens: 0 },
    ]
    assert.equal(
        await sendCompressNotification(
            client,
            logger,
            fakeConfig({ showCompression: true }),
            state,
            "ses",
            entries,
            undefined,
            ["m1", "m2", "m3"],
            { agent: "build", variant: "fast", providerId: "p", modelId: "m" },
        ),
        true,
    )

    assert.equal(errors.length, 1)
    assert.equal(errors[0].message, "Compression block missing for notification")
    assert.equal(prompts.length, 1)
    const message = prompts[0].body.parts[0].text
    assert.ok(message.includes("▣ DCP | -10.5K removed, +2.5K summary"))
    assert.ok(message.includes("▣ Compression #7 -15K removed, +2.5K summary"))
    assert.ok(message.includes("→ Topic: (unknown topic)"))
    assert.ok(message.includes("→ Items: 3 messages and 2 tools compressed"))
    assert.ok(
        message.includes(
            "→ Compression (~2.5K tokens): ### Topic A\nfirst summary\n\n### Topic B\nsecond summary\n\n### (unknown topic)\nmissing",
        ),
    )
    assert.equal(prompts[0].body.model.providerID, "p")

    const batch = fakeClient()
    assert.equal(
        await sendCompressNotification(
            batch.client,
            logger,
            fakeConfig({ pruneNotification: "minimal" }),
            state,
            "ses",
            entries,
            "Batch Topic",
            [],
            {},
        ),
        true,
    )
    assert.equal(
        batch.prompts[0].body.parts[0].text,
        "▣ DCP | -10.5K removed, +2.5K summary — Compression #7",
    )

    const single = fakeClient()
    assert.equal(
        await sendCompressNotification(
            single.client,
            logger,
            fakeConfig({}),
            createSessionState(),
            "ses",
            [{ blockId: 9, runId: 1, summary: "s", summaryTokens: 0 }],
            undefined,
            [],
            {},
        ),
        true,
    )
    assert.ok(single.prompts[0].body.parts[0].text.includes("→ Topic: (unknown topic)"))
})

test("compression toast notifications truncate summaries and multi-line bodies", async () => {
    const { client, toasts } = fakeClient()
    const { logger } = fakeLogger()
    const state = createSessionState()
    state.stats.totalPruneTokens = 100
    state.prune.messages.blocksById.set(
        1,
        compressionBlock(1, {
            compressedTokens: 10,
            summaryTokens: 2_500,
            directMessageIds: ["m1"],
            directToolIds: [],
        }),
    )
    state.prune.messages.activeBlockIds.add(1)

    const longSummary = "line\n".repeat(150)
    assert.equal(
        await sendCompressNotification(
            client,
            logger,
            fakeConfig({
                pruneNotificationType: "toast",
                showCompression: true,
            }),
            state,
            "ses",
            [{ blockId: 1, runId: 2, summary: longSummary, summaryTokens: 2_500 }],
            undefined,
            ["m1"],
            {},
        ),
        true,
    )
    const toast = toasts[0].body.message
    assert.ok(toast.includes("... and"))
    assert.ok(!toast.includes(longSummary))

    const short = fakeClient()
    assert.equal(
        await sendCompressNotification(
            short.client,
            logger,
            fakeConfig({
                pruneNotification: "minimal",
                pruneNotificationType: "toast",
                showCompression: true,
            }),
            state,
            "ses",
            [{ blockId: 1, runId: 2, summary: "short", summaryTokens: 2_500 }],
            undefined,
            [],
            {},
        ),
        true,
    )
    assert.equal(
        short.toasts[0].body.message,
        "▣ DCP | -100 removed, +2.5K summary — Compression #2",
    )
})

test("sendIgnoredMessage forwards optional agent and model metadata and logs failures", async () => {
    const { client, prompts } = fakeClient()
    const { logger, errors } = fakeLogger()

    await sendIgnoredMessage(
        client,
        "ses",
        "hello",
        { agent: "build", variant: "fast", providerId: "p", modelId: "m" },
        logger,
    )
    assert.deepEqual(prompts[0], {
        path: { id: "ses" },
        body: {
            noReply: true,
            agent: "build",
            model: { providerID: "p", modelID: "m" },
            variant: "fast",
            parts: [{ type: "text", text: "hello", ignored: true }],
        },
    })

    await sendIgnoredMessage(client, "ses", "plain", { providerId: "p" }, logger)
    assert.equal(prompts[1].body.agent, undefined)
    assert.equal(prompts[1].body.model, undefined)
    assert.equal(prompts[1].body.variant, undefined)

    const failing = fakeClient({ promptError: new Error("offline") })
    await sendIgnoredMessage(failing.client, "ses", "fail", {}, logger)
    assert.equal(errors.length, 1)
    assert.equal(errors[0].message, "Failed to send notification")
    assert.deepEqual(errors[0].data, { error: "offline" })
})
