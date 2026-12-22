import assert from "node:assert/strict"
import test from "node:test"
import type { PluginConfig } from "../lib/config"
import { Logger } from "../lib/logger"
import { injectCompressNudges, injectMessageIds } from "../lib/messages/inject/inject"
import { injectExtendedSubAgentResults } from "../lib/messages/inject/subagent-results"
import {
    addAnchor,
    applyAnchoredNudges,
    countMessagesAfterIndex,
    findLastNonIgnoredMessage,
    getIterationNudgeThreshold,
    getModelInfo,
    getNudgeFrequency,
    isContextOverLimits,
} from "../lib/messages/inject/utils"
import {
    buildPriorityMap,
    classifyMessagePriority,
    listPriorityRefsBeforeIndex,
} from "../lib/messages/priority"
import {
    PRUNED_QUESTION_INPUT_REPLACEMENT,
    PRUNED_TOOL_ERROR_INPUT_REPLACEMENT,
    PRUNED_TOOL_OUTPUT_REPLACEMENT,
    prune,
} from "../lib/messages/prune"
import {
    getLastUserMessage,
    isIgnoredUserMessage,
    isProtectedUserMessage,
    messageHasCompress,
} from "../lib/messages/query"
import { stripStaleMetadata } from "../lib/messages/reasoning-strip"
import { filterMessages, isMessageWithInfo } from "../lib/messages/shape"
import { syncCompressionBlocks } from "../lib/messages/sync"
import {
    appendToAllToolParts,
    appendToLastTextPart,
    appendToTextPart,
    appendToToolPart,
    buildToolIdList,
    cleanResponsesEvent,
    cleanResponsesStream,
    createSyntheticTextPart,
    createSyntheticUserMessage,
    hasContent,
    replaceBlockIdsWithBlocked,
    stripHallucinations,
    stripHallucinationsFromString,
} from "../lib/messages/utils"
import {
    appendGuidanceToDcpTag,
    buildCompressedBlockGuidance,
    renderMessagePriorityGuidance,
} from "../lib/prompts/extensions/nudge"
import type { RuntimePrompts } from "../lib/prompts/store"
import {
    createSessionState,
    type CompressionBlock,
    type SessionState,
    type WithParts,
} from "../lib/state"

const SESSION = "ses_coverage"

function buildConfig(overrides: Partial<PluginConfig> = {}): PluginConfig {
    const compress = {
        mode: "message" as const,
        permission: "allow" as const,
        showCompression: false,
        summaryBuffer: false,
        maxContextLimit: 150000 as number | `${number}%`,
        minContextLimit: 50000 as number | `${number}%`,
        modelMaxLimits: undefined as Record<string, number | `${number}%`> | undefined,
        modelMinLimits: undefined as Record<string, number | `${number}%`> | undefined,
        nudgeFrequency: 5,
        iterationNudgeThreshold: 15,
        nudgeForce: "soft" as const,
        protectedTools: ["task"],
        protectTags: false,
        protectUserMessages: false,
        outOfBand: "off" as const,
        outOfBandChunkTokens: 1,
        outOfBandMaxChunks: 1,
    }

    const base = {
        enabled: true,
        autoUpdate: false,
        debug: false,
        pruneNotification: "off" as const,
        pruneNotificationType: "chat" as const,
        commands: { enabled: true, protectedTools: [] },
        manualMode: { enabled: false, automaticStrategies: true },
        turnProtection: { enabled: false, turns: 4 },
        experimental: { allowSubAgents: false, customPrompts: false },
        protectedFilePatterns: [],
        compress,
        strategies: {
            deduplication: { enabled: true, protectedTools: [] },
            purgeErrors: { enabled: true, turns: 4, protectedTools: [] },
        },
    }

    return {
        ...base,
        ...overrides,
        commands: { ...base.commands, ...overrides.commands },
        manualMode: { ...base.manualMode, ...overrides.manualMode },
        turnProtection: { ...base.turnProtection, ...overrides.turnProtection },
        experimental: { ...base.experimental, ...overrides.experimental },
        compress: { ...compress, ...overrides.compress },
        strategies: {
            deduplication: {
                ...base.strategies.deduplication,
                ...overrides.strategies?.deduplication,
            },
            purgeErrors: { ...base.strategies.purgeErrors, ...overrides.strategies?.purgeErrors },
        },
    } as PluginConfig
}

function textPart(
    messageID: string,
    text: unknown,
    extra: Record<string, unknown> = {},
): WithParts["parts"][number] {
    return {
        id: `${messageID}-text-${Math.random().toString(16).slice(2)}`,
        sessionID: SESSION,
        messageID,
        type: "text",
        text,
        ...extra,
    } as WithParts["parts"][number]
}

function completedToolPart(
    messageID: string,
    callID: string,
    tool: string,
    output: unknown,
    input: Record<string, unknown> = { description: "demo" },
) {
    return {
        id: `${callID}-part`,
        sessionID: SESSION,
        messageID,
        type: "tool" as const,
        tool,
        callID,
        state: {
            status: "completed" as const,
            input,
            output: output as string,
            title: "demo",
            metadata: {},
            time: { start: 1, end: 2 },
        },
    }
}

function userMessage(
    id: string,
    parts: WithParts["parts"],
    overrides: Record<string, unknown> = {},
): WithParts {
    return {
        info: {
            id,
            sessionID: SESSION,
            role: "user",
            agent: "assistant",
            model: { providerID: "lab", modelID: "model" },
            time: { created: 1 },
            ...overrides,
        } as WithParts["info"],
        parts,
    }
}

function assistantMessage(
    id: string,
    parts: WithParts["parts"],
    overrides: Record<string, unknown> = {},
): WithParts {
    return {
        info: {
            id,
            sessionID: SESSION,
            role: "assistant",
            agent: "assistant",
            time: { created: 2 },
            ...overrides,
        } as WithParts["info"],
        parts,
    }
}

function buildRuntimePrompts(overrides: Partial<RuntimePrompts> = {}): RuntimePrompts {
    return {
        system: "SYSTEM",
        compressRange: "RANGE",
        compressMessage: "MESSAGE",
        contextLimitNudge: "<dcp-system-reminder>CONTEXT_NUDGE</dcp-system-reminder>",
        turnNudge: "<dcp-system-reminder>TURN_NUDGE</dcp-system-reminder>",
        iterationNudge: "<dcp-system-reminder>ITERATION_NUDGE</dcp-system-reminder>",
        manualExtension: "MANUAL",
        subagentExtension: "SUBAGENT",
        ...overrides,
    }
}

function buildBlock(overrides: Partial<CompressionBlock> & { blockId: number }): CompressionBlock {
    return {
        runId: 1,
        active: true,
        deactivatedByUser: false,
        compressedTokens: 0,
        summaryTokens: 0,
        durationMs: 0,
        topic: "topic",
        startId: "m1",
        endId: "m2",
        anchorMessageId: "msg-anchor",
        compressMessageId: "msg-compress",
        includedBlockIds: [],
        consumedBlockIds: [],
        parentBlockIds: [],
        directMessageIds: [],
        directToolIds: [],
        effectiveMessageIds: [],
        effectiveToolIds: [],
        createdAt: 1,
        summary: "summary",
        ...overrides,
    }
}

function logger(): Logger {
    return new Logger(false)
}

// ---------------------------------------------------------------------------
// shape
// ---------------------------------------------------------------------------

test("isMessageWithInfo rejects malformed messages", () => {
    assert.equal(isMessageWithInfo(null), false)
    assert.equal(isMessageWithInfo("message"), false)
    assert.equal(isMessageWithInfo({}), false)
    assert.equal(isMessageWithInfo({ info: null, parts: [] }), false)
    assert.equal(
        isMessageWithInfo({
            info: { id: "", sessionID: SESSION, role: "user", time: { created: 1 } },
            parts: [],
        }),
        false,
    )
    assert.equal(
        isMessageWithInfo({
            info: { id: "m", sessionID: "", role: "user", time: { created: 1 } },
            parts: [],
        }),
        false,
    )
    assert.equal(
        isMessageWithInfo({
            info: { id: "m", sessionID: SESSION, role: "system", time: { created: 1 } },
            parts: [],
        }),
        false,
    )
    assert.equal(
        isMessageWithInfo({ info: { id: "m", sessionID: SESSION, role: "user" }, parts: [] }),
        false,
    )
    assert.equal(
        isMessageWithInfo({
            info: { id: "m", sessionID: SESSION, role: "user", time: null },
            parts: [],
        }),
        false,
    )
    assert.equal(
        isMessageWithInfo({
            info: { id: "m", sessionID: SESSION, role: "user", time: { created: "1" } },
            parts: [],
        }),
        false,
    )
    assert.equal(
        isMessageWithInfo({
            info: { id: "m", sessionID: SESSION, role: "user", time: { created: 1 } },
        }),
        false,
    )
    assert.equal(isMessageWithInfo(userMessage("m", [])), true)
})

test("filterMessages drops malformed entries", () => {
    assert.deepEqual(filterMessages(undefined), [])
    assert.deepEqual(filterMessages("nope"), [])
    const valid = userMessage("valid", [])
    const filtered = filterMessages([valid, null, { info: {} }])
    assert.deepEqual(filtered, [valid])
})

// ---------------------------------------------------------------------------
// query
// ---------------------------------------------------------------------------

