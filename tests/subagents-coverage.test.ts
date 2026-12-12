import assert from "node:assert/strict"
import test from "node:test"
import type { WithParts } from "../lib/state"
import {
    buildSubagentResultText,
    getSubAgentId,
    mergeSubagentResult,
} from "../lib/subagents/subagent-results"

function message(role: "user" | "assistant", parts: any[]): WithParts {
    return {
        info: {
            id: `${role}-${parts.length}`,
            role,
            sessionID: "session-1",
            agent: "assistant",
            time: { created: 1 },
        } as WithParts["info"],
        parts,
    }
}

function textPart(text: string): any {
    return { type: "text", text }
}

function compressPart(status: string): any {
    return { type: "tool", tool: "compress", callID: "call-1", state: { status } }
}

test("getSubAgentId reads sessionId or sessionID metadata", () => {
    assert.equal(getSubAgentId({ state: { metadata: { sessionId: " child-1 " } } }), "child-1")
    assert.equal(getSubAgentId({ state: { metadata: { sessionID: "child-2" } } }), "child-2")
    assert.equal(getSubAgentId({ state: { metadata: { sessionId: "   " } } }), null)
    assert.equal(getSubAgentId({ state: { metadata: { sessionId: 42 } } }), null)
    assert.equal(getSubAgentId({ state: { metadata: {} } }), null)
    assert.equal(getSubAgentId(undefined), null)
})

test("buildSubagentResultText returns empty without assistant messages", () => {
    assert.equal(buildSubagentResultText([]), "")
    assert.equal(buildSubagentResultText([message("user", [textPart("hello")])]), "")
})

test("buildSubagentResultText returns the last assistant text for a single turn", () => {
    const messages = [
        message("user", [textPart("hello")]),
        message("assistant", [
            textPart("first"),
            { type: "reasoning", text: "x" },
            textPart("  "),
            textPart("  answer  "),
        ]),
    ]

    assert.equal(buildSubagentResultText(messages), "answer")
})

test("buildSubagentResultText joins text when the previous assistant compressed", () => {
    const messages = [
        message("assistant", [compressPart("completed"), textPart("  summary  ")]),
        message("assistant", [textPart("final")]),
    ]

    assert.equal(buildSubagentResultText(messages), "summary\n\nfinal")
})

test("buildSubagentResultText skips an empty previous assistant text", () => {
    const messages = [
        message("assistant", [compressPart("completed"), textPart("   ")]),
        message("assistant", [textPart("final")]),
    ]

    assert.equal(buildSubagentResultText(messages), "final")
})

test("buildSubagentResultText ignores a previous assistant without a completed compress", () => {
    const pending = [
        message("assistant", [compressPart("pending"), textPart("summary")]),
        message("assistant", [textPart("final")]),
    ]
    assert.equal(buildSubagentResultText(pending), "final")

    const noTool = [
        message("assistant", [textPart("summary")]),
        message("assistant", [textPart("final")]),
    ]
    assert.equal(buildSubagentResultText(noTool), "final")
})

test("buildSubagentResultText tolerates missing parts arrays", () => {
    const broken = { info: { role: "assistant" }, parts: undefined } as any
    assert.equal(buildSubagentResultText([broken]), "")
})

test("buildSubagentResultText tolerates a broken previous assistant message", () => {
    const broken = { info: { role: "assistant" }, parts: undefined } as any
    const messages = [broken, message("assistant", [textPart("final")])]

    assert.equal(buildSubagentResultText(messages), "final")
})

test("mergeSubagentResult replaces task_result and subagent blocks", () => {
    assert.equal(
        mergeSubagentResult("<task_result>old</task_result>", "new"),
        "<task_result>new</task_result>",
    )
    assert.equal(
        mergeSubagentResult("<subagent id='1'>old</subagent>", "new"),
        "<subagent id='1'>new</subagent>",
    )
    assert.equal(mergeSubagentResult("plain output", "new"), "plain output")
})

test("mergeSubagentResult returns the original output for empty replacements", () => {
    assert.equal(
        mergeSubagentResult("<task_result>old</task_result>", ""),
        "<task_result>old</task_result>",
    )
    assert.equal(mergeSubagentResult(123 as any, "new"), 123)
})
