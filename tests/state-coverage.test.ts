import assert from "node:assert/strict"
import { join } from "node:path"
import test from "node:test"
import { Logger } from "../lib/logger"
import {
    createNodeStorageIo,
    loadAllSessionStats,
    loadManualModeSetting,
    loadSessionState,
    resolveStorageDirectory,
    saveManualModeSetting,
    saveSessionState,
    selectStorageClock,
    type PersistedSessionState,
    type StorageIo,
    type StorageOptions,
} from "../lib/state/persistence"
import { applyPersistedState, createSessionState, isEmptyPersistedState } from "../lib/state/state"
import {
    checkSession,
    ensureSessionInitialized,
    refreshManualMode,
    resetSessionState,
} from "../lib/state/state"
import {
    collectTurnNudgeAnchors,
    countTurns,
    findLastCompactionTimestamp,
    getActiveSummaryTokenUsage,
    isMessageCompacted,
    isSubAgentSession,
    loadPruneMap,
    loadPruneMessagesState,
    resetOnCompaction,
    serializePruneMessagesState,
} from "../lib/state/utils"
import { syncToolCache, trimToolParametersCache } from "../lib/state/tool-cache"
import { migrateForkStateForSession, remapForkState } from "../lib/state/fork-migration"
import { createPruneMessagesState } from "../lib/state/utils"

const logger = new Logger(false, {
    env: { XDG_CONFIG_HOME: "/virtual/config" },
    homedir: () => {
        throw new Error("real home directory must not be read")
    },
    captureStack: () => [],
})
const FIXED_NOW = 1_700_000_000_000
const fixedNow = () => FIXED_NOW

interface MemoryIo {
    io: StorageIo
    files: Map<string, string>
    dirs: Set<string>
    failures: {
        mkdir?: Error
        readFile?: Error
        writeFile?: Error
        readdir?: Error
        rename?: Error
        unlink?: Error
    }
    unreadable: Set<string>
}

function memoryIo(): MemoryIo {
    const files = new Map<string, string>()
    const dirs = new Set<string>()
    const failures: MemoryIo["failures"] = {}
    const unreadable = new Set<string>()
    const io: StorageIo = {
        existsSync: (path) => files.has(path) || dirs.has(path),
        mkdir: async (path) => {
            if (failures.mkdir) {
                throw failures.mkdir
            }
            dirs.add(path)
        },
        readFile: async (path) => {
            if (failures.readFile) {
                throw failures.readFile
            }
            if (unreadable.has(path)) {
                throw new Error(`EACCES: ${path}`)
            }
            const content = files.get(path)
            if (content === undefined) {
                throw new Error(`ENOENT: ${path}`)
            }
            return content
        },
        writeFile: async (path, content) => {
            if (failures.writeFile) {
                throw failures.writeFile
            }
            files.set(path, content)
        },
        readdir: async (path) => {
            if (failures.readdir) {
                throw failures.readdir
            }
            const prefix = path.endsWith("/") ? path : `${path}/`
            return [...files.keys()]
                .filter((file) => file.startsWith(prefix))
                .map((file) => file.slice(prefix.length))
                .filter((file) => !file.includes("/"))
        },
        rename: async (oldPath, newPath) => {
            if (failures.rename) {
                throw failures.rename
            }
            const content = files.get(oldPath)
            if (content === undefined) {
                throw new Error(`ENOENT: ${oldPath}`)
            }
            files.set(newPath, content)
            files.delete(oldPath)
        },
        unlink: async (path) => {
            if (failures.unlink) {
                throw failures.unlink
            }
            files.delete(path)
        },
    }
    return { io, files, dirs, failures, unreadable }
}

function memOptions(memory: MemoryIo): StorageOptions {
    return { baseDir: "/mem/dcp", io: memory.io, now: () => FIXED_NOW }
}

function sessionFile(baseDir: string, sessionId: string): string {
    return join(baseDir, `${sessionId}.json`)
}

function validPersisted(overrides: Partial<PersistedSessionState> = {}): PersistedSessionState {
    return {
        manualMode: false,
        prune: {
            tools: {},
            messages: {
                byMessageId: {},
                blocksById: {},
                activeBlockIds: [],
                activeByAnchorMessageId: {},
                nextBlockId: 1,
                nextRunId: 1,
            },
        },
        nudges: {
            contextLimitAnchors: [],
            turnNudgeAnchors: [],
            iterationNudgeAnchors: [],
        },
        stats: { pruneTokenCounter: 0, totalPruneTokens: 0 },
        lastUpdated: "2026-01-01T00:00:00.000Z",
        ...overrides,
    }
}

test("saveSessionState skips sessions without an id and creates the storage directory", async () => {
    const memory = memoryIo()
    const options = memOptions(memory)

    const anonymous = createSessionState()
    await saveSessionState(anonymous, logger, undefined, options)
    assert.equal(memory.files.size, 0)
    assert.equal(memory.dirs.size, 0)

    const state = createSessionState()
    state.sessionId = "ses_save"
    state.manualMode = "active"
    state.prune.tools.set("tool-a", 5)
    state.prune.messages.byMessageId.set("msg-a", {
        tokenCount: 3,
        allBlockIds: [1],
        activeBlockIds: [1],
    })
    state.nudges.contextLimitAnchors.add("anchor-a")
    state.nudges.turnNudgeAnchors.add("anchor-b")
    state.nudges.iterationNudgeAnchors.add("anchor-c")
    state.stats = { pruneTokenCounter: 2, totalPruneTokens: 11 }

    await saveSessionState(state, logger, "Session Name", options)

    assert.equal(memory.dirs.has("/mem/dcp"), true)
    const raw = memory.files.get(sessionFile("/mem/dcp", "ses_save"))
    assert.ok(raw)
    const written = JSON.parse(raw) as PersistedSessionState
    assert.equal(written.sessionName, "Session Name")
    assert.equal(written.manualMode, true)
    assert.deepEqual(written.prune.tools, { "tool-a": 5 })
    assert.deepEqual(written.prune.messages.byMessageId["msg-a"].allBlockIds, [1])
    assert.deepEqual(written.nudges.contextLimitAnchors, ["anchor-a"])
    assert.deepEqual(written.nudges.turnNudgeAnchors, ["anchor-b"])
    assert.deepEqual(written.nudges.iterationNudgeAnchors, ["anchor-c"])
    assert.deepEqual(written.stats, { pruneTokenCounter: 2, totalPruneTokens: 11 })
})

test("saveSessionState keeps an existing directory and reports write failures", async () => {
    const memory = memoryIo()
    const options = memOptions(memory)
    memory.dirs.add("/mem/dcp")

    const state = createSessionState()
    state.sessionId = "ses_dir"
    await saveSessionState(state, logger, undefined, options)
    assert.equal(memory.dirs.size, 1)

    memory.failures.writeFile = new Error("disk full")
    await saveSessionState(state, logger, undefined, options)
})

test("loadSessionState returns null for missing, invalid and malformed files", async () => {
    const memory = memoryIo()
    const options = memOptions(memory)

    assert.equal(await loadSessionState("ses_missing", logger, options), null)

    memory.files.set(sessionFile("/mem/dcp", "ses_json"), "{")
    assert.equal(await loadSessionState("ses_json", logger, options), null)

    memory.files.set(sessionFile("/mem/dcp", "ses_shape"), JSON.stringify({}))
    assert.equal(await loadSessionState("ses_shape", logger, options), null)

    memory.files.set(
        sessionFile("/mem/dcp", "ses_noprune"),
        JSON.stringify(validPersisted({ prune: undefined as any })),
    )
    assert.equal(await loadSessionState("ses_noprune", logger, options), null)

    memory.files.set(
        sessionFile("/mem/dcp", "ses_nostats"),
        JSON.stringify(validPersisted({ stats: undefined as any })),
    )
    assert.equal(await loadSessionState("ses_nostats", logger, options), null)

    memory.unreadable.add(sessionFile("/mem/dcp", "ses_unreadable"))
    assert.equal(await loadSessionState("ses_unreadable", logger, options), null)
})

test("loadSessionState filters malformed nudge anchors and dedupes the rest", async () => {
    const memory = memoryIo()
    const options = memOptions(memory)

    memory.files.set(
        sessionFile("/mem/dcp", "ses_anchors"),
        JSON.stringify(
            validPersisted({
                nudges: {
                    contextLimitAnchors: ["a", 1, "a"] as any,
                    turnNudgeAnchors: ["b", null as any, "b"],
                    iterationNudgeAnchors: ["c", undefined as any, "c"],
                },
            }),
        ),
    )

    const loaded = await loadSessionState("ses_anchors", logger, options)
    assert.ok(loaded)
    assert.deepEqual(loaded.nudges.contextLimitAnchors, ["a"])
    assert.deepEqual(loaded.nudges.turnNudgeAnchors, ["b"])
    assert.deepEqual(loaded.nudges.iterationNudgeAnchors, ["c"])
})

