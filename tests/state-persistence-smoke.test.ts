import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import type { PluginConfig } from "../lib/config"
import { Logger } from "../lib/logger"
import { createSessionState, type WithParts } from "../lib/state"
import {
    loadAllSessionStats,
    loadSessionState,
    type PersistedSessionState,
} from "../lib/state/persistence"
import { createCompressRangeTool } from "./helpers/descriptor-tool"

/**
 * Disk-backed smoke check for the real storage adapter and the production
 * storage-root resolution. It executes a real compression descriptor with fake
 * host dependencies but the default filesystem adapter, so the exact file path
 * and the block written by that call are both proven. Unit coverage for
 * lib/state/persistence.ts comes from injected fakes; this file only proves the
 * real filesystem wiring end to end and is excluded from unit-only coverage
 * evidence.
 */

const FIXED_NOW = 1_700_000_000_000

function buildConfig(): PluginConfig {
    return {
        enabled: true,
        autoUpdate: false,
        debug: false,
        pruneNotification: "off",
        pruneNotificationType: "chat",
        commands: {
            enabled: true,
            protectedTools: [],
        },
        manualMode: {
            enabled: false,
            automaticStrategies: true,
        },
        turnProtection: {
            enabled: false,
            turns: 4,
        },
        experimental: {
            allowSubAgents: true,
            customPrompts: false,
        },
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
        },
        strategies: {
            deduplication: {
                enabled: true,
                protectedTools: [],
            },
            purgeErrors: {
                enabled: true,
                turns: 4,
                protectedTools: [],
            },
        },
    }
}

function buildMessages(sessionID: string): WithParts[] {
    return [
        {
            info: {
                id: "msg-smoke",
                role: "user",
                sessionID,
                time: { created: 1 },
            } as WithParts["info"],
            parts: [{ type: "text", text: "Investigate the persistence path" } as any],
        },
        {
            info: {
                id: "msg-smoke-assistant",
                role: "assistant",
                sessionID,
                time: { created: 2 },
            } as WithParts["info"],
            parts: [
                { type: "text", text: "The default adapter resolves the XDG data root" } as any,
            ],
        },
    ]
}

function fakePrompts() {
    return {
        reload() {},
        getRuntimePrompts() {
            return { compressRange: "", compressMessage: "" }
        },
    } as any
}

test("smoke: a compression write lands under the real XDG storage root", async () => {
    const xdgDataRoot = await mkdtemp(join(tmpdir(), "dcp-state-data-"))
    const xdgConfigRoot = await mkdtemp(join(tmpdir(), "dcp-state-config-"))
    const previousDataHome = process.env.XDG_DATA_HOME
    const previousConfigHome = process.env.XDG_CONFIG_HOME
    process.env.XDG_DATA_HOME = xdgDataRoot
    process.env.XDG_CONFIG_HOME = xdgConfigRoot

    const sessionID = "ses_real"
    const sessionFile = join(
        xdgDataRoot,
        "opencode",
        "storage",
        "plugin",
        "dcp",
        `${sessionID}.json`,
    )

    try {
        const logger = new Logger(false, {
            env: {},
            homedir: () => join(xdgConfigRoot, "home"),
            captureStack: () => [],
        })
        const rawMessages = buildMessages(sessionID)
        const state = createSessionState()
        const client: any = {
            session: {
                messages: async () => ({ data: rawMessages }),
                get: async () => ({ data: { parentID: null } }),
            },
        }
        const tool = createCompressRangeTool({
            client,
            state,
            logger,
            config: buildConfig(),
            prompts: fakePrompts(),
            now: () => FIXED_NOW,
            // Only the clock is injected; the default adapter and the
            // production XDG root resolution still resolve the real path.
            storage: { now: () => FIXED_NOW },
        })

        const result = await tool.execute(
            {
                topic: "Smoke",
                content: [
                    {
                        startId: "m0001",
                        endId: "m0001",
                        summary: "Captured the persistence investigation.",
                    },
                ],
            },
            {
                sessionID,
                messageID: "msg-smoke",
                callID: "call-smoke",
                agent: "build",
                metadata() {},
                ask: async () => {},
            },
        )

        assert.equal(result, "Compressed 1 messages into [Compressed conversation section].")
        assert.equal(existsSync(sessionFile), true)

        const raw = await readFile(sessionFile, "utf-8")
        const persisted = JSON.parse(raw) as PersistedSessionState
        assert.equal(persisted.lastUpdated, new Date(FIXED_NOW).toISOString())
        const block = persisted.prune.messages!.blocksById["1"]
        assert.ok(block)
        // The block that reached disk came from this executed call, not from a
        // hand-seeded state object.
        assert.equal(block.compressCallId, "call-smoke")
        assert.equal(block.compressMessageId, "msg-smoke")
        assert.equal(block.startId, "m0001")
        assert.equal(block.endId, "m0001")
        assert.equal(block.topic, "Smoke")
        assert.equal(block.active, true)
        assert.match(block.summary, /Captured the persistence investigation\./)
        assert.equal(persisted.prune.messages!.activeBlockIds.includes(1), true)
        assert.equal(persisted.stats.totalPruneTokens, block.compressedTokens)

        const loaded = await loadSessionState(sessionID, logger, { now: () => FIXED_NOW })
        assert.equal(loaded?.prune.messages!.blocksById["1"]?.compressCallId, "call-smoke")

        const stats = await loadAllSessionStats(logger, { now: () => FIXED_NOW })
        assert.equal(stats.sessionCount, 1)
        assert.equal(stats.totalTokens, block.compressedTokens)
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
