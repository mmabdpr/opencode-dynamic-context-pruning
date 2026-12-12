import assert from "node:assert/strict"
import test from "node:test"
import { Logger } from "../lib/logger"
import { createSessionState } from "../lib/state"
import { deduplicate } from "../lib/strategies/deduplication"
import { purgeErrors } from "../lib/strategies/purge-errors"

const logger = new Logger(false)

function buildConfig(overrides: any = {}): any {
    return {
        manualMode: {
            enabled: false,
            automaticStrategies: true,
            ...(overrides.manualMode ?? {}),
        },
        protectedFilePatterns: overrides.protectedFilePatterns ?? [],
        strategies: {
            deduplication: {
                enabled: true,
                protectedTools: [],
                ...(overrides.deduplication ?? {}),
            },
            purgeErrors: {
                enabled: true,
                turns: 2,
                protectedTools: [],
                ...(overrides.purgeErrors ?? {}),
            },
        },
    }
}

function entry(tool: string, parameters: any, turn: number, tokenCount?: number): any {
    return { tool, parameters, turn, tokenCount }
}

test("deduplicate prunes older identical tool calls and normalizes parameters", () => {
    const state = createSessionState()
    state.toolIdList = [
        "id-a",
        "id-b",
        "id-c",
        "id-d",
        "id-e",
        "id-f",
        "id-g",
        "id-h",
        "id-i",
        "id-j",
        "id-k",
        "id-l",
        "id-missing",
        "id-pre",
    ]
    state.prune.tools.set("id-pre", 1)
    state.toolParameters.set(
        "id-a",
        entry("read", { path: "a.ts", b: 2, a: 1, drop: null, skip: undefined }, 1, 10),
    )
    state.toolParameters.set("id-b", entry("read", { a: 1, path: "a.ts", b: 2 }, 2, 20))
    state.toolParameters.set("id-c", entry("read", ["x", { b: 2, a: 1 }], 3, 5))
    state.toolParameters.set("id-d", entry("read", ["x", { a: 1, b: 2 }], 4, 5))
    state.toolParameters.set("id-e", entry("task", { x: 1 }, 5, 7))
    state.toolParameters.set("id-f", entry("task", { x: 1 }, 6, 7))
    state.toolParameters.set("id-g", entry("grep", { q: "x" }, 7))
    state.toolParameters.set("id-h", entry("grep", { q: "x" }, 8))
    state.toolParameters.set("id-i", entry("glob", undefined, 9, 3))
    state.toolParameters.set("id-j", entry("glob", undefined, 10, 3))
    state.toolParameters.set("id-k", entry("read", "raw", 11, 2))
    state.toolParameters.set("id-l", entry("read", "raw", 12, 2))

    deduplicate(state, logger, buildConfig({ deduplication: { protectedTools: ["task"] } }), [])

    assert.deepEqual(
        [...state.prune.tools.keys()].sort(),
        ["id-a", "id-c", "id-g", "id-i", "id-k", "id-pre"].sort(),
    )
    assert.equal(state.prune.tools.get("id-g"), 0)
    assert.equal(state.stats.totalPruneTokens, 10 + 5 + 0 + 3 + 2)
})

test("deduplicate leaves unique tool calls alone", () => {
    const state = createSessionState()
    state.toolIdList = ["only"]
    state.toolParameters.set("only", entry("read", { path: "only.ts" }, 1, 4))

    deduplicate(state, logger, buildConfig(), [])

    assert.equal(state.prune.tools.size, 0)
    assert.equal(state.stats.totalPruneTokens, 0)
})

test("deduplicate returns early in manual mode without automatic strategies", () => {
    const state = createSessionState()
    state.manualMode = "active"
    state.toolIdList = ["a", "b"]
    state.toolParameters.set("a", entry("read", { path: "a.ts" }, 1, 5))
    state.toolParameters.set("b", entry("read", { path: "a.ts" }, 2, 5))

    deduplicate(state, logger, buildConfig({ manualMode: { automaticStrategies: false } }), [])

    assert.equal(state.prune.tools.size, 0)
})

test("deduplicate returns early when disabled", () => {
    const state = createSessionState()
    state.toolIdList = ["a", "b"]
    state.toolParameters.set("a", entry("read", { path: "a.ts" }, 1, 5))
    state.toolParameters.set("b", entry("read", { path: "a.ts" }, 2, 5))

    deduplicate(state, logger, buildConfig({ deduplication: { enabled: false } }), [])

    assert.equal(state.prune.tools.size, 0)
})

