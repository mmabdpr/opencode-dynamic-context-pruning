import assert from "node:assert/strict"
import test from "node:test"
import type { WithParts } from "../lib/state"
import {
    COMPACTED_TOOL_OUTPUT_PLACEHOLDER,
    countAllMessageTokens,
    countMessageTextTokens,
    countTokens,
    countToolTokens,
    estimateTokensBatch,
    extractCompletedToolOutput,
    extractToolContent,
    resolveGetTokenizer,
} from "../lib/token-utils"
import * as anthropicTokenizer from "@anthropic-ai/tokenizer"

function buildToolMessage(part: Record<string, any>): WithParts {
    return {
        info: {
            id: "msg-tool",
            role: "assistant",
            sessionID: "ses_token_counting",
            agent: "assistant",
            time: { created: 1 },
        } as WithParts["info"],
        parts: [part as any],
    }
}

function buildToolPart(tool: string, state: Record<string, any>) {
    return {
        id: `tool-${tool}`,
        messageID: "msg-tool",
        sessionID: "ses_token_counting",
        type: "tool" as const,
        tool,
        callID: `call-${tool}`,
        state,
    }
}

function assertCounted(part: Record<string, any>, expectedContents: string[]) {
    assert.deepEqual(extractToolContent(part), expectedContents)
    assert.equal(countToolTokens(part), estimateTokensBatch(expectedContents))
    assert.equal(
        countAllMessageTokens(buildToolMessage(part)),
        estimateTokensBatch(expectedContents),
    )
}

test("counting includes input for large built-in tool calls", () => {
    const cases = [
        {
            tool: "compress",
            input: {
                topic: "Compression topic",
                content: [
                    { messageId: "m0001", topic: "Prior work", summary: "Compressed summary" },
                ],
            },
            output: "compressed",
        },
        {
            tool: "apply_patch",
            input: {
                patchText: [
                    "*** Begin Patch",
                    "*** Update File: src/example.ts",
                    "@@",
                    "-oldLine()",
                    "+newLine()",
                    "*** End Patch",
                ].join("\n"),
            },
            output: "Success. Updated the following files:\nM src/example.ts",
        },
        {
            tool: "task",
            input: {
                description: "Research bug",
                prompt: "Investigate the failing workflow and summarize root cause.",
                subagent_type: "general",
                command: "/investigate",
            },
            output: "Queued task ses_123",
        },
        {
            tool: "bash",
            input: {
                command: "python - <<'PY'\nprint(\"hello\")\nPY",
                description: "Runs inline Python script",
                workdir: "/tmp/project",
            },
            output: "hello",
        },
        {
            tool: "batch",
            input: {
                calls: [
                    { tool: "read", parameters: { filePath: "/tmp/a.txt" } },
                    { tool: "grep", parameters: { pattern: "TODO", path: "/tmp" } },
                ],
            },
            output: [
                { tool: "read", ok: true },
                { tool: "grep", ok: true },
            ],
        },
        {
            tool: "todowrite",
            input: {
                todos: [
                    { content: "Inspect bug", status: "in_progress", priority: "high" },
                    { content: "Write fix", status: "pending", priority: "high" },
                ],
            },
            output: [{ content: "Inspect bug", status: "completed", priority: "high" }],
        },
        {
            tool: "question",
            input: {
                questions: [
                    {
                        question: "Use the safer option?",
                        header: "Confirm",
                        options: [{ label: "Yes", description: "Proceed safely" }],
                    },
                ],
            },
            output: ["Yes"],
        },
    ]

    for (const testCase of cases) {
        const part = buildToolPart(testCase.tool, {
            status: "completed",
            input: testCase.input,
            output: testCase.output,
        })
        const expectedContents = [
            JSON.stringify(testCase.input),
            typeof testCase.output === "string" ? testCase.output : JSON.stringify(testCase.output),
        ]

        assertCounted(part, expectedContents)
    }
})

test("counting includes input for errored custom tools", () => {
    const customInput = {
        payload: "some large custom tool payload",
        options: { mode: "deep" },
    }
    const part = buildToolPart("custom_tool", {
        status: "error",
        input: customInput,
        error: "Tool execution failed",
    })

    assertCounted(part, [JSON.stringify(customInput), "Tool execution failed"])
})

test("counting uses the compacted tool placeholder for completed outputs", () => {
    const input = { filePath: "/tmp/large.log" }
    const part = buildToolPart("read", {
        status: "completed",
        input,
        output: "full original output that is no longer visible to the model",
        time: {
            start: 1,
            end: 2,
            compacted: 3,
        },
    })

    assert.equal(extractCompletedToolOutput(part), COMPACTED_TOOL_OUTPUT_PLACEHOLDER)
    assertCounted(part, [JSON.stringify(input), COMPACTED_TOOL_OUTPUT_PLACEHOLDER])
})