test("loadSessionState accepts legacy nudge files without the newer anchor lists", async () => {
    const memory = memoryIo()
    const options = memOptions(memory)
    memory.files.set(
        sessionFile("/mem/dcp", "ses_legacy"),
        JSON.stringify(
            validPersisted({
                nudges: { contextLimitAnchors: [] } as any,
            }),
        ),
    )

    const loaded = await loadSessionState("ses_legacy", logger, options)
    assert.ok(loaded)
    assert.deepEqual(loaded.nudges.turnNudgeAnchors, [])
    assert.deepEqual(loaded.nudges.iterationNudgeAnchors, [])
})

test("manual mode helpers read defaults and preserve unrelated persisted data", async () => {
    const memory = memoryIo()
    const options = memOptions(memory)

    assert.equal(await loadManualModeSetting("ses_manual", logger, options), undefined)

    await saveManualModeSetting("ses_manual", true, logger, options)
    assert.equal(await loadManualModeSetting("ses_manual", logger, options), true)

    const raw = JSON.parse(memory.files.get(sessionFile("/mem/dcp", "ses_manual"))!)
    assert.equal(raw.manualMode, true)
    assert.deepEqual(raw.prune.tools, {})

    raw.manualMode = false
    raw.prune.tools = { keep: 4 }
    memory.files.set(sessionFile("/mem/dcp", "ses_manual"), JSON.stringify(raw))
    await saveManualModeSetting("ses_manual", true, logger, options)
    const updated = JSON.parse(memory.files.get(sessionFile("/mem/dcp", "ses_manual"))!)
    assert.equal(updated.manualMode, true)
    assert.deepEqual(updated.prune.tools, { keep: 4 })
})

test("loadAllSessionStats aggregates valid files and ignores everything else", async () => {
    const memory = memoryIo()
    const options = memOptions(memory)

    assert.deepEqual(await loadAllSessionStats(logger, options), {
        totalTokens: 0,
        totalTools: 0,
        totalMessages: 0,
        sessionCount: 0,
    })

    memory.dirs.add("/mem/dcp")
    memory.files.set(
        sessionFile("/mem/dcp", "ses_stats"),
        JSON.stringify(
            validPersisted({
                prune: {
                    tools: { t1: 1, t2: 2 },
                    messages: {
                        byMessageId: { m1: { tokenCount: 1, allBlockIds: [], activeBlockIds: [] } },
                        blocksById: {},
                        activeBlockIds: [],
                        activeByAnchorMessageId: {},
                        nextBlockId: 1,
                        nextRunId: 1,
                    },
                },
                stats: { pruneTokenCounter: 1, totalPruneTokens: 42 },
            }),
        ),
    )
    memory.files.set(sessionFile("/mem/dcp", "ses_broken"), "{not json")
    memory.files.set(
        sessionFile("/mem/dcp", "ses_zero"),
        JSON.stringify(validPersisted({ stats: { pruneTokenCounter: 0, totalPruneTokens: 0 } })),
    )
    memory.files.set("/mem/dcp/notes.txt", "ignored")
    memory.unreadable.add(sessionFile("/mem/dcp", "ses_unreadable"))

    assert.deepEqual(await loadAllSessionStats(logger, options), {
        totalTokens: 42,
        totalTools: 2,
        totalMessages: 1,
        sessionCount: 1,
    })

    memory.failures.readdir = new Error("denied")
    assert.deepEqual(await loadAllSessionStats(logger, options), {
        totalTokens: 0,
        totalTools: 0,
        totalMessages: 0,
        sessionCount: 0,
    })
})

test("storage directory resolves from injected XDG_DATA_HOME and home fallback", async () => {
    const memory = memoryIo()

    const envState = createSessionState()
    envState.sessionId = "ses_env"
    await saveSessionState(envState, logger, undefined, {
        io: memory.io,
        env: { XDG_DATA_HOME: "/virtual/data" },
        homedir: () => {
            throw new Error("home must not be read when XDG_DATA_HOME is set")
        },
        now: () => FIXED_NOW,
    })
    assert.equal(
        memory.files.has(join("/virtual/data", "opencode/storage/plugin/dcp/ses_env.json")),
        true,
    )

    const homeState = createSessionState()
    homeState.sessionId = "ses_home"
    await saveSessionState(homeState, logger, undefined, {
        io: memory.io,
        env: {},
        homedir: () => "/virtual/home",
        now: () => FIXED_NOW,
    })
    assert.equal(
        memory.files.has(
            join("/virtual/home", ".local/share/opencode/storage/plugin/dcp/ses_home.json"),
        ),
        true,
    )
})

test("storage directory composition uses explicit environment defaults", () => {
    assert.equal(
        resolveStorageDirectory(undefined, { XDG_DATA_HOME: "/virtual/default" }, () => {
            throw new Error("default home must not be read")
        }),
        "/virtual/default/opencode/storage/plugin/dcp",
    )
    assert.equal(
        resolveStorageDirectory(undefined, {}, () => "/virtual/default-home"),
        "/virtual/default-home/.local/share/opencode/storage/plugin/dcp",
    )
    assert.equal(
        resolveStorageDirectory(
            {
                env: { XDG_DATA_HOME: "/virtual/override" },
                homedir: () => "/virtual/override-home",
            },
            { XDG_DATA_HOME: "/virtual/ignored" },
            () => "/virtual/ignored-home",
        ),
        "/virtual/override/opencode/storage/plugin/dcp",
    )
    assert.equal(
        resolveStorageDirectory(
            { env: {}, homedir: () => "/virtual/override-home" },
            { XDG_DATA_HOME: "/virtual/ignored" },
            () => "/virtual/ignored-home",
        ),
        "/virtual/override-home/.local/share/opencode/storage/plugin/dcp",
    )
    assert.equal(
        resolveStorageDirectory({ baseDir: "/virtual/base" }, {}, () => "/virtual/ignored-home"),
        "/virtual/base",
    )
})

test("node storage adapter delegates every call to injected fs primitives", async () => {
    const calls: Array<{ name: string; args: unknown[] }> = []
    const signal = new AbortController().signal
    const io = createNodeStorageIo({
        existsSync: (path) => {
            calls.push({ name: "existsSync", args: [path] })
            return true
        },
        mkdir: async (path, options) => {
            calls.push({ name: "mkdir", args: [path, options] })
        },
        readFile: async (path, encoding) => {
            calls.push({ name: "readFile", args: [path, encoding] })
            return "content"
        },
        writeFile: async (path, content, options) => {
            calls.push({ name: "writeFile", args: [path, content, options] })
        },
        readdir: async (path) => {
            calls.push({ name: "readdir", args: [path] })
            return ["a.json"]
        },
        rename: async (oldPath, newPath) => {
            calls.push({ name: "rename", args: [oldPath, newPath] })
        },
        unlink: async (path) => {
            calls.push({ name: "unlink", args: [path] })
        },
    })

    assert.equal(io.existsSync("/mem/file"), true)
    await io.mkdir("/mem/dir", { recursive: true })
    assert.equal(await io.readFile("/mem/file", "utf-8"), "content")
    await io.writeFile("/mem/file", "body", "utf-8")
    await io.writeFile("/mem/file", "body", "utf-8", { signal })
    assert.deepEqual(await io.readdir("/mem/dir"), ["a.json"])
    await io.rename?.("/mem/old", "/mem/new")
    await io.unlink?.("/mem/old")

    assert.deepEqual(calls, [
        { name: "existsSync", args: ["/mem/file"] },
        { name: "mkdir", args: ["/mem/dir", { recursive: true }] },
        { name: "readFile", args: ["/mem/file", "utf-8"] },
        {
            name: "writeFile",
            args: ["/mem/file", "body", { encoding: "utf-8", signal: undefined }],
        },
        { name: "writeFile", args: ["/mem/file", "body", { encoding: "utf-8", signal }] },
        { name: "readdir", args: ["/mem/dir"] },
        { name: "rename", args: ["/mem/old", "/mem/new"] },
        { name: "unlink", args: ["/mem/old"] },
    ])
})

test("storage clock selection uses the injected clock or a deterministic fallback", () => {
    assert.equal(selectStorageClock(undefined, () => FIXED_NOW)(), FIXED_NOW)
    assert.equal(
        selectStorageClock(
            () => 42,
            () => FIXED_NOW,
        )(),
        42,
    )
})

test("saveSessionState rethrows write failures only when asked", async () => {
    const memory = memoryIo()
    const options = memOptions(memory)
    const state = createSessionState()
    state.sessionId = "ses_throwing_save"
    memory.failures.writeFile = new Error("disk full")

    await saveSessionState(state, logger, undefined, options)
    await assert.rejects(
        saveSessionState(state, logger, undefined, { ...options, throwOnError: true }),
        /disk full/,
    )
})