test("query helpers handle invalid shapes and ignored messages", () => {
    assert.equal(isIgnoredUserMessage(null as unknown as WithParts), false)
    assert.equal(isIgnoredUserMessage(userMessage("ignored", [])), true)
    assert.equal(
        isIgnoredUserMessage(
            userMessage("partially", [
                textPart("partially", "hi"),
                textPart("partially", "yo", { ignored: true }),
            ]),
        ),
        false,
    )
    assert.equal(
        isIgnoredUserMessage(
            userMessage("all-ignored", [textPart("all-ignored", "hi", { ignored: true })]),
        ),
        true,
    )
    assert.equal(isIgnoredUserMessage(assistantMessage("assistant", [])), false)

    assert.equal(getLastUserMessage([assistantMessage("a1", [])]), null)
    assert.equal(getLastUserMessage([], 5), null)
    assert.equal(
        getLastUserMessage([
            userMessage("u1", [textPart("u1", "one")]),
            userMessage("u2", [textPart("u2", "two")]),
        ])?.info.id,
        "u2",
    )
    assert.equal(
        getLastUserMessage(
            [null as unknown as WithParts, userMessage("u1", [textPart("u1", "one")])],
            undefined,
        )?.info.id,
        "u1",
    )
    assert.equal(
        getLastUserMessage([userMessage("u1", [textPart("u1", "one")]), userMessage("ignored", [])])
            ?.info.id,
        "u1",
    )

    assert.equal(messageHasCompress(null as unknown as WithParts), false)
    assert.equal(messageHasCompress(userMessage("u", [])), false)
    assert.equal(messageHasCompress(assistantMessage("a", [])), false)
    assert.equal(
        messageHasCompress(
            assistantMessage("a", [completedToolPart("a", "call", "compress", "done")]),
        ),
        true,
    )
    assert.equal(
        messageHasCompress(
            assistantMessage("a", [
                {
                    ...completedToolPart("a", "call", "compress", "done"),
                    state: { status: "pending", input: {}, raw: "" },
                } as WithParts["parts"][number],
            ]),
        ),
        false,
    )
})

test("isProtectedUserMessage requires message mode, protection, and a real user message", () => {
    const message = userMessage("u", [textPart("u", "hello")])
    assert.equal(isProtectedUserMessage(buildConfig(), message), false)
    assert.equal(
        isProtectedUserMessage(
            buildConfig({ compress: { ...buildConfig().compress, protectUserMessages: false } }),
            message,
        ),
        false,
    )
    assert.equal(
        isProtectedUserMessage(
            buildConfig({
                compress: { ...buildConfig().compress, mode: "range", protectUserMessages: true },
            }),
            message,
        ),
        false,
    )
    assert.equal(
        isProtectedUserMessage(
            buildConfig({ compress: { ...buildConfig().compress, protectUserMessages: true } }),
            assistantMessage("a", []),
        ),
        false,
    )
    assert.equal(
        isProtectedUserMessage(
            buildConfig({ compress: { ...buildConfig().compress, protectUserMessages: true } }),
            userMessage("ignored", []),
        ),
        false,
    )
    assert.equal(isProtectedUserMessage(buildConfig(), null as unknown as WithParts), false)
    assert.equal(
        isProtectedUserMessage(
            buildConfig({ compress: { ...buildConfig().compress, protectUserMessages: true } }),
            message,
        ),
        true,
    )
})

// ---------------------------------------------------------------------------
// priority
// ---------------------------------------------------------------------------

test("classifyMessagePriority splits low, medium, and high token counts", () => {
    assert.equal(classifyMessagePriority(0), "low")
    assert.equal(classifyMessagePriority(499), "low")
    assert.equal(classifyMessagePriority(500), "medium")
    assert.equal(classifyMessagePriority(4999), "medium")
    assert.equal(classifyMessagePriority(5000), "high")
})

test("buildPriorityMap only builds in message mode and skips ineligible messages", () => {
    const rangeState = createSessionState()
    assert.equal(
        buildPriorityMap(
            buildConfig({ compress: { ...buildConfig().compress, mode: "range" } }),
            rangeState,
            [],
        ).size,
        0,
    )

    const state = createSessionState()
    const config = buildConfig({
        compress: { ...buildConfig().compress, protectUserMessages: true },
    })
    state.messageIds.byRawId.set("compress", "m1")
    state.messageIds.byRawId.set("plain", "m2")
    state.messageIds.byRawId.set("compact", "m3")

    state.lastCompaction = 100
    const messages = [
        userMessage("ignored", []),
        userMessage("protected", [textPart("protected", "keep me")], { time: { created: 200 } }),
        userMessage("compact", [textPart("compact", "old")], { time: { created: 1 } }),
        assistantMessage("compress", [completedToolPart("compress", "call", "compress", "done")], {
            time: { created: 200 },
        }),
        assistantMessage("plain", [textPart("plain", "tiny")], { time: { created: 200 } }),
        assistantMessage("unmapped", [textPart("unmapped", "no ref")], { time: { created: 200 } }),
    ]

    const priorities = buildPriorityMap(config, state, messages)
    assert.equal(priorities.size, 2)
    assert.deepEqual(priorities.get("compress")?.priority, "high")
    assert.deepEqual(priorities.get("plain")?.priority, "low")
    assert.equal(priorities.get("protected"), undefined)
    assert.equal(priorities.get("compact"), undefined)
    assert.equal(priorities.get("unmapped"), undefined)
})

test("listPriorityRefsBeforeIndex handles missing messages, duplicates, and priority filters", () => {
    const priorities = new Map<
        string,
        { ref: string; tokenCount: number; priority: "low" | "medium" | "high" }
    >([
        ["a", { ref: "m1", tokenCount: 1, priority: "high" }],
        ["b", { ref: "m1", tokenCount: 1, priority: "high" }],
        ["c", { ref: "m2", tokenCount: 1, priority: "low" }],
        ["d", { ref: "m3", tokenCount: 1, priority: "high" }],
    ])
    const messages = [
        userMessage("a", []),
        userMessage("b", []),
        userMessage("c", []),
        null as unknown as WithParts,
        userMessage("d", []),
        userMessage("a", []),
    ]

    assert.deepEqual(listPriorityRefsBeforeIndex(messages, priorities, 6, "high"), ["m1", "m3"])
    assert.deepEqual(listPriorityRefsBeforeIndex(messages, priorities, 6, "low"), ["m2"])
    assert.deepEqual(listPriorityRefsBeforeIndex(messages, priorities, -1, "high"), [])
    assert.deepEqual(listPriorityRefsBeforeIndex(messages, priorities, 99, "high"), ["m1", "m3"])
})

// ---------------------------------------------------------------------------
// reasoning-strip
// ---------------------------------------------------------------------------

test("stripStaleMetadata without a user message leaves messages untouched", () => {
    const assistant = assistantMessage(
        "a",
        [textPart("a", "answer", { metadata: { provider: "x" } })],
        { modelID: "other", providerID: "other" },
    )
    stripStaleMetadata([assistant])
    assert.deepEqual((assistant.parts[0] as { metadata?: unknown }).metadata, { provider: "x" })
})

test("stripStaleMetadata drops metadata from parts of a different model only", () => {
    const user = userMessage("u", [textPart("u", "question")])
    const same = assistantMessage(
        "same",
        [
            textPart("same", "text", { metadata: { a: 1 } }),
            {
                ...completedToolPart("same", "call", "read", "out"),
                metadata: { b: 2 },
            } as WithParts["parts"][number],
            {
                ...textPart("same", "reason"),
                type: "reasoning",
                text: "reason",
                metadata: { c: 3 },
                time: { start: 1 },
            },
            {
                id: "file",
                sessionID: SESSION,
                messageID: "same",
                type: "file",
                mime: "text/plain",
                url: "file://x",
            },
        ],
        { modelID: "model", providerID: "lab" },
    )
    const different = assistantMessage(
        "different",
        [
            textPart("different", "text", { metadata: { a: 1 } }),
            {
                ...completedToolPart("different", "call2", "read", "out"),
                metadata: { b: 2 },
            } as WithParts["parts"][number],
            {
                ...textPart("different", "reason"),
                type: "reasoning",
                text: "reason",
                metadata: { c: 3 },
                time: { start: 1 },
            },
            {
                id: "file2",
                sessionID: SESSION,
                messageID: "different",
                type: "file",
                mime: "text/plain",
                url: "file://x",
            },
            textPart("different", "no metadata"),
        ],
        { modelID: "other", providerID: "other" },
    )

    stripStaleMetadata([user, same, different])

    assert.deepEqual((same.parts[0] as { metadata?: unknown }).metadata, { a: 1 })
    assert.equal("metadata" in (different.parts[0] as object), false)
    assert.equal("metadata" in (different.parts[1] as object), false)
    assert.equal("metadata" in (different.parts[2] as object), false)
    assert.equal("metadata" in (different.parts[3] as object), false)
    assert.equal((different.parts[4] as { text: string }).text, "no metadata")
})

// ---------------------------------------------------------------------------
// sync
// ---------------------------------------------------------------------------

test("syncCompressionBlocks returns when no blocks are stored", () => {
    const state = createSessionState()
    syncCompressionBlocks(state, logger(), [])
    assert.equal(state.prune.messages.activeBlockIds.size, 0)
})

