import assert from "node:assert/strict"
import test from "node:test"
import {
    createSessionState,
    type CompressionBlock,
    type SessionState,
    type WithParts,
} from "../lib/state"
import { wrapCompressedSummary } from "../lib/compress/state"
import {
    buildSearchContext,
    fetchSessionMessages,
    resolveAnchorMessageId,
    resolveBoundaryIds,
    resolveSelection,
} from "../lib/compress/search"
import {
    appendMissingBlockSummaries,
    injectBlockPlaceholders,
    parseBlockPlaceholders,
    resolveRanges,
    validateArgs as validateRangeArgs,
    validateNonOverlapping,
    validateSummaryPlaceholders,
} from "../lib/compress/range-utils"
import {
    formatIssues,
    formatResult,
    resolveMessages,
    validateArgs as validateMessageArgs,
} from "../lib/compress/message-utils"
import {
    appendProtectedPromptInfo,
    appendProtectedTools,
    appendProtectedUserMessages,
    extractProtectedPromptInfo,
} from "../lib/compress/protected-content"
import type {
    BoundaryReference,
    ResolvedRangeCompression,
    SearchContext,
    SelectionResolution,
} from "../lib/compress/types"
import type { PluginConfig } from "../lib/config"

function buildConfig(overrides: Partial<PluginConfig["compress"]> = {}): PluginConfig {
    return {
        enabled: true,
        autoUpdate: false,
        debug: false,
        pruneNotification: "off",
        pruneNotificationType: "chat",
        commands: { enabled: true, protectedTools: [] },
        manualMode: { enabled: false, automaticStrategies: true },
        turnProtection: { enabled: false, turns: 4 },
        experimental: { allowSubAgents: true, customPrompts: false },
        protectedFilePatterns: [],
        compress: {
            mode: "range",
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
            ...overrides,
        },
        strategies: {
            deduplication: { enabled: true, protectedTools: [] },
            purgeErrors: { enabled: true, turns: 4, protectedTools: [] },
        },
    }
}

function textPart(text: string, ignored?: boolean): any {
    return { id: `p-${Math.random()}`, type: "text", text, ...(ignored ? { ignored: true } : {}) }
}

function message(
    id: string,
    role: string,
    parts: any[],
    extra: Record<string, any> = {},
): WithParts {
    return {
        info: { id, role, sessionID: "ses", time: { created: 1 }, ...extra } as WithParts["info"],
        parts,
    }
}

function toolPart(callID: string, tool: string, state: Record<string, any>, hasCallID = true): any {
    return {
        id: `${callID}-part`,
        type: "tool",
        tool,
        ...(hasCallID ? { callID } : {}),
        state,
    }
}

function boundary(partial: Partial<BoundaryReference> = {}): BoundaryReference {
    return { kind: "message", rawIndex: 0, messageId: "m0001", ...partial }
}

function selection(messageIds: string[]): SelectionResolution {
    return {
        startReference: boundary(),
        endReference: boundary(),
        messageIds,
        messageTokenById: new Map(messageIds.map((id) => [id, 0])),
        toolIds: [],
        requiredBlockIds: [],
    }
}

function block(
    blockId: number,
    body: string,
    overrides: Partial<CompressionBlock> = {},
): CompressionBlock {
    return {
        blockId,
        runId: blockId,
        active: true,
        deactivatedByUser: false,
        compressedTokens: 0,
        summaryTokens: 0,
        durationMs: 0,
        topic: `Block ${blockId}`,
        startId: "m0001",
        endId: "m0002",
        anchorMessageId: `msg-${blockId}`,
        compressMessageId: `compress-${blockId}`,
        includedBlockIds: [],
        consumedBlockIds: [],
        parentBlockIds: [],
        directMessageIds: [],
        directToolIds: [],
        effectiveMessageIds: [`msg-${blockId}`],
        effectiveToolIds: [],
        createdAt: blockId,
        summary: wrapCompressedSummary(blockId, body),
        ...overrides,
    }
}

function rangePlan(index: number, start: number, end: number): ResolvedRangeCompression {
    return {
        index,
        entry: { startId: `m${start}`, endId: `m${end}`, summary: "s" },
        selection: {
            ...selection([]),
            startReference: boundary({ rawIndex: start }),
            endReference: boundary({ rawIndex: end }),
        },
        anchorMessageId: `anchor-${start}`,
    }
}

// ---------------------------------------------------------------------------
// message-utils
// ---------------------------------------------------------------------------