test("saveSessionState checks ownership before creating and before writing state", async () => {
    const memory = memoryIo()
    const state = createSessionState()
    state.sessionId = "ses_ownership"
    let checks = 0

    await saveSessionState(state, logger, undefined, {
        ...memOptions(memory),
        assertOwnership: () => {
            checks += 1
        },
    })
    assert.equal(checks, 2)

    memory.dirs.clear()
    memory.files.clear()
    let attempted = 0
    await assert.rejects(
        saveSessionState(state, logger, undefined, {
            ...memOptions(memory),
            throwOnError: true,
            assertOwnership: () => {
                attempted += 1
                throw new Error("lost ownership")
            },
        }),
        /lost ownership/,
    )
    assert.equal(attempted, 1)
})

test("saveSessionState keeps or omits the transient compress-pending manual mode", async () => {
    const memory = memoryIo()
    const options = memOptions(memory)

    const omitted = createSessionState()
    omitted.sessionId = "ses_pending_omit"
    omitted.manualMode = "compress-pending"
    await saveSessionState(omitted, logger, undefined, options)
    const withoutManualMode = JSON.parse(
        memory.files.get(sessionFile("/mem/dcp", "ses_pending_omit"))!,
    )
    assert.equal("manualMode" in withoutManualMode, false)

    await saveManualModeSetting("ses_pending_omit", true, logger, options)
    const kept = createSessionState()
    kept.sessionId = "ses_pending_omit"
    kept.manualMode = "compress-pending"
    await saveSessionState(kept, logger, undefined, options)
    const preserved = JSON.parse(memory.files.get(sessionFile("/mem/dcp", "ses_pending_omit"))!)
    assert.equal(preserved.manualMode, true)
})

function message(
    id: string,
    role: "user" | "assistant",
    created: number,
    parts: any[] = [],
    extra: Record<string, unknown> = {},
): any {
    return {
        info: { id, role, sessionID: "ses_messages", time: { created }, ...extra },
        parts,
    }
}

test("isMessageCompacted covers malformed, old and actively pruned messages", () => {
    const state = createSessionState()
    state.lastCompaction = 100

    assert.equal(isMessageCompacted(state, {} as any), false)
    assert.equal(isMessageCompacted(state, message("m1", "user", 50, [])), true)
    assert.equal(isMessageCompacted(state, message("m2", "user", 150, [])), false)

    state.prune.messages.byMessageId.set("m3", {
        tokenCount: 1,
        allBlockIds: [1],
        activeBlockIds: [1],
    })
    assert.equal(isMessageCompacted(state, message("m3", "user", 150, [])), true)

    state.prune.messages.byMessageId.set("m4", {
        tokenCount: 1,
        allBlockIds: [1],
        activeBlockIds: [],
    })
    assert.equal(isMessageCompacted(state, message("m4", "user", 150, [])), false)
})

test("prune messages state round-trips through the persisted shape", () => {
    const state = createPruneMessagesState()
    const block = blockFixture(1, "m1", "m1", {
        active: true,
        includedBlockIds: [1, 2],
        directMessageIds: ["m1"],
    })
    state.blocksById.set(1, block)
    state.byMessageId.set("m1", { tokenCount: 4, allBlockIds: [1], activeBlockIds: [1] })
    state.activeBlockIds.add(1)
    state.activeByAnchorMessageId.set("m1", 1)
    state.nextBlockId = 2
    state.nextRunId = 3

    const persisted = serializePruneMessagesState(state)
    assert.deepEqual(persisted.blocksById["1"].blockId, 1)
    assert.deepEqual(persisted.activeBlockIds, [1])
    assert.deepEqual(persisted.activeByAnchorMessageId, { m1: 1 })

    const restored = loadPruneMessagesState(persisted)
    assert.equal(restored.blocksById.get(1)?.anchorMessageId, "m1")
    assert.equal(restored.activeBlockIds.has(1), true)
    assert.equal(restored.nextBlockId, 2)
    assert.equal(restored.nextRunId, 3)
})

test("loadPruneMessagesState defaults missing or malformed data", () => {
    assert.equal(loadPruneMessagesState(undefined).nextBlockId, 1)
    assert.equal(loadPruneMessagesState(null as any).nextRunId, 1)

    const restored = loadPruneMessagesState({
        nextBlockId: 3.5,
        nextRunId: -4,
        byMessageId: {
            broken: null as any,
            partial: { tokenCount: "many" } as any,
            complete: {
                tokenCount: 2,
                allBlockIds: [1, 1, -1, 2.5, 2],
                activeBlockIds: [2, 2, 0, 3.5],
            },
        },
        blocksById: {
            nope: {} as any,
            "0": blockFixture(0, "m1", "m1"),
            "7": {
                blockId: 7,
                runId: 0,
                active: "yes",
                deactivatedByUser: false,
                compressedTokens: -5,
                summaryTokens: Number.POSITIVE_INFINITY,
                summary: "abc",
                durationMs: Number.NaN,
                mode: "weird" as any,
                includedBlockIds: "no" as any,
                consumedBlockIds: [7, 7, -1],
                parentBlockIds: [7],
                directMessageIds: ["a", "a", 1 as any],
                directToolIds: "no" as any,
                effectiveMessageIds: ["b", null as any],
                effectiveToolIds: [],
                createdAt: 12,
                deactivatedAt: 5,
                deactivatedByBlockId: "9" as any,
            } as any,
            "8": {
                blockId: 8,
                runId: 3,
                active: true,
                deactivatedByUser: false,
                compressedTokens: 10,
                summaryTokens: 1,
                durationMs: 2,
                mode: "message",
                topic: "topic",
                batchTopic: "batch",
                startId: "s",
                endId: "e",
                anchorMessageId: "m2",
                compressMessageId: "m2",
                compressCallId: "call",
                includedBlockIds: [8],
                consumedBlockIds: [],
                parentBlockIds: [],
                directMessageIds: [],
                directToolIds: [],
                effectiveMessageIds: [],
                effectiveToolIds: [],
                createdAt: 1,
                summary: "summary",
            } as any,
        },
        activeBlockIds: [1, 1, -1, 2.5, 8],
        activeByAnchorMessageId: { m1: 1, m2: 0, m3: 8 },
    })

    assert.equal(restored.nextBlockId, 9)
    assert.equal(restored.nextRunId, 8)
    assert.equal(restored.byMessageId.has("broken"), false)
    assert.deepEqual(restored.byMessageId.get("partial")?.allBlockIds, [])
    assert.deepEqual(restored.byMessageId.get("complete")?.allBlockIds, [1, 2])
    assert.deepEqual(restored.byMessageId.get("complete")?.activeBlockIds, [2])

    const seven = restored.blocksById.get(7)
    assert.ok(seven)
    assert.equal(seven.runId, 7)
    assert.equal(seven.active, false)
    assert.equal(seven.compressedTokens, 0)
    assert.equal(seven.summaryTokens > 0, true)
    assert.equal(seven.durationMs, 0)
    assert.equal(seven.mode, undefined)
    assert.equal(seven.batchTopic, "")
    assert.deepEqual(seven.directMessageIds, ["a"])
    assert.deepEqual(seven.consumedBlockIds, [7])
    assert.equal(seven.deactivatedByBlockId, undefined)

    const eight = restored.blocksById.get(8)
    assert.ok(eight)
    assert.equal(eight.mode, "message")
    assert.equal(eight.compressCallId, "call")
    assert.equal(restored.activeBlockIds.has(8), true)
    assert.equal(restored.activeBlockIds.has(1), true)
    assert.equal(restored.activeByAnchorMessageId.get("m3"), 8)
    assert.equal(restored.nextBlockId, 9)
    assert.equal(restored.nextRunId, 8)
})

test("countTurns skips malformed and compacted messages", () => {
    const state = createSessionState()
    state.lastCompaction = 100

    assert.equal(countTurns(state, []), 0)
    assert.equal(countTurns(state, [{} as any]), 0)
    assert.equal(
        countTurns(state, [
            message("old", "user", 10, [{ type: "step-start" }]),
            message("new", "assistant", 200, [
                { type: "step-start" },
                { type: "step-start" },
                { type: "text", text: "ignored" },
            ]),
            {
                info: { id: "noparts", role: "user", sessionID: "s", time: { created: 300 } },
            } as any,
        ]),
        2,
    )
})

test("findLastCompactionTimestamp only accepts successful summaries", () => {
    assert.equal(findLastCompactionTimestamp([]), 0)
    assert.equal(findLastCompactionTimestamp([{} as any]), 0)
    assert.equal(
        findLastCompactionTimestamp([
            message("summary-error", "assistant", 300, [], {
                summary: true,
                finish: "stop",
                error: { message: "boom" },
            }),
            message("user", "user", 200, []),
            message("summary", "assistant", 100, [], { summary: true, finish: "stop" }),
        ]),
        100,
    )
})

