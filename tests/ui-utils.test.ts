import assert from "node:assert/strict"
import test from "node:test"
import {
    formatProgressBar,
    formatPrunedItemsList,
    formatPruningResultForTool,
    formatStatsHeader,
    formatTokenCount,
    shortenPath,
    truncate,
} from "../lib/ui/utils"
import type { ToolParameterEntry } from "../lib/state"

function entry(tool: string, parameters: any): ToolParameterEntry {
    return { tool, parameters, turn: 1 }
}

function parameterKey(tool: string, parameters: any): string {
    const [line] = formatPrunedItemsList(["tool-1"], new Map([["tool-1", entry(tool, parameters)]]))
    const prefix = `→ ${tool}`
    assert.ok(line?.startsWith(prefix), `unexpected line for ${tool}: ${line}`)
    return line === prefix ? "" : line.slice(prefix.length + 2)
}

test("formatTokenCount renders compact and verbose counts", () => {
    assert.equal(formatTokenCount(999), "999 tokens")
    assert.equal(formatTokenCount(1_000), "1K tokens")
    assert.equal(formatTokenCount(1_500), "1.5K tokens")
    assert.equal(formatTokenCount(1_000, true), "1K")
})

test("formatStatsHeader combines saved and pruned counters", () => {
    assert.equal(formatStatsHeader(1_000, 500), "▣ DCP | ~1.5K tokens saved total")
})

test("truncate keeps short strings and ellipsizes long ones", () => {
    assert.equal(truncate("short"), "short")
    assert.equal(truncate("abcdefghij", 8), "abcde...")
    assert.equal(truncate("abcdefghij", 3), "...")
})

test("formatProgressBar renders empty, active, pruned, and recent segments", () => {
    assert.equal(formatProgressBar([], new Map(), [], 4), "│░░░░│")
    assert.equal(formatProgressBar(["m1", "m2"], new Map(), [], 4), "│████│")
    assert.equal(formatProgressBar(["m1", "m2"], new Map([["m1", 1]]), ["m2"], 4), "│░░⣿⣿│")
})

test("shortenPath strips a working directory prefix and handles in-path text", () => {
    assert.equal(shortenPath("/wd/src/a.ts", "/wd"), "src/a.ts")
    assert.equal(shortenPath("/wd", "/wd"), ".")
    assert.equal(shortenPath("/other/a.ts", "/wd"), "/other/a.ts")
    assert.equal(
        shortenPath("Read /wd/src/a.ts in /wd/src/a.ts", "/wd"),
        "Read /wd/src/a.ts in src/a.ts",
    )
    assert.equal(shortenPath("/wd/src/a.ts"), "/wd/src/a.ts")
})

test("formatPrunedItemsList reports known and unknown metadata", () => {
    const known = new Map([["m1", entry("read", { filePath: "/wd/a.ts" })]])
    assert.deepEqual(formatPrunedItemsList(["m1", "m2"], known, "/wd"), [
        "→ read: a.ts",
        "→ (1 tool with unknown metadata)",
    ])
    assert.deepEqual(formatPrunedItemsList(["m1", "m2", "m3"], new Map()), [
        "→ (3 tools with unknown metadata)",
    ])
    assert.deepEqual(formatPrunedItemsList([], new Map()), [])
})

test("formatPruningResultForTool lists pruned outputs", () => {
    assert.equal(
        formatPruningResultForTool([], new Map()),
        "Context pruning complete. Pruned 0 tool outputs.",
    )
    assert.equal(
        formatPruningResultForTool(
            ["m1"],
            new Map([["m1", entry("read", { filePath: "a.ts" })]]),
            "/wd",
        ),
        [
            "Context pruning complete. Pruned 1 tool outputs.",
            "",
            "Semantically pruned (1):",
            "→ read: a.ts",
        ].join("\n"),
    )
})

test("parameter keys cover read ranges", () => {
    assert.equal(
        parameterKey("read", { filePath: "a.ts", offset: 5, limit: 10 }),
        "a.ts (lines 5-15)",
    )
    assert.equal(parameterKey("read", { filePath: "a.ts", offset: 5 }), "a.ts (lines 5+)")
    assert.equal(parameterKey("read", { filePath: "a.ts", limit: 10 }), "a.ts (lines 0-10)")
    assert.equal(parameterKey("read", { filePath: "a.ts" }), "a.ts")
    assert.equal(parameterKey("read", null), "")
})