test("message-utils validateArgs rejects every invalid shape", () => {
    assert.throws(() => validateMessageArgs({ topic: "", content: [] }), /topic is required/)
    assert.throws(() => validateMessageArgs({ topic: 5 as any, content: [] }), /topic is required/)
    assert.throws(
        () => validateMessageArgs({ topic: "t", content: "nope" as any }),
        /content is required/,
    )
    assert.throws(() => validateMessageArgs({ topic: "t", content: [] }), /content is required/)
    assert.throws(
        () =>
            validateMessageArgs({
                topic: "t",
                content: [{ messageId: "", topic: "t", summary: "s" }],
            }),
        /content\[0\]\.messageId is required/,
    )
    assert.throws(
        () =>
            validateMessageArgs({
                topic: "t",
                content: [{ messageId: "m1", topic: "", summary: "s" }],
            }),
        /content\[0\]\.topic is required/,
    )
    assert.throws(
        () =>
            validateMessageArgs({
                topic: "t",
                content: [{ messageId: "m1", topic: "t", summary: " " }],
            }),
        /content\[0\]\.summary is required/,
    )
    assert.doesNotThrow(() =>
        validateMessageArgs({
            topic: "t",
            content: [{ messageId: "m1", topic: "t", summary: "s" }],
        }),
    )
})

test("message-utils formats processed and skipped result text", () => {
    assert.equal(formatResult(0, [], 0), "Compressed 0 messages.")
    assert.equal(
        formatResult(1, [], 0),
        "Compressed 1 message into [Compressed conversation section].",
    )
    assert.equal(
        formatResult(0, ["payload"], 1),
        "Compressed 0 messages.\nSkipped 1 issue:\n- payload",
    )
    assert.equal(
        formatResult(2, ["a", "b"], 2),
        "Compressed 2 messages into [Compressed conversation section].\nSkipped 2 issues:\n- a\n- b",
    )
    assert.equal(formatIssues(["a"], 1), "Unable to compress any messages. Found 1 issue:\n- a")
    assert.equal(
        formatIssues(["a", "b"], 2),
        "Unable to compress any messages. Found 2 issues:\n- a\n- b",
    )
})

function stateWithMessages(
    messages: WithParts[],
    idFormat: "xml" | "compact" = "xml",
): SessionState {
    const state = createSessionState(idFormat)
    const format =
        idFormat === "compact"
            ? (index: number) => `@${index}@`
            : (index: number) => `m${String(index).padStart(4, "0")}`
    messages.forEach((msg, index) => {
        const ref = format(index + 1)
        state.messageIds.byRef.set(ref, msg.info.id)
        state.messageIds.byRawId.set(msg.info.id, ref)
    })
    return state
}

test("message-utils resolves plans and groups each skipped issue", () => {
    const messages = [
        message("msg-1", "assistant", [textPart("one")]),
        message("msg-2", "assistant", [textPart("two")]),
    ]
    const state = stateWithMessages(messages)
    const context = buildSearchContext(state, messages)

    const resolved = resolveMessages(
        {
            topic: "t",
            content: [{ messageId: "m0001", topic: "topic", summary: "summary" }],
        },
        context,
        state,
        buildConfig(),
    )
    assert.equal(resolved.plans.length, 1)
    assert.equal(resolved.skippedCount, 0)
    assert.equal(resolved.plans[0]!.entry.messageId, "m0001")
    assert.equal(resolved.plans[0]!.anchorMessageId, "msg-1")

    const duplicates = resolveMessages(
        {
            topic: "t",
            content: [
                { messageId: "m0001", topic: "t", summary: "s" },
                { messageId: " m0001 ", topic: "t", summary: "s" },
                { messageId: "m0002", topic: "t", summary: "s" },
                { messageId: "m0002", topic: "t", summary: "s" },
            ],
        },
        context,
        state,
        buildConfig(),
    )
    assert.equal(duplicates.plans.length, 2)
    assert.equal(duplicates.skippedCount, 2)
    assert.match(
        duplicates.skippedIssues[0]!,
        /messageIds m0001, m0002 were each selected more than once/,
    )
})