test("loadPruneMap rejects non-objects and non-number values", () => {
    assert.equal(loadPruneMap(undefined).size, 0)
    assert.equal(loadPruneMap(null as any).size, 0)
    assert.deepEqual([...loadPruneMap({ a: 1, b: "x" as any }).entries()], [["a", 1]])
})

test("collectTurnNudgeAnchors stops at the last compression and skips ignored users", () => {
    const messages = [
        message("user-1", "user", 1, [{ type: "text", text: "hi" }]),
        message("assistant-1", "assistant", 2, [{ type: "text", text: "hello" }]),
        message("ignored-user", "user", 3, []),
        message("assistant-2", "assistant", 4, [
            { type: "tool", tool: "compress", state: { status: "completed" } },
        ]),
    ]
    assert.deepEqual([...collectTurnNudgeAnchors(messages)], [])
    assert.deepEqual(
        [
            ...collectTurnNudgeAnchors([
                message("assistant-1", "assistant", 2, [{ type: "text", text: "hello" }]),
                message("user-1", "user", 1, [{ type: "text", text: "hi" }]),
            ]),
        ],
        ["assistant-1", "user-1"],
    )
})

test("getActiveSummaryTokenUsage sums only active, resolvable blocks", () => {
    const state = createSessionState()
    state.prune.messages.activeBlockIds.add(1)
    state.prune.messages.activeBlockIds.add(2)
    assert.equal(getActiveSummaryTokenUsage(state), 0)

    state.prune.messages.blocksById.set(1, blockFixture(1, "m1", "m1", { summaryTokens: 5 }))
    state.prune.messages.blocksById.set(2, blockFixture(2, "m2", "m2", { active: false }))
    assert.equal(getActiveSummaryTokenUsage(state), 5)
})

test("resetOnCompaction clears transient state", () => {
    const state = createSessionState()
    state.toolParameters.set("t", {} as any)
    state.prune.tools.set("t", 1)
    state.prune.messages.byMessageId.set("m", {} as any)
    state.nudges.contextLimitAnchors.add("a")
    resetOnCompaction(state)
    assert.equal(state.toolParameters.size, 0)
    assert.equal(state.prune.tools.size, 0)
    assert.equal(state.prune.messages.byMessageId.size, 0)
    assert.equal(state.nudges.contextLimitAnchors.size, 0)
})

test("isSubAgentSession reports parents and swallows lookup failures", async () => {
    assert.equal(
        await isSubAgentSession(
            { session: { get: async () => ({ data: { parentID: "p" } }) } },
            "s",
        ),
        true,
    )
    assert.equal(
        await isSubAgentSession({ session: { get: async () => ({ data: {} }) } }, "s"),
        false,
    )
    assert.equal(
        await isSubAgentSession(
            {
                session: {
                    get: async () => {
                        throw new Error("offline")
                    },
                },
            },
            "s",
        ),
        false,
    )
})

function blockFixture(
    id: number,
    anchor: string,
    compress: string,
    extra: Record<string, any> = {},
): any {
    return {
        blockId: id,
        runId: id,
        active: true,
        deactivatedByUser: false,
        compressedTokens: 100,
        summaryTokens: 10,
        durationMs: 1,
        topic: "topic",
        startId: "@1@",
        endId: "@2@",
        anchorMessageId: anchor,
        compressMessageId: compress,
        includedBlockIds: [],
        consumedBlockIds: [],
        parentBlockIds: [],
        directMessageIds: [],
        directToolIds: [],
        effectiveMessageIds: [],
        effectiveToolIds: [],
        createdAt: 1,
        summary: "summary",
        ...extra,
    }
}

function toolPart(callID: string, extra: Record<string, any> = {}): any {
    return {
        id: `part-${callID}`,
        sessionID: "ses_messages",
        messageID: "m",
        type: "tool",
        callID,
        tool: "read",
        state: {
            status: "completed",
            input: { filePath: "/tmp/a" },
            output: "x",
            title: "read",
            metadata: { m: 1 },
        },
        ...extra,
    }
}

test("syncToolCache walks turns, honors protection and skips known or partial parts", () => {
    const state = createSessionState()
    state.currentTurn = 2
    state.lastCompaction = 100

    syncToolCache(state, { turnProtection: { enabled: true, turns: 3 } } as any, logger, [
        message("old", "assistant", 10, [toolPart("old-call")]),
        {
            info: { id: "noparts", role: "assistant", sessionID: "s", time: { created: 200 } },
            parts: "nope",
        } as any,
        message("new", "assistant", 200, [
            { type: "step-start" },
            { type: "text", text: "hello" },
            { type: "tool", tool: "read" },
            toolPart("protected"),
        ]),
    ])
    assert.equal(state.toolParameters.has("old-call"), false)
    assert.equal(state.toolParameters.has("protected"), false)

    syncToolCache(state, { turnProtection: { enabled: true, turns: 1 } } as any, logger, [
        message("new", "assistant", 200, [{ type: "step-start" }, toolPart("kept")]),
    ])
    const kept = state.toolParameters.get("kept")
    assert.ok(kept)
    assert.equal(kept.tool, "read")
    assert.deepEqual(kept.parameters, { filePath: "/tmp/a" })
    assert.deepEqual(kept.metadata, { m: 1 })
    assert.equal(kept.status, "completed")
    assert.equal(kept.error, undefined)
    assert.equal(kept.turn, 1)
    assert.equal(typeof kept.tokenCount, "number")

    syncToolCache(state, { turnProtection: { enabled: false, turns: 9 } } as any, logger, [
        message("new", "assistant", 200, [toolPart("kept"), toolPart("fresh")]),
    ])
    assert.equal(state.toolParameters.has("fresh"), true)

    syncToolCache(state, { turnProtection: { enabled: true, turns: 0 } } as any, logger, [
        message("new", "assistant", 200, [toolPart("zero-turns")]),
    ])
    assert.equal(state.toolParameters.has("zero-turns"), true)

    state.currentTurn = 10
    syncToolCache(state, { turnProtection: { enabled: true, turns: 5 } } as any, logger, [
        message("new", "assistant", 200, [
            { type: "step-start" },
            {
                ...toolPart("errored"),
                state: {
                    status: "error",
                    input: { x: 1 },
                    error: "boom",
                    time: { start: 1, end: 2 },
                },
            },
        ]),
    ])
    const errored = state.toolParameters.get("errored")
    assert.equal(errored?.status, "error")
    assert.equal(errored?.error, "boom")
    assert.equal(errored?.metadata, undefined)
})

test("syncToolCache reports failures instead of throwing", () => {
    const state = createSessionState()
    syncToolCache(state, {} as any, logger, [message("m", "assistant", 1, [toolPart("x")])])
    assert.equal(state.toolParameters.size, 0)
})

test("trimToolParametersCache evicts the oldest entries only above the cap", () => {
    const state = createSessionState()
    for (let index = 0; index < 1000; index++) {
        state.toolParameters.set(`t${index}`, {} as any)
    }
    trimToolParametersCache(state)
    assert.equal(state.toolParameters.size, 1000)

    state.toolParameters.set("t1000", {} as any)
    trimToolParametersCache(state)
    assert.equal(state.toolParameters.size, 1000)
    assert.equal(state.toolParameters.has("t0"), false)
    assert.equal(state.toolParameters.has("t1000"), true)
})

test("checkSession ignores histories without a user message", async () => {
    const state = createSessionState()
    const client = { session: { get: async () => ({ data: {} }) } }
    await checkSession(client, state, logger, [], false)
    assert.equal(state.sessionId, null)
})

test("checkSession initializes a new session from persisted state and tracks turns", async () => {
    const memory = memoryIo()
    const options = memOptions(memory)
    await saveManualModeSetting("ses_check", true, logger, options)

    const state = createSessionState()
    const client = { session: { get: async () => ({ data: {} }) } }
    const messages = [
        message("u1", "user", 10, [{ type: "text", text: "hi" }], { sessionID: "ses_check" }),
        message("a1", "assistant", 20, [{ type: "step-start" }], { sessionID: "ses_check" }),
    ]
    await checkSession(client, state, logger, messages, false, options)

    assert.equal(state.sessionId, "ses_check")
    assert.equal(state.manualMode, "active")
    assert.equal(state.currentTurn, 1)
})

test("checkSession resets stale state after a compaction", async () => {
    const memory = memoryIo()
    const options = memOptions(memory)
    const state = createSessionState()
    state.sessionId = "ses_compact"
    state.toolParameters.set("stale", {} as any)

    const client = { session: { get: async () => ({ data: {} }) } }
    const messages = [
        message("u1", "user", 10, [{ type: "text", text: "hi" }], { sessionID: "ses_compact" }),
        message("a1", "assistant", 20, [{ type: "step-start" }], {
            sessionID: "ses_compact",
            summary: true,
            finish: "stop",
        }),
    ]
    await checkSession(client, state, logger, messages, false, options)

    assert.equal(state.lastCompaction, 20)
    assert.equal(state.toolParameters.size, 0)
    assert.equal(memory.files.has(sessionFile("/mem/dcp", "ses_compact")), true)
})