test("countTokens matches the tokenizer package and stays fast across many calls", () => {
    const samples = [
        "hello world",
        "Crème brûlée, ﬁ ligature and emoji 🚀",
        JSON.stringify({ path: "src/index.ts", edits: [{ line: 1, text: "const x = 1" }] }),
        "<|endoftext|> special tokens are counted",
    ]
    for (const sample of samples) {
        assert.equal(countTokens(sample), anthropicTokenizer.countTokens(sample))
    }

    // Building a new tokenizer per call takes ~20 ms, so 200 calls took ~4.6 s.
    const start = performance.now()
    for (let i = 0; i < 200; i++) {
        countTokens(`tool output ${i} `.repeat(50))
    }
    assert.ok(performance.now() - start < 2000, "countTokens should reuse one tokenizer")
})

test("resolveGetTokenizer accepts direct and default-wrapped modules", () => {
    const direct = () => ({ encode: () => [1] })
    const wrapped = () => ({ encode: () => [2] })

    assert.equal(resolveGetTokenizer({ getTokenizer: direct }), direct)
    assert.equal(resolveGetTokenizer({ default: { getTokenizer: wrapped } }), wrapped)
    assert.equal(resolveGetTokenizer({}), undefined)
    assert.equal(resolveGetTokenizer({ default: {} }), undefined)
})

test("countTokens handles empty text and injected tokenizers", () => {
    assert.equal(countTokens(""), 0)

    const calls: Array<{ text: string; mode: string }> = []
    const tokenizer = {
        encode(text: string, mode: string) {
            calls.push({ text, mode })
            return new Array(text.length).fill(0)
        },
    }

    assert.equal(countTokens("abc", tokenizer), 3)
    assert.deepEqual(calls, [{ text: "abc", mode: "all" }])
})

test("countTokens normalizes text and falls back to a character estimate", () => {
    const encoded: string[] = []
    const tokenizer = {
        encode(text: string) {
            encoded.push(text)
            return [1, 2]
        },
    }

    assert.equal(countTokens("e\u0301", tokenizer), 2)
    assert.equal(encoded[0], "\u00e9")

    const throwing = {
        encode() {
            throw new Error("tokenizer unavailable")
        },
    }
    assert.equal(countTokens("12345678", throwing), 2)
})

test("estimateTokensBatch returns zero for no texts and joins inputs", () => {
    assert.equal(estimateTokensBatch([]), 0)
    assert.equal(estimateTokensBatch(["hello"]), countTokens("hello"))
    assert.equal(estimateTokensBatch(["hello", "world"]), countTokens("hello world"))
})

test("extractToolContent ignores non-tool parts", () => {
    assert.deepEqual(extractToolContent({ type: "text", text: "hi" }), [])
    assert.deepEqual(extractToolContent(undefined), [])
})

test("countMessageTextTokens counts only text parts", () => {
    const message: WithParts = {
        info: {
            id: "msg-mixed",
            role: "assistant",
            sessionID: "ses_token_counting",
            agent: "assistant",
            time: { created: 1 },
        } as WithParts["info"],
        parts: [
            { type: "text", text: "hello" } as any,
            { type: "tool", tool: "read", state: { status: "completed", output: "out" } } as any,
            { type: "text", text: "world" } as any,
        ],
    }

    assert.equal(countMessageTextTokens(message), estimateTokensBatch(["hello", "world"]))
    assert.equal(
        countMessageTextTokens({
            ...message,
            parts: [{ type: "tool" } as any],
        }),
        0,
    )
    assert.equal(countMessageTextTokens({ ...message, parts: undefined as any }), 0)
})

test("countAllMessageTokens handles missing and mixed parts", () => {
    const message: WithParts = {
        info: {
            id: "msg-mixed-all",
            role: "assistant",
            sessionID: "ses_token_counting",
            agent: "assistant",
            time: { created: 1 },
        } as WithParts["info"],
        parts: [
            { type: "text", text: "hello" } as any,
            { type: "tool", tool: "read", state: { status: "completed", output: "out" } } as any,
        ],
    }

    assert.equal(countAllMessageTokens(message), estimateTokensBatch(["hello", "out"]))
    assert.equal(countAllMessageTokens({ ...message, parts: undefined as any }), 0)
    assert.equal(countAllMessageTokens({ ...message, parts: [{ type: "step-start" } as any] }), 0)
})