test("message-utils reports every soft issue kind", () => {
    const messages = [
        message("msg-user", "user", [textPart("hello")]),
        message("msg-assistant", "assistant", [textPart("hi")]),
        message("msg-ignored", "user", [textPart("ignored", true)]),
    ]
    const state = stateWithMessages(messages)
    state.prune.messages.blocksById.set(1, block(1, "existing"))
    state.prune.messages.byMessageId.set("msg-assistant", {
        tokenCount: 0,
        allBlockIds: [1],
        activeBlockIds: [1],
    })
    const context = buildSearchContext(state, messages)
    const config = buildConfig({ mode: "message", protectUserMessages: true })

    const resolved = resolveMessages(
        {
            topic: "t",
            content: [
                { messageId: "BLOCKED", topic: "t", summary: "s" },
                { messageId: "b1", topic: "t", summary: "s" },
                { messageId: "nope", topic: "t", summary: "s" },
                { messageId: "m9999", topic: "t", summary: "s" },
                { messageId: "m0001", topic: "t", summary: "s" },
                { messageId: "m0002", topic: "t", summary: "s" },
                { messageId: "m0003", topic: "t", summary: "s" },
            ],
        },
        context,
        state,
        config,
    )
    assert.equal(resolved.plans.length, 0)
    assert.equal(resolved.skippedCount, 7)
    assert.ok(
        resolved.skippedIssues.some((issue) =>
            /messageId BLOCKED refers to a protected message/.test(issue),
        ),
    )
    assert.ok(resolved.skippedIssues.some((issue) => /Block IDs like bN/.test(issue)))
    assert.ok(resolved.skippedIssues.some((issue) => /messageId nope is invalid/.test(issue)))
    assert.ok(
        resolved.skippedIssues.some((issue) =>
            /messageIds m9999, m0003 are not available/.test(issue),
        ),
    )
    assert.ok(
        resolved.skippedIssues.some((issue) =>
            /messageId m0001 refers to a protected message/.test(issue),
        ),
    )
    assert.ok(resolved.skippedIssues.some((issue) => /messageId m0002 is already part/.test(issue)))
    assert.ok(
        !resolved.skippedIssues.some((issue) => /^messageId m0003 is not available/.test(issue)),
    )
})

test("message-utils resolves compact IDs and compact issue wording", () => {
    const messages = [message("msg-1", "user", [textPart("hello")])]
    const state = stateWithMessages(messages, "compact")
    const context = buildSearchContext(state, messages)
    const config = buildConfig({ mode: "message", protectUserMessages: true })

    const resolved = resolveMessages(
        {
            topic: "t",
            content: [
                { messageId: "@blocked@", topic: "t", summary: "s" },
                { messageId: "@b1@", topic: "t", summary: "s" },
                { messageId: "bogus", topic: "t", summary: "s" },
                { messageId: "@1@", topic: "t", summary: "s" },
            ],
        },
        context,
        state,
        config,
    )
    assert.equal(resolved.skippedCount, 4)
    assert.ok(resolved.skippedIssues.some((issue) => /Block IDs like @b1@/.test(issue)))
    assert.ok(
        resolved.skippedIssues.some((issue) =>
            /Use an injected raw message ID of the form @4@/.test(issue),
        ),
    )
    assert.ok(
        resolved.skippedIssues.some((issue) =>
            /messageId @1@ refers to a protected message/.test(issue),
        ),
    )
})

test("message-utils handles a compressed entry whose raw message is missing", () => {
    const state = createSessionState()
    state.messageIds.byRef.set("m0001", "ghost")
    const context = buildSearchContext(state, [])
    const resolved = resolveMessages(
        { topic: "t", content: [{ messageId: "m0001", topic: "t", summary: "s" }] },
        context,
        state,
        buildConfig(),
    )
    assert.equal(resolved.skippedCount, 1)
    assert.match(resolved.skippedIssues[0]!, /not available/)
})

test("message-utils rethrows unexpected resolver failures", () => {
    const state = createSessionState()
    state.messageIds.byRef.get = () => {
        throw new Error("boom")
    }
    const context = buildSearchContext(state, [])
    assert.throws(
        () =>
            resolveMessages(
                { topic: "t", content: [{ messageId: "m0001", topic: "t", summary: "s" }] },
                context,
                state,
                buildConfig(),
            ),
        /boom/,
    )
})

// ---------------------------------------------------------------------------
// range-utils
// ---------------------------------------------------------------------------

test("range-utils validateArgs rejects every invalid shape", () => {
    assert.throws(() => validateRangeArgs({ topic: " ", content: [] }), /topic is required/)
    assert.throws(() => validateRangeArgs({ topic: 7 as any, content: [] }), /topic is required/)
    assert.throws(
        () => validateRangeArgs({ topic: "t", content: undefined as any }),
        /content is required/,
    )
    assert.throws(() => validateRangeArgs({ topic: "t", content: [] }), /content is required/)
    assert.throws(
        () =>
            validateRangeArgs({
                topic: "t",
                content: [{ startId: "", endId: "m1", summary: "s" }],
            }),
        /content\[0\]\.startId is required/,
    )
    assert.throws(
        () =>
            validateRangeArgs({
                topic: "t",
                content: [{ startId: "m1", endId: "", summary: "s" }],
            }),
        /content\[0\]\.endId is required/,
    )
    assert.throws(
        () =>
            validateRangeArgs({
                topic: "t",
                content: [{ startId: "m1", endId: "m2", summary: "" }],
            }),
        /content\[0\]\.summary is required/,
    )
    assert.doesNotThrow(() =>
        validateRangeArgs({ topic: "t", content: [{ startId: "m1", endId: "m2", summary: "s" }] }),
    )
})