test("syncCompressionBlocks deactivates blocks with missing origins and user deactivation", () => {
    const state = createSessionState()
    const messages = [userMessage("msg-anchor", [])]
    const missing = buildBlock({
        blockId: 1,
        compressMessageId: "",
        createdAt: 1,
        deactivatedAt: 7,
        deactivatedByBlockId: 9,
    })
    const missingUnknown = buildBlock({
        blockId: 2,
        compressMessageId: "gone",
        createdAt: 1,
    })
    const userOff = buildBlock({
        blockId: 3,
        compressMessageId: "msg-anchor",
        anchorMessageId: "msg-anchor",
        deactivatedByUser: true,
        createdAt: 2,
    })
    const userOffStamp = buildBlock({
        blockId: 4,
        compressMessageId: "msg-anchor",
        anchorMessageId: "msg-anchor",
        deactivatedByUser: true,
        deactivatedAt: 11,
        createdAt: 2,
    })
    const alreadyInactive = buildBlock({
        blockId: 5,
        active: false,
        compressMessageId: "gone",
        createdAt: 3,
    })
    state.prune.messages.blocksById.set(1, missing)
    state.prune.messages.blocksById.set(2, missingUnknown)
    state.prune.messages.blocksById.set(3, userOff)
    state.prune.messages.blocksById.set(4, userOffStamp)
    state.prune.messages.blocksById.set(5, alreadyInactive)
    state.prune.messages.activeBlockIds.add(1)

    syncCompressionBlocks(state, logger(), messages)

    assert.equal(missing.active, false)
    assert.equal(typeof missing.deactivatedAt, "number")
    assert.equal(missing.deactivatedByBlockId, undefined)
    assert.equal(missingUnknown.active, false)
    assert.equal(userOff.active, false)
    assert.equal(typeof userOff.deactivatedAt, "number")
    assert.equal(userOffStamp.deactivatedAt, 11)
    assert.equal(alreadyInactive.active, false)
    assert.equal(state.prune.messages.activeBlockIds.size, 0)
})

test("syncCompressionBlocks consumes earlier blocks and rebuilds message block lists", () => {
    const state = createSessionState()
    const messages = [
        userMessage("msg-anchor", []),
        userMessage("msg-other", []),
        userMessage("msg-compress", []),
    ]
    const consumed = buildBlock({
        blockId: 1,
        compressMessageId: "msg-other",
        anchorMessageId: "msg-other",
        createdAt: 1,
    })
    const consumer = buildBlock({
        blockId: 2,
        compressMessageId: "msg-compress",
        anchorMessageId: "msg-anchor",
        consumedBlockIds: [1, 99],
        createdAt: 2,
    })
    const skippedConsumer = buildBlock({
        blockId: 3,
        compressMessageId: "msg-compress",
        anchorMessageId: "msg-missing",
        consumedBlockIds: [77],
        createdAt: 3,
    })
    state.prune.messages.blocksById.set(1, consumed)
    state.prune.messages.blocksById.set(2, consumer)
    state.prune.messages.blocksById.set(3, skippedConsumer)
    state.prune.messages.activeBlockIds.add(1)
    state.prune.messages.activeByAnchorMessageId.set("msg-other", 1)
    state.prune.messages.byMessageId.set("msg-other", {
        tokenCount: 1,
        allBlockIds: [1, 1, -3, 2.5, 2],
        activeBlockIds: [1],
    })
    state.prune.messages.byMessageId.set("msg-anchor", {
        tokenCount: 1,
        allBlockIds: undefined as unknown as number[],
        activeBlockIds: [2],
    })

    syncCompressionBlocks(state, logger(), messages)

    assert.equal(consumed.active, false)
    assert.equal(consumed.deactivatedByBlockId, 2)
    assert.equal(state.prune.messages.activeByAnchorMessageId.has("msg-other"), false)
    assert.equal(state.prune.messages.activeByAnchorMessageId.get("msg-anchor"), 2)
    assert.deepEqual(state.prune.messages.byMessageId.get("msg-other")?.allBlockIds, [1, 2])
    assert.deepEqual(state.prune.messages.byMessageId.get("msg-other")?.activeBlockIds, [2])
    assert.deepEqual(state.prune.messages.byMessageId.get("msg-anchor")?.allBlockIds, [])
    assert.deepEqual([...state.prune.messages.activeBlockIds].sort(), [2, 3])
    assert.equal(skippedConsumer.active, true)
})

// ---------------------------------------------------------------------------
// utils
// ---------------------------------------------------------------------------

test("createSyntheticTextPart creates deterministic ids from seeds", () => {
    const base = userMessage("base", [textPart("base", "original")])
    const withSeed = createSyntheticTextPart(base, "content", " seed ")
    const withSeedAgain = createSyntheticTextPart(base, "content", "seed")
    const withoutSeed = createSyntheticTextPart(base, "content")
    const emptySeed = createSyntheticTextPart(base, "content", "")
    const userEmptySeed = createSyntheticUserMessage(base, "summary", "   ")

    assert.equal(withSeed.id, withSeedAgain.id)
    assert.notEqual(withSeed.id, withoutSeed.id)
    assert.equal(emptySeed.id, withoutSeed.id)
    assert.equal(userEmptySeed.info.id, createSyntheticUserMessage(base, "summary").info.id)
    assert.equal(withSeed.messageID, "base")
    assert.equal(withSeed.text, "content")
})

test("createSyntheticUserMessage copies user context and stable ids", () => {
    const base = userMessage("base", [])
    const first = createSyntheticUserMessage(base, "summary", "seed")
    const second = createSyntheticUserMessage(base, "summary", "seed")

    assert.equal(first.info.id, second.info.id)
    assert.equal(first.parts[0]?.messageID, first.info.id)
    assert.equal((first.parts[0] as { text: string }).text, "summary")
    assert.equal((first.info as { sessionID: string }).sessionID, SESSION)
})

test("appendToTextPart handles invalid text, blank injections, duplicates, and empty bases", () => {
    const invalid = { type: "text", text: 42 } as unknown as WithParts["parts"][number]
    assert.equal(appendToTextPart(invalid as never, "tag"), false)

    const part = textPart("m", "hello")
    assert.equal(appendToTextPart(part as never, "\n\n  "), false)
    assert.equal(appendToTextPart(part as never, "tag"), true)
    assert.match((part as { text: string }).text, /hello\n\ntag/)

    assert.equal(appendToTextPart(part as never, "tag"), true)
    assert.equal((part as { text: string }).text.match(/tag/g)?.length, 1)

    const empty = textPart("m", "") as { text: string }
    assert.equal(appendToTextPart(empty as never, "only"), true)
    assert.equal(empty.text, "only")
})

test("appendToLastTextPart returns false when no text part exists", () => {
    const message = assistantMessage("m", [completedToolPart("m", "call", "read", "out")])
    assert.equal(appendToLastTextPart(message, "tag"), false)
    const withText = assistantMessage("m2", [textPart("m2", "hello")])
    assert.equal(appendToLastTextPart(withText, "tag"), true)
})

test("appendToToolPart handles non-completed, invalid output, duplicates, and appends", () => {
    const pending = {
        ...completedToolPart("m", "call", "read", "out"),
        state: { status: "pending", input: {}, raw: "" },
    } as WithParts["parts"][number]
    assert.equal(appendToToolPart(pending as never, "tag"), false)

    const invalidOutput = completedToolPart("m", "call", "read", 7) as WithParts["parts"][number]
    assert.equal(appendToToolPart(invalidOutput as never, "tag"), false)

    const existing = completedToolPart("m", "call", "read", "done tag")
    assert.equal(appendToToolPart(existing as never, "tag"), true)
    assert.equal(existing.state.output, "done tag")

    const appended = completedToolPart("m", "call", "read", "done")
    assert.equal(appendToToolPart(appended as never, " tag"), true)
    assert.equal(appended.state.output, "done tag")

    const message = assistantMessage("m", [appended, pending])
    assert.equal(appendToAllToolParts(message, "</dcp>"), true)
})

test("hasContent detects text and completed tool output", () => {
    assert.equal(hasContent(assistantMessage("m", [])), false)
    assert.equal(hasContent(assistantMessage("m", [textPart("m", "   ")])), false)
    assert.equal(
        hasContent(
            assistantMessage("m", [
                {
                    ...completedToolPart("m", "call", "read", "x"),
                    state: { status: "pending", input: {}, raw: "" },
                } as WithParts["parts"][number],
            ]),
        ),
        false,
    )
    assert.equal(hasContent(assistantMessage("m", [textPart("m", "hi")])), true)
    assert.equal(
        hasContent(assistantMessage("m", [completedToolPart("m", "call", "read", "")])),
        true,
    )
})

test("buildToolIdList skips compacted messages and records tool call ids", () => {
    const state = createSessionState()
    state.lastCompaction = 10
    const compacted = assistantMessage("old", [completedToolPart("old", "call-old", "read", "x")], {
        time: { created: 1 },
    })
    const current = assistantMessage(
        "new",
        [
            textPart("new", "hello"),
            completedToolPart("new", "call-new", "read", "x"),
            { ...completedToolPart("new", "call-empty", "", "x") },
        ],
        { time: { created: 100 } },
    )
    const ids = buildToolIdList(state, [
        compacted,
        current,
        assistantMessage("empty", [], { time: { created: 100 } }),
        {
            ...assistantMessage("bad-parts", [], { time: { created: 100 } }),
            parts: null as unknown as WithParts["parts"],
        },
    ])

    assert.deepEqual(ids, ["call-new"])
    assert.deepEqual(state.toolIdList, ["call-new"])
})