test("parameter keys cover file-editing tools", () => {
    for (const tool of ["write", "edit", "multiedit"]) {
        assert.equal(parameterKey(tool, { filePath: "a.ts" }), "a.ts")
    }
})

test("parameter keys summarize apply_patch paths", () => {
    const patch = (paths: string[]) => paths.map((path) => `*** Update File: ${path}\n`).join("")
    assert.equal(parameterKey("apply_patch", { patchText: patch(["a.ts"]) }), "a.ts")
    assert.equal(parameterKey("apply_patch", { patchText: patch(["a.ts", "b.ts"]) }), "a.ts, b.ts")
    assert.equal(
        parameterKey("apply_patch", { patchText: patch(["a.ts", "b.ts", "c.ts"]) }),
        "3 files: a.ts, b.ts...",
    )
    assert.equal(
        parameterKey("apply_patch", {
            patchText: patch(["a.ts", "a.ts"]),
        }),
        "a.ts",
    )
    assert.equal(parameterKey("apply_patch", { patchText: "no paths" }), "patch")
    assert.equal(parameterKey("apply_patch", { patchText: 1 }), '{"patchText":1}')
})

test("parameter keys cover search and shell tools", () => {
    assert.equal(parameterKey("list", { path: "src" }), "src")
    assert.equal(parameterKey("list", {}), "(current directory)")
    assert.equal(parameterKey("glob", { pattern: "*.ts", path: "src" }), '"*.ts" in src')
    assert.equal(parameterKey("glob", { pattern: "*.ts" }), '"*.ts"')
    assert.equal(parameterKey("glob", {}), "(unknown pattern)")
    assert.equal(parameterKey("grep", { pattern: "todo", path: "src" }), '"todo" in src')
    assert.equal(parameterKey("grep", { pattern: "todo" }), '"todo"')
    assert.equal(parameterKey("grep", {}), "(unknown pattern)")
    assert.equal(parameterKey("bash", { description: "run tests" }), "run tests")
    assert.equal(parameterKey("bash", { command: "x".repeat(60) }), `${"x".repeat(50)}...`)
    assert.equal(parameterKey("bash", { command: "ls" }), "ls")
    assert.equal(parameterKey("bash", { env: "CI" }), '{"env":"CI"}')
})

test("parameter keys cover network, todo, task, and skill tools", () => {
    assert.equal(parameterKey("webfetch", { url: "https://example.com" }), "https://example.com")
    assert.equal(parameterKey("websearch", { query: "ts" }), '"ts"')
    assert.equal(parameterKey("codesearch", { query: "fn" }), '"fn"')
    assert.equal(parameterKey("todowrite", { todos: [1, 2] }), "2 todos")
    assert.equal(parameterKey("todowrite", {}), "0 todos")
    assert.equal(parameterKey("todoread", {}), "read todo list")
    assert.equal(parameterKey("task", { description: "do work" }), "do work")
    assert.equal(parameterKey("skill", { name: "pdf" }), "pdf")
})

test("parameter keys cover lsp and question tools", () => {
    assert.equal(
        parameterKey("lsp", { operation: "hover", filePath: "a.ts", line: 2, character: 3 }),
        "hover a.ts:2:3",
    )
    assert.equal(parameterKey("lsp", { operation: "hover", filePath: "a.ts" }), "hover a.ts")
    assert.equal(parameterKey("lsp", {}), "lsp")
    assert.equal(parameterKey("question", { questions: [{ header: "one" }] }), "1 question: one")
    assert.equal(
        parameterKey("question", { questions: [{ header: "one" }, { header: "two" }] }),
        "2 questions: one, two",
    )
    assert.equal(
        parameterKey("question", {
            questions: [
                { header: "one" },
                { header: "two" },
                { header: "three" },
                { header: "four" },
            ],
        }),
        "4 questions: one, two, three (+1 more)",
    )
    assert.equal(parameterKey("question", { questions: [{ header: "" }, {}] }), "2 questions")
    assert.equal(parameterKey("question", { questions: [{ header: "" }] }), "1 question")
    assert.equal(parameterKey("question", { questions: [] }), "question")
    assert.equal(parameterKey("question", { questions: "nope" }), "question")
})

test("parameter keys fall back to serialized parameters", () => {
    assert.equal(parameterKey("unknown", {}), "")
    assert.equal(parameterKey("unknown", []), "")
    assert.equal(parameterKey("unknown", null), "")
    assert.equal(
        parameterKey("unknown", { value: "x".repeat(80) }),
        JSON.stringify({ value: "x".repeat(80) }).substring(0, 50),
    )
})