test("range-utils resolves ranges and validates overlaps", () => {
    const messages = [
        message("msg-1", "assistant", [textPart("one")]),
        message("msg-2", "assistant", [textPart("two")]),
    ]
    const state = stateWithMessages(messages)
    const context = buildSearchContext(state, messages)

    const plans = resolveRanges(
        {
            topic: "t",
            content: [
                { startId: "m0001", endId: "m0001", summary: "a" },
                { startId: " m0002 ", endId: "m0002", summary: "b" },
            ],
        },
        context,
        state,
    )
    assert.equal(plans.length, 2)
    assert.equal(plans[1]!.entry.startId, "m0002")
    assert.doesNotThrow(() => validateNonOverlapping(plans))
    assert.doesNotThrow(() => validateNonOverlapping([rangePlan(0, 0, 1)]))

    assert.throws(
        () => validateNonOverlapping([rangePlan(0, 0, 2), rangePlan(1, 1, 3)]),
        /overlaps/,
    )
    assert.throws(
        () => validateNonOverlapping([rangePlan(0, 0, 2), rangePlan(1, 1, 3), rangePlan(2, 2, 4)]),
        /content\[0\].*overlaps content\[1\][\s\S]*content\[1\].*overlaps content\[2\]/,
    )
    // Same start and end: the index tie-breaker runs and the plans overlap.
    assert.throws(
        () => validateNonOverlapping([rangePlan(1, 0, 2), rangePlan(0, 0, 2)]),
        /overlaps/,
    )
    // Same start, different end: the endIndex tie-breaker runs.
    assert.throws(
        () => validateNonOverlapping([rangePlan(0, 0, 2), rangePlan(1, 0, 3)]),
        /overlaps/,
    )
})

test("range-utils parses block placeholders in both ID formats", () => {
    const xml = parseBlockPlaceholders("(b1) and {block_12}")
    assert.deepEqual(
        xml.map((placeholder) => placeholder.blockId),
        [1, 12],
    )

    const compact = parseBlockPlaceholders("@b2@ then @b10@", "compact")
    assert.deepEqual(
        compact.map((placeholder) => placeholder.blockId),
        [2, 10],
    )
    assert.deepEqual(parseBlockPlaceholders("nothing here", "compact"), [])
})

test("range-utils validates required placeholders and boundary blocks", () => {
    const summaryByBlockId = new Map([
        [1, block(1, "one")],
        [2, block(2, "two")],
    ])
    const start = boundary({ kind: "compressed-block", blockId: 1, anchorMessageId: "msg-1" })
    const end = boundary({ kind: "compressed-block", blockId: 2, anchorMessageId: "msg-2" })

    const placeholders = parseBlockPlaceholders("(b1) (b2)")
    assert.deepEqual(
        validateSummaryPlaceholders(placeholders, [1, 2], start, end, summaryByBlockId),
        [],
    )
    assert.deepEqual(
        placeholders.map((placeholder) => placeholder.blockId),
        [1, 2],
    )

    const messageStart = boundary()
    assert.deepEqual(
        validateSummaryPlaceholders(
            parseBlockPlaceholders("(b2)"),
            [1, 2],
            messageStart,
            end,
            summaryByBlockId,
        ),
        [1],
    )

    assert.throws(
        () =>
            validateSummaryPlaceholders(
                [],
                [1],
                boundary({ kind: "compressed-block", blockId: undefined }),
                boundary(),
                summaryByBlockId,
            ),
        /Failed to map boundary matches back to raw messages/,
    )
    assert.throws(
        () =>
            validateSummaryPlaceholders(
                [],
                [1],
                boundary(),
                boundary({ kind: "compressed-block", blockId: undefined }),
                summaryByBlockId,
            ),
        /Failed to map boundary matches back to raw messages/,
    )
})