test("replaceBlockIdsWithBlocked handles compact and xml formats", () => {
    assert.equal(replaceBlockIdsWithBlocked("@b2@ text", "compact"), "@blocked@ text")
    assert.equal(
        replaceBlockIdsWithBlocked("<dcp-message-id>b2</dcp-message-id>", "xml"),
        "<dcp-message-id>BLOCKED</dcp-message-id>",
    )
})

test("stripHallucinationsFromString removes compact tags and dcp artifacts", () => {
    assert.equal(stripHallucinationsFromString("hello @4@ [high] world", "compact"), "hello  world")
    assert.equal(
        stripHallucinationsFromString("<dcp-system-reminder>x</dcp-system-reminder>keep", "xml"),
        "keep",
    )

    const messages = [
        userMessage("u", [textPart("u", "<dcp-system-reminder>x</dcp-system-reminder>keep")]),
        assistantMessage("a", [
            completedToolPart(
                "a",
                "call",
                "read",
                "<dcp-system-reminder>y</dcp-system-reminder>out",
            ),
        ]),
    ]
    stripHallucinations(messages, "xml")
    assert.equal((messages[0]?.parts[0] as { text: string }).text, "keep")
    assert.equal(
        (messages[1]?.parts[0] as { state: { output: string } }).state.output,
        "<dcp-system-reminder>y</dcp-system-reminder>out",
    )
})

test("cleanResponsesEvent cleans echoed DCP tails only on done message items", () => {
    assert.equal(cleanResponsesEvent("plain"), "plain")
    assert.equal(
        cleanResponsesEvent(JSON.stringify({ type: "other", item: { type: "message" } })),
        JSON.stringify({ type: "other", item: { type: "message" } }),
    )
    assert.equal(
        cleanResponsesEvent(
            JSON.stringify({ type: "response.output_item.done", item: { type: "other" } }),
        ).includes('"type":"other"'),
        true,
    )
    const noContent = {
        type: "response.output_item.done",
        item: { type: "message", content: "nope" },
    }
    assert.equal(cleanResponsesEvent(JSON.stringify(noContent)), JSON.stringify(noContent))

    const noOutputText = {
        type: "response.output_item.done",
        item: { type: "message", content: [{ type: "input_text", text: "x" }] },
    }
    assert.equal(cleanResponsesEvent(JSON.stringify(noOutputText)), JSON.stringify(noOutputText))

    const nonString = {
        type: "response.output_item.done",
        item: { type: "message", content: [{ type: "output_text", text: 42 }] },
    }
    assert.equal(cleanResponsesEvent(JSON.stringify(nonString)), JSON.stringify(nonString))

    const clean = {
        type: "response.output_item.done",
        item: { type: "message", content: [{ type: "output_text", text: "answer" }] },
    }
    assert.equal(cleanResponsesEvent(JSON.stringify(clean)), JSON.stringify(clean))

    const echoed = {
        type: "response.output_item.done",
        item: {
            type: "message",
            content: [
                { type: "input_text", text: "x" },
                {
                    type: "output_text",
                    text: "answer <dcp-system-reminder>one</dcp-system-reminder> <dcp-system-reminder>two</dcp-system-reminder>",
                },
            ],
        },
    }
    const cleaned = JSON.parse(cleanResponsesEvent(JSON.stringify(echoed)))
    assert.equal(cleaned.item.content[1].text, "answer")
})

test("cleanResponsesStream preserves framing and cleans data lines", () => {
    const input = [
        "event: message",
        'data: {"type":"response.output_item.done","item":{"type":"message","content":[{"type":"output_text","text":"hi @4@"}]}}',
        "",
        "data: tail @b2@",
        "",
    ].join("\n")
    const stream = new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(new TextEncoder().encode(input.slice(0, 12)))
            controller.enqueue(new TextEncoder().encode(input.slice(12)))
            controller.close()
        },
    })

    return cleanResponsesStream(stream)
        .pipeThrough(new TextDecoderStream() as any)
        .getReader()
        .read()
        .then((result) => {
            const output = String(result.value ?? "")
            assert.match(output, /event: message/)
            assert.match(output, /"text":"hi"/)
            assert.match(output, /data: tail @b2@/)
        })
})

// ---------------------------------------------------------------------------
// prune
// ---------------------------------------------------------------------------

test("prune leaves messages alone without prune state", () => {
    const state = createSessionState()
    const messages = [
        assistantMessage("a", [completedToolPart("a", "call", "read", "out")]),
        { ...assistantMessage("bad-parts", []), parts: null as unknown as WithParts["parts"] },
    ]
    const before = structuredClone(messages)
    prune(state, logger(), buildConfig(), messages)
    assert.deepEqual(messages, before)
})

test("prune replaces completed tool output and skips special tools", () => {
    const state = createSessionState()
    state.prune.tools.set("read-call", 1)
    state.prune.tools.set("question-call", 1)
    state.prune.tools.set("edit-call", 1)
    state.prune.tools.set("write-call", 1)
    state.prune.tools.set("pending-call", 1)
    const completed = completedToolPart("a", "read-call", "read", "output")
    const question = completedToolPart("a", "question-call", "question", "q-output", {
        questions: [],
    })
    const edit = completedToolPart("a", "edit-call", "edit", "edit-output")
    const write = completedToolPart("a", "write-call", "write", "write-output")
    const pending = {
        ...completedToolPart("a", "pending-call", "read", "pending-output"),
        state: { status: "pending", input: {}, raw: "" },
    } as WithParts["parts"][number]
    const messages = [
        assistantMessage("a", [
            textPart("a", "text"),
            completed,
            question,
            edit,
            write,
            pending,
            completedToolPart("a", "unpruned", "read", "keep"),
        ]),
    ]

    prune(state, logger(), buildConfig(), messages)

    assert.equal(completed.state.output, PRUNED_TOOL_OUTPUT_REPLACEMENT)
    assert.equal(question.state.output, "q-output")
    assert.deepEqual(question.state.input.questions, PRUNED_QUESTION_INPUT_REPLACEMENT)
    assert.equal(edit.state.output, "edit-output")
    assert.equal(write.state.output, "write-output")
    assert.equal((pending as { state: { output?: string } }).state.output, undefined)
})

test("prune skips compacted messages and handles question input absence", () => {
    const state = createSessionState()
    state.lastCompaction = 10
    state.prune.tools.set("old", 1)
    state.prune.tools.set("question", 1)
    const old = assistantMessage("old", [completedToolPart("old", "old", "read", "output")], {
        time: { created: 1 },
    })
    const question = completedToolPart("q", "question", "question", "q-out", {})
    const messages = [old, userMessage("q", [question], { time: { created: 20 } })]
    prune(state, logger(), buildConfig(), messages)
    assert.equal(
        old.parts[0] && (old.parts[0] as { state: { output: string } }).state.output,
        "output",
    )
    assert.deepEqual(question.state.input, {})
})

test("prune replaces string inputs for errored tools", () => {
    const state = createSessionState()
    state.prune.tools.set("err", 1)
    state.prune.tools.set("ok", 1)
    const errorPart = {
        id: "err-part",
        sessionID: SESSION,
        messageID: "a",
        type: "tool" as const,
        tool: "read",
        callID: "err",
        state: {
            status: "error" as const,
            input: { path: "secret", count: 2 },
            error: "boom",
            time: { start: 1, end: 2 },
        },
    }
    const noInput = {
        ...errorPart,
        id: "err2-part",
        callID: "ok",
        state: { ...errorPart.state, input: null as unknown as Record<string, unknown> },
    }
    const messages = [assistantMessage("a", [errorPart, noInput])]

    prune(state, logger(), buildConfig(), messages)

    assert.deepEqual(errorPart.state.input, {
        path: PRUNED_TOOL_ERROR_INPUT_REPLACEMENT,
        count: 2,
    })
    assert.equal(noInput.state.input, null)
})

test("prune skips non-tool parts and unpruned tools in compacted ranges", () => {
    const state = createSessionState()
    state.prune.tools.set("pruned", 1)
    const message = assistantMessage(
        "a",
        [textPart("a", "hello"), completedToolPart("a", "pruned", "read", "out")],
        { time: { created: 20 } },
    )
    // A compacted message exercises the compacted early-continue in every prune pass.
    state.lastCompaction = 10
    const compacted = assistantMessage("b", [completedToolPart("b", "pruned", "read", "kept")], {
        time: { created: 1 },
    })
    prune(state, logger(), buildConfig(), [message, compacted])
    assert.equal(
        (message.parts[1] as { state: { output: string } }).state.output,
        PRUNED_TOOL_OUTPUT_REPLACEMENT,
    )
    assert.equal((compacted.parts[0] as { state: { output: string } }).state.output, "kept")
})

