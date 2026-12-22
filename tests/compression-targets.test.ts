import assert from "node:assert/strict"
import test from "node:test"
import { getActiveCompressionTargets } from "../lib/commands/compression-targets"
import { buildStatsReport } from "../lib/commands/stats"
import { Logger } from "../lib/logger"
import { createSessionState, type CompressionBlock } from "../lib/state"
import type { StorageIo } from "../lib/state/persistence"

function buildBlock(
    blockId: number,
    runId: number,
    mode: "range" | "message",
    durationMs: number,
): CompressionBlock {
    return {
        blockId,
        runId,
        active: true,
        deactivatedByUser: false,
        compressedTokens: 10,
        summaryTokens: 5,
        durationMs,
        mode,
        topic: `topic-${blockId}`,
        batchTopic: mode === "message" ? `batch-${runId}` : `topic-${blockId}`,
        startId: `m${blockId}`,
        endId: `m${blockId}`,
        anchorMessageId: `msg-${blockId}`,
        compressMessageId: `origin-${runId}`,
        includedBlockIds: [],
        consumedBlockIds: [],
        parentBlockIds: [],
        directMessageIds: [`msg-${blockId}`],
        directToolIds: [],
        effectiveMessageIds: [`msg-${blockId}`],
        effectiveToolIds: [],
        createdAt: blockId,
        summary: `summary-${blockId}`,
    }
}

test("active compression targets count a grouped message run once", () => {
    const state = createSessionState()
    const first = buildBlock(1, 10, "message", 225)
    const second = buildBlock(2, 10, "message", 225)
    const third = buildBlock(3, 11, "range", 80)

    state.prune.messages.blocksById.set(1, first)
    state.prune.messages.blocksById.set(2, second)
    state.prune.messages.blocksById.set(3, third)
    state.prune.messages.activeBlockIds.add(1)
    state.prune.messages.activeBlockIds.add(2)
    state.prune.messages.activeBlockIds.add(3)

    const targets = getActiveCompressionTargets(state.prune.messages)
    const totalDurationMs = targets.reduce((total, target) => total + target.durationMs, 0)

    assert.equal(targets.length, 2)
    assert.equal(totalDurationMs, 305)
})

test("buildStatsReport duration matches active targets across mixed fixtures", async () => {
    const state = createSessionState()
    const messages = state.prune.messages
    const first = buildBlock(1, 10, "message", 225)
    const second = buildBlock(2, 10, "message", -40)
    const third = buildBlock(3, 11, "range", 80)
    const fourth = buildBlock(4, 12, "range", -15)
    const inactive = buildBlock(5, 13, "message", 999)
    inactive.active = false
    first.parentBlockIds = [5, 6]
    first.consumedBlockIds = [999]
    first.includedBlockIds = [4]

    for (const block of [first, second, third, fourth, inactive]) {
        messages.blocksById.set(block.blockId, block)
    }
    for (const id of [4, 5, 3, 2, 1, 999]) {
        messages.activeBlockIds.add(id)
    }

    const legacyDurationMs = getActiveCompressionTargets(messages).reduce(
        (total, target) => total + target.durationMs,
        0,
    )
    const io: StorageIo = {
        existsSync: () => false,
        mkdir: async () => {
            throw new Error("unexpected mkdir")
        },
        readFile: async () => {
            throw new Error("unexpected read")
        },
        writeFile: async () => {
            throw new Error("unexpected write")
        },
        readdir: async () => {
            throw new Error("unexpected readdir")
        },
    }
    const report = await buildStatsReport(state, new Logger(false), {
        baseDir: "/virtual/missing",
        io,
    })

    assert.equal(legacyDurationMs, 305)
    assert.equal(report.sessionDurationMs, legacyDurationMs)
})

test("inactive grouped message runs no longer contribute compression time", () => {
    const state = createSessionState()
    const first = buildBlock(1, 10, "message", 225)
    const second = buildBlock(2, 10, "message", 225)
    const third = buildBlock(3, 11, "range", 80)

    first.active = false
    second.active = false

    state.prune.messages.blocksById.set(1, first)
    state.prune.messages.blocksById.set(2, second)
    state.prune.messages.blocksById.set(3, third)
    state.prune.messages.activeBlockIds.add(3)

    const targets = getActiveCompressionTargets(state.prune.messages)
    const totalDurationMs = targets.reduce((total, target) => total + target.durationMs, 0)

    assert.equal(targets.length, 1)
    assert.equal(totalDurationMs, 80)
})
