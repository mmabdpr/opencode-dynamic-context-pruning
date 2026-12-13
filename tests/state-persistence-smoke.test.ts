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
 * Disk-backed smoke check for the real storage adapter. Unit coverage for
 * lib/state/persistence.ts comes from the injected fakes; this file only
 * proves the real filesystem wiring end to end and is excluded from the
 * unit-only coverage evidence.
 */

const logger = new Logger(false)

test("smoke: default storage io round-trips state through a real directory", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "dcp-state-io-"))
    try {
        const state = createSessionState()
        state.sessionId = "ses_real"
        state.stats.totalPruneTokens = 9

        await saveSessionState(state, logger, undefined, { baseDir })
        assert.equal(existsSync(join(baseDir, "ses_real.json")), true)
        assert.equal(existsSync(baseDir), true)

        const loaded = await loadSessionState("ses_real", logger, { baseDir })
        assert.equal(loaded?.stats.totalPruneTokens, 9)

        await saveSessionState(state, logger, undefined, { baseDir })
        const stats = await loadAllSessionStats(logger, { baseDir })
        assert.equal(stats.sessionCount, 1)
        assert.equal(stats.totalTokens, 9)

        const raw = await readFile(join(baseDir, "ses_real.json"), "utf-8")
        assert.equal(JSON.parse(raw).stats.totalPruneTokens, 9)
    } finally {
        await rm(baseDir, { recursive: true, force: true })
    }
})