test("prune injects compressed summaries before anchors", () => {
    const state = createSessionState()
    const config = buildConfig()
    const user = userMessage("user", [textPart("user", "question")])
    const anchor = assistantMessage("anchor", [textPart("anchor", "answer")])
    state.prune.messages.blocksById.set(
        1,
        buildBlock({ blockId: 1, anchorMessageId: "anchor", summary: "summary body" }),
    )
    state.prune.messages.activeByAnchorMessageId.set("anchor", 1)
    state.prune.messages.byMessageId.set("pruned", {
        tokenCount: 1,
        allBlockIds: [1],
        activeBlockIds: [1],
    })
    const messages = [user, anchor, userMessage("pruned", [textPart("pruned", "old")])]

    prune(state, logger(), config, messages)

    assert.equal(messages.length, 3)
    assert.equal(messages[0]?.info.id, "user")
    assert.match((messages[1]?.parts[0] as { text: string }).text, /summary body/)
    assert.equal(messages[2]?.info.id, "anchor")
})

test("prune uses summaryBase and leaves inactive prune entries in place", () => {
    const state = createSessionState()
    const summaryBase = userMessage("base", [textPart("base", "base text")])
    const anchor = assistantMessage("anchor", [textPart("anchor", "answer")])
    state.prune.messages.blocksById.set(
        1,
        buildBlock({ blockId: 1, anchorMessageId: "anchor", summary: "summary" }),
    )
    state.prune.messages.activeByAnchorMessageId.set("anchor", 1)
    state.prune.messages.byMessageId.set("anchor", {
        tokenCount: 1,
        allBlockIds: [1],
        activeBlockIds: [],
    })
    const messages = [anchor]

    prune(state, logger(), buildConfig(), messages, summaryBase)

    assert.equal(messages.length, 2)
    assert.equal(messages[1]?.info.id, "anchor")
})

test("prune rewrites compact block ids in summaries", () => {
    const state = createSessionState("compact")
    const anchor = userMessage("anchor", [textPart("anchor", "hi")])
    state.prune.messages.blocksById.set(
        1,
        buildBlock({
            blockId: 1,
            anchorMessageId: "anchor",
            summary: "old <dcp-message-id>b2</dcp-message-id>\n",
        }),
    )
    state.prune.messages.activeByAnchorMessageId.set("anchor", 1)
    const messages = [anchor]

    prune(
        state,
        logger(),
        buildConfig({ compress: { ...buildConfig().compress, mode: "range" } }),
        messages,
    )

    assert.equal((messages[0]?.parts[0] as { text: string }).text, "old @b2@")
})

test("prune replaces compact block ids in message mode summaries", () => {
    const state = createSessionState("compact")
    const anchor = userMessage("anchor", [textPart("anchor", "hi")])
    state.prune.messages.blocksById.set(
        1,
        buildBlock({ blockId: 1, anchorMessageId: "anchor", summary: "old @b2@" }),
    )
    state.prune.messages.activeByAnchorMessageId.set("anchor", 1)
    const messages = [anchor]

    prune(state, logger(), buildConfig(), messages)

    assert.equal((messages[0]?.parts[0] as { text: string }).text, "old @blocked@")
})

test("prune logs and skips malformed summary variants", () => {
    const warnings: string[] = []
    const capture = {
        warn: (message: string) => warnings.push(message),
        info: () => {},
    } as unknown as Logger
    const state = createSessionState()
    const messages = [assistantMessage("anchor", [])]
    state.prune.messages.byMessageId.set("anchor", {
        tokenCount: 1,
        allBlockIds: [],
        activeBlockIds: [],
    })

    const variants: Array<{ block: CompressionBlock; anchor: string }> = [
        { block: buildBlock({ blockId: 1, active: false, summary: "text" }), anchor: "a1" },
        { block: buildBlock({ blockId: 2, summary: 42 as unknown as string }), anchor: "a2" },
        { block: buildBlock({ blockId: 3, summary: "" }), anchor: "a3" },
    ]
    for (const { block, anchor } of variants) {
        state.prune.messages.blocksById.set(block.blockId, block)
        state.prune.messages.activeByAnchorMessageId.set(anchor, block.blockId)
        messages.push(assistantMessage(anchor, []))
    }

    prune(state, capture, buildConfig(), messages)

    assert.equal(warnings.filter((message) => message.includes("Skipping malformed")).length, 3)
})

test("prune warns when no user message is available for a summary", () => {
    const warnings: string[] = []
    const capture = {
        warn: (message: string) => warnings.push(message),
        info: () => {},
    } as unknown as Logger
    const state = createSessionState()
    state.prune.messages.blocksById.set(
        1,
        buildBlock({ blockId: 1, anchorMessageId: "anchor", summary: "summary" }),
    )
    state.prune.messages.activeByAnchorMessageId.set("anchor", 1)
    const messages = [assistantMessage("anchor", [])]

    prune(state, capture, buildConfig(), messages)

    assert.equal(warnings.includes("No user message found for compress summary"), true)
})

test("prune injects summaries at multiple anchors with the latest eligible user", () => {
    const state = createSessionState()
    const fixedText = (messageID: string, text: string): WithParts["parts"][number] =>
        ({
            id: `${messageID}-text`,
            sessionID: SESSION,
            messageID,
            type: "text",
            text,
        }) as WithParts["parts"][number]

    state.prune.messages.blocksById.set(
        1,
        buildBlock({ blockId: 1, anchorMessageId: "anchor-1", summary: "summary-one" }),
    )
    state.prune.messages.blocksById.set(
        2,
        buildBlock({ blockId: 2, anchorMessageId: "anchor-2", summary: "summary-two" }),
    )
    state.prune.messages.activeByAnchorMessageId.set("anchor-1", 1)
    state.prune.messages.activeByAnchorMessageId.set("anchor-2", 2)

    const messages: WithParts[] = [
        userMessage("user-1", [fixedText("user-1", "first request")], {
            agent: "agent-one",
            model: { providerID: "lab", modelID: "model-one" },
            time: { created: 1 },
        }),
        assistantMessage("anchor-1", [fixedText("anchor-1", "first answer")], {
            time: { created: 2 },
        }),
        userMessage("ignored-user", []),
        {
            info: {
                id: "malformed-user",
                sessionID: SESSION,
                role: "user",
                time: { created: 3 },
            },
            parts: null,
        } as unknown as WithParts,
        userMessage("user-2", [fixedText("user-2", "second request")], {
            agent: "agent-two",
            model: { providerID: "lab", modelID: "model-two" },
            time: { created: 4 },
        }),
        assistantMessage("anchor-2", [fixedText("anchor-2", "second answer")], {
            time: { created: 5 },
        }),
    ]

    prune(
        state,
        logger(),
        buildConfig({ compress: { ...buildConfig().compress, mode: "range" } }),
        messages,
    )

    assert.deepEqual(
        messages.map((message) => message.info.id),
        [
            "user-1",
            messages[1]!.info.id,
            "anchor-1",
            "ignored-user",
            "malformed-user",
            "user-2",
            messages[6]!.info.id,
            "anchor-2",
        ],
    )
    assert.match(messages[1]!.info.id, /^msg_dcp_summary_/)
    assert.match(messages[6]!.info.id, /^msg_dcp_summary_/)
    assert.notEqual(messages[1]!.info.id, messages[6]!.info.id)
    assert.equal((messages[1]!.parts[0] as { text: string }).text, "summary-one")
    assert.equal((messages[6]!.parts[0] as { text: string }).text, "summary-two")
    assert.equal((messages[1]!.info as { model?: { modelID: string } }).model?.modelID, "model-one")
    assert.equal((messages[6]!.info as { model?: { modelID: string } }).model?.modelID, "model-two")
    assert.equal((messages[1]!.info as { agent?: string }).agent, "agent-one")
    assert.equal((messages[6]!.info as { agent?: string }).agent, "agent-two")
})

test("prune uses summaryBase for ignored-only histories and warns without one", () => {
    const fixedPart = {
        id: "ignored-text",
        sessionID: SESSION,
        messageID: "ignored",
        type: "text",
        text: "ignored content",
        ignored: true,
    } as WithParts["parts"][number]

    const withBase = createSessionState()
    withBase.prune.messages.blocksById.set(
        1,
        buildBlock({ blockId: 1, anchorMessageId: "anchor", summary: "fallback summary" }),
    )
    withBase.prune.messages.activeByAnchorMessageId.set("anchor", 1)
    const base = userMessage("base", [
        {
            id: "base-text",
            sessionID: SESSION,
            messageID: "base",
            type: "text",
            text: "base content",
        } as WithParts["parts"][number],
    ])
    const messagesWithBase = [userMessage("ignored", [fixedPart]), assistantMessage("anchor", [])]

    prune(withBase, logger(), buildConfig(), messagesWithBase, base)

    assert.equal(messagesWithBase.length, 3)
    assert.equal(messagesWithBase[0]?.info.id, "ignored")
    assert.match(messagesWithBase[1]?.info.id ?? "", /^msg_dcp_summary_/)
    assert.equal((messagesWithBase[1]?.parts[0] as { text: string }).text, "fallback summary")
    assert.equal(messagesWithBase[2]?.info.id, "anchor")

    const warnings: string[] = []
    const withoutBase = createSessionState()
    withoutBase.prune.messages.blocksById.set(
        1,
        buildBlock({ blockId: 1, anchorMessageId: "anchor", summary: "fallback summary" }),
    )
    withoutBase.prune.messages.activeByAnchorMessageId.set("anchor", 1)
    const messagesWithoutBase = [
        userMessage("ignored", [fixedPart]),
        assistantMessage("anchor", []),
    ]
    prune(
        withoutBase,
        {
            warn: (message: string) => warnings.push(message),
            info: () => {},
        } as unknown as Logger,
        buildConfig(),
        messagesWithoutBase,
    )

    assert.equal(warnings.includes("No user message found for compress summary"), true)
    assert.deepEqual(
        messagesWithoutBase.map((message) => message.info.id),
        ["ignored", "anchor"],
    )
})

