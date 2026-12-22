import assert from "node:assert/strict"
import test from "node:test"
import { analyzeContextTokens, getReportedContextTotal } from "../lib/commands/context"
import { recentContextMessages, scopeCompressionMessages } from "../lib/compress/context-window"
import { createSessionState, type WithParts } from "../lib/state"

function message(
    id: string,
    role: "user" | "assistant",
    created: number,
    text: string,
    input = 0,
): WithParts {
    return {
        info: {
            id,
            role,
            sessionID: "ses_test",
            time: { created },
            agent: "build",
            model: { providerID: "provider", modelID: "model" },
            tokens:
                role === "assistant"
                    ? {
                          input,
                          output: 0,
                          reasoning: 0,
                          cache: { read: 0, write: 0 },
                      }
                    : undefined,
        },
        parts: [{ id: `${id}:text`, type: "text", text }],
    } as unknown as WithParts
}

test("recentContextMessages excludes messages outside the last reported context window", () => {
    const state = createSessionState("compact")
    state.modelContextLimit = 1000
    const messages = [
        message("old-user", "user", 1, "old ".repeat(1000)),
        message("old-assistant", "assistant", 2, "old reply"),
        message("recent-user", "user", 3, "recent ".repeat(10)),
        message("latest-assistant", "assistant", 4, "latest", 100),
    ]

    const selected = recentContextMessages(state, messages)
    const ids = selected.map((item) => item.info.id)

    assert.ok(ids.includes("latest-assistant"))
    assert.ok(ids.includes("recent-user"))
    assert.equal(ids.includes("old-user"), false)
})

function withTokens(message: WithParts, tokens: Record<string, unknown>): WithParts {
    ;(message.info as any).tokens = {
        input: 0,
        output: 0,
        reasoning: 0,
        cache: { read: 0, write: 0 },
        ...tokens,
    }
    return message
}

test("reported-total scanner matches analyzeContextTokens for zero, partial, and multi-assistant histories", () => {
    const state = createSessionState("compact")
    state.systemPromptTokens = 25

    const zeroHistory = [
        message("u0", "user", 1, "hello"),
        message("a0", "assistant", 2, "empty usage", 0),
    ]
    assert.equal(getReportedContextTotal(zeroHistory), 0)
    assert.equal(analyzeContextTokens(state, zeroHistory).reportedTotal, 0)

    const partialHistory = [
        withTokens(message("a-partial", "assistant", 3, "partial"), { output: 9 }),
    ]
    assert.equal(getReportedContextTotal(partialHistory), 9)
    assert.equal(analyzeContextTokens(state, partialHistory).reportedTotal, 9)

    const multiAssistantHistory = [
        message("u1", "user", 1, "question"),
        withTokens(message("a-older", "assistant", 2, "older", 99), {
            input: 99,
            cache: { read: 2, write: 3 },
        }),
        withTokens(message("a-newer", "assistant", 3, "newer", 0), {
            output: 5,
            reasoning: 4,
            cache: { read: 6, write: 7 },
        }),
        withTokens(message("a-zero-later", "assistant", 4, "zero later", 0), {}),
    ]
    assert.equal(getReportedContextTotal(multiAssistantHistory), 22)
    const breakdown = analyzeContextTokens(state, multiAssistantHistory)
    assert.equal(breakdown.reportedTotal, 22)
    assert.equal(breakdown.total, 22)
})

test("recentContextMessages selects by reported total with model-limit fallback parity", () => {
    const oldUser = message("old-user", "user", 1, "old ".repeat(1000))
    const recentUser = message("recent-user", "user", 2, "tiny")
    const latestAssistant = message("latest-assistant", "assistant", 3, "last", 30)

    const reportedState = createSessionState("compact")
    reportedState.modelContextLimit = 1_000_000
    const reportedMessages = [oldUser, recentUser, latestAssistant]
    assert.equal(
        getReportedContextTotal(reportedMessages),
        analyzeContextTokens(reportedState, reportedMessages).reportedTotal,
    )
    assert.deepEqual(
        recentContextMessages(reportedState, reportedMessages).map((item) => item.info.id),
        ["recent-user", "latest-assistant"],
    )

    const partialState = createSessionState("compact")
    partialState.modelContextLimit = 0
    const partialMessages = [
        oldUser,
        recentUser,
        withTokens(message("partial-assistant", "assistant", 3, "last", 0), { output: 7 }),
    ]
    assert.equal(
        getReportedContextTotal(partialMessages),
        analyzeContextTokens(partialState, partialMessages).reportedTotal,
    )
    assert.deepEqual(
        recentContextMessages(partialState, partialMessages).map((item) => item.info.id),
        ["recent-user", "partial-assistant"],
    )

    const fallbackState = createSessionState("compact")
    fallbackState.modelContextLimit = 12
    const zeroMessages = [oldUser, recentUser, message("zero-assistant", "assistant", 3, "last", 0)]
    assert.equal(getReportedContextTotal(zeroMessages), 0)
    assert.deepEqual(
        recentContextMessages(fallbackState, zeroMessages).map((item) => item.info.id),
        ["recent-user", "zero-assistant"],
    )

    const unlimitedState = createSessionState("compact")
    unlimitedState.modelContextLimit = 0
    assert.equal(recentContextMessages(unlimitedState, zeroMessages), zeroMessages)
})

test("scopeCompressionMessages keeps only the model-visible message IDs", () => {
    const state = createSessionState("compact")
    const messages = [
        message("archived-user", "user", 1, "archived"),
        message("archived-assistant", "assistant", 2, "archived reply"),
        message("active-user", "user", 3, "active"),
        message("active-assistant", "assistant", 4, "active reply"),
    ]

    const scoped = scopeCompressionMessages(
        state,
        messages,
        new Set(["active-user", "active-assistant"]),
    )

    assert.deepEqual(
        scoped.map((item) => item.info.id),
        ["active-user", "active-assistant"],
    )
})
