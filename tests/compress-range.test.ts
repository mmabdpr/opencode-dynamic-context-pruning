import assert from "node:assert/strict"
import test from "node:test"
import { createCompressRangeTool } from "./helpers/descriptor-tool"
import {
    createSessionState,
    type StorageIo,
    type StorageOptions,
    type WithParts,
} from "../lib/state"
import { rangeFormat } from "../lib/prompts/extensions/tool"
import { COMPRESS_RANGE } from "../lib/prompts/compress-range"
import { wrapCompressedSummary } from "../lib/compress/state"
import {
    buildSearchContext,
    resolveAnchorMessageId,
    resolveBoundaryIds,
    resolveSelection,
} from "../lib/compress/search"
import { resolveRanges, validateNonOverlapping } from "../lib/compress/range-utils"
import { countTokens } from "../lib/token-utils"
import type { PluginConfig } from "../lib/config"

/**
 * Unit-only range-mode suites. Persistence, logging, prompts, the session SDK
 * and the clock are injected, so these tests never touch the real filesystem,
 * XDG directories, the home directory or the prompt store.
 */

const FIXED_NOW = 1_700_000_000_000

function buildConfig(): PluginConfig {
    return {
        enabled: true,
        autoUpdate: false,
        debug: false,
        pruneNotification: "off",
        pruneNotificationType: "chat",
        commands: {
            enabled: true,
            protectedTools: [],
        },
        manualMode: {
            enabled: false,
            automaticStrategies: true,
        },
        turnProtection: {
            enabled: false,
            turns: 4,
        },
        experimental: {
            allowSubAgents: true,
            customPrompts: false,
        },
        protectedFilePatterns: [],
        compress: {
            mode: "range" as const,
            permission: "allow",
            showCompression: false,
            maxContextLimit: 150000,
            minContextLimit: 50000,
            nudgeFrequency: 5,
            iterationNudgeThreshold: 15,
            nudgeForce: "soft",
            protectedTools: [],
            protectTags: false,
            protectUserMessages: false,
            summaryBuffer: false,
            outOfBand: "off",
            outOfBandChunkTokens: 1,
            outOfBandMaxChunks: 1,
            outOfBandTool: false,
        },
        strategies: {
            deduplication: {
                enabled: true,
                protectedTools: [],
            },
            purgeErrors: {
                enabled: true,
                turns: 4,
                protectedTools: [],
            },
        },
    }
}

function textPart(messageID: string, sessionID: string, id: string, text: string) {
    return {
        id,
        messageID,
        sessionID,
        type: "text" as const,
        text,
    }
}

function buildMessages(sessionID: string): WithParts[] {
    return [
        {
            info: {
                id: "msg-subagent-prompt",
                role: "user",
                sessionID,
                agent: "codebase-analyzer",
                model: {
                    providerID: "anthropic",
                    modelID: "claude-test",
                },
                time: { created: 1 },
            } as WithParts["info"],
            parts: [textPart("msg-subagent-prompt", sessionID, "part-1", "Investigate the issue")],
        },
        {
            info: {
                id: "msg-assistant-1",
                role: "assistant",
                sessionID,
                agent: "codebase-analyzer",
                time: { created: 2 },
            } as WithParts["info"],
            parts: [
                textPart("msg-assistant-1", sessionID, "part-2", "I found the relevant code path"),
            ],
        },
        {
            info: {
                id: "msg-user-2",
                role: "user",
                sessionID,
                agent: "codebase-analyzer",
                model: {
                    providerID: "anthropic",
                    modelID: "claude-test",
                },
                time: { created: 3 },
            } as WithParts["info"],
            parts: [
                textPart("msg-user-2", sessionID, "part-3", "Please compress the initial findings"),
            ],
        },
    ]
}

interface MemoryStorage {
    storage: StorageOptions
    files: Map<string, string>
    dirs: Set<string>
    reads: string[]
    writes: string[]
    events: string[]
}