// ---------------------------------------------------------------------------
// inject/inject
// ---------------------------------------------------------------------------

test("injectMessageIds returns early when permission is denied", () => {
    const state = createSessionState()
    state.compressPermission = "deny"
    const message = userMessage("u", [textPart("u", "hi")])
    state.messageIds.byRawId.set("u", "m1")
    injectMessageIds(state, buildConfig(), [message])
    assert.equal((message.parts[0] as { text: string }).text, "hi")
})

test("injectMessageIds skips ignored and unmapped messages", () => {
    const state = createSessionState()
    state.messageIds.byRawId.set("mapped", "m1")
    const ignored = userMessage("ignored", [])
    const unmapped = userMessage("unmapped", [textPart("unmapped", "hi")])
    injectMessageIds(state, buildConfig(), [ignored, unmapped])
    assert.deepEqual(ignored.parts, [])
    assert.equal((unmapped.parts[0] as { text: string }).text, "hi")
})

test("injectMessageIds appends ids to user text or adds a synthetic part", () => {
    const state = createSessionState()
    state.messageIds.byRawId.set("text", "m1")
    state.messageIds.byRawId.set("empty", "m2")
    state.messageIds.byRawId.set("parts", "m3")
    const withText = userMessage("text", [textPart("text", "hi")])
    const withoutParts = userMessage("empty", [textPart("empty", 42)])
    const withNonText = userMessage("parts", [completedToolPart("parts", "call", "read", "out")])

    injectMessageIds(state, buildConfig(), [withText, withoutParts, withNonText])

    assert.match(
        (withText.parts[0] as { text: string }).text,
        /hi\n\n<dcp-message-id>m1<\/dcp-message-id>/,
    )
    assert.equal(withoutParts.parts.length, 2)
    assert.match((withoutParts.parts[1] as { text: string }).text, /m2/)
    assert.equal(withNonText.parts.length, 2)
})

test("injectMessageIds marks protected user messages as BLOCKED", () => {
    const state = createSessionState()
    state.messageIds.byRawId.set("u", "m1")
    const message = userMessage("u", [textPart("u", "keep")])
    const config = buildConfig({
        compress: { ...buildConfig().compress, protectUserMessages: true },
    })

    injectMessageIds(state, config, [message])

    assert.match((message.parts[0] as { text: string }).text, /BLOCKED/)
})

test("injectMessageIds includes priority labels for message-mode priorities", () => {
    const state = createSessionState()
    state.messageIds.byRawId.set("u", "m1")
    state.messageIds.byRawId.set("a", "m2")
    const user = userMessage("u", [textPart("u", "hi")])
    const assistant = assistantMessage("a", [textPart("a", "answer")])
    const priorities = new Map([
        ["u", { ref: "m1", tokenCount: 1, priority: "high" as const }],
        ["a", { ref: "m2", tokenCount: 1, priority: "low" as const }],
    ])

    injectMessageIds(state, buildConfig(), [user, assistant], priorities)

    assert.match((user.parts[0] as { text: string }).text, /m1 \[high\]|priority="high"/)
    assert.match((assistant.parts[0] as { text: string }).text, /m2/)
})

test("injectMessageIds handles assistant content placement and skips empty messages", () => {
    const state = createSessionState()
    state.messageIds.byRawId.set("tool", "m1")
    state.messageIds.byRawId.set("text", "m2")
    state.messageIds.byRawId.set("empty", "m3")
    state.messageIds.byRawId.set("nonsense", "m4")
    const tool = assistantMessage("tool", [completedToolPart("tool", "call", "read", "out")])
    const text = assistantMessage("text", [textPart("text", "answer")])
    const empty = assistantMessage("empty", [])
    const nonsense = assistantMessage("nonsense", [textPart("nonsense", "")])
    const weirdRole = {
        ...assistantMessage("weird", [textPart("weird", "hi")]),
        info: { ...assistantMessage("weird", []).info, role: "system" },
    } as unknown as WithParts
    state.messageIds.byRawId.set("weird", "m5")

    injectMessageIds(state, buildConfig(), [tool, text, empty, nonsense, weirdRole])

    assert.match((tool.parts[0] as { state: { output: string } }).state.output, /m1/)
    assert.match((text.parts[0] as { text: string }).text, /m2/)
    assert.deepEqual(empty.parts, [])
    assert.equal((nonsense.parts[0] as { text: string }).text, "")
    assert.equal((weirdRole.parts[0] as { text: string }).text, "hi")
})

test("injectMessageIds inserts synthetic parts in pathological assistant shapes", () => {
    const state = createSessionState()
    state.messageIds.byRawId.set("push", "m1")
    state.messageIds.byRawId.set("splice", "m2")
    const push = assistantMessage("push", [textPart("push", "hello"), textPart("push", 42)])
    const splice = assistantMessage("splice", [
        textPart("splice", "hello"),
        textPart("splice", 42),
        {
            ...completedToolPart("splice", "call", "read", "out"),
            state: { status: "pending", input: {}, raw: "" },
        } as WithParts["parts"][number],
    ])

    injectMessageIds(state, buildConfig(), [push, splice])

    assert.equal(push.parts.length, 3)
    assert.match((push.parts[2] as { text: string }).text, /m1/)
    assert.equal(splice.parts.length, 4)
    assert.match((splice.parts[2] as { text: string }).text, /m2/)
})

test("injectCompressNudges returns for denied permission or manual mode", () => {
    const messages = [userMessage("u", [textPart("u", "hi")])]
    const denied = createSessionState()
    denied.compressPermission = "deny"
    injectCompressNudges(denied, buildConfig(), logger(), messages, buildRuntimePrompts())
    assert.equal(denied.nudges.contextLimitAnchors.size, 0)

    const manual = createSessionState()
    manual.manualMode = "active"
    injectCompressNudges(manual, buildConfig(), logger(), messages, buildRuntimePrompts())
    assert.equal(manual.nudges.contextLimitAnchors.size, 0)
})

test("injectCompressNudges clears anchors after a completed compress tool", () => {
    const state = createSessionState()
    state.nudges.contextLimitAnchors.add("x")
    state.nudges.turnNudgeAnchors.add("y")
    state.nudges.iterationNudgeAnchors.add("z")
    const messages = [
        userMessage("u", [textPart("u", "hi")]),
        assistantMessage("a", [completedToolPart("a", "call", "compress", "done")]),
    ]

    injectCompressNudges(state, buildConfig(), logger(), messages, buildRuntimePrompts())

    assert.equal(state.nudges.contextLimitAnchors.size, 0)
    assert.equal(state.nudges.turnNudgeAnchors.size, 0)
    assert.equal(state.nudges.iterationNudgeAnchors.size, 0)
})

