import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { Logger } from "../lib/logger"
import { loadAllSessionStats, loadSessionState, saveSessionState } from "../lib/state/persistence"
import { createSessionState } from "../lib/state/state"

/**
 * Disk-backed smoke check for the real storage adapter and the production
 * storage-root resolution. Unit coverage for lib/state/persistence.ts comes
 * from the injected fakes; this file only proves the real filesystem wiring
 * end to end and is excluded from the unit-only coverage evidence.
 */

const logger = new Logger(false)

const FIXED_NOW = 1_700_000_000_000

test("smoke: compression state lands under the real XDG storage root", async () => {
    const xdgDataRoot = await mkdtemp(join(tmpdir(), "dcp-state-data-"))
    const xdgConfigRoot = await mkdtemp(join(tmpdir(), "dcp-state-config-"))
    const previousDataHome = process.env.XDG_DATA_HOME
    const previousConfigHome = process.env.XDG_CONFIG_HOME
    process.env.XDG_DATA_HOME = xdgDataRoot
    process.env.XDG_CONFIG_HOME = xdgConfigRoot

    const sessionFile = join(xdgDataRoot, "opencode", "storage", "plugin", "dcp", "ses_real.json")

    try {
        const state = createSessionState()
        state.sessionId = "ses_real"
        state.stats.totalPruneTokens = 9
        state.prune.messages.blocksById.set(1, {
            blockId: 1,
            runId: 1,
            active: true,
            deactivatedByUser: false,
            compressedTokens: 10,
            summaryTokens: 4,
            durationMs: 0,
            mode: "range",
            topic: "Smoke",
            batchTopic: "Smoke",
            startId: "m0001",
            endId: "m0001",
            anchorMessageId: "msg-smoke",
            compressMessageId: "msg-smoke",
            compressCallId: "call-smoke",
            includedBlockIds: [],
            consumedBlockIds: [],
            parentBlockIds: [],
            directMessageIds: ["msg-smoke"],
            directToolIds: [],
            effectiveMessageIds: ["msg-smoke"],
            effectiveToolIds: [],
            createdAt: FIXED_NOW,
            summary: "Smoke summary",
        })
        state.prune.messages.activeBlockIds.add(1)
        state.prune.messages.activeByAnchorMessageId.set("msg-smoke", 1)
        state.prune.messages.nextBlockId = 2

        // No baseDir, no env override: the production process.env argument and
        // the default filesystem adapter must resolve the isolated XDG root.
        await saveSessionState(state, logger, undefined, { now: () => FIXED_NOW })

        assert.equal(existsSync(sessionFile), true)

        const loaded = await loadSessionState("ses_real", logger, { now: () => FIXED_NOW })
        assert.equal(loaded?.stats.totalPruneTokens, 9)
        assert.equal(loaded?.prune.messages.blocksById["1"]?.compressCallId, "call-smoke")

        const stats = await loadAllSessionStats(logger, { now: () => FIXED_NOW })
        assert.equal(stats.sessionCount, 1)
        assert.equal(stats.totalTokens, 9)
        assert.equal(stats.totalMessages, 0)

        const raw = await readFile(sessionFile, "utf-8")
        assert.equal(JSON.parse(raw).stats.totalPruneTokens, 9)
        assert.equal(JSON.parse(raw).lastUpdated, new Date(FIXED_NOW).toISOString())
    } finally {
        if (previousDataHome === undefined) {
            delete process.env.XDG_DATA_HOME
        } else {
            process.env.XDG_DATA_HOME = previousDataHome
        }
        if (previousConfigHome === undefined) {
            delete process.env.XDG_CONFIG_HOME
        } else {
            process.env.XDG_CONFIG_HOME = previousConfigHome
        }
        await rm(xdgDataRoot, { recursive: true, force: true })
        await rm(xdgConfigRoot, { recursive: true, force: true })
    }
})