function memoryStorage(overrides: Partial<StorageOptions> = {}): MemoryStorage {
    const files = new Map<string, string>()
    const dirs = new Set<string>()
    const reads: string[] = []
    const writes: string[] = []
    const events: string[] = []
    const io: StorageIo = {
        existsSync: (path) => files.has(path) || dirs.has(path),
        mkdir: async (path) => {
            events.push("mkdir")
            dirs.add(path)
        },
        readFile: async (path) => {
            const content = files.get(path)
            if (content === undefined) {
                throw new Error(`ENOENT: ${path}`)
            }
            reads.push(path)
            return content
        },
        writeFile: async (path, content) => {
            events.push("write")
            writes.push(path)
            files.set(path, content)
        },
        readdir: async (path) =>
            [...files.keys()]
                .filter((file) => file.startsWith(`${path}/`))
                .map((file) => file.slice(path.length + 1)),
    }
    return {
        storage: {
            baseDir: "/mem/dcp-range",
            io,
            now: () => FIXED_NOW,
            ...overrides,
        },
        files,
        dirs,
        reads,
        writes,
        events,
    }
}

function fakeLogger() {
    const entries: Array<{ level: string; message: string; extra?: unknown }> = []
    const logger = {
        info(message: string, extra?: unknown) {
            entries.push({ level: "info", message, extra })
        },
        debug(message: string, extra?: unknown) {
            entries.push({ level: "debug", message, extra })
        },
        warn(message: string, extra?: unknown) {
            entries.push({ level: "warn", message, extra })
        },
        error(message: string, extra?: unknown) {
            entries.push({ level: "error", message, extra })
        },
        async saveContext() {},
    }
    return { logger: logger as any, entries }
}

function fakePrompts(compressRange: string = "") {
    const prompts = {
        reload() {},
        getRuntimePrompts() {
            return { compressRange, compressMessage: "" }
        },
    }
    return { prompts: prompts as any }
}

interface HarnessOptions {
    config?: PluginConfig
    parentID?: string | null
    showToast?: (input: { body: { message: string } }) => Promise<void>
    compressRange?: string
    storage?: StorageOptions
    assertOwnership?: () => void
    validateTarget?: (sessionID: string) => Promise<void>
}

function createHarness(sessionID: string, rawMessages: WithParts[], options: HarnessOptions = {}) {
    const state = createSessionState()
    const memory = options.storage
        ? {
              storage: options.storage,
              files: new Map<string, string>(),
              dirs: new Set<string>(),
              reads: [] as string[],
              writes: [] as string[],
              events: [] as string[],
          }
        : memoryStorage()
    const logger = fakeLogger()
    const prompts = fakePrompts(options.compressRange)
    const metadataCalls: unknown[] = []
    const askCalls: unknown[] = []

    const client: any = {
        session: {
            messages: async () => ({ data: rawMessages }),
            get: async () => ({ data: { parentID: options.parentID ?? null } }),
        },
    }
    if (options.showToast) {
        client.tui = { showToast: options.showToast }
    }

    const tool = createCompressRangeTool({
        client,
        state,
        logger: logger.logger,
        config: options.config ?? buildConfig(),
        prompts: prompts.prompts,
        storage: memory.storage,
        now: () => FIXED_NOW,
        assertOwnership: options.assertOwnership
            ? () => {
                  memory.events.push("fence")
                  options.assertOwnership!()
              }
            : undefined,
        validateTarget: options.validateTarget
            ? async (targetSessionID: string) => {
                  memory.events.push("validate")
                  await options.validateTarget!(targetSessionID)
              }
            : undefined,
    } as any)

    const execute = (
        content: Array<{ startId: string; endId: string; summary: string }>,
        topic: string,
        context: { messageID?: string; callID?: string } = {},
    ) =>
        tool.execute({ topic, content }, {
            sessionID,
            agent: "build",
            messageID: context.messageID ?? "msg-compress-range",
            callID: context.callID ?? "call-compress-range",
            metadata: (update: unknown) => {
                metadataCalls.push(update)
            },
            ask: async (input: unknown) => {
                askCalls.push(input)
            },
        } as any)

    return {
        tool,
        execute,
        state,
        memory,
        logger,
        metadataCalls,
        askCalls,
        sessionID,
    }
}