test("injectCompressNudges clears stale turn and iteration anchors below min limit", () => {
    const state = createSessionState()
    state.nudges.turnNudgeAnchors.add("turn")
    state.nudges.iterationNudgeAnchors.add("iteration")
    const messages = [
        userMessage("u", [textPart("u", "hi")]),
        assistantMessage("a", [textPart("a", "answer")], {
            tokens: { input: 10, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
        }),
    ]
    const config = buildConfig({
        compress: {
            ...buildConfig().compress,
            maxContextLimit: 1000,
            minContextLimit: 1000,
        },
    })

    injectCompressNudges(state, config, logger(), messages, buildRuntimePrompts())

    assert.equal(state.nudges.turnNudgeAnchors.size, 0)
    assert.equal(state.nudges.iterationNudgeAnchors.size, 0)
    assert.equal(state.nudges.contextLimitAnchors.size, 0)
})

test("injectCompressNudges adds context-limit anchors when over max", () => {
    const state = createSessionState()
    const messages = [
        userMessage("u", [textPart("u", "hi")]),
        assistantMessage("a", [textPart("a", "answer")], {
            tokens: { input: 100, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
        }),
    ]
    const config = buildConfig({
        compress: {
            ...buildConfig().compress,
            maxContextLimit: 5,
            minContextLimit: 0,
            nudgeFrequency: 1,
            summaryBuffer: true,
        },
    })

    injectCompressNudges(state, config, logger(), messages, buildRuntimePrompts())
    assert.equal(state.nudges.contextLimitAnchors.has("a"), true)

    injectCompressNudges(state, config, logger(), messages, buildRuntimePrompts())
    assert.equal(state.nudges.contextLimitAnchors.size, 1)
})

test("injectCompressNudges adds turn and iteration anchors between limits", () => {
    const state = createSessionState()
    const messages = [
        userMessage("u", [textPart("u", "hi")]),
        assistantMessage("a", [textPart("a", "answer")], {
            tokens: { input: 10, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
        }),
        userMessage("u2", [textPart("u2", "more")]),
    ]
    const config = buildConfig({
        compress: {
            ...buildConfig().compress,
            maxContextLimit: 1000,
            minContextLimit: 0,
            iterationNudgeThreshold: 1,
            nudgeForce: "strong",
        },
    })

    injectCompressNudges(state, config, logger(), messages, buildRuntimePrompts())

    assert.equal(state.nudges.turnNudgeAnchors.has("u2"), true)
    assert.equal(state.nudges.turnNudgeAnchors.has("a"), true)
    assert.equal(state.nudges.iterationNudgeAnchors.size, 0)

    const iterationState = createSessionState()
    injectCompressNudges(
        iterationState,
        config,
        logger(),
        [messages[0]!, messages[1]!],
        buildRuntimePrompts(),
    )
    assert.equal(iterationState.nudges.iterationNudgeAnchors.has("a"), true)
})

test("injectCompressNudges handles assistant-only and ignored-only message lists", () => {
    const state = createSessionState()
    const assistantOnly = [
        assistantMessage("a", [textPart("a", "answer")], {
            tokens: { input: 10, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
        }),
    ]
    const config = buildConfig({
        compress: { ...buildConfig().compress, maxContextLimit: 5, minContextLimit: 0 },
    })
    injectCompressNudges(state, config, logger(), assistantOnly, buildRuntimePrompts())
    assert.equal(state.nudges.iterationNudgeAnchors.size, 0)

    const emptyState = createSessionState()
    const overMaxWithNoMessages = buildConfig({
        compress: { ...buildConfig().compress, maxContextLimit: -1, minContextLimit: 0 },
    })
    injectCompressNudges(emptyState, overMaxWithNoMessages, logger(), [], buildRuntimePrompts())
    assert.equal(emptyState.nudges.contextLimitAnchors.size, 0)

    const belowMinState = createSessionState()
    belowMinState.nudges.turnNudgeAnchors.add("x")
    const below = buildConfig({
        compress: { ...buildConfig().compress, maxContextLimit: 1000, minContextLimit: 9999 },
    })
    injectCompressNudges(belowMinState, below, logger(), assistantOnly, buildRuntimePrompts())
    assert.equal(belowMinState.nudges.turnNudgeAnchors.size, 0)
})

test("injectCompressNudges can replay anchored nudges without creating new anchors", () => {
    const state = createSessionState()
    state.nudges.contextLimitAnchors.add("u")
    const messages = [userMessage("u", [textPart("u", "hi")])]
    injectCompressNudges(
        state,
        buildConfig(),
        logger(),
        messages,
        buildRuntimePrompts(),
        undefined,
        false,
    )
    assert.match((messages[0]?.parts[0] as { text: string }).text, /CONTEXT_NUDGE/)
    assert.equal(state.nudges.contextLimitAnchors.has("u"), true)
})

// ---------------------------------------------------------------------------
// inject/utils
// ---------------------------------------------------------------------------

test("nudge configuration floors values to at least one", () => {
    assert.equal(
        getNudgeFrequency(
            buildConfig({ compress: { ...buildConfig().compress, nudgeFrequency: 0 } }),
        ),
        1,
    )
    assert.equal(
        getNudgeFrequency(
            buildConfig({ compress: { ...buildConfig().compress, nudgeFrequency: 2.9 } }),
        ),
        2,
    )
    assert.equal(
        getIterationNudgeThreshold(
            buildConfig({ compress: { ...buildConfig().compress, iterationNudgeThreshold: -5 } }),
        ),
        1,
    )
    assert.equal(
        getIterationNudgeThreshold(
            buildConfig({ compress: { ...buildConfig().compress, iterationNudgeThreshold: 0 } }),
        ),
        1,
    )
    assert.equal(
        getIterationNudgeThreshold(
            buildConfig({ compress: { ...buildConfig().compress, iterationNudgeThreshold: 4.8 } }),
        ),
        4,
    )
})

test("message scanning helpers skip ignored messages", () => {
    const messages = [
        userMessage("u", [textPart("u", "hi")]),
        userMessage("ignored", []),
        assistantMessage("a", [textPart("a", "answer")]),
    ]
    assert.equal(findLastNonIgnoredMessage([]), null)
    assert.equal(findLastNonIgnoredMessage([userMessage("ignored", [])]), null)
    assert.equal(findLastNonIgnoredMessage(messages)?.message.info.id, "a")
    assert.equal(countMessagesAfterIndex(messages, 0), 1)
    assert.equal(countMessagesAfterIndex(messages, 2), 0)
})

test("getModelInfo reads the last user model or returns undefined", () => {
    assert.deepEqual(getModelInfo([]), { providerId: undefined, modelId: undefined })
    assert.deepEqual(getModelInfo([userMessage("u", [textPart("u", "hi")])]), {
        providerId: "lab",
        modelId: "model",
    })
})

test("isContextOverLimits evaluates numeric, percent, and model-specific limits", () => {
    const state = createSessionState()
    state.modelContextLimit = 1000
    const messages = [
        assistantMessage("a", [], {
            tokens: { input: 100, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
        }),
    ]

    const none = isContextOverLimits(
        buildConfig({
            compress: {
                ...buildConfig().compress,
                maxContextLimit: undefined as never,
                minContextLimit: undefined as never,
            },
        }),
        state,
        undefined,
        undefined,
        messages,
    )
    assert.deepEqual(none, { overMaxLimit: false, overMinLimit: true })

    const numeric = isContextOverLimits(
        buildConfig({
            compress: { ...buildConfig().compress, maxContextLimit: 100, minContextLimit: 100 },
        }),
        state,
        undefined,
        undefined,
        messages,
    )
    assert.deepEqual(numeric, { overMaxLimit: true, overMinLimit: true })

    const percent = isContextOverLimits(
        buildConfig({
            compress: { ...buildConfig().compress, maxContextLimit: "50%", minContextLimit: "10%" },
        }),
        state,
        undefined,
        undefined,
        messages,
    )
    assert.deepEqual(percent, { overMaxLimit: false, overMinLimit: true })

    const clamped = isContextOverLimits(
        buildConfig({
            compress: {
                ...buildConfig().compress,
                maxContextLimit: "150%",
                minContextLimit: "-5%",
            },
        }),
        state,
        undefined,
        undefined,
        messages,
    )
    assert.deepEqual(clamped, { overMaxLimit: false, overMinLimit: true })

    const invalid = isContextOverLimits(
        buildConfig({
            compress: {
                ...buildConfig().compress,
                maxContextLimit: "abc%" as any,
                minContextLimit: "abc%" as any,
            },
        }),
        state,
        undefined,
        undefined,
        messages,
    )
    assert.deepEqual(invalid, { overMaxLimit: false, overMinLimit: true })

    const model = isContextOverLimits(
        buildConfig({
            compress: {
                ...buildConfig().compress,
                maxContextLimit: 1000,
                minContextLimit: 1000,
                modelMaxLimits: { "lab/model": "1%" },
                modelMinLimits: { "lab/model": 1 },
            },
        }),
        state,
        "lab",
        "model",
        messages,
    )
    assert.deepEqual(model, { overMaxLimit: true, overMinLimit: true })

    const missingModel = isContextOverLimits(
        buildConfig({
            compress: {
                ...buildConfig().compress,
                maxContextLimit: 1000,
                minContextLimit: 1000,
                modelMaxLimits: { "lab/model": 1 },
                modelMinLimits: { "lab/model": 1 },
            },
        }),
        state,
        "other",
        "model",
        messages,
    )
    assert.deepEqual(missingModel, { overMaxLimit: false, overMinLimit: false })

    const noModelContext = isContextOverLimits(
        buildConfig({
            compress: { ...buildConfig().compress, maxContextLimit: "10%", minContextLimit: "10%" },
        }),
        createSessionState(),
        undefined,
        undefined,
        messages,
    )
    assert.deepEqual(noModelContext, { overMaxLimit: false, overMinLimit: true })
})

test("isContextOverLimits adds active summary buffer tokens", () => {
    const state = createSessionState()
    state.prune.messages.activeBlockIds.add(1)
    state.prune.messages.blocksById.set(
        1,
        buildBlock({ blockId: 1, active: true, summaryTokens: 50 }),
    )
    const messages = [
        assistantMessage("a", [], {
            tokens: { input: 60, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
        }),
    ]
    const result = isContextOverLimits(
        buildConfig({
            compress: {
                ...buildConfig().compress,
                maxContextLimit: 100,
                minContextLimit: 0,
                summaryBuffer: true,
            },
        }),
        state,
        undefined,
        undefined,
        messages,
    )
    assert.equal(result.overMaxLimit, false)
})

test("addAnchor respects negative indexes, intervals, and duplicates", () => {
    const messages = [userMessage("u1", []), userMessage("u2", []), userMessage("u3", [])]
    assert.equal(addAnchor(new Set(), "u3", -1, messages, 1), false)

    const anchors = new Set<string>()
    assert.equal(addAnchor(anchors, "u1", 0, messages, 1), true)
    assert.equal(addAnchor(anchors, "u2", 1, messages, 2), false)
    assert.equal(addAnchor(anchors, "u2", 1, messages, 1), true)
    assert.equal(addAnchor(anchors, "u2", 1, messages, 1), false)
})

test("applyAnchoredNudges injects range-mode guidance into anchored messages", () => {
    const state = createSessionState()
    state.prune.messages.activeBlockIds.add(1)
    state.prune.messages.blocksById.set(1, buildBlock({ blockId: 1, active: true }))
    const user = userMessage("u", [textPart("u", "hi")])
    const assistant = assistantMessage("a", [textPart("a", "answer")])
    const toolOnly = assistantMessage("t", [completedToolPart("t", "call", "read", "out")])
    const empty = assistantMessage("e", [])
    const withoutText = userMessage("n", [completedToolPart("n", "call", "read", "out")])
    const messages = [user, assistant, toolOnly, empty, withoutText]
    state.nudges.contextLimitAnchors.add("missing")
    state.nudges.contextLimitAnchors.add("u")
    state.nudges.contextLimitAnchors.add("n")
    state.nudges.turnNudgeAnchors.add("a")
    state.nudges.iterationNudgeAnchors.add("t")
    state.nudges.iterationNudgeAnchors.add("e")

    applyAnchoredNudges(
        state,
        buildConfig({ compress: { ...buildConfig().compress, mode: "range" } }),
        messages,
        buildRuntimePrompts(),
    )

    assert.match((user.parts[0] as { text: string }).text, /CONTEXT_NUDGE/)
    assert.match((user.parts[0] as { text: string }).text, /Compressed block context/)
    assert.match((assistant.parts[0] as { text: string }).text, /TURN_NUDGE/)
    assert.match((assistant.parts[0] as { text: string }).text, /Active compressed blocks/)
    assert.match((toolOnly.parts[0] as { text: string }).text, /ITERATION_NUDGE/)
    assert.equal(withoutText.parts.length, 2)
    assert.match((withoutText.parts[1] as { text: string }).text, /CONTEXT_NUDGE/)
    assert.deepEqual(empty.parts, [])
})

test("applyAnchoredNudges injects message-mode priority guidance", () => {
    const state = createSessionState()
    const user = userMessage("u", [textPart("u", "hi")])
    const assistant = assistantMessage("a", [textPart("a", "answer")])
    const messages = [user, assistant]
    state.nudges.contextLimitAnchors.add("u")
    state.nudges.turnNudgeAnchors.add("a")
    const priorities = new Map([["u", { ref: "m1", tokenCount: 1, priority: "high" as const }]])

    applyAnchoredNudges(state, buildConfig(), messages, buildRuntimePrompts(), priorities)

    assert.match(
        (assistant.parts[0] as { text: string }).text,
        /High-priority message IDs before this point: m1/,
    )
    assert.match((user.parts[0] as { text: string }).text, /CONTEXT_NUDGE/)
})

test("applyAnchoredNudges skips empty nudge text and unknown roles", () => {
    const state = createSessionState()
    const weird = {
        ...assistantMessage("weird", [textPart("weird", "hi")]),
        info: { ...assistantMessage("weird", []).info, role: "system" },
    } as unknown as WithParts
    state.nudges.contextLimitAnchors.add("weird")
    state.nudges.turnNudgeAnchors.add("weird")
    const prompts = buildRuntimePrompts({ contextLimitNudge: "", turnNudge: "" })

    applyAnchoredNudges(state, buildConfig(), [weird], prompts)
    assert.equal((weird.parts[0] as { text: string }).text, "hi")

    applyAnchoredNudges(state, buildConfig(), [weird], buildRuntimePrompts({ turnNudge: "" }))
    assert.equal((weird.parts[0] as { text: string }).text, "hi")
})

test("nudge extension helpers render guidance and append before the closing tag", () => {
    assert.match(renderMessagePriorityGuidance("High", ["m1"]), /m1/)
    assert.match(renderMessagePriorityGuidance("Low", []), /none/)
    assert.equal(appendGuidanceToDcpTag("text", "  "), "text")
    assert.equal(appendGuidanceToDcpTag("text", "guide"), "text")
    const appended = appendGuidanceToDcpTag(
        "<dcp-system-reminder>base</dcp-system-reminder>",
        "guide",
    )
    assert.match(appended, /base\n\nguide\n<\/dcp-system-reminder>/)

    const state = createSessionState()
    assert.match(buildCompressedBlockGuidance(state), /none/)
    state.prune.messages.activeBlockIds.add(2)
    state.prune.messages.activeBlockIds.add(1)
    state.prune.messages.activeBlockIds.add(-1)
    assert.match(buildCompressedBlockGuidance(state), /b1, b2/)
    assert.match(buildCompressedBlockGuidance(state), /\(bN\)/)

    const compact = createSessionState("compact")
    compact.prune.messages.activeBlockIds.add(1)
    assert.match(buildCompressedBlockGuidance(compact), /@b1@/)
})

// ---------------------------------------------------------------------------
// inject/subagent-results
// ---------------------------------------------------------------------------

function subAgentMessage(id: string, role: "user" | "assistant", text: string): WithParts {
    return role === "user"
        ? userMessage(id, [textPart(id, text)])
        : assistantMessage(id, [textPart(id, text)])
}

test("injectExtendedSubAgentResults does nothing when subagents are disabled", async () => {
    let called = false
    const client = {
        session: {
            messages: async () => {
                called = true
                return { data: [] }
            },
        },
    }
    const state = createSessionState()
    await injectExtendedSubAgentResults(
        client,
        state,
        logger(),
        [assistantMessage("a", [completedToolPart("a", "call", "task", "out")])],
        false,
    )
    assert.equal(called, false)
})

test("injectExtendedSubAgentResults skips ineligible tool parts", async () => {
    let calls = 0
    const client = {
        session: {
            messages: async () => {
                calls++
                return { data: [] }
            },
        },
    }
    const state = createSessionState()
    state.prune.tools.set("pruned", 1)
    const messages = [
        userMessage("u", []),
        { ...assistantMessage("no-parts", []), parts: null as unknown as WithParts["parts"] },
        assistantMessage("a", [
            textPart("a", "text"),
            completedToolPart("a", "pruned", "task", "out"),
            {
                ...completedToolPart("a", "no-call", "task", "out"),
                callID: "",
            } as WithParts["parts"][number],
            { ...completedToolPart("a", "not-task", "read", "out") },
            {
                ...completedToolPart("a", "pending", "task", "out"),
                state: { status: "pending", input: {}, raw: "" },
            } as WithParts["parts"][number],
            completedToolPart("a", "bad-output", "task", 42 as unknown as string),
            {
                ...completedToolPart("a", "no-metadata", "task", "out"),
                state: { ...completedToolPart("a", "x", "task", "out").state, metadata: {} },
            } as WithParts["parts"][number],
        ]),
    ]
    state.subAgentResultCache.set("hello", "cached")

    await injectExtendedSubAgentResults(client, state, logger(), messages, true)

    assert.equal(calls, 0)
})

test("injectExtendedSubAgentResults applies cached results and merges fetched results", async () => {
    const state = createSessionState()
    state.subAgentResultCache.set("cached-truthy", "cached result")
    state.subAgentResultCache.set("cached-empty", "")
    const client = {
        session: {
            messages: async () => ({
                data: [
                    subAgentMessage("s1", "user", "prompt"),
                    {
                        ...subAgentMessage("s2", "assistant", "inner out"),
                        parts: [textPart("s2", "inner out")],
                    },
                ],
            }),
        },
    }
    const cachedPart = completedToolPart(
        "a",
        "cached-truthy",
        "task",
        "<task_result>original</task_result>",
    )
    const emptyPart = completedToolPart("a", "cached-empty", "task", "unchanged")
    const fetchedBase = completedToolPart(
        "a",
        "fetched",
        "task",
        "<task_result>original</task_result>",
    )
    const fetchedPart = {
        ...fetchedBase,
        state: { ...fetchedBase.state, metadata: { sessionID: " sub " } },
    }
    const messages = [assistantMessage("a", [cachedPart, emptyPart, fetchedPart])]

    await injectExtendedSubAgentResults(client, state, logger(), messages, true)

    assert.match(cachedPart.state.output, /cached result/)
    assert.equal(emptyPart.state.output, "unchanged")
    assert.match(fetchedPart.state.output, /inner out/)
    assert.equal(state.subAgentResultCache.get("fetched"), "inner out")
})

test("injectExtendedSubAgentResults handles fetch failures and empty subagent transcripts", async () => {
    const state = createSessionState()
    const warnings: string[] = []
    const capture = {
        warn: (message: string) => warnings.push(message),
    } as unknown as Logger
    let error: unknown = new Error("network")
    const client = {
        session: {
            messages: async () => {
                if (error) throw error
                return []
            },
        },
    }
    const failing = {
        ...completedToolPart("a", "failing", "task", "out"),
        state: {
            ...completedToolPart("a", "failing", "task", "out").state,
            metadata: { sessionId: "sub" },
        },
    }
    await injectExtendedSubAgentResults(
        client,
        state,
        capture,
        [assistantMessage("a", [failing])],
        true,
    )
    assert.equal(warnings.length, 1)

    error = "string failure"
    await injectExtendedSubAgentResults(
        client,
        state,
        capture,
        [assistantMessage("a", [failing])],
        true,
    )
    assert.equal(warnings.length, 2)

    error = null
    const empty = {
        ...completedToolPart("a", "empty", "task", "out"),
        state: {
            ...completedToolPart("a", "empty", "task", "out").state,
            metadata: { sessionID: "sub" },
        },
    }
    await injectExtendedSubAgentResults(
        client,
        state,
        capture,
        [assistantMessage("a", [empty])],
        true,
    )
    assert.equal(state.subAgentResultCache.has("empty"), false)
})