test("ensureSessionInitialized returns early for the same session", async () => {
    const state = createSessionState()
    state.sessionId = "ses_same"
    let calls = 0
    await ensureSessionInitialized(
        {
            session: {
                get: async () => {
                    calls++
                    return { data: {} }
                },
            },
        },
        state,
        "ses_same",
        logger,
        [],
        false,
    )
    assert.equal(calls, 0)
    assert.equal(state.sessionId, "ses_same")
})

test("ensureSessionInitialized marks sub-agent sessions without fork migration", async () => {
    const memory = memoryIo()
    const options = memOptions(memory)
    const state = createSessionState()
    await ensureSessionInitialized(
        { session: { get: async () => ({ data: { parentID: "parent" } }) } },
        state,
        "ses_sub",
        logger,
        [],
        true,
        options,
    )
    assert.equal(state.isSubAgent, true)
    assert.equal(state.sessionId, "ses_sub")
    assert.equal(state.manualMode, "active")
})

test("ensureSessionInitialized tolerates absent and invalid persisted state", async () => {
    const memory = memoryIo()
    const options = memOptions(memory)
    memory.files.set(sessionFile("/mem/dcp", "ses_bad"), JSON.stringify({}))
    const state = createSessionState()
    await ensureSessionInitialized(
        { session: { get: async () => ({ data: {} }) } },
        state,
        "ses_bad",
        logger,
        [],
        false,
        options,
    )
    assert.equal(state.sessionId, "ses_bad")
    assert.equal(state.manualMode, false)
})

test("ensureSessionInitialized applies fork-migrated state and persists it", async () => {
    const memory = memoryIo()
    const options = memOptions(memory)

    const parentMessages = [
        message("p1", "user", 10, [{ type: "text", text: "hi" }]),
        message("p2", "assistant", 20, [{ type: "step-start" }]),
    ]
    const forkMessages = [
        message("f1", "user", 10, [{ type: "text", text: "hi" }], { sessionID: "ses_fork" }),
        message("f2", "assistant", 20, [{ type: "step-start" }], { sessionID: "ses_fork" }),
    ]

    memory.files.set(
        sessionFile("/mem/dcp", "ses_parent"),
        JSON.stringify(
            validPersisted({
                manualMode: true,
                prune: {
                    tools: {},
                    messages: {
                        byMessageId: {
                            p1: { tokenCount: 1, allBlockIds: [], activeBlockIds: [] },
                            p2: { tokenCount: 1, allBlockIds: [], activeBlockIds: [] },
                        },
                        blocksById: {},
                        activeBlockIds: [],
                        activeByAnchorMessageId: {},
                        nextBlockId: 1,
                        nextRunId: 1,
                    },
                },
            }),
        ),
    )

    const client = {
        session: {
            get: async () => ({ data: { fork: { sessionID: "ses_parent" } } }),
            messages: async () => ({ data: parentMessages }),
        },
    }
    const state = createSessionState()
    await ensureSessionInitialized(client, state, "ses_fork", logger, forkMessages, false, options)

    assert.equal(state.sessionId, "ses_fork")
    assert.equal(state.isSubAgent, false)
    assert.equal(state.manualMode, "active")
    assert.equal(memory.files.has(sessionFile("/mem/dcp", "ses_fork")), true)
})

test("ensureSessionInitialized skips fork migration without usable parent messages", async () => {
    const memory = memoryIo()
    const options = memOptions(memory)
    const client = {
        session: {
            get: async () => ({ data: { fork: { sessionID: "ses_parent_empty" } } }),
            messages: async () => ({ data: [] }),
        },
    }
    const state = createSessionState()
    await ensureSessionInitialized(
        client,
        state,
        "ses_fork_empty",
        logger,
        [message("f1", "user", 10, [{ type: "text", text: "hi" }])],
        false,
        options,
    )
    assert.equal(state.sessionId, "ses_fork_empty")
    assert.equal(memory.files.has(sessionFile("/mem/dcp", "ses_fork_empty")), false)
})

test("applyPersistedState keeps defaults when optional fields are absent", async () => {
    const memory = memoryIo()
    const options = memOptions(memory)
    memory.files.set(
        sessionFile("/mem/dcp", "ses_defaults"),
        JSON.stringify({
            prune: { tools: {}, messages: {} },
            nudges: { contextLimitAnchors: [] },
            stats: {},
            lastUpdated: "now",
        }),
    )
    const state = createSessionState()
    state.manualMode = "compress-pending"
    await ensureSessionInitialized(
        { session: { get: async () => ({ data: {} }) } },
        state,
        "ses_defaults",
        logger,
        [],
        false,
        options,
    )
    assert.equal(state.manualMode, false)
    assert.deepEqual(state.stats, { pruneTokenCounter: 0, totalPruneTokens: 0 })
    assert.equal(state.nudges.turnNudgeAnchors.size, 0)
    assert.equal(state.nudges.iterationNudgeAnchors.size, 0)
})

test("refreshManualMode respects pending manual compression and persisted settings", async () => {
    const memory = memoryIo()
    const options = memOptions(memory)

    const pending = createSessionState()
    pending.manualMode = "compress-pending"
    await refreshManualMode(pending, "ses_manual_pending", logger, true, options)
    assert.equal(pending.manualMode, "compress-pending")

    const defaulted = createSessionState()
    await refreshManualMode(defaulted, "ses_manual_default", logger, true, options)
    assert.equal(defaulted.manualMode, "active")

    const disabled = createSessionState()
    await saveManualModeSetting("ses_manual_disabled", false, logger, options)
    await refreshManualMode(disabled, "ses_manual_disabled", logger, true, options)
    assert.equal(disabled.manualMode, false)
})

test("remapForkState rejects unusable prefixes and missing parent state", () => {
    const persisted = validPersisted()

    assert.equal(remapForkState(persisted, [], [], undefined), null)
    assert.equal(
        remapForkState(
            persisted,
            [{ info: null, parts: [] } as any],
            [message("f", "user", 1)],
            undefined,
        ),
        null,
    )
    assert.equal(
        remapForkState(
            persisted,
            [message("p1", "user", 1)],
            [message("f1", "assistant", 1)],
            undefined,
        ),
        null,
    )
    assert.equal(
        remapForkState(
            persisted,
            [message("p1", "user", 1)],
            [message("f1", "user", 2)],
            undefined,
        ),
        null,
    )
    assert.equal(
        remapForkState(
            persisted,
            [
                {
                    info: { id: 1, role: "user", time: { created: 1 }, sessionID: "s" },
                    parts: [],
                } as any,
            ],
            [
                {
                    info: { id: 2, role: "user", time: { created: 1 }, sessionID: "s" },
                    parts: [],
                } as any,
            ],
            undefined,
        ),
        null,
    )
    assert.equal(
        remapForkState(
            { prune: {} } as any,
            [message("p1", "user", 1)],
            [message("f1", "user", 1)],
        ),
        null,
    )
})

test("remapForkState honors the fork boundary", () => {
    const parent = [
        message("m1", "user", 1),
        message("m2", "assistant", 2),
        message("m3", "user", 3),
    ]
    const fork = [message("f1", "user", 1), message("f2", "assistant", 2), message("f3", "user", 3)]

    for (const [boundary, expected] of [
        [undefined, 3],
        [{ type: "before", messageID: "m2" } as const, 1],
        [{ type: "after", messageID: "m2" } as const, 2],
        [{ type: "before", messageID: "unknown" } as const, 3],
    ] as const) {
        const result = remapForkState(
            validPersisted({
                prune: {
                    tools: {},
                    messages: {
                        byMessageId: {
                            m1: { tokenCount: 1, allBlockIds: [], activeBlockIds: [] },
                            m2: { tokenCount: 1, allBlockIds: [], activeBlockIds: [] },
                            m3: { tokenCount: 1, allBlockIds: [], activeBlockIds: [] },
                        },
                        blocksById: {},
                        activeBlockIds: [],
                        activeByAnchorMessageId: {},
                        nextBlockId: 1,
                        nextRunId: 1,
                    },
                },
            }),
            parent,
            fork,
            boundary as any,
            fixedNow,
        )
        assert.ok(result)
        assert.equal(result.prefixLength, expected)
        assert.equal(result.state.lastUpdated, new Date(FIXED_NOW).toISOString())
    }
})