test("range description keeps a non-blank prompt verbatim and appends the exact format", () => {
    const prompt = "Range instruction\n"
    const h = createHarness("ses_range_description", buildMessages("ses_range_description"), {
        compressRange: prompt,
    })
    assert.equal(h.tool.description, `${prompt}${rangeFormat(h.state.idFormat)}`)
    assert.match(h.tool.description, /\n\nTHE FORMAT OF COMPRESS/)

    const bundled = createHarness(
        "ses_range_description_bundled",
        buildMessages("ses_range_description_bundled"),
        { compressRange: COMPRESS_RANGE },
    )
    assert.equal(
        bundled.tool.description,
        `${COMPRESS_RANGE}${rangeFormat(bundled.state.idFormat)}`,
    )
    // The bundled prompt ends with a newline; trimming it would collapse the
    // required blank separator before the format section.
    assert.match(bundled.tool.description, /\n\nTHE FORMAT OF COMPRESS/)

    const blank = createHarness(
        "ses_range_description_blank",
        buildMessages("ses_range_description_blank"),
        { compressRange: "   " },
    )
    assert.equal(blank.tool.description, rangeFormat(blank.state.idFormat))
})

test("compress range rebuilds subagent message refs after session state was reset", async () => {
    const sessionID = "ses_subagent_compress"
    const rawMessages = buildMessages(sessionID)
    const h = createHarness(sessionID, rawMessages, { parentID: "ses_parent" })
    h.state.sessionId = "ses_other"
    h.state.messageIds.byRawId.set("other-message", "m0001")
    h.state.messageIds.byRef.set("m0001", "other-message")
    h.state.messageIds.nextRef = 2

    const result = await h.execute(
        [
            {
                startId: "m0001",
                endId: "m0002",
                summary: "Captured the initial investigation and follow-up request.",
            },
        ],
        "Subagent race fix",
    )

    assert.equal(result, "Compressed 2 messages into [Compressed conversation section].")
    assert.equal(h.state.sessionId, sessionID)
    assert.equal(h.state.isSubAgent, true)
    assert.equal(h.state.messageIds.byRef.get("m0001"), "msg-assistant-1")
    assert.equal(h.state.messageIds.byRef.get("m0002"), "msg-user-2")
    assert.equal(h.state.prune.messages.blocksById.size, 1)
    const block = Array.from(h.state.prune.messages.blocksById.values())[0]
    assert.equal(block?.createdAt, FIXED_NOW)
    const persisted = JSON.parse(h.memory.files.get(`/mem/dcp-range/${sessionID}.json`) ?? "")
    assert.equal(persisted.lastUpdated, new Date(FIXED_NOW).toISOString())
})

test("compress range mode appends protected prompt info", async () => {
    const sessionID = "ses_range_protect_tag"
    const rawMessages: WithParts[] = [
        {
            info: {
                id: "msg-user-1",
                role: "user",
                sessionID,
                agent: "assistant",
                model: {
                    providerID: "anthropic",
                    modelID: "claude-test",
                },
                time: { created: 1 },
            } as WithParts["info"],
            parts: [
                textPart(
                    "msg-user-1",
                    sessionID,
                    "part-user-1",
                    "Investigate the release. <protect>Keep the npm publish token note.</protect>",
                ),
            ],
        },
        {
            info: {
                id: "msg-assistant-1",
                role: "assistant",
                sessionID,
                agent: "assistant",
                time: { created: 2 },
            } as WithParts["info"],
            parts: [textPart("msg-assistant-1", sessionID, "part-assistant-1", "I checked it")],
        },
    ]
    const config = buildConfig()
    config.compress.protectTags = true
    const h = createHarness(sessionID, rawMessages, { config })

    await h.execute(
        [
            {
                startId: "m0001",
                endId: "m0002",
                summary: "Captured release investigation.",
            },
        ],
        "Protected range",
    )

    const block = Array.from(h.state.prune.messages.blocksById.values())[0]
    assert.match(
        block?.summary || "",
        /The following protected prompt information was included in this conversation verbatim:/,
    )
    assert.match(block?.summary || "", /Keep the npm publish token note\./)
})