test("range-utils injects placeholders and boundary summaries", () => {
    const summaryByBlockId = new Map([
        [1, block(1, "First body")],
        [2, block(2, "Second body")],
    ])
    const messageStart = boundary()
    const messageEnd = boundary({ rawIndex: 1, messageId: "m0002" })

    const untouched = injectBlockPlaceholders(
        "plain",
        [],
        summaryByBlockId,
        messageStart,
        messageEnd,
    )
    assert.equal(untouched.expandedSummary, "plain")
    assert.deepEqual(untouched.consumedBlockIds, [])

    assert.throws(
        () =>
            injectBlockPlaceholders(
                "(b9)",
                [{ raw: "(b9)", blockId: 9, startIndex: 0, endIndex: 4 }],
                summaryByBlockId,
                messageStart,
                messageEnd,
            ),
        /Compressed block not found: \(b9\)/,
    )

    const startBlock = boundary({ kind: "compressed-block", blockId: 1, anchorMessageId: "msg-1" })
    const endBlock = boundary({ kind: "compressed-block", blockId: 2, anchorMessageId: "msg-2" })
    const injected = injectBlockPlaceholders("middle", [], summaryByBlockId, startBlock, endBlock)
    assert.match(injected.expandedSummary, /^First body\n\nmiddle\n\nSecond body$/)
    assert.deepEqual(injected.consumedBlockIds, [1, 2])

    // A boundary already consumed by a placeholder is not injected twice.
    const placeholders = parseBlockPlaceholders("(b1) middle")
    const deduped = injectBlockPlaceholders(
        "(b1) middle",
        placeholders,
        summaryByBlockId,
        startBlock,
        endBlock,
    )
    assert.deepEqual(deduped.consumedBlockIds, [1, 2])

    // Empty summary branches: start injects on the right, end on the left.
    const startOnly = injectBlockPlaceholders("", [], summaryByBlockId, startBlock, messageEnd)
    assert.equal(startOnly.expandedSummary, "First body")
    const endOnly = injectBlockPlaceholders("", [], summaryByBlockId, messageStart, endBlock)
    assert.equal(endOnly.expandedSummary, "Second body")

    // Unknown boundary block throws.
    assert.throws(
        () =>
            injectBlockPlaceholders(
                "x",
                [],
                summaryByBlockId,
                boundary({ kind: "compressed-block", blockId: 9 }),
                messageEnd,
            ),
        /Compressed block not found: \(b9\)/,
    )
})

test("range-utils restores wrapped summaries when expanding placeholders", () => {
    const wrapped = new Map([
        [1, block(1, "Body one")],
        [
            2,
            block(2, "Body two", {
                summary: "[Compressed conversation b2]\n\nBody two\n\n@b2@",
            }),
        ],
        [3, block(3, "", { summary: "plain text" })],
    ])
    const injected = injectBlockPlaceholders(
        "(b1) (b2) (b3)",
        parseBlockPlaceholders("(b1) (b2) (b3)"),
        wrapped,
        boundary(),
        boundary(),
    )
    assert.match(injected.expandedSummary, /Body one/)
    assert.match(injected.expandedSummary, /Body two/)
    assert.doesNotMatch(injected.expandedSummary, /Compressed conversation/)
    assert.doesNotMatch(injected.expandedSummary, /<dcp-message-id>/)
    assert.doesNotMatch(injected.expandedSummary, /@b2@/)
    assert.match(injected.expandedSummary, /plain text/)
})