test("remapForkState drops message keys that do not map to the fork", () => {
    const parent = [message("m1", "user", 1), message("m2", "assistant", 2)]
    const forked = [
        { info: { id: "", role: "user", sessionID: "s", time: { created: 1 } }, parts: [] },
        { info: { id: "", role: "assistant", sessionID: "s", time: { created: 2 } }, parts: [] },
    ] as any[]

    assert.equal(
        remapForkState(
            validPersisted({
                prune: {
                    tools: {},
                    messages: {
                        byMessageId: {
                            m1: { tokenCount: 1, allBlockIds: [], activeBlockIds: [] },
                            m2: { tokenCount: 1, allBlockIds: [], activeBlockIds: [] },
                        },
                        blocksById: {},
                        activeBlockIds: [],
                        activeByAnchorMessageId: {},
                        nextBlockId: 1,
                        nextRunId: 1,
                    },
                },
            }),
            parent,
            forked,
            undefined,
        ),
        null,
    )
})

test("remapForkState remaps blocks, tools and anchors onto the fork", () => {
    const parent = [
        message("m1", "user", 1, [{ type: "tool", tool: "read", callID: "tool1" }]),
        message("m2", "assistant", 2, [{ type: "tool", tool: "read", callID: "tool2" }]),
        message("m3", "user", 3),
    ]
    const fork = [
        message("f1", "user", 1, [{ type: "tool", tool: "read", callID: "tool1" }]),
        message("f2", "assistant", 2),
        message("f3", "user", 3),
    ]

    const parentState = validPersisted({
        sessionName: "parent",
        manualMode: true,
        prune: {
            tools: { tool1: 5, tool2: 6 },
            messages: {
                byMessageId: {
                    m1: { tokenCount: 5, allBlockIds: [1, 2], activeBlockIds: [1] },
                    m2: { tokenCount: 6, allBlockIds: [2], activeBlockIds: [2] },
                    m3: { tokenCount: 7, allBlockIds: [3], activeBlockIds: [] },
                    outside: { tokenCount: 8, allBlockIds: [1], activeBlockIds: [1] },
                },
                blocksById: {
                    "1": blockFixture(1, "m1", "m1", {
                        directMessageIds: ["m1", "missing"],
                        effectiveMessageIds: ["m1", "m3"],
                        directToolIds: ["tool1", "tool2"],
                        effectiveToolIds: ["tool2"],
                        includedBlockIds: [1, 2],
                        consumedBlockIds: [2, 99],
                        parentBlockIds: [99],
                        deactivatedByBlockId: 99,
                    }),
                    "2": blockFixture(2, "m2", "m2", { active: false, runId: 0 }),
                    "4": blockFixture(4, "m1", "m1", { deactivatedByUser: true }),
                    "5": blockFixture(5, "m1", "m1", { deactivatedByBlockId: 1 }),
                    "0": blockFixture(0, "m1", "m1"),
                    x: { blockId: 3, anchorMessageId: "unknown", compressMessageId: "m1" },
                },
                activeBlockIds: [],
                activeByAnchorMessageId: {},
                nextBlockId: 2,
                nextRunId: 2,
            },
        },
        nudges: {
            contextLimitAnchors: ["m1", "outside"],
            turnNudgeAnchors: ["m2"],
            iterationNudgeAnchors: ["m3"],
        },
        stats: { pruneTokenCounter: 3, totalPruneTokens: 4 },
    })

    const result = remapForkState(parentState, parent, fork, undefined, fixedNow)
    assert.ok(result)
    assert.equal(result.prefixLength, 3)
    assert.equal(result.totalMessageKeys, 3)
    assert.equal(result.mappedMessageKeys, 3)
    assert.equal(result.totalBlocks, 6)
    assert.equal(result.mappedBlocks, 4)

    const state = result.state
    assert.equal(state.prune.messages.byMessageId.f1?.tokenCount, 5)
    assert.deepEqual(state.prune.messages.byMessageId.f1?.allBlockIds, [1, 2])
    assert.deepEqual(state.prune.messages.byMessageId.f1?.activeBlockIds, [1])
    assert.equal(state.prune.messages.byMessageId.f2?.allBlockIds.length, 1)
    assert.equal(state.prune.messages.byMessageId.f3, undefined)

    const first = state.prune.messages.blocksById["1"]
    assert.deepEqual(first.directMessageIds, ["f1"])
    assert.deepEqual(first.effectiveMessageIds, ["f1", "f3"])
    assert.deepEqual(first.directToolIds, ["tool1"])
    assert.deepEqual(first.effectiveToolIds, [])
    assert.deepEqual(first.includedBlockIds, [1, 2])
    assert.deepEqual(first.consumedBlockIds, [2])
    assert.deepEqual(first.parentBlockIds, [])
    assert.equal(first.deactivatedByBlockId, undefined)

    assert.equal(state.prune.messages.blocksById["4"].active, false)
    assert.equal(state.prune.messages.blocksById["5"].deactivatedByBlockId, 1)
    assert.equal(state.prune.messages.blocksById["2"].active, false)

    assert.deepEqual(state.prune.messages.activeBlockIds, [1, 5])
    assert.deepEqual(state.prune.messages.activeByAnchorMessageId, { f1: 5 })
    assert.equal(state.prune.messages.nextBlockId, 6)
    assert.equal(state.prune.messages.nextRunId, 6)
    assert.deepEqual(state.prune.tools, { tool1: 5 })
    assert.deepEqual(state.nudges.contextLimitAnchors, ["f1"])
    assert.deepEqual(state.nudges.turnNudgeAnchors, ["f2"])
    assert.deepEqual(state.nudges.iterationNudgeAnchors, ["f3"])
    assert.equal(state.sessionName, "parent")
    assert.equal(state.manualMode, true)
    assert.deepEqual(state.stats, { pruneTokenCounter: 3, totalPruneTokens: 4 })
})

test("migrateForkStateForSession only attempts a session once", async () => {
    let calls = 0
    const client = {
        session: {
            get: async () => {
                calls++
                return { data: {} }
            },
            messages: async () => ({ data: [] }),
        },
    }
    assert.equal(await migrateForkStateForSession(client, "ses_once", [], logger), null)
    assert.equal(await migrateForkStateForSession(client, "ses_once", [], logger), null)
    assert.equal(calls, 1)
})

test("migrateForkStateForSession returns null when the parent is unusable", async () => {
    const memory = memoryIo()
    const options = memOptions(memory)

    assert.equal(
        await migrateForkStateForSession(
            { session: { get: async () => ({ data: {} }), messages: async () => ({ data: [] }) } },
            "ses_no_fork",
            [],
            logger,
            options,
        ),
        null,
    )

    assert.equal(
        await migrateForkStateForSession(
            {
                session: {
                    get: async () => ({ data: { fork: { sessionID: "ses_missing_parent" } } }),
                    messages: async () => ({ data: [message("p", "user", 1)] }),
                },
            },
            "ses_parent_missing",
            [message("f", "user", 1)],
            logger,
            options,
        ),
        null,
    )

    memory.files.set(
        sessionFile("/mem/dcp", "ses_bad_parent_messages"),
        JSON.stringify(
            validPersisted({
                prune: {
                    tools: {},
                    messages: {
                        byMessageId: { p: { tokenCount: 1, allBlockIds: [], activeBlockIds: [] } },
                        blocksById: {},
                        activeBlockIds: [],
                        activeByAnchorMessageId: {},
                        nextBlockId: 1,
                        nextRunId: 1,
                    },
                },
            }),
        ),
    )
    assert.equal(
        await migrateForkStateForSession(
            {
                session: {
                    get: async () => ({ data: { fork: { sessionID: "ses_bad_parent_messages" } } }),
                    messages: async () => ({ data: "nope" }),
                },
            },
            "ses_bad_parent_ref",
            [message("f", "user", 1)],
            logger,
            options,
        ),
        null,
    )
})

test("migrateForkStateForSession warns on mismatched histories and reports client failures", async () => {
    const memory = memoryIo()
    const options = memOptions(memory)
    memory.files.set(
        sessionFile("/mem/dcp", "ses_mismatch_parent"),
        JSON.stringify(
            validPersisted({
                prune: {
                    tools: {},
                    messages: {
                        byMessageId: { p: { tokenCount: 1, allBlockIds: [], activeBlockIds: [] } },
                        blocksById: {},
                        activeBlockIds: [],
                        activeByAnchorMessageId: {},
                        nextBlockId: 1,
                        nextRunId: 1,
                    },
                },
            }),
        ),
    )

    assert.equal(
        await migrateForkStateForSession(
            {
                session: {
                    get: async () => ({ data: { fork: { sessionID: "ses_mismatch_parent" } } }),
                    messages: async () => ({ data: [message("p", "assistant", 9)] }),
                },
            },
            "ses_mismatch",
            [message("f", "user", 1)],
            logger,
            options,
        ),
        null,
    )

    assert.equal(
        await migrateForkStateForSession(
            {
                session: {
                    get: async () => {
                        throw new Error("offline")
                    },
                    messages: async () => ({ data: [] }),
                },
            },
            "ses_client_error",
            [],
            logger,
            options,
        ),
        null,
    )
})