test("deduplicate returns early without tool ids or unpruned ids", () => {
    const empty = createSessionState()
    deduplicate(empty, logger, buildConfig(), [])
    assert.equal(empty.prune.tools.size, 0)

    const pruned = createSessionState()
    pruned.toolIdList = ["a", "b"]
    pruned.prune.tools.set("a", 1)
    pruned.prune.tools.set("b", 1)
    deduplicate(pruned, logger, buildConfig(), [])
    assert.deepEqual([...pruned.prune.tools.keys()].sort(), ["a", "b"])
})

test("deduplicate skips tools protected by file patterns", () => {
    const state = createSessionState()
    state.toolIdList = ["a", "b"]
    state.toolParameters.set("a", entry("read", { filePath: "src/a.ts" }, 1, 5))
    state.toolParameters.set("b", entry("read", { filePath: "src/a.ts" }, 2, 5))

    deduplicate(state, logger, buildConfig({ protectedFilePatterns: ["src/**"] }), [])

    assert.equal(state.prune.tools.size, 0)
})

test("purgeErrors prunes only old unprotected error tools", () => {
    const state = createSessionState()
    state.currentTurn = 10
    state.toolIdList = [
        "old-err",
        "old-err-nocount",
        "new-err",
        "ok",
        "protected-old",
        "missing",
        "pre",
    ]
    state.prune.tools.set("pre", 1)
    state.toolParameters.set("old-err", {
        tool: "bash",
        parameters: { command: "false" },
        status: "error",
        error: "failed",
        turn: 5,
        tokenCount: 11,
    })
    state.toolParameters.set("old-err-nocount", {
        tool: "bash",
        parameters: { command: "false" },
        status: "error",
        turn: 4,
    })
    state.toolParameters.set("new-err", {
        tool: "bash",
        parameters: { command: "false" },
        status: "error",
        turn: 9,
        tokenCount: 8,
    })
    state.toolParameters.set("ok", {
        tool: "bash",
        parameters: { command: "true" },
        status: "completed",
        turn: 1,
        tokenCount: 4,
    })
    state.toolParameters.set("protected-old", {
        tool: "task",
        parameters: {},
        status: "error",
        turn: 0,
        tokenCount: 9,
    })

    purgeErrors(
        state,
        logger,
        buildConfig({ purgeErrors: { turns: 3, protectedTools: ["task"] } }),
        [],
    )

    assert.deepEqual([...state.prune.tools.keys()].sort(), ["old-err", "old-err-nocount", "pre"])
    assert.equal(state.prune.tools.get("old-err-nocount"), 0)
    assert.equal(state.stats.totalPruneTokens, 11)
})

test("purgeErrors clamps the turn threshold to at least one", () => {
    const state = createSessionState()
    state.currentTurn = 10
    state.toolIdList = ["err"]
    state.toolParameters.set("err", {
        tool: "bash",
        parameters: {},
        status: "error",
        turn: 9,
        tokenCount: 2,
    })

    purgeErrors(state, logger, buildConfig({ purgeErrors: { turns: 0 } }), [])

    assert.equal(state.prune.tools.get("err"), 2)
})

test("purgeErrors returns early in manual mode without automatic strategies", () => {
    const state = createSessionState()
    state.manualMode = "active"
    state.currentTurn = 10
    state.toolIdList = ["err"]
    state.toolParameters.set("err", { tool: "bash", parameters: {}, status: "error", turn: 0 })

    purgeErrors(state, logger, buildConfig({ manualMode: { automaticStrategies: false } }), [])

    assert.equal(state.prune.tools.size, 0)
})

test("purgeErrors returns early when disabled", () => {
    const state = createSessionState()
    state.currentTurn = 10
    state.toolIdList = ["err"]
    state.toolParameters.set("err", { tool: "bash", parameters: {}, status: "error", turn: 0 })

    purgeErrors(state, logger, buildConfig({ purgeErrors: { enabled: false } }), [])

    assert.equal(state.prune.tools.size, 0)
})

test("purgeErrors returns early without tool ids or unpruned ids", () => {
    const empty = createSessionState()
    purgeErrors(empty, logger, buildConfig(), [])
    assert.equal(empty.prune.tools.size, 0)

    const pruned = createSessionState()
    pruned.toolIdList = ["err"]
    pruned.prune.tools.set("err", 1)
    purgeErrors(pruned, logger, buildConfig(), [])
    assert.equal(pruned.prune.tools.get("err"), 1)
})

test("purgeErrors leaves recent errors and non-error tools alone", () => {
    const state = createSessionState()
    state.currentTurn = 3
    state.toolIdList = ["err"]
    state.toolParameters.set("err", {
        tool: "bash",
        parameters: {},
        status: "error",
        turn: 2,
        tokenCount: 2,
    })

    purgeErrors(state, logger, buildConfig({ purgeErrors: { turns: 3 } }), [])

    assert.equal(state.prune.tools.size, 0)
    assert.equal(state.stats.totalPruneTokens, 0)
})