test("range-utils appends missing compressed block summaries", () => {
    const summaryByBlockId = new Map([
        [1, block(1, "One")],
        [2, block(2, "Two")],
    ])

    const alreadyConsumed = appendMissingBlockSummaries("base", [1], summaryByBlockId, [1])
    assert.equal(alreadyConsumed.expandedSummary, "base")
    assert.deepEqual(alreadyConsumed.consumedBlockIds, [1])

    assert.throws(
        () => appendMissingBlockSummaries("base", [9], summaryByBlockId, []),
        /Compressed block not found: \(b9\)/,
    )

    const xml = appendMissingBlockSummaries("base", [1, 2], summaryByBlockId, [])
    assert.match(xml.expandedSummary, /### \(b1\)\nOne/)
    assert.match(xml.expandedSummary, /### \(b2\)\nTwo/)
    assert.deepEqual(xml.consumedBlockIds, [1, 2])

    const compact = appendMissingBlockSummaries("base", [1], summaryByBlockId, [], "compact")
    assert.match(compact.expandedSummary, /### compressed block 1\nOne/)
})

// ---------------------------------------------------------------------------
// search
// ---------------------------------------------------------------------------

test("search fetches messages through both SDK response shapes", async () => {
    const messages = [message("msg-1", "assistant", [textPart("one")])]
    const wrapped = await fetchSessionMessages(
        { session: { messages: async () => ({ data: messages }) } },
        "ses",
    )
    assert.deepEqual(
        wrapped.map((entry) => entry.info.id),
        ["msg-1"],
    )

    const direct = await fetchSessionMessages(
        { session: { messages: async () => messages } },
        "ses",
    )
    assert.deepEqual(
        direct.map((entry) => entry.info.id),
        ["msg-1"],
    )
})

test("search context keeps only active block summaries", () => {
    const state = createSessionState()
    state.prune.messages.blocksById.set(1, block(1, "active"))
    state.prune.messages.blocksById.set(2, block(2, "inactive", { active: false }))
    const context = buildSearchContext(state, [message("msg-1", "assistant", [])])
    assert.deepEqual([...context.summaryByBlockId.keys()], [1])
})

test("search resolves boundaries and reports invalid or unavailable IDs", () => {
    const messages = [
        message("msg-1", "assistant", [textPart("one")]),
        message("msg-2", "assistant", [textPart("two")]),
    ]
    const state = stateWithMessages(messages)
    const context = buildSearchContext(state, messages)

    assert.throws(() => resolveBoundaryIds(context, state, "bad", "m0002"), /startId is invalid/)
    assert.throws(() => resolveBoundaryIds(context, state, "m0001", "bad"), /endId is invalid/)
    assert.throws(
        () => resolveBoundaryIds(context, state, "bad", "worse"),
        /startId is invalid[\s\S]*endId is invalid/,
    )
    assert.throws(() => resolveBoundaryIds(context, state, "m9999", "m9998"), /startId[\s\S]*endId/)
    assert.throws(
        () => resolveBoundaryIds(context, state, "m9999", "m0002"),
        /startId m9999 is not available/,
    )
    assert.throws(
        () => resolveBoundaryIds(context, state, "m0001", "m9998"),
        /endId m9998 is not available/,
    )
    assert.throws(() => resolveBoundaryIds(context, state, "m0002", "m0001"), /appears after endId/)

    const resolved = resolveBoundaryIds(context, state, "m0001", "m0002")
    assert.equal(resolved.startReference.rawIndex, 0)
    assert.equal(resolved.endReference.rawIndex, 1)

    const compactState = createSessionState("compact")
    assert.throws(
        () => resolveBoundaryIds(buildSearchContext(compactState, []), compactState, "bad", "@2@"),
        /@4@/,
    )
})

test("search filters ignored and duplicate selections and requires messages", () => {
    const ignored = message("msg-ignored", "user", [textPart("ignored", true)])
    const assistant = message("msg-1", "assistant", [
        toolPart("call-1", "read", { status: "completed" }),
        toolPart("call-1", "read", { status: "completed" }),
        toolPart("no-call", "read", { status: "completed" }, false),
    ])
    const noParts = {
        info: { id: "msg-noparts", role: "assistant", time: { created: 1 } } as WithParts["info"],
        parts: undefined as any,
    }
    const rawMessages = [ignored, assistant, noParts]
    const state = createSessionState()
    const context = buildSearchContext(state, rawMessages)

    const selected = resolveSelection(context, boundary({ rawIndex: 0 }), boundary({ rawIndex: 2 }))
    assert.deepEqual(selected.messageIds, ["msg-1", "msg-noparts"])
    assert.deepEqual(selected.toolIds, ["call-1"])

    assert.throws(
        () => resolveSelection(context, boundary({ rawIndex: 0 }), boundary({ rawIndex: 0 })),
        /include original conversation messages/,
    )
})

test("search orders block summaries and skips unusable anchors", () => {
    const messages = [
        message("msg-1", "assistant", [textPart("one")]),
        message("msg-2", "assistant", [textPart("two")]),
    ]
    const state = createSessionState()
    const context = buildSearchContext(state, messages)
    context.summaryByBlockId.set(1, block(1, "second", { blockId: 2, anchorMessageId: "msg-2" }))
    context.summaryByBlockId.set(2, block(2, "first", { blockId: 1, anchorMessageId: "msg-1" }))
    // Duplicate blockId and an anchor missing from the index map.
    context.summaryByBlockId.set(3, block(3, "dup", { blockId: 1, anchorMessageId: "msg-1" }))
    context.summaryByBlockId.set(4, block(4, "unindexed", { blockId: 4, anchorMessageId: "msg-2" }))
    context.rawIndexById.delete("msg-2")

    const selected = resolveSelection(context, boundary({ rawIndex: 0 }), boundary({ rawIndex: 1 }))
    assert.deepEqual(selected.requiredBlockIds, [1])
})

test("search resolves anchor message IDs or reports unmappable boundaries", () => {
    assert.throws(
        () =>
            resolveAnchorMessageId(
                boundary({ kind: "compressed-block", anchorMessageId: undefined }),
            ),
        /Failed to map boundary matches back to raw messages/,
    )
    assert.throws(
        () => resolveAnchorMessageId(boundary({ messageId: undefined })),
        /Failed to map boundary matches back to raw messages/,
    )
    assert.equal(
        resolveAnchorMessageId(boundary({ kind: "compressed-block", anchorMessageId: "msg-1" })),
        "msg-1",
    )
    assert.equal(resolveAnchorMessageId(boundary({ messageId: "msg-2" })), "msg-2")
})

test("search skips boundary mappings whose raw message or index is unavailable", () => {
    const state = createSessionState()
    state.messageIds.byRef.set("m0001", "missing")
    state.messageIds.byRef.set("m0002", "ignored")
    state.messageIds.byRef.set("m0003", "unindexed")
    state.messageIds.byRef.set("m0004", "msg-4")
    state.messageIds.byRef.set("b1", "msg-4")

    const messages = [
        message("ignored", "user", [textPart("ignored", true)]),
        message("unindexed", "assistant", [textPart("unindexed")]),
        message("msg-4", "assistant", [textPart("four")]),
    ]
    const context = buildSearchContext(state, messages)
    context.rawMessagesById.set("unindexed", messages[1]!)
    context.rawIndexById.delete("unindexed")

    context.summaryByBlockId.set(1, block(1, "one", { anchorMessageId: "ghost" }))
    context.summaryByBlockId.set(2, block(2, "two", { anchorMessageId: "ignored" }))
    context.summaryByBlockId.set(3, block(3, "three", { anchorMessageId: "unindexed" }))
    // Same ref as a message mapping: the message mapping wins.
    context.summaryByBlockId.set(4, block(4, "four", { blockId: 1, anchorMessageId: "msg-4" }))
    context.summaryByBlockId.set(5, block(5, "five", { anchorMessageId: "msg-4" }))

    assert.throws(
        () => resolveBoundaryIds(context, state, "m0001", "m0004"),
        /startId m0001 is not available/,
    )
    assert.throws(
        () => resolveBoundaryIds(context, state, "m0002", "m0004"),
        /startId m0002 is not available/,
    )
    assert.throws(
        () => resolveBoundaryIds(context, state, "m0003", "m0004"),
        /startId m0003 is not available/,
    )

    const selfResolved = resolveBoundaryIds(context, state, "b1", "m0004")
    assert.equal(selfResolved.startReference.kind, "message")
    assert.equal(selfResolved.endReference.kind, "message")

    const blockResolved = resolveBoundaryIds(context, state, "b5", "b5")
    assert.equal(blockResolved.startReference.kind, "compressed-block")
})

// ---------------------------------------------------------------------------
// protected-content
// ---------------------------------------------------------------------------

test("protected-content appends user messages only when enabled and eligible", () => {
    const messages = [
        message("msg-user", "user", [textPart("verbatim request")]),
        message("msg-empty", "user", [textPart("   ")]),
        message("msg-tool", "user", [toolPart("call", "read", { status: "completed" })]),
        {
            info: {
                id: "msg-noparts",
                role: "user",
                sessionID: "ses",
                time: { created: 1 },
            } as WithParts["info"],
            parts: undefined as any,
        },
        message("msg-assistant", "assistant", [textPart("assistant")]),
        message("msg-ignored", "user", [textPart("ignored", true)]),
    ]
    const state = createSessionState()
    const context = buildSearchContext(state, messages)

    assert.equal(
        appendProtectedUserMessages("base", selection(["msg-user"]), context, state, false),
        "base",
    )
    assert.equal(
        appendProtectedUserMessages("base", selection(["missing"]), context, state, true),
        "base",
    )
    assert.equal(
        appendProtectedUserMessages(
            "base",
            selection(["msg-assistant", "msg-ignored"]),
            context,
            state,
            true,
        ),
        "base",
    )
    assert.equal(
        appendProtectedUserMessages(
            "base",
            selection(["msg-empty", "msg-tool", "msg-noparts"]),
            context,
            state,
            true,
        ),
        "base",
    )

    state.prune.messages.byMessageId.set("msg-user", {
        tokenCount: 0,
        allBlockIds: [1],
        activeBlockIds: [1],
    })
    assert.equal(
        appendProtectedUserMessages("base", selection(["msg-user"]), context, state, true),
        "base",
    )
    state.prune.messages.byMessageId.delete("msg-user")

    const appended = appendProtectedUserMessages(
        "base",
        selection(["msg-user"]),
        context,
        state,
        true,
    )
    assert.match(appended, /following user messages were sent in this conversation verbatim:/)
    assert.match(appended, /verbatim request/)
})

test("protected-content appends protected prompt tags", () => {
    const messages = [
        message("msg-user", "user", [
            textPart("keep <protect>alpha</protect> and <protect> beta </protect>"),
            textPart("<protect></protect>"),
        ]),
        message("msg-tool", "user", [toolPart("call", "read", { status: "completed" })]),
        message("msg-assistant", "assistant", [textPart("<protect>nope</protect>")]),
        message("msg-ignored", "user", [textPart("<protect>ignored</protect>", true)]),
        {
            info: { id: "msg-noparts", role: "user", time: { created: 1 } } as WithParts["info"],
            parts: undefined as any,
        },
    ]
    const state = createSessionState()
    const context = buildSearchContext(state, messages)

    assert.equal(
        appendProtectedPromptInfo("base", selection(["msg-user"]), context, state, false),
        "base",
    )
    assert.equal(
        appendProtectedPromptInfo(
            "base",
            selection(["missing", "msg-assistant", "msg-ignored"]),
            context,
            state,
            true,
        ),
        "base",
    )
    assert.equal(
        appendProtectedPromptInfo(
            "base",
            selection(["msg-tool", "msg-noparts"]),
            context,
            state,
            true,
        ),
        "base",
    )

    state.prune.messages.byMessageId.set("msg-user", {
        tokenCount: 0,
        allBlockIds: [1],
        activeBlockIds: [1],
    })
    assert.equal(
        appendProtectedPromptInfo("base", selection(["msg-user"]), context, state, true),
        "base",
    )
    state.prune.messages.byMessageId.delete("msg-user")

    const appended = appendProtectedPromptInfo(
        "base",
        selection(["msg-user"]),
        context,
        state,
        true,
    )
    assert.match(appended, /following protected prompt information was included/)
    assert.match(appended, /alpha/)
    assert.match(appended, /beta/)
    assert.doesNotMatch(appended, /protect>/)
})

test("protected-content extracts every non-empty protect tag", () => {
    assert.deepEqual(
        extractProtectedPromptInfo("a <protect>one</protect> b <protect> two </protect>"),
        ["one", "two"],
    )
    assert.deepEqual(extractProtectedPromptInfo("<protect>   </protect>"), [])
    assert.deepEqual(extractProtectedPromptInfo("no tags"), [])
})

test("protected-content appends protected tool output across fallbacks", async () => {
    const messages = [
        message("msg-protected", "assistant", [
            toolPart("call-string", "read", {
                status: "completed",
                input: { filePath: "/project/protected.txt" },
                output: "PROTECTED OUTPUT",
            }),
            toolPart("call-object", "read", {
                status: "completed",
                input: { path: "/project/protected.txt" },
                output: { nested: true },
            }),
            toolPart("call-error", "read", {
                status: "error",
                input: { filePath: "/project/protected.txt" },
            }),
            toolPart("call-nocallid", "read", { status: "completed", input: {} }, false),
        ]),
        message("msg-other", "assistant", [
            toolPart("call-other", "read", {
                status: "completed",
                input: { filePath: "/tmp/other.txt" },
                output: "other",
            }),
        ]),
        message("msg-task", "assistant", [
            toolPart("task-cached", "task", {
                status: "completed",
                input: {},
                output: "<task_result>old</task_result>",
                metadata: { sessionId: "ses-cached" },
            }),
            toolPart("task-empty-cache", "task", {
                status: "completed",
                input: {},
                output: "<task_result>old</task_result>",
                metadata: { sessionId: "ses-empty" },
            }),
            toolPart("task-fetch", "task", {
                status: "completed",
                input: {},
                output: "<task_result>old</task_result>",
                metadata: { sessionId: "ses-fetch" },
            }),
            toolPart("task-throw", "task", {
                status: "completed",
                input: {},
                output: "<task_result>old</task_result>",
                metadata: { sessionID: "ses-throw" },
            }),
            toolPart("task-noid", "task", {
                status: "completed",
                input: {},
                output: "<task_result>old</task_result>",
            }),
            toolPart("task-nometa", "task", {
                status: "completed",
                input: {},
                output: "<task_result>old</task_result>",
            }),
        ]),
        {
            info: {
                id: "msg-noparts",
                role: "assistant",
                sessionID: "ses",
                time: { created: 1 },
            } as WithParts["info"],
            parts: undefined as any,
        },
    ]
    const state = createSessionState()
    state.prune.messages.byMessageId.set("msg-other", {
        tokenCount: 0,
        allBlockIds: [1],
        activeBlockIds: [1],
    })
    state.subAgentResultCache.set("task-cached", "<task_result>cached</task_result>")
    state.subAgentResultCache.set("task-empty-cache", "")
    const context = buildSearchContext(state, messages)
    const config = buildConfig({ protectedTools: ["read", "task"] })

    const client = {
        session: {
            messages: async ({ path }: { path: { id: string } }) => {
                if (path.id === "ses-throw") {
                    throw new Error("fetch failed")
                }
                return {
                    data: [message("child-1", "assistant", [textPart("child result")])],
                }
            },
        },
    }

    const summary = await appendProtectedTools(
        client,
        state,
        true,
        "SUMMARY",
        selection(["msg-protected", "msg-other", "msg-task", "msg-noparts", "missing"]),
        context,
        config.compress.protectedTools,
        config.protectedFilePatterns,
    )
    assert.match(summary, /PROTECTED OUTPUT/)
    assert.match(summary, /"nested":true/)
    assert.doesNotMatch(summary, /other/)
    assert.match(summary, /<task_result>cached<\/task_result>/)
    assert.doesNotMatch(summary, /task-empty-cache/)
    assert.match(summary, /child result/)
    assert.equal(state.subAgentResultCache.get("task-fetch"), "child result")
    assert.equal(state.subAgentResultCache.has("task-throw"), false)
    assert.match(summary, /Tool: task/)

    const noOutput = await appendProtectedTools(
        {},
        state,
        false,
        "SUMMARY",
        selection(["missing"]),
        context,
        config.compress.protectedTools,
        config.protectedFilePatterns,
    )
    assert.equal(noOutput, "SUMMARY")
})