test("applyPersistedState tolerates files written before newer nudge lists existed", () => {
    const state = createSessionState()
    state.nudges.turnNudgeAnchors.add("existing")
    const persisted = {
        prune: { tools: {}, messages: {} },
        nudges: { contextLimitAnchors: [] },
        stats: {},
    } as any

    applyPersistedState(state, persisted)
    assert.equal(state.nudges.turnNudgeAnchors.has("existing"), true)
    assert.equal(state.nudges.turnNudgeAnchors.size, 1)
    assert.equal(state.nudges.iterationNudgeAnchors.size, 0)
    assert.deepEqual(state.stats, { pruneTokenCounter: 0, totalPruneTokens: 0 })

    applyPersistedState(state, {
        manualMode: true,
        prune: { tools: {}, messages: {} },
        nudges: { contextLimitAnchors: [] },
        stats: { pruneTokenCounter: 4, totalPruneTokens: 5 },
    } as any)
    assert.equal(state.manualMode, "active")
    assert.deepEqual(state.stats, { pruneTokenCounter: 4, totalPruneTokens: 5 })
})

test("loadAllSessionStats tolerates files with partial prune sections", async () => {
    const memory = memoryIo()
    const options = memOptions(memory)
    memory.dirs.add("/mem/dcp")
    memory.files.set(
        sessionFile("/mem/dcp", "ses_partial"),
        JSON.stringify({
            prune: {},
            stats: { totalPruneTokens: 5 },
            nudges: { contextLimitAnchors: [] },
            lastUpdated: "now",
        }),
    )
    memory.files.set(
        sessionFile("/mem/dcp", "ses_no_anchors"),
        JSON.stringify({
            prune: { tools: {}, messages: {} },
            nudges: {},
            stats: { totalPruneTokens: 3 },
            lastUpdated: "now",
        }),
    )

    const stats = await loadAllSessionStats(logger, options)
    assert.equal(stats.sessionCount, 2)
    assert.equal(stats.totalTokens, 8)
    assert.equal(stats.totalTools, 0)
    assert.equal(stats.totalMessages, 0)
})

test("loadSessionState tolerates a file without any nudge anchor lists", async () => {
    const memory = memoryIo()
    const options = memOptions(memory)
    memory.files.set(
        sessionFile("/mem/dcp", "ses_no_nudges"),
        JSON.stringify({
            prune: { tools: {}, messages: {} },
            nudges: {},
            stats: {},
            lastUpdated: "now",
        }),
    )
    const loaded = await loadSessionState("ses_no_nudges", logger, options)
    assert.ok(loaded)
    assert.deepEqual(loaded.nudges.contextLimitAnchors, [])
    assert.deepEqual(loaded.nudges.turnNudgeAnchors, [])
    assert.deepEqual(loaded.nudges.iterationNudgeAnchors, [])
})

test("loadPruneMessagesState defaults non-numeric block fields", () => {
    const restored = loadPruneMessagesState({
        byMessageId: {},
        blocksById: {
            "9": {
                blockId: 9,
                runId: 1,
                active: false,
                deactivatedByUser: false,
                compressedTokens: "x",
                summaryTokens: null,
                summary: 5,
                durationMs: "n",
                createdAt: "y",
                deactivatedByBlockId: 1.5,
            } as any,
        },
        activeBlockIds: [],
        activeByAnchorMessageId: {},
        nextBlockId: 1,
        nextRunId: 1,
    })
    const nine = restored.blocksById.get(9)
    assert.ok(nine)
    assert.equal(nine.compressedTokens, 0)
    assert.equal(nine.summaryTokens, 0)
    assert.equal(nine.durationMs, 0)
    assert.equal(nine.createdAt, 0)
    assert.equal(nine.summary, "")
    assert.equal(nine.deactivatedByBlockId, undefined)
})

test("syncToolCache defaults missing inputs and reports non-Error failures", () => {
    const state = createSessionState()
    syncToolCache(state, { turnProtection: { enabled: false, turns: 0 } } as any, logger, [
        message("m", "assistant", 1, [
            {
                ...toolPart("no-input"),
                state: { status: "pending", input: undefined },
            },
        ]),
    ])
    assert.deepEqual(state.toolParameters.get("no-input")?.parameters, {})

    const explodingPart: any = { type: "tool", callID: "boom", tool: "read" }
    Object.defineProperty(explodingPart, "state", {
        get(): never {
            throw "not an error"
        },
    })
    syncToolCache(state, { turnProtection: { enabled: false, turns: 0 } } as any, logger, [
        message("m", "assistant", 1, [explodingPart]),
    ])
    assert.equal(state.toolParameters.has("boom"), false)
})

test("remapForkState survives partially populated persisted records", () => {
    const parent = [
        message("m1", "user", 1, [{ type: "tool", tool: "read", callID: "t1" }]),
        message("m2", "assistant", 2),
    ]
    const fork = [
        { info: { id: "f1", role: "user", sessionID: "s", time: { created: 1 } } } as any,
        message("f2", "assistant", 2, [{ type: "tool", tool: "read", callID: "t1" }]),
    ]
    const result = remapForkState(
        {
            prune: {
                tools: undefined,
                messages: {
                    byMessageId: {
                        m1: { tokenCount: undefined, allBlockIds: undefined, activeBlockIds: [1] },
                        m2: { tokenCount: 2, allBlockIds: [1], activeBlockIds: undefined },
                    },
                    blocksById: {
                        "1": {
                            blockId: 1,
                            runId: 1,
                            active: true,
                            deactivatedByUser: false,
                            compressedTokens: 1,
                            summaryTokens: 1,
                            durationMs: 1,
                            topic: "t",
                            startId: "s",
                            endId: "e",
                            anchorMessageId: "m1",
                            compressMessageId: "m1",
                            includedBlockIds: undefined,
                            consumedBlockIds: undefined,
                            parentBlockIds: undefined,
                            directMessageIds: undefined,
                            directToolIds: undefined,
                            effectiveMessageIds: undefined,
                            effectiveToolIds: undefined,
                            createdAt: 1,
                            summary: "s",
                        },
                    },
                    activeBlockIds: [],
                    activeByAnchorMessageId: {},
                    nextBlockId: undefined,
                    nextRunId: undefined,
                },
            },
            nudges: {
                contextLimitAnchors: undefined,
                turnNudgeAnchors: undefined,
                iterationNudgeAnchors: undefined,
            },
            stats: undefined,
        } as any,
        parent,
        fork,
        undefined,
        fixedNow,
    )
    assert.ok(result)
    assert.deepEqual(result.state.prune.tools, {})
    assert.deepEqual(result.state.prune.messages.blocksById["1"].includedBlockIds, [])
    assert.deepEqual(result.state.prune.messages.byMessageId.f1?.allBlockIds, [])
    assert.equal(result.state.prune.messages.byMessageId.f1?.tokenCount, 0)
    assert.equal(result.state.prune.messages.byMessageId.f2?.activeBlockIds.length, 0)
    assert.equal(result.state.prune.messages.blocksById["1"].blockId, 1)
    assert.deepEqual(result.state.stats, { pruneTokenCounter: 0, totalPruneTokens: 0 })
    assert.deepEqual(result.state.nudges.contextLimitAnchors, [])
})

test("remapForkState returns null when the parent record has no message index", () => {
    const parent = [message("m1", "user", 1)]
    const fork = [message("f1", "user", 1)]
    assert.equal(
        remapForkState(
            {
                prune: { tools: {}, messages: { byMessageId: undefined } },
                nudges: {},
                stats: {},
            } as any,
            parent,
            fork,
            undefined,
        ),
        null,
    )
    const remapped = remapForkState(
        {
            prune: {
                tools: {},
                messages: {
                    byMessageId: { m1: { tokenCount: 1, allBlockIds: [], activeBlockIds: [] } },
                    blocksById: undefined,
                    activeBlockIds: [],
                    activeByAnchorMessageId: {},
                    nextBlockId: 1,
                    nextRunId: 1,
                },
            },
            nudges: {
                contextLimitAnchors: [],
                turnNudgeAnchors: [],
                iterationNudgeAnchors: [],
            },
            stats: {},
        } as any,
        parent,
        fork,
        undefined,
        fixedNow,
    )
    assert.ok(remapped)
    // The injected clock must drive the migrated record; a missing now
    // argument falls back to the real Date.now() and fails here.
    assert.equal(remapped.state.lastUpdated, new Date(FIXED_NOW).toISOString())
})