test("compress range mode batches multiple ranges into one notification", async () => {
    const sessionID = "ses_range_compress_batch"
    const rawMessages = buildMessages(sessionID)
    const config = buildConfig()
    config.pruneNotification = "detailed"
    config.pruneNotificationType = "toast"
    const toastCalls: string[] = []
    const h = createHarness(sessionID, rawMessages, {
        config,
        parentID: "ses_parent",
        showToast: async ({ body }) => {
            toastCalls.push(body.message)
        },
    })

    const result = await h.execute(
        [
            {
                startId: "m0001",
                endId: "m0001",
                summary: "Captured the initial assistant investigation.",
            },
            {
                startId: "m0002",
                endId: "m0002",
                summary: "Captured the follow-up user request.",
            },
        ],
        "Batch stale notes",
    )

    assert.equal(result, "Compressed 2 messages into [Compressed conversation section].")
    assert.equal(h.state.prune.messages.blocksById.size, 2)
    assert.equal(toastCalls.length, 1)
    assert.match(toastCalls[0] || "", /▣ DCP \| -[^,\n]+ removed, \+[^\s\n]+ summary/)
    assert.match(toastCalls[0] || "", /Compression #1/)
    assert.match(toastCalls[0] || "", /▣ Compression #1 -[^,\n]+ removed, \+[^\s\n]+ summary/)
    assert.match(toastCalls[0] || "", /Topic: Batch stale notes/)
    assert.match(toastCalls[0] || "", /Items: 2 messages/)
})

test("compress range mode rejects overlapping batched ranges", async () => {
    const sessionID = "ses_range_compress_overlap"
    const rawMessages = buildMessages(sessionID)
    const h = createHarness(sessionID, rawMessages, { parentID: "ses_parent" })

    await assert.rejects(
        h.execute(
            [
                {
                    startId: "m0001",
                    endId: "m0002",
                    summary: "Captured the initial investigation and follow-up request.",
                },
                {
                    startId: "m0002",
                    endId: "m0002",
                    summary: "Captured the follow-up request again.",
                },
            ],
            "Overlapping ranges",
        ),
        /Overlapping ranges cannot be compressed in the same batch/,
    )

    assert.equal(h.state.prune.messages.blocksById.size, 0)
    assert.deepEqual(h.memory.writes, [])
})

test("compress range rejects a summary larger than the content it replaces", async () => {
    const sessionID = "ses_range_summary_guard"
    const rawMessages = buildMessages(sessionID)
    rawMessages[0]!.parts[0] = textPart(
        "msg-subagent-prompt",
        sessionID,
        "part-1",
        "word ".repeat(2000),
    )
    rawMessages[1]!.parts[0] = textPart(
        "msg-assistant-1",
        sessionID,
        "part-2",
        "word ".repeat(2000),
    )
    const h = createHarness(sessionID, rawMessages, { parentID: "ses_parent" })

    await assert.rejects(
        h.execute(
            [
                {
                    startId: "m0001",
                    endId: "m0002",
                    summary: "word ".repeat(10000),
                },
            ],
            "Oversized summary",
            { messageID: "msg-compress-summary-guard" },
        ),
        /summary is too large/,
    )
    assert.equal(h.state.prune.messages.blocksById.size, 0)
    assert.deepEqual(h.memory.writes, [])
})

test("compress range replaces an active block with a token-bearing summary", async () => {
    const sessionID = "ses_range_block_replacement"
    const rawMessages = buildMessages(sessionID)
    const h = createHarness(sessionID, rawMessages, { parentID: "ses_parent" })

    h.state.prune.messages.blocksById.set(1, {
        blockId: 1,
        runId: 1,
        active: true,
        deactivatedByUser: false,
        compressedTokens: 10,
        summaryTokens: 1500,
        durationMs: 0,
        mode: "range" as const,
        topic: "Seed",
        batchTopic: "Seed",
        startId: "m0001",
        endId: "m0002",
        anchorMessageId: "msg-assistant-1",
        compressMessageId: "msg-seed",
        compressCallId: "call-seed",
        includedBlockIds: [],
        consumedBlockIds: [],
        parentBlockIds: [],
        directMessageIds: [],
        directToolIds: [],
        effectiveMessageIds: ["msg-assistant-1"],
        effectiveToolIds: [],
        createdAt: 1,
        summary: "Seed summary",
    })
    h.state.prune.messages.activeBlockIds.add(1)
    h.state.prune.messages.activeByAnchorMessageId.set("msg-assistant-1", 1)
    h.state.prune.messages.nextBlockId = 2
    h.state.sessionId = sessionID

    const result = await h.execute(
        [{ startId: "b1", endId: "b1", summary: "Replacement summary." }],
        "Block replacement",
        { messageID: "msg-compress-block-replacement" },
    )

    assert.equal(result, "Compressed 1 messages into [Compressed conversation section].")
    const replacement = h.state.prune.messages.blocksById.get(2)
    assert.deepEqual(replacement?.consumedBlockIds, [1])
    assert.equal(h.state.prune.messages.blocksById.get(1)?.active, false)
    const persisted = JSON.parse(h.memory.files.get(`/mem/dcp-range/${sessionID}.json`) ?? "")
    assert.equal(persisted.lastUpdated, new Date(FIXED_NOW).toISOString())
})

test("compress range accepts a block-only replacement below the content budget", async () => {
    const sessionID = "ses_range_block_only_accept"
    const rawMessages = buildMessages(sessionID)
    const h = createHarness(sessionID, rawMessages, { parentID: "ses_parent" })

    const seeded = {
        blockId: 1,
        runId: 1,
        active: true,
        deactivatedByUser: false,
        compressedTokens: 10,
        summaryTokens: 1500,
        durationMs: 0,
        mode: "range" as const,
        topic: "Seed",
        batchTopic: "Seed",
        startId: "m0001",
        endId: "m0002",
        anchorMessageId: "msg-assistant-1",
        compressMessageId: "msg-seed",
        compressCallId: "call-seed",
        includedBlockIds: [],
        consumedBlockIds: [],
        parentBlockIds: [],
        directMessageIds: [],
        directToolIds: [],
        effectiveMessageIds: ["msg-assistant-1"],
        effectiveToolIds: [],
        createdAt: 1,
        summary: "Seed summary",
    }
    h.state.prune.messages.blocksById.set(1, seeded)
    h.state.prune.messages.activeBlockIds.add(1)
    h.state.prune.messages.activeByAnchorMessageId.set("msg-assistant-1", 1)
    h.state.prune.messages.nextBlockId = 2
    h.state.sessionId = sessionID

    // b1..b1 expands the consumed block at the start boundary, so the final
    // summary is the seed summary followed by the replacement. The block budget
    // is 1500 summary tokens plus the 6 tokens of the anchored message.
    const summary = "word ".repeat(1200).trim()
    const finalSummary = `Seed summary\n\n${summary}`
    const wrappedTokens = countTokens(wrapCompressedSummary(1, finalSummary, h.state.idFormat))
    assert.ok(
        wrappedTokens > 1000 && wrappedTokens < 1505,
        `expected ${wrappedTokens} wrapped tokens to fall strictly between 1000 and 1505`,
    )
    assert.ok(wrappedTokens < 1506)

    const result = await h.execute(
        [{ startId: "b1", endId: "b1", summary }],
        "Accepted block replacement",
        { messageID: "msg-compress-block-only-accept" },
    )

    assert.equal(result, "Compressed 1 messages into [Compressed conversation section].")
    const replacement = h.state.prune.messages.blocksById.get(2)
    assert.equal(replacement?.active, true)
    assert.equal(replacement?.summaryTokens, wrappedTokens)
    assert.deepEqual(replacement?.consumedBlockIds, [1])
    assert.equal(h.state.prune.messages.blocksById.get(1)?.active, false)

    const persisted = JSON.parse(h.memory.files.get(`/mem/dcp-range/${sessionID}.json`) ?? "")
    assert.equal(persisted.prune.messages.blocksById["2"].active, true)
    assert.equal(persisted.prune.messages.blocksById["2"].summaryTokens, wrappedTokens)
    assert.deepEqual(persisted.prune.messages.blocksById["2"].consumedBlockIds, [1])
    assert.equal(persisted.prune.messages.blocksById["1"].active, false)
    assert.equal(persisted.lastUpdated, new Date(FIXED_NOW).toISOString())
})

test("compress range rejects an oversized block-only replacement without touching seed state", async () => {
    const sessionID = "ses_range_block_only_guard"
    const rawMessages = buildMessages(sessionID)
    const h = createHarness(sessionID, rawMessages, { parentID: "ses_parent" })

    const seeded = {
        blockId: 1,
        runId: 1,
        active: true,
        deactivatedByUser: false,
        compressedTokens: 10,
        summaryTokens: 1500,
        durationMs: 0,
        mode: "range" as const,
        topic: "Seed",
        batchTopic: "Seed",
        startId: "m0001",
        endId: "m0002",
        anchorMessageId: "msg-assistant-1",
        compressMessageId: "msg-seed",
        compressCallId: "call-seed",
        includedBlockIds: [],
        consumedBlockIds: [],
        parentBlockIds: [],
        directMessageIds: [],
        directToolIds: [],
        effectiveMessageIds: ["msg-assistant-1"],
        effectiveToolIds: [],
        createdAt: 1,
        summary: "Seed summary",
    }
    h.state.prune.messages.blocksById.set(1, seeded)
    h.state.prune.messages.activeBlockIds.add(1)
    h.state.prune.messages.activeByAnchorMessageId.set("msg-assistant-1", 1)
    h.state.prune.messages.nextBlockId = 2
    h.state.sessionId = sessionID

    await assert.rejects(
        h.execute(
            [
                {
                    startId: "b1",
                    endId: "b1",
                    summary: "word ".repeat(3000),
                },
            ],
            "Oversized block replacement",
            { messageID: "msg-compress-block-only-guard" },
        ),
        (error: unknown) =>
            error instanceof Error && error.message.includes("1506 tokens of content"),
    )

    // Block-only ranges contribute their summary tokens to the budget; if that
    // input is ignored the replacement would be accepted and published.
    assert.equal(h.state.prune.messages.blocksById.get(1), seeded)
    assert.equal(h.state.prune.messages.blocksById.get(1)?.active, true)
    assert.equal(h.state.prune.messages.blocksById.size, 1)
    assert.deepEqual([...h.state.prune.messages.activeBlockIds], [1])
    assert.equal(h.state.prune.messages.activeByAnchorMessageId.get("msg-assistant-1"), 1)
    assert.equal(h.state.prune.messages.nextBlockId, 2)
    assert.equal(h.state.prune.messages.nextRunId, 1)
    assert.deepEqual(h.memory.writes, [])
    assert.equal(h.memory.files.size, 0)
    assert.deepEqual(h.memory.events, [])
})

test("compress range publishes a staged clone only after ownership checks", async () => {
    const sessionID = "ses_range_staged_publish"
    const rawMessages = buildMessages(sessionID)
    const h = createHarness(sessionID, rawMessages, {
        parentID: "ses_parent",
        assertOwnership: () => {},
    })

    const result = await h.execute(
        [
            {
                startId: "m0001",
                endId: "m0001",
                summary: "Captured the staged assistant investigation.",
            },
        ],
        "Staged publish",
    )

    assert.equal(result, "Compressed 1 messages into [Compressed conversation section].")
    assert.equal(h.state.prune.messages.blocksById.size, 1)
    const persisted = JSON.parse(h.memory.files.get(`/mem/dcp-range/${sessionID}.json`) ?? "")
    assert.equal(persisted.lastUpdated, new Date(FIXED_NOW).toISOString())
    // Fences run at preparation, commit, and around mkdir; the disk write is
    // the last step and sees a fresh ownership check immediately before it.
    assert.deepEqual(h.memory.events, [
        "fence",
        "fence",
        "fence",
        "fence",
        "fence",
        "mkdir",
        "fence",
        "write",
    ])
})

test("compress range does not mutate shared state when ownership is revoked before publication", async () => {
    const sessionID = "ses_range_staged_revoked"
    const rawMessages = buildMessages(sessionID)
    let revoked = false
    const h = createHarness(sessionID, rawMessages, {
        parentID: "ses_parent",
        assertOwnership: () => {
            if (revoked) {
                throw new Error("ownership revoked")
            }
        },
        validateTarget: async () => {
            revoked = true
        },
    })

    const before = structuredClone(h.state)

    await assert.rejects(
        h.execute(
            [
                {
                    startId: "m0001",
                    endId: "m0001",
                    summary: "Captured work that must never be published.",
                },
            ],
            "Revoked publish",
        ),
        /ownership revoked/,
    )

    // Compare the entire shared state, not selected fields: publishing even a
    // single staged field (for example isSubAgent) before the fence would
    // change the object another tool is using.
    assert.deepEqual(h.state, before)
    assert.deepEqual(h.memory.writes, [])
    assert.equal(h.memory.files.size, 0)
    assert.deepEqual(h.memory.events, ["fence", "fence", "fence", "validate", "fence"])
})

test("resolveRanges preserves batched boundary refs, order, and overlap errors", () => {
    const sessionID = "ses_range_batch_parity"
    const rawMessages = buildMessages(sessionID)
    const state = createSessionState()
    state.sessionId = sessionID
    state.messageIds.byRef.set("m0001", "msg-subagent-prompt")
    state.messageIds.byRef.set("m0002", "msg-assistant-1")
    state.messageIds.byRef.set("m0003", "msg-user-2")
    state.prune.messages.blocksById.set(1, {
        blockId: 1,
        active: true,
        anchorMessageId: "msg-assistant-1",
    } as any)
    const context = buildSearchContext(state, rawMessages)
    const args = {
        topic: "Batch parity",
        content: [
            { startId: "b1", endId: "m0003", summary: "second range" },
            { startId: "m0001", endId: "m0001", summary: "first range" },
        ],
    }

    const plans = resolveRanges(args, context, state)
    const expected = args.content.map((entry, index) => {
        const normalizedEntry = {
            startId: entry.startId.trim(),
            endId: entry.endId.trim(),
            summary: entry.summary,
        }
        const { startReference, endReference } = resolveBoundaryIds(
            context,
            state,
            normalizedEntry.startId,
            normalizedEntry.endId,
        )
        return {
            index,
            entry: normalizedEntry,
            selection: resolveSelection(context, startReference, endReference),
            anchorMessageId: resolveAnchorMessageId(startReference),
        }
    })

    assert.deepEqual(plans, expected)
    assert.deepEqual(
        plans.map((plan) => plan.index),
        [0, 1],
    )
    assert.equal(plans[0]?.selection.startReference.kind, "compressed-block")
    assert.equal(plans[0]?.anchorMessageId, "msg-assistant-1")
    assert.deepEqual(plans[0]?.selection.requiredBlockIds, [1])
    assert.deepEqual(plans[0]?.selection.messageIds, ["msg-assistant-1", "msg-user-2"])
    assert.deepEqual(plans[1]?.selection.messageIds, ["msg-subagent-prompt"])
    validateNonOverlapping(plans)

    const overlapPlans = resolveRanges(
        {
            topic: "Overlap",
            content: [
                { startId: "m0001", endId: "m0002", summary: "first" },
                { startId: "b1", endId: "m0003", summary: "second" },
            ],
        },
        context,
        state,
    )
    assert.throws(
        () => validateNonOverlapping(overlapPlans),
        /content\[0\] \(m0001\.\.m0002\) overlaps content\[1\] \(b1\.\.m0003\)\. Overlapping ranges cannot be compressed in the same batch\./,
    )

    assert.throws(
        () =>
            resolveRanges(
                {
                    topic: "Invalid",
                    content: [{ startId: "bogus", endId: "m0001", summary: "invalid" }],
                },
                context,
                state,
            ),
        /startId is invalid/,
    )
    assert.throws(
        () =>
            resolveRanges(
                {
                    topic: "Unknown",
                    content: [{ startId: "m9999", endId: "m0001", summary: "unknown" }],
                },
                context,
                state,
            ),
        /startId m9999 is not available/,
    )
    assert.throws(
        () =>
            resolveRanges(
                {
                    topic: "Unknown block",
                    content: [{ startId: "b99", endId: "m0003", summary: "unknown block" }],
                },
                context,
                state,
            ),
        /startId b99 is not available/,
    )
    assert.throws(
        () =>
            resolveRanges(
                {
                    topic: "Reversed",
                    content: [{ startId: "m0003", endId: "m0001", summary: "reversed" }],
                },
                context,
                state,
            ),
        /startId m0003 appears after endId m0001/,
    )
})

test("resolveRanges rebuilds boundary lookup for each call", () => {
    const sessionID = "ses_range_stale_lookup"
    const rawMessages = buildMessages(sessionID)
    const state = createSessionState()
    state.sessionId = sessionID
    state.messageIds.byRef.set("m0001", "msg-subagent-prompt")
    state.messageIds.byRef.set("m0002", "msg-assistant-1")
    const context = buildSearchContext(state, rawMessages)
    const args = {
        topic: "Stale lookup",
        content: [{ startId: "m0001", endId: "m0001", summary: "before ignored" }],
    }

    assert.equal(resolveRanges(args, context, state).length, 1)
    ;(rawMessages[0]!.parts[0] as unknown as { ignored?: boolean }).ignored = true
    assert.throws(() => resolveRanges(args, context, state), /startId m0001 is not available/)
})

test("compress range mode appends protected user messages verbatim", async () => {
    const sessionID = "ses_range_protect_user"
    const rawMessages = buildMessages(sessionID)
    const config = buildConfig()
    config.compress.protectUserMessages = true
    const h = createHarness(sessionID, rawMessages, { config })

    const result = await h.execute(
        [
            {
                startId: "m0001",
                endId: "m0001",
                summary: "Captured the initial request.",
            },
        ],
        "Protected user message",
    )

    assert.equal(result, "Compressed 1 messages into [Compressed conversation section].")
    const block = Array.from(h.state.prune.messages.blocksById.values())[0]
    assert.match(
        block?.summary || "",
        /The following user messages were sent in this conversation verbatim:/,
    )
    assert.match(block?.summary || "", /Investigate the issue/)
})

test("compress range staged clone matches direct execution state and snapshot", async () => {
    const sessionID = "ses_range_staged_equality"
    const content = [
        {
            startId: "m0001",
            endId: "m0002",
            summary: "Captured staged equality.",
        },
    ]
    const direct = createHarness(sessionID, buildMessages(sessionID), {
        parentID: "ses_parent",
    })
    const staged = createHarness(sessionID, buildMessages(sessionID), {
        parentID: "ses_parent",
        assertOwnership: () => {},
    })

    const directResult = await direct.execute(content, "Staged equality")
    const stagedResult = await staged.execute(content, "Staged equality")

    assert.equal(stagedResult, directResult)
    assert.deepEqual(staged.state, direct.state)
    const persistedPath = `/mem/dcp-range/${sessionID}.json`
    assert.equal(staged.memory.files.get(persistedPath), direct.memory.files.get(persistedPath))
    assert.deepEqual(staged.metadataCalls, direct.metadataCalls)
})
