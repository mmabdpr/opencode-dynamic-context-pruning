// Must stay first: points persistence at a throwaway XDG data directory.
import "./helpers/isolate-data-home"
import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import type { PluginConfig } from "../lib/config"
import { createCommandExecuteHandler, createSystemPromptHandler } from "../lib/hooks"
import { Logger } from "../lib/logger"
import {
    createSessionState,
    ensureSessionInitialized,
    refreshManualMode,
    saveManualModeSetting,
    type StorageIo,
} from "../lib/state"

function buildConfig(permission: "allow" | "ask" | "deny" = "allow"): PluginConfig {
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
            allowSubAgents: false,
            customPrompts: false,
        },
        protectedFilePatterns: [],
        compress: {
            mode: "message",
            permission,
            showCompression: false,
            maxContextLimit: 150000,
            minContextLimit: 50000,
            nudgeFrequency: 5,
            iterationNudgeThreshold: 15,
            nudgeForce: "soft",
            protectedTools: ["task"],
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

test("system prompt handler caches full model context for percentage thresholds", async () => {
    const state = createSessionState()
    const handler = createSystemPromptHandler(state, new Logger(false), buildConfig("deny"), {
        reload() {},
        getRuntimePrompts() {
            return {} as any
        },
    } as any)

    await handler(
        {
            sessionID: "session-1",
            model: {
                limit: {
                    context: 200000,
                    output: 131072,
                },
            },
        } as any,
        { system: ["base system"] },
    )

    assert.equal(state.modelContextLimit, 200000)
})

function buildPromptStore() {
    return {
        reload() {},
        getRuntimePrompts() {
            return {
                system: "DCP-RUNTIME-PROMPT",
                manualExtension: "",
                subagentExtension: "",
            }
        },
    } as any
}

test("system prompt handler injects nudges for main session with bundled internal prompts", async () => {
    const state = createSessionState()
    const handler = createSystemPromptHandler(
        state,
        new Logger(false),
        buildConfig("allow"),
        buildPromptStore(),
    )
    const output = {
        system: [
            "You are the primary coding assistant for this repository.",
            "You are a title generator for short session names.",
        ],
    }

    await handler(
        {
            sessionID: "session-1",
            model: { limit: { context: 200000 } },
        } as any,
        output,
    )

    assert.match(output.system[output.system.length - 1], /DCP-RUNTIME-PROMPT/)
})

test("system prompt handler skips injection for internal agent calls", async () => {
    const state = createSessionState()
    const handler = createSystemPromptHandler(
        state,
        new Logger(false),
        buildConfig("allow"),
        buildPromptStore(),
    )
    const output = {
        system: ["You are a title generator. Return only a short title."],
    }

    await handler(
        {
            sessionID: "session-1",
            model: { limit: { context: 200000 } },
        } as any,
        output,
    )

    assert.equal(output.system.length, 1)
    assert.doesNotMatch(output.system[0], /DCP-RUNTIME-PROMPT/)
})

test("command execute exits after effective permission resolves to deny", async () => {
    let sessionMessagesCalls = 0
    const output = { parts: [] as any[] }
    const handler = createCommandExecuteHandler(
        {
            session: {
                messages: async () => {
                    sessionMessagesCalls += 1
                    return { data: [] }
                },
            },
        } as any,
        createSessionState(),
        new Logger(false),
        buildConfig("deny"),
        "/tmp",
        { global: undefined, agents: {} },
    )

    await handler({ command: "dcp", sessionID: "session-1", arguments: "context" }, output)

    assert.equal(sessionMessagesCalls, 1)
    assert.deepEqual(output.parts, [])
})

test("command execute initializes the session through an injected storage adapter", async () => {
    const checked: string[] = []
    const reads: string[] = []
    const files = new Map<string, string>()
    const io: StorageIo = {
        existsSync: (path) => {
            checked.push(path)
            return files.has(path)
        },
        mkdir: async () => {},
        readFile: async (path) => {
            reads.push(path)
            const content = files.get(path)
            if (content === undefined) {
                const error = new Error(`ENOENT: ${path}`) as NodeJS.ErrnoException
                error.code = "ENOENT"
                throw error
            }
            return content
        },
        writeFile: async (path, content) => {
            files.set(path, content)
        },
        readdir: async () => [...files.keys()],
    }
    const state = createSessionState()
    const handler = createCommandExecuteHandler(
        {
            session: {
                messages: async () => ({ data: [] }),
                get: async () => ({ data: { id: "session-storage" } }),
            },
        } as any,
        state,
        new Logger(false),
        buildConfig("deny"),
        "/mem/project",
        { global: undefined, agents: {} },
        undefined,
        { baseDir: "/mem/hooks", defaultIo: io, now: () => 1 },
    )

    await handler(
        { command: "dcp", sessionID: "session-storage", arguments: "context" },
        { parts: [] },
    )

    // Persistence reads the session file directly instead of probing existence
    // first, so the injected adapter must be the surface that receives the
    // session path. Nothing is written for a missing session.
    assert.deepEqual(reads, ["/mem/hooks/session-storage.json"])
    assert.deepEqual(checked, [])
    assert.equal(files.size, 0)
    assert.equal(state.sessionId, "session-storage")
})

test("manual mode persisted setting refreshes server session state", async () => {
    const logger = new Logger(false)
    const sessionId = `manual-mode-${Date.now()}-${Math.random().toString(16).slice(2)}`

    await saveManualModeSetting(sessionId, true, logger)

    const state = createSessionState()
    state.sessionId = sessionId
    state.manualMode = false

    await refreshManualMode(state, sessionId, logger, false)
    assert.equal(state.manualMode, "active")

    await saveManualModeSetting(sessionId, false, logger)
    await refreshManualMode(state, sessionId, logger, true)
    assert.equal(state.manualMode, false)
})

test("hooks permission persistence lands inside the isolated test data directory", async () => {
    const logger = new Logger(false)
    const sessionId = `hooks-permission-isolation-${Date.now()}`
    await saveManualModeSetting(sessionId, true, logger)

    const dataHome = process.env.XDG_DATA_HOME ?? ""
    assert.equal(dataHome.startsWith(tmpdir()), true)
    assert.equal(
        existsSync(join(dataHome, "opencode", "storage", "plugin", "dcp", `${sessionId}.json`)),
        true,
    )
})