test("migrateForkStateForSession accepts clients that return data directly", async () => {
    const memory = memoryIo()
    const options = memOptions(memory)
    memory.files.set(
        sessionFile("/mem/dcp", "ses_direct_parent"),
        JSON.stringify(
            validPersisted({
                prune: {
                    tools: {},
                    messages: {
                        byMessageId: { p: { tokenCount: 1, allBlockIds: [], activeBlockIds: [] } },
                        blocksById: {},
                        activeBlockIds: [],
                        activeByAnchorMessageId: {},
                        nextBlockId: 1,
                        nextRunId: 1,
                    },
                },
            }),
        ),
    )

    const result = await migrateForkStateForSession(
        {
            session: {
                get: async () => ({ fork: { sessionID: "ses_direct_parent" } }),
                messages: async () => [message("p", "user", 1)],
            },
        },
        "ses_direct",
        [message("f", "user", 1)],
        logger,
        options,
    )
    assert.ok(result)
    assert.deepEqual(result.prune.tools, {})
    // The wrapper must forward options.now into remapForkState; otherwise the
    // migrated record is stamped with the real clock.
    assert.equal(result.lastUpdated, new Date(FIXED_NOW).toISOString())
})

test("migrateForkStateForSession stringifies non-Error failures", async () => {
    const result = await migrateForkStateForSession(
        {
            session: {
                get: async () => {
                    throw "offline"
                },
                messages: async () => ({ data: [] }),
            },
        },
        "ses_string_error",
        [],
        logger,
    )
    assert.equal(result, null)
})

test("isEmptyPersistedState treats missing maps as empty", () => {
    assert.equal(isEmptyPersistedState({ prune: { tools: undefined, messages: {} } } as any), true)
    assert.equal(
        isEmptyPersistedState({
            prune: { tools: {}, messages: { byMessageId: { m: {} }, blocksById: {} } },
        } as any),
        false,
    )
})

test("isEmptyPersistedState treats absent messages as empty", () => {
    assert.equal(isEmptyPersistedState({ prune: { tools: {} } } as any), true)
    assert.equal(isEmptyPersistedState({ prune: {} } as any), true)
    assert.equal(
        isEmptyPersistedState({
            prune: { tools: {}, messages: { byMessageId: {}, blocksById: { b: {} } } },
        } as any),
        false,
    )
    assert.equal(
        isEmptyPersistedState({
            prune: { tools: { t: 1 }, messages: { byMessageId: {}, blocksById: {} } },
        } as any),
        false,
    )
    assert.equal(isEmptyPersistedState({ prune: { tools: { t: 1 } } } as any), false)
})

test("applyPersistedState merges persisted nudge anchors with collected turn anchors", () => {
    const state = createSessionState()
    state.nudges.turnNudgeAnchors.add("collected")
    applyPersistedState(state, {
        manualMode: false,
        prune: { tools: {}, messages: {} },
        nudges: {
            contextLimitAnchors: ["c"],
            turnNudgeAnchors: ["t"],
            iterationNudgeAnchors: ["i"],
        },
        stats: {},
    } as any)
    assert.deepEqual([...state.nudges.turnNudgeAnchors].sort(), ["collected", "t"])
    assert.equal(state.manualMode, false)
})

test("remapForkState skips null blocks and defaults missing run ids", () => {
    const parent = [message("m1", "user", 1), message("m2", "assistant", 2)]
    const fork = [message("f1", "user", 1), message("f2", "assistant", 2)]
    const result = remapForkState(
        validPersisted({
            prune: {
                tools: {},
                messages: {
                    byMessageId: {
                        m1: { tokenCount: 1, allBlockIds: [1], activeBlockIds: [1] },
                        m2: { tokenCount: 1, allBlockIds: [1], activeBlockIds: [1] },
                    },
                    blocksById: {
                        "1": blockFixture(1, "m1", "m1", { runId: undefined }),
                        "6": null as any,
                    },
                    activeBlockIds: [],
                    activeByAnchorMessageId: {},
                    nextBlockId: 1,
                    nextRunId: 1,
                },
            },
        }),
        parent,
        fork,
        undefined,
        fixedNow,
    )
    assert.ok(result)
    assert.equal(result.mappedBlocks, 1)
    assert.equal(result.state.prune.messages.nextRunId, 1)
})

function stagedState(id: string, tokens: number) {
    const state = createSessionState()
    state.sessionId = id
    state.stats = { pruneTokenCounter: tokens, totalPruneTokens: tokens }
    return state
}

function tempFiles(memory: MemoryIo): string[] {
    return [...memory.files.keys()].filter((path) => path.includes(".tmp-"))
}

test("staged publication swaps the file atomically and leaves no temp file", async () => {
    const memory = memoryIo()
    const options = { ...memOptions(memory), publicationId: "run-1" }

    await saveSessionState(stagedState("ses_staged", 7), logger, undefined, options)

    const file = sessionFile("/mem/dcp", "ses_staged")
    assert.equal(memory.files.has(file), true)
    assert.equal(
        (JSON.parse(memory.files.get(file)!) as PersistedSessionState).stats.totalPruneTokens,
        7,
    )
    assert.deepEqual(tempFiles(memory), [])
    assert.equal(memory.files.has(`${file}.tmp-run-1`), false)
})

test("a failed staged write keeps the previous file and removes the temp", async () => {
    const memory = memoryIo()
    const options = { ...memOptions(memory), throwOnError: true, publicationId: "run-2" }
    await saveSessionState(stagedState("ses_torn", 1), logger, undefined, options)
    const file = sessionFile("/mem/dcp", "ses_torn")
    const before = memory.files.get(file)

    memory.failures.writeFile = new Error("disk full")
    await assert.rejects(
        () => saveSessionState(stagedState("ses_torn", 2), logger, undefined, options),
        /disk full/,
    )

    assert.equal(memory.files.get(file), before)
    assert.deepEqual(tempFiles(memory), [])
})

test("a rename failure keeps the previous file and removes the staged one", async () => {
    const memory = memoryIo()
    const options = { ...memOptions(memory), throwOnError: true, publicationId: "run-3" }
    await saveSessionState(stagedState("ses_rename", 1), logger, undefined, options)
    const file = sessionFile("/mem/dcp", "ses_rename")
    const before = memory.files.get(file)

    memory.failures.rename = new Error("EXDEV")
    await assert.rejects(
        () => saveSessionState(stagedState("ses_rename", 2), logger, undefined, options),
        /EXDEV/,
    )

    assert.equal(memory.files.get(file), before)
    assert.deepEqual(tempFiles(memory), [])
})

test("losing ownership at the publication commit never replaces the file", async () => {
    const memory = memoryIo()
    const base = memOptions(memory)
    await saveSessionState(stagedState("ses_owner", 1), logger, undefined, base)
    const file = sessionFile("/mem/dcp", "ses_owner")
    const before = memory.files.get(file)

    let checks = 0
    const options = {
        ...base,
        throwOnError: true,
        publicationId: "run-4",
        assertOwnership: () => {
            checks += 1
            if (checks >= 2) {
                throw new Error("ownership lost")
            }
        },
    }
    await assert.rejects(
        () => saveSessionState(stagedState("ses_owner", 2), logger, undefined, options),
        /ownership lost/,
    )

    assert.equal(checks, 2)
    assert.equal(memory.files.get(file), before)
    assert.deepEqual(tempFiles(memory), [])
})

test("an aborted publication never renames the staged file", async () => {
    const memory = memoryIo()
    const base = memOptions(memory)
    await saveSessionState(stagedState("ses_abort", 1), logger, undefined, base)
    const file = sessionFile("/mem/dcp", "ses_abort")
    const before = memory.files.get(file)
    const controller = new AbortController()
    const options = {
        ...base,
        throwOnError: true,
        publicationId: "run-5",
        signal: controller.signal,
    }

    controller.abort()
    await assert.rejects(
        () => saveSessionState(stagedState("ses_abort", 2), logger, undefined, options),
        /cancelled/,
    )

    assert.equal(memory.files.get(file), before)
    assert.deepEqual(tempFiles(memory), [])
})

test("an adapter without atomic publication falls back to an in-place write", async () => {
    const memory = memoryIo()
    const options = {
        ...memOptions(memory),
        io: { ...memory.io, rename: undefined, unlink: undefined },
    }

    await saveSessionState(stagedState("ses_direct", 3), logger, undefined, options)

    const file = sessionFile("/mem/dcp", "ses_direct")
    assert.equal(memory.files.has(file), true)
    assert.deepEqual(tempFiles(memory), [])
})

test("a rename and cleanup failure still surfaces the rename error and keeps the file", async () => {
    const memory = memoryIo()
    const options = { ...memOptions(memory), throwOnError: true, publicationId: "run-4" }
    await saveSessionState(stagedState("ses_cleanup", 1), logger, undefined, options)
    const file = sessionFile("/mem/dcp", "ses_cleanup")
    const before = memory.files.get(file)

    memory.failures.rename = new Error("EXDEV")
    memory.failures.unlink = new Error("EPERM")
    await assert.rejects(
        () => saveSessionState(stagedState("ses_cleanup", 2), logger, undefined, options),
        /EXDEV/,
    )

    assert.equal(memory.files.get(file), before)
})
