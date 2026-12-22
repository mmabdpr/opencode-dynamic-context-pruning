import assert from "node:assert/strict"
import { join } from "node:path"
import test from "node:test"
import { Logger } from "../lib/logger"
import {
    createNodeStorageIo,
    loadAllSessionStats,
    loadManualModeSetting,
    loadSessionState,
    loadSessionStateResult,
    PersistedBaselineChangedError,
    persistedStateToken,
    PublicationGuardTimeoutError,
    resolveStorageDirectory,
    saveManualModeSetting,
    saveSessionState,
    selectAtomicStorageIo,
    selectStorageClock,
    type PersistedSessionState,
    type PublicationGuardOwner,
    type StorageIo,
    type StorageOptions,
} from "../lib/state/persistence"
import { OobPublicationBlockedError } from "../lib/compress/oob"
import { OobPublicationBlockedError as LeafOobPublicationBlockedError } from "../lib/state/publication-error"
import {
    applyPersistedState,
    createSessionState,
    isEmptyPersistedState,
    stageSessionState,
    type ManualModeBaseline,
} from "../lib/state/state"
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

interface MemoryIoHooks {
    beforeRead?: (path: string) => Promise<void> | void
    beforeWrite?: (path: string, content: string) => Promise<void> | void
    afterRead?: (path: string, content: string) => Promise<void> | void
    beforeRenameSync?: (from: string, to: string) => void
    beforeUnlink?: (path: string) => void
    beforeGuardAcquire?: (path: string) => Promise<void> | void
    /** Runs after the guard is installed but before acquisition returns. */
    afterGuardAcquire?: (path: string) => Promise<void> | void
}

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
        guardAcquire?: Error
        guardRelease?: Error
    }
    unreadable: Set<string>
    hooks: MemoryIoHooks
    reads: string[]
    writes: string[]
    renames: Array<{ from: string; to: string }>
    unlinks: string[]
    guards: Map<string, PublicationGuardOwner>
    /** Partial content left behind by a configured write failure. */
    partialWrites: Array<{ path: string; content: string }>
    /** Persist a partial prefix before a configured write failure rejects. */
    partialWriteBeforeFailure: boolean
}

function memoryIo(): MemoryIo {
    const files = new Map<string, string>()
    const dirs = new Set<string>()
    const failures: MemoryIo["failures"] = {}
    const unreadable = new Set<string>()
    const hooks: MemoryIoHooks = {}
    const reads: string[] = []
    const writes: string[] = []
    const renames: Array<{ from: string; to: string }> = []
    const unlinks: string[] = []
    const guards = new Map<string, PublicationGuardOwner>()
    const guardTails = new Map<string, Promise<void>>()
    const guardUnlocks = new Map<string, () => void>()
    let nextGuardIno = 1
    const memory: MemoryIo = {
        files,
        dirs,
        failures,
        unreadable,
        hooks,
        reads,
        writes,
        renames,
        unlinks,
        guards,
        partialWrites: [],
        partialWriteBeforeFailure: false,
        io: {
            existsSync: (path) => files.has(path) || dirs.has(path),
            mkdir: async (path) => {
                if (failures.mkdir) {
                    throw failures.mkdir
                }
                dirs.add(path)
            },
            readFile: async (path) => {
                reads.push(path)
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
                await hooks.beforeRead?.(path)
                await hooks.afterRead?.(path, content)
                return content
            },
            writeFile: async (path, content) => {
                writes.push(path)
                await hooks.beforeWrite?.(path, content)
                if (failures.writeFile) {
                    if (memory.partialWriteBeforeFailure) {
                        const partial = content.slice(
                            0,
                            Math.max(1, Math.floor(content.length / 2)),
                        )
                        memory.partialWrites.push({ path, content: partial })
                        files.set(path, partial)
                    }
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
            renameSync: (oldPath, newPath) => {
                renames.push({ from: oldPath, to: newPath })
                hooks.beforeRenameSync?.(oldPath, newPath)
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
                unlinks.push(path)
                hooks.beforeUnlink?.(path)
                if (failures.unlink) {
                    throw failures.unlink
                }
                files.delete(path)
            },
            // Serialize commits per guard path like the real exclusive create:
            // a later writer waits until the current owner releases. Cancellation
            // is the caller's responsibility; the adapter-level tests cover the
            // real guard's own signal handling.
            acquirePublicationGuard: async (path) => {
                if (failures.guardAcquire) {
                    throw failures.guardAcquire
                }
                await hooks.beforeGuardAcquire?.(path)
                const previous = guardTails.get(path) ?? Promise.resolve()
                let unlock!: () => void
                const current = new Promise<void>((resolve) => {
                    unlock = resolve
                })
                guardTails.set(
                    path,
                    previous.then(() => current),
                )
                await previous
                const owner: PublicationGuardOwner = {
                    path,
                    dev: 1,
                    ino: nextGuardIno++,
                }
                guards.set(path, owner)
                guardUnlocks.set(`${path}:${owner.ino}`, unlock)
                await hooks.afterGuardAcquire?.(path)
                return owner
            },
            releasePublicationGuard: async (owner) => {
                if (failures.guardRelease) {
                    throw failures.guardRelease
                }
                const current = guards.get(owner.path)
                if (current && current.dev === owner.dev && current.ino === owner.ino) {
                    guards.delete(owner.path)
                }
                const key = `${owner.path}:${owner.ino}`
                guardUnlocks.get(key)?.()
                guardUnlocks.delete(key)
            },
        },
    }
    return memory
}

function memOptions(memory: MemoryIo): StorageOptions {
    return { baseDir: "/mem/dcp", io: memory.io, now: () => FIXED_NOW }
}

function sessionFile(baseDir: string, sessionId: string): string {
    return join(baseDir, `${sessionId}.json`)
}

/** Flush fire-and-forget saves before a test asserts their disk effect. */
function flushAsync(): Promise<void> {
    return new Promise((resolve) => setImmediate(resolve))
}

/**
 * Yield at most the given number of event-loop turns while waiting for a
 * condition, returning whether it became true.
 */
async function waitForTurns(condition: () => boolean, maxTurns = 32): Promise<boolean> {
    for (let turn = 0; turn < maxTurns; turn++) {
        if (condition()) {
            return true
        }
        await flushAsync()
    }
    return condition()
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

/** Non-empty persisted record so initialization never attempts fork migration. */
function seededPersisted(manualMode: boolean | undefined): PersistedSessionState {
    return validPersisted({
        manualMode,
        prune: {
            tools: { "kept-tool": 1 },
            messages: {
                byMessageId: {},
                blocksById: {},
                activeBlockIds: [],
                activeByAnchorMessageId: {},
                nextBlockId: 1,
                nextRunId: 1,
            },
        },
    })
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
    state.prune.messages!.byMessageId.set("msg-a", {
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
    assert.deepEqual(written.prune.messages!.byMessageId["msg-a"].allBlockIds, [1])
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

test("staging distinguishes a missing state file from an inconclusive probe", async () => {
    const memory = memoryIo()
    const options = memOptions(memory)
    const file = sessionFile("/mem/dcp", "ses_probe")

    // A definitive ENOENT is the only outcome that stages an empty state.
    assert.deepEqual(await loadSessionStateResult("ses_probe", logger, options), {
        kind: "missing",
    })

    // A failed lookup must stay a failed read, never "missing".
    memory.unreadable.add(file)
    const denied = await loadSessionStateResult("ses_probe", logger, options)
    assert.equal(denied.kind, "failed")
    assert.deepEqual(
        await stageSessionState({} as any, "ses_probe", logger, [], false, false, options),
        { kind: "read-failed" },
    )

    // A lookup failure without an errno code is inconclusive too.
    memory.unreadable.delete(file)
    memory.failures.readFile = new Error("probe failed")
    assert.equal((await loadSessionStateResult("ses_probe", logger, options)).kind, "failed")

    // Truncated JSON stays a failed read instead of becoming an empty baseline.
    memory.failures.readFile = undefined
    memory.files.set(file, "{")
    assert.equal((await loadSessionStateResult("ses_probe", logger, options)).kind, "failed")
})

test("a migration save revalidates its baseline under the publication guard", async () => {
    const memory = memoryIo()
    const options = await seedSession(memory, "ses_baseline", 1)
    const file = sessionFile("/mem/dcp", "ses_baseline")
    const loaded = await loadSessionStateResult("ses_baseline", logger, options)
    assert.equal(loaded.kind, "loaded")
    const token = persistedStateToken(loaded.kind === "loaded" ? loaded.state : null)

    // The unchanged record accepts the migration and publishes one fresh
    // record in a single guarded section.
    await saveSessionState(stagedState("ses_baseline", 9), logger, undefined, {
        ...options,
        expectedPersistedBaseline: { token },
    })
    assert.equal(
        (JSON.parse(memory.files.get(file)!) as PersistedSessionState).stats.totalPruneTokens,
        9,
    )

    // The in-memory pending marker must not be persisted when the unchanged
    // baseline still carries the boolean manual-mode flag.
    const markerBaseline = await loadSessionStateResult("ses_baseline", logger, options)
    assert.equal(markerBaseline.kind, "loaded")
    const marker = stagedState("ses_baseline", 12)
    marker.manualMode = "compress-pending"
    await saveSessionState(marker, logger, undefined, {
        ...options,
        expectedPersistedBaseline: {
            token: persistedStateToken(
                markerBaseline.kind === "loaded" ? markerBaseline.state : null,
            ),
        },
    })
    const markerPersisted = JSON.parse(memory.files.get(file)!) as PersistedSessionState
    assert.equal(markerPersisted.manualMode, false)
    assert.equal(markerPersisted.stats.totalPruneTokens, 12)

    // Another publisher commits after the projection was staged: the stale
    // baseline must be rejected without a temp write or rename.
    const current = await loadSessionStateResult("ses_baseline", logger, options)
    assert.equal(current.kind, "loaded")
    const staleToken = persistedStateToken(current.kind === "loaded" ? current.state : null)
    const external = JSON.stringify(
        validPersisted({ stats: { pruneTokenCounter: 0, totalPruneTokens: 777 } }),
    )
    memory.files.set(file, external)
    const writesBefore = memory.writes.length
    const renamesBefore = memory.renames.length
    await assert.rejects(
        saveSessionState(stagedState("ses_baseline", 10), logger, undefined, {
            ...options,
            throwOnError: true,
            expectedPersistedBaseline: { token: staleToken },
        }),
        (error: unknown) => {
            assert.ok(error instanceof PersistedBaselineChangedError)
            assert.equal(error.reason, "changed")
            return true
        },
    )
    assert.equal(memory.files.get(file), external)
    assert.equal(memory.writes.length, writesBefore, "a stale migration must not stage a temp")
    assert.equal(memory.renames.length, renamesBefore)

    // An inconclusive re-read is refused for the same reason.
    memory.unreadable.add(file)
    await assert.rejects(
        saveSessionState(stagedState("ses_baseline", 11), logger, undefined, {
            ...options,
            throwOnError: true,
            expectedPersistedBaseline: { token: staleToken },
        }),
        (error: unknown) => {
            assert.ok(error instanceof PersistedBaselineChangedError)
            assert.equal(error.reason, "unreadable")
            return true
        },
    )
    assert.equal(memory.writes.length, writesBefore)
})

test("a commit landing after guard acquisition is refused before any temp write", async () => {
    const memory = memoryIo()
    const options = await seedSession(memory, "ses_guard_order", 1)
    const file = sessionFile("/mem/dcp", "ses_guard_order")
    const loaded = await loadSessionStateResult("ses_guard_order", logger, options)
    assert.equal(loaded.kind, "loaded")
    const token = persistedStateToken(loaded.kind === "loaded" ? loaded.state : null)

    // Commit an external record after this writer owns the publication guard
    // but before it reads the baseline back. The read must happen inside the
    // guarded section: a read taken before the guard would miss this commit and
    // publish the stale migration over it.
    const external = JSON.stringify(
        validPersisted({ stats: { pruneTokenCounter: 0, totalPruneTokens: 999 } }),
    )
    let guardAcquisitions = 0
    memory.hooks.afterGuardAcquire = () => {
        guardAcquisitions += 1
        memory.files.set(file, external)
    }
    const writesBefore = memory.writes.length
    const renamesBefore = memory.renames.length

    await assert.rejects(
        saveSessionState(stagedState("ses_guard_order", 2), logger, undefined, {
            ...options,
            throwOnError: true,
            expectedPersistedBaseline: { token },
        }),
        (error: unknown) => {
            assert.ok(error instanceof PersistedBaselineChangedError)
            assert.equal(error.reason, "changed")
            return true
        },
    )

    assert.equal(guardAcquisitions, 1)
    assert.equal(memory.writes.length, writesBefore, "a stale migration must not stage a temp")
    assert.equal(memory.renames.length, renamesBefore)
    assert.equal(memory.files.get(file), external)
})

test("a missing baseline token and a partial adapter still revalidate the migration", async () => {
    const memory = memoryIo()
    const options = await seedSession(memory, "ses_baseline_missing", 1)
    memory.files.clear()
    memory.dirs.clear()

    // `null` is the expectation for a session that was never saved.
    assert.equal(persistedStateToken(null), null)
    await saveSessionState(stagedState("ses_baseline_missing", 4), logger, undefined, {
        ...options,
        expectedPersistedBaseline: { token: null },
    })
    const file = sessionFile("/mem/dcp", "ses_baseline_missing")
    assert.equal(
        (JSON.parse(memory.files.get(file)!) as PersistedSessionState).stats.totalPruneTokens,
        4,
    )

    // A partial adapter has no publication guard: re-read and compare right
    // before the in-place write, and fail closed when the record moved.
    const partial = memoryIo()
    const partialIo: StorageIo = { ...partial.io }
    Reflect.deleteProperty(partialIo, "renameSync")
    Reflect.deleteProperty(partialIo, "unlink")
    Reflect.deleteProperty(partialIo, "acquirePublicationGuard")
    Reflect.deleteProperty(partialIo, "releasePublicationGuard")
    const partialOptions: StorageOptions = {
        baseDir: "/mem/dcp",
        io: partialIo,
        now: fixedNow,
        throwOnError: true,
    }
    const partialFile = sessionFile("/mem/dcp", "ses_baseline_partial")
    partial.files.set(
        partialFile,
        JSON.stringify(validPersisted({ stats: { pruneTokenCounter: 0, totalPruneTokens: 12 } })),
    )
    const seeded = await loadSessionStateResult("ses_baseline_partial", logger, partialOptions)
    assert.equal(seeded.kind, "loaded")
    const partialToken = persistedStateToken(seeded.kind === "loaded" ? seeded.state : null)

    await saveSessionState(stagedState("ses_baseline_partial", 5), logger, undefined, {
        ...partialOptions,
        expectedPersistedBaseline: { token: partialToken },
    })
    assert.equal(
        (JSON.parse(partial.files.get(partialFile)!) as PersistedSessionState).stats
            .totalPruneTokens,
        5,
    )

    const external = JSON.stringify(
        validPersisted({ stats: { pruneTokenCounter: 0, totalPruneTokens: 888 } }),
    )
    partial.files.set(partialFile, external)
    await assert.rejects(
        saveSessionState(stagedState("ses_baseline_partial", 6), logger, undefined, {
            ...partialOptions,
            expectedPersistedBaseline: { token: partialToken },
        }),
        (error: unknown) => {
            assert.ok(error instanceof PersistedBaselineChangedError)
            assert.equal(error.reason, "changed")
            return true
        },
    )
    assert.equal(partial.files.get(partialFile), external)

    partial.unreadable.add(partialFile)
    await assert.rejects(
        saveSessionState(stagedState("ses_baseline_partial", 7), logger, undefined, {
            ...partialOptions,
            expectedPersistedBaseline: { token: partialToken },
        }),
        (error: unknown) => {
            assert.ok(error instanceof PersistedBaselineChangedError)
            assert.equal(error.reason, "unreadable")
            return true
        },
    )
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

test("loadAllSessionStats scans each top-level json entry once with legacy totals", async () => {
    const memory = memoryIo()
    const options = memOptions(memory)
    const dir = "/mem/dcp"
    const zeros = { totalTokens: 0, totalTools: 0, totalMessages: 0, sessionCount: 0 }

    // A missing directory returns zero totals without listing or reading.
    assert.deepEqual(await loadAllSessionStats(logger, options), zeros)
    assert.equal(memory.reads.length, 0)
    assert.equal(memory.writes.length, 0)

    memory.dirs.add(dir)
    memory.files.set(
        sessionFile(dir, "ses_full"),
        JSON.stringify(
            validPersisted({
                prune: {
                    tools: { a: 1, b: 2 },
                    messages: {
                        byMessageId: { m1: {}, m2: {}, m3: {} } as any,
                        blocksById: {},
                        activeBlockIds: [],
                        activeByAnchorMessageId: {},
                        nextBlockId: 1,
                        nextRunId: 1,
                    },
                },
                stats: { pruneTokenCounter: 1, totalPruneTokens: 7 },
            }),
        ),
    )
    memory.files.set(
        sessionFile(dir, "ses_x.active"),
        JSON.stringify(
            validPersisted({
                prune: { tools: { only: 1 } },
                stats: { pruneTokenCounter: 1, totalPruneTokens: 5 },
            }),
        ),
    )
    memory.files.set(
        sessionFile(dir, "ses_partial"),
        JSON.stringify({ stats: { totalPruneTokens: 3 }, prune: {} }),
    )
    memory.files.set(
        sessionFile(dir, "ses_no_tools"),
        JSON.stringify({
            stats: { totalPruneTokens: 2 },
            prune: { messages: { byMessageId: { mm: {} } } },
        }),
    )
    memory.files.set(
        sessionFile(dir, "ses_no_messages"),
        JSON.stringify({ stats: { totalPruneTokens: 1 }, prune: { tools: { t: 1 } } }),
    )
    memory.files.set(
        sessionFile(dir, "ses_no_token"),
        JSON.stringify({ stats: {}, prune: { tools: {} } }),
    )
    memory.files.set(
        sessionFile(dir, "ses_zero"),
        JSON.stringify(validPersisted({ stats: { pruneTokenCounter: 0, totalPruneTokens: 0 } })),
    )
    memory.files.set(
        sessionFile(dir, "ses_no_prune"),
        JSON.stringify({ stats: { totalPruneTokens: 9 } }),
    )
    memory.files.set(sessionFile(dir, "ses_null"), "null")
    memory.files.set(sessionFile(dir, "ses_broken"), "{not json")
    memory.files.set(
        sessionFile(dir, "ses_unreadable"),
        JSON.stringify({ stats: { totalPruneTokens: 77 } }),
    )
    memory.unreadable.add(sessionFile(dir, "ses_unreadable"))
    memory.files.set(join(dir, "notes.txt"), "ignored")
    memory.files.set(
        join(dir, "locks", "registry.json"),
        JSON.stringify(validPersisted({ stats: { pruneTokenCounter: 1, totalPruneTokens: 1000 } })),
    )

    const expectedJsonFiles = [
        "ses_full.json",
        "ses_x.active.json",
        "ses_partial.json",
        "ses_no_tools.json",
        "ses_no_messages.json",
        "ses_no_token.json",
        "ses_zero.json",
        "ses_no_prune.json",
        "ses_null.json",
        "ses_broken.json",
        "ses_unreadable.json",
    ].map((file) => join(dir, file))

    assert.deepEqual(await loadAllSessionStats(logger, options), {
        totalTokens: 18,
        totalTools: 4,
        totalMessages: 4,
        sessionCount: 5,
    })
    assert.deepEqual(memory.reads, expectedJsonFiles)
    assert.equal(memory.reads.includes(join(dir, "notes.txt")), false)
    assert.equal(memory.reads.includes(join(dir, "locks", "registry.json")), false)
    assert.equal(memory.writes.length, 0)

    const readsBeforeFailure = memory.reads.length
    memory.failures.readdir = new Error("denied")
    assert.deepEqual(await loadAllSessionStats(logger, options), zeros)
    assert.equal(memory.reads.length, readsBeforeFailure)
    assert.equal(memory.writes.length, 0)
})

test("loadAllSessionStats skips a record that throws during folding and keeps later records", async () => {
    const memory = memoryIo()
    const options = memOptions(memory)
    const dir = "/mem/dcp"
    memory.dirs.add(dir)
    const record = (tokens: unknown) =>
        JSON.stringify({
            prune: {
                tools: { t: 1 },
                messages: { byMessageId: { m: {} } },
            },
            stats: { totalPruneTokens: tokens },
        })
    memory.files.set(sessionFile(dir, "ses_before"), record(2))
    memory.files.set(sessionFile(dir, "ses_throws"), record({ toString: null }))
    memory.files.set(sessionFile(dir, "ses_after"), record(13))

    const events = { debug: [] as string[], warn: [] as string[] }
    const fakeLogger = {
        debug: (message: string) => events.debug.push(message),
        warn: (message: string) => events.warn.push(message),
    } as unknown as typeof logger

    assert.deepEqual(await loadAllSessionStats(fakeLogger, options), {
        totalTokens: 15,
        totalTools: 2,
        totalMessages: 2,
        sessionCount: 2,
    })
    assert.deepEqual(events.warn, [])
    assert.deepEqual(events.debug, ["Loaded all-time stats"])
    assert.equal(memory.reads.length, 3)
    assert.equal(memory.writes.length, 0)
})

test("loadAllSessionStats bounds concurrent reads and folds batches in listing order", async () => {
    const memory = memoryIo()
    const options = memOptions(memory)
    const dir = "/mem/dcp"
    memory.dirs.add(dir)
    const tokens = [1e16, 1, 1, 1, 1, 1, 1, 1, 1, 1]
    const paths = tokens.map((token, index) => {
        const path = sessionFile(dir, `ses_${index}`)
        memory.files.set(
            path,
            JSON.stringify({
                prune: {
                    tools: { [`tool-${index}`]: 1 },
                    messages: { byMessageId: { [`msg-${index}`]: {} } },
                },
                stats: { pruneTokenCounter: 1, totalPruneTokens: token },
            }),
        )
        return path
    })
    memory.files.set(join(dir, "notes.txt"), "ignored")
    memory.files.set(
        join(dir, "locks", "registry.json"),
        JSON.stringify({
            prune: { tools: { locked: 1 }, messages: { byMessageId: { locked: {} } } },
            stats: { pruneTokenCounter: 1, totalPruneTokens: 99 },
        }),
    )

    const gates = new Map<string, () => void>()
    const completionOrder: string[] = []
    let inFlight = 0
    let peak = 0
    let gated = true
    memory.hooks.beforeRead = (path) => {
        inFlight++
        peak = Math.max(peak, inFlight)
        if (!gated) {
            return
        }
        return new Promise<void>((resolve) => {
            gates.set(path, () => {
                gates.delete(path)
                resolve()
            })
        })
    }
    memory.hooks.afterRead = (path) => {
        completionOrder.push(path)
        inFlight--
    }
    const releaseAllGates = () => {
        for (const release of [...gates.values()]) {
            release()
        }
    }

    const scan = loadAllSessionStats(logger, options)
    try {
        const firstBatchStarted = await waitForTurns(() => gates.size >= 8)
        assert.ok(firstBatchStarted, `expected 8 reads to start, observed ${gates.size}`)
        assert.deepEqual(memory.reads, paths.slice(0, 8))
        assert.ok(peak > 1, `expected overlapping reads, saw peak ${peak}`)
        assert.ok(peak <= 8, `expected at most 8 reads in flight, saw peak ${peak}`)
        assert.equal(peak, 8)

        // Finish the first batch in reverse listing order.
        for (const path of [...paths.slice(0, 8)].reverse()) {
            gates.get(path)!()
        }
        const nextBatchStarted = await waitForTurns(() => memory.reads.length === paths.length)
        assert.ok(
            nextBatchStarted,
            `expected next batch to start, observed ${memory.reads.length} reads`,
        )
        assert.deepEqual(completionOrder, [...paths.slice(0, 8)].reverse())
        assert.deepEqual(memory.reads, paths)

        for (const path of [...paths.slice(8)].reverse()) {
            gates.get(path)!()
        }

        const stats = await scan
        assert.deepEqual(stats, {
            totalTokens: tokens.reduce((total, token) => total + token, 0),
            totalTools: 10,
            totalMessages: 10,
            sessionCount: 10,
        })
        assert.deepEqual(completionOrder, [
            ...[...paths.slice(0, 8)].reverse(),
            ...[...paths.slice(8)].reverse(),
        ])
        assert.equal(memory.reads.length, paths.length)
        assert.equal(memory.reads.includes(join(dir, "notes.txt")), false)
        assert.equal(memory.reads.includes(join(dir, "locks", "registry.json")), false)
        assert.equal(memory.writes.length, 0)
        assert.equal(inFlight, 0)
    } finally {
        gated = false
        releaseAllGates()
        await scan
    }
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
        renameSync: (oldPath, newPath) => {
            calls.push({ name: "renameSync", args: [oldPath, newPath] })
        },
        unlink: async (path) => {
            calls.push({ name: "unlink", args: [path] })
        },
        open: async (path, flags, mode) => {
            calls.push({ name: "open", args: [path, flags, mode] })
            return {
                writeFile: async (content) => {
                    calls.push({ name: "handle.writeFile", args: [content] })
                },
                stat: async () => {
                    calls.push({ name: "handle.stat", args: [] })
                    return { dev: 7, ino: 9 }
                },
                close: async () => {
                    calls.push({ name: "handle.close", args: [] })
                },
            }
        },
        stat: async (path) => {
            calls.push({ name: "stat", args: [path] })
            return { dev: 7, ino: 9 }
        },
        sleep: async (milliseconds) => {
            calls.push({ name: "sleep", args: [milliseconds] })
        },
        now: () => 100,
        host: "host-a",
        pid: 41,
        start: 7,
        randomUUID: () => "guard-token",
    })

    assert.equal(io.existsSync("/mem/file"), true)
    await io.mkdir("/mem/dir", { recursive: true })
    assert.equal(await io.readFile("/mem/file", "utf-8"), "content")
    await io.writeFile("/mem/file", "body", "utf-8")
    await io.writeFile("/mem/file", "body", "utf-8", { signal })
    assert.deepEqual(await io.readdir("/mem/dir"), ["a.json"])
    io.renameSync?.("/mem/old", "/mem/new")
    await io.unlink?.("/mem/old")
    const guard = await io.acquirePublicationGuard?.("/mem/guard", "token", signal)
    assert.deepEqual(guard, { path: "/mem/guard", dev: 7, ino: 9 })
    await io.releasePublicationGuard?.(guard!)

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
        { name: "renameSync", args: ["/mem/old", "/mem/new"] },
        { name: "unlink", args: ["/mem/old"] },
        { name: "open", args: ["/mem/guard", "wx", 0o600] },
        { name: "handle.stat", args: [] },
        {
            name: "handle.writeFile",
            args: [
                JSON.stringify({
                    host: "host-a",
                    pid: 41,
                    start: 7,
                    token: "guard-token",
                    staged: "token",
                }),
            ],
        },
        { name: "handle.close", args: [] },
        { name: "stat", args: ["/mem/guard"] },
        { name: "unlink", args: ["/mem/guard"] },
    ])
})

test("publication guard retries with an injected sleep while another writer holds it", async () => {
    let attempts = 0
    const sleeps: number[] = []
    const io = createNodeStorageIo({
        open: async (path, flags, mode) => {
            attempts += 1
            assert.equal(path, "/mem/guard")
            assert.equal(flags, "wx")
            assert.equal(mode, 0o600)
            if (attempts === 1) {
                throw Object.assign(new Error("EEXIST: held"), { code: "EEXIST" })
            }
            return {
                writeFile: async () => {},
                stat: async () => ({ dev: 1, ino: 2 }),
                close: async () => {},
            }
        },
        readFile: async () => {
            throw Object.assign(new Error("ENOENT: guard"), { code: "ENOENT" })
        },
        sleep: async (milliseconds) => {
            sleeps.push(milliseconds)
        },
        now: () => 0,
        host: "host-a",
        pid: 1,
        start: 2,
        randomUUID: () => "guard-token",
    })

    const owner = await io.acquirePublicationGuard!("/mem/guard", "token")
    assert.deepEqual(owner, { path: "/mem/guard", dev: 1, ino: 2 })
    assert.equal(attempts, 2)
    assert.deepEqual(sleeps, [5])
})

test("publication guard times out and rethrows non-contention open failures", async () => {
    let clock = 0
    const busy = createNodeStorageIo({
        open: async () => {
            throw Object.assign(new Error("EEXIST: held"), { code: "EEXIST" })
        },
        readFile: async () => {
            throw Object.assign(new Error("ENOENT: guard"), { code: "ENOENT" })
        },
        sleep: async () => {
            clock += 5_000
        },
        now: () => clock,
    })
    await assert.rejects(
        busy.acquirePublicationGuard!("/mem/guard", "token"),
        PublicationGuardTimeoutError,
    )

    const failed = createNodeStorageIo({
        open: async () => {
            throw new Error("EACCES: guard dir")
        },
        now: () => 0,
    })
    await assert.rejects(failed.acquirePublicationGuard!("/mem/guard", "token"), /EACCES/)
})

test("publication guard stops waiting when the run is cancelled", async () => {
    const controller = new AbortController()
    const io = createNodeStorageIo({
        open: async () => {
            controller.abort()
            throw Object.assign(new Error("EEXIST: held"), { code: "EEXIST" })
        },
        readFile: async () => {
            throw Object.assign(new Error("ENOENT: guard"), { code: "ENOENT" })
        },
        sleep: async () => {
            throw new Error("must not sleep after cancellation")
        },
        now: () => 0,
    })
    await assert.rejects(
        io.acquirePublicationGuard!("/mem/guard", "token", controller.signal),
        /state publication cancelled/,
    )

    const preAborted = createNodeStorageIo({
        open: async () => {
            throw new Error("must not open after cancellation")
        },
        now: () => 0,
    })
    await assert.rejects(
        preAborted.acquirePublicationGuard!("/mem/guard", "token", controller.signal),
        /state publication cancelled/,
    )
})

test("a failed guard initialization removes only the guard it created", async () => {
    for (const failing of ["writeFile", "stat"] as const) {
        const events: string[] = []
        const io = createNodeStorageIo({
            now: () => 0,
            host: "host-a",
            pid: 1,
            start: 2,
            randomUUID: () => "guard-token",
            open: async () => ({
                writeFile: async () => {
                    events.push("write")
                    if (failing === "writeFile") {
                        throw new Error("guard write failed")
                    }
                },
                stat: async () => {
                    events.push("stat")
                    if (failing === "stat") {
                        throw new Error("guard stat failed")
                    }
                    return { dev: 1, ino: 2 }
                },
                close: async () => {
                    events.push("close")
                },
            }),
            lstat: async (path) => {
                events.push(`lstat:${path}`)
                return { dev: 1, ino: 2 }
            },
            unlink: async (path) => {
                events.push(`unlink:${path}`)
            },
        })
        await assert.rejects(io.acquirePublicationGuard!("/mem/guard", "token"), /guard .* failed/)
        assert.deepEqual(
            events,
            failing === "writeFile"
                ? ["stat", "write", "close", "lstat:/mem/guard", "unlink:/mem/guard"]
                : // An unknown descriptor identity fails closed: no unlink.
                  ["stat", "close"],
        )
    }
})

test("failed guard cleanup never unlinks a path whose identity is unknown or replaced", async () => {
    for (const mode of ["lstat-mismatch", "lstat-error"] as const) {
        const events: string[] = []
        const io = createNodeStorageIo({
            now: () => 0,
            host: "host-a",
            pid: 1,
            start: 2,
            randomUUID: () => "guard-token",
            open: async () => ({
                writeFile: async () => {
                    throw new Error("guard write failed")
                },
                stat: async () => ({ dev: 1, ino: 2 }),
                close: async () => {
                    events.push("close")
                },
            }),
            lstat: async (path) => {
                events.push(`lstat:${path}`)
                if (mode === "lstat-error") {
                    throw new Error("identity unavailable")
                }
                return { dev: 3, ino: 4 }
            },
            unlink: async (path) => {
                events.push(`unlink:${path}`)
            },
        })
        await assert.rejects(
            io.acquirePublicationGuard!("/mem/guard", "token"),
            /guard write failed/,
        )
        assert.deepEqual(events, ["close", "lstat:/mem/guard"])
    }
})

test("guard close and cleanup failures never mask the creation failure", async () => {
    const events: string[] = []
    const io = createNodeStorageIo({
        now: () => 0,
        host: "host-a",
        pid: 1,
        start: 2,
        randomUUID: () => "guard-token",
        open: async () => ({
            writeFile: async () => {
                throw new Error("guard write failed")
            },
            stat: async () => ({ dev: 1, ino: 2 }),
            close: async () => {
                events.push("close")
                throw new Error("close failed")
            },
        }),
        lstat: async () => {
            events.push("lstat")
            return { dev: 1, ino: 2 }
        },
        unlink: async () => {
            events.push("unlink")
            throw new Error("cleanup unlink failed")
        },
    })
    await assert.rejects(io.acquirePublicationGuard!("/mem/guard", "token"), /guard write failed/)
    assert.deepEqual(events, ["close", "lstat", "unlink"])
})

test("a guard close failure after acquisition is swallowed", async () => {
    const io = createNodeStorageIo({
        now: () => 0,
        host: "host-a",
        pid: 1,
        start: 2,
        randomUUID: () => "guard-token",
        open: async () => ({
            writeFile: async () => {},
            stat: async () => ({ dev: 1, ino: 2 }),
            close: async () => {
                throw new Error("close failed")
            },
        }),
        lstat: async () => {
            throw new Error("must not inspect an acquired guard")
        },
        unlink: async () => {
            throw new Error("must not unlink an owned guard")
        },
    })
    const owner = await io.acquirePublicationGuard!("/mem/guard", "token")
    assert.deepEqual(owner, { path: "/mem/guard", dev: 1, ino: 2 })
})

test("publication guard reclaims a guard whose recorded owner is provably dead", async () => {
    const events: string[] = []
    let opens = 0
    const record = JSON.stringify({
        host: "host-a",
        pid: 4242,
        start: 99,
        token: "owner-token",
    })
    const io = createNodeStorageIo({
        now: () => 0,
        host: "host-a",
        pid: 1,
        start: 2,
        randomUUID: () => "new-token",
        open: async () => {
            opens += 1
            if (opens === 1) {
                throw Object.assign(new Error("EEXIST: held"), { code: "EEXIST" })
            }
            return {
                writeFile: async (content) => {
                    events.push(`write:${content}`)
                },
                stat: async () => ({ dev: 7, ino: 9 }),
                close: async () => {},
            }
        },
        readFile: async (path) => {
            events.push(`read:${path}`)
            return record
        },
        kill: (pid, signal) => {
            events.push(`kill:${pid}:${signal}`)
            throw Object.assign(new Error("no such process"), { code: "ESRCH" })
        },
        stat: async (path) => {
            events.push(`stat:${path}`)
            return { dev: 5, ino: 6 }
        },
        unlink: async (path) => {
            events.push(`unlink:${path}`)
        },
    })

    const owner = await io.acquirePublicationGuard!("/mem/guard", "staged")
    assert.deepEqual(owner, { path: "/mem/guard", dev: 7, ino: 9 })
    assert.equal(opens, 2)
    assert.deepEqual(events, [
        "read:/mem/guard",
        "kill:4242:0",
        "stat:/mem/guard",
        "read:/mem/guard",
        "stat:/mem/guard",
        "unlink:/mem/guard",
        `write:${JSON.stringify({
            host: "host-a",
            pid: 1,
            start: 2,
            token: "new-token",
            staged: "staged",
        })}`,
    ])
})

test("a live, EPERM, or unknown owner process is never stolen", async () => {
    const record = JSON.stringify({
        host: "host-a",
        pid: 4242,
        start: 99,
        token: "owner-token",
    })
    for (const mode of ["alive", "EPERM", "EINVAL"] as const) {
        let clock = 0
        const unlinks: string[] = []
        const probes: number[] = []
        const io = createNodeStorageIo({
            now: () => clock,
            host: "host-a",
            pid: 1,
            start: 2,
            open: async () => {
                throw Object.assign(new Error("EEXIST: held"), { code: "EEXIST" })
            },
            readFile: async () => record,
            kill: (pid) => {
                probes.push(pid)
                if (mode === "alive") {
                    return
                }
                throw Object.assign(new Error(mode), { code: mode })
            },
            sleep: async () => {
                clock += 5_000
            },
            stat: async () => ({ dev: 1, ino: 2 }),
            unlink: async (path) => {
                unlinks.push(path)
            },
        })
        await assert.rejects(
            io.acquirePublicationGuard!("/mem/guard", "token"),
            PublicationGuardTimeoutError,
        )
        assert.ok(probes.length >= 1, mode)
        assert.deepEqual([...new Set(probes)], [4242], mode)
        assert.deepEqual(unlinks, [], mode)
    }
})

test("a guard from another host is never reclaimed or probed", async () => {
    let clock = 0
    const probes: number[] = []
    const unlinks: string[] = []
    const io = createNodeStorageIo({
        now: () => clock,
        host: "host-a",
        pid: 1,
        start: 2,
        open: async () => {
            throw Object.assign(new Error("EEXIST: held"), { code: "EEXIST" })
        },
        readFile: async () =>
            JSON.stringify({ host: "host-b", pid: 4242, start: 99, token: "owner-token" }),
        kill: (pid) => {
            probes.push(pid)
        },
        sleep: async () => {
            clock += 5_000
        },
        stat: async () => ({ dev: 1, ino: 2 }),
        unlink: async (path) => {
            unlinks.push(path)
        },
    })
    await assert.rejects(
        io.acquirePublicationGuard!("/mem/guard", "token"),
        PublicationGuardTimeoutError,
    )
    assert.deepEqual(probes, [])
    assert.deepEqual(unlinks, [])
})

test("torn or malformed guard records fail closed", async () => {
    const malformed = [
        '{"host":"host-a","pid":',
        "null",
        JSON.stringify(7),
        JSON.stringify({ pid: 4242, start: 99, token: "owner-token" }),
        JSON.stringify({ host: "", pid: 4242, start: 99, token: "owner-token" }),
        JSON.stringify({ host: "host-a", pid: 1.5, start: 99, token: "owner-token" }),
        JSON.stringify({ host: "host-a", pid: 0, start: 99, token: "owner-token" }),
        JSON.stringify({ host: "host-a", pid: 4242, start: "99", token: "owner-token" }),
        JSON.stringify({ host: "host-a", pid: 4242, start: 99 }),
        JSON.stringify({ host: "host-a", pid: 4242, start: 99, token: "" }),
    ]
    for (const content of malformed) {
        let clock = 0
        const probes: number[] = []
        const unlinks: string[] = []
        const io = createNodeStorageIo({
            now: () => clock,
            host: "host-a",
            pid: 1,
            start: 2,
            open: async () => {
                throw Object.assign(new Error("EEXIST: held"), { code: "EEXIST" })
            },
            readFile: async () => content,
            kill: (pid) => {
                probes.push(pid)
            },
            sleep: async () => {
                clock += 5_000
            },
            stat: async () => ({ dev: 1, ino: 2 }),
            unlink: async (path) => {
                unlinks.push(path)
            },
        })
        await assert.rejects(
            io.acquirePublicationGuard!("/mem/guard", "token"),
            PublicationGuardTimeoutError,
            content,
        )
        assert.deepEqual(probes, [], content)
        assert.deepEqual(unlinks, [], content)
    }
})

test("reclaim re-reads exact guard identity immediately before the unlink", async () => {
    const record = JSON.stringify({
        host: "host-a",
        pid: 4242,
        start: 99,
        token: "owner-token",
    })
    for (const mode of [
        "read-error",
        "stat-error",
        "token-changed",
        "identity-changed",
        "unlink-error",
    ] as const) {
        let clock = 0
        let reads = 0
        let stats = 0
        let removed = false
        const io = createNodeStorageIo({
            now: () => clock,
            host: "host-a",
            pid: 1,
            start: 2,
            open: async () => {
                throw Object.assign(new Error("EEXIST: held"), { code: "EEXIST" })
            },
            readFile: async () => {
                reads += 1
                if (mode === "read-error" && reads > 1) {
                    throw new Error("read failed")
                }
                if (mode === "token-changed" && reads % 2 === 0) {
                    return JSON.stringify({
                        host: "host-a",
                        pid: 4242,
                        start: 99,
                        token: "replaced-token",
                    })
                }
                return record
            },
            kill: () => {
                throw Object.assign(new Error("gone"), { code: "ESRCH" })
            },
            stat: async () => {
                stats += 1
                if (mode === "stat-error" && stats % 2 === 1) {
                    throw new Error("stat failed")
                }
                if (mode === "identity-changed") {
                    return { dev: 1, ino: stats % 2 === 1 ? 2 : 3 }
                }
                return { dev: 1, ino: 2 }
            },
            sleep: async () => {
                clock += 5_000
            },
            unlink: async () => {
                if (mode === "unlink-error") {
                    throw new Error("unlink failed")
                }
                removed = true
            },
        })
        await assert.rejects(
            io.acquirePublicationGuard!("/mem/guard", "token"),
            PublicationGuardTimeoutError,
            mode,
        )
        assert.equal(removed, false, mode)
    }
})

test("releasing a publication guard removes only the guard this writer owns", async () => {
    const unlinked: string[] = []
    const io = createNodeStorageIo({
        stat: async (path) => {
            unlinked.push(`stat:${path}`)
            return { dev: 1, ino: 2 }
        },
        unlink: async (path) => {
            unlinked.push(`unlink:${path}`)
        },
    })
    await io.releasePublicationGuard!({ path: "/mem/guard", dev: 1, ino: 2 })
    assert.deepEqual(unlinked, ["stat:/mem/guard", "unlink:/mem/guard"])
})

test("releasing a publication guard leaves a replaced, missing, or unreadable guard untouched", async () => {
    let mode: "missing" | "read-error" | "dev" | "ino" = "missing"
    const io = createNodeStorageIo({
        stat: async () => {
            if (mode === "missing") {
                throw Object.assign(new Error("ENOENT: gone"), { code: "ENOENT" })
            }
            if (mode === "read-error") {
                throw new Error("stat failed")
            }
            return mode === "dev" ? { dev: 9, ino: 2 } : { dev: 1, ino: 9 }
        },
        unlink: async () => {
            throw new Error("must not unlink a guard this writer does not own")
        },
    })
    const owner: PublicationGuardOwner = { path: "/mem/guard", dev: 1, ino: 2 }

    await io.releasePublicationGuard!(owner)
    mode = "dev"
    await io.releasePublicationGuard!(owner)
    mode = "ino"
    await io.releasePublicationGuard!(owner)
    mode = "read-error"
    await assert.rejects(io.releasePublicationGuard!(owner), /stat failed/)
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
    assert.equal(checks, 3, "entry, temp-write boundary, and commit all recheck ownership")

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

test("a marker save refuses to publish over an unreadable record", async () => {
    const memory = memoryIo()
    const options = memOptions(memory)
    const file = sessionFile("/mem/dcp", "ses_pending_unreadable")
    // An inconclusive read must never be treated as an empty baseline: the
    // transient compress-pending save would otherwise overwrite an unknown
    // record and drop its stored manual mode, refs, and metrics.
    memory.unreadable.add(file)
    const pending = createSessionState()
    pending.sessionId = "ses_pending_unreadable"
    pending.manualMode = "compress-pending"

    await assert.rejects(
        saveSessionState(pending, logger, undefined, { ...options, throwOnError: true }),
        (error: unknown) => {
            assert.ok(error instanceof OobPublicationBlockedError)
            assert.equal(error.reason, "validation-failed")
            return true
        },
    )

    assert.equal(memory.writes.length, 0)
    assert.equal(memory.renames.length, 0)
    assert.equal(memory.files.has(file), false)
    assert.equal(memory.guards.size, 0, "the guard must be released after the refusal")
})

test("the leaf publication error keeps instanceof identity through the OOB re-export", () => {
    assert.equal(LeafOobPublicationBlockedError, OobPublicationBlockedError)
    const leaf = new LeafOobPublicationBlockedError("validation-failed")
    assert.ok(leaf instanceof OobPublicationBlockedError)
    const oob = new OobPublicationBlockedError("validation-timeout")
    assert.ok(oob instanceof LeafOobPublicationBlockedError)
    assert.equal(oob.name, "OobPublicationBlockedError")
    assert.equal(oob.reason, "validation-timeout")
})

test("a partial-adapter marker save refuses an unreadable record and keeps a readable mode", async () => {
    const memory = memoryIo()
    const partialIo: StorageIo = { ...memory.io }
    Reflect.deleteProperty(partialIo, "renameSync")
    Reflect.deleteProperty(partialIo, "unlink")
    Reflect.deleteProperty(partialIo, "acquirePublicationGuard")
    Reflect.deleteProperty(partialIo, "releasePublicationGuard")
    const options: StorageOptions = {
        baseDir: "/mem/dcp",
        io: partialIo,
        now: fixedNow,
        throwOnError: true,
    }

    // A readable record keeps its stored manual mode instead of being reduced
    // to the transient marker state.
    const file = sessionFile("/mem/dcp", "ses_pending_partial")
    memory.files.set(file, JSON.stringify(validPersisted({ manualMode: true })))
    const pending = createSessionState()
    pending.sessionId = "ses_pending_partial"
    pending.manualMode = "compress-pending"
    await saveSessionState(pending, logger, undefined, options)
    const preserved = JSON.parse(memory.files.get(file)!) as PersistedSessionState
    assert.equal(preserved.manualMode, true)

    // A record without a stored mode omits the field, matching the atomic path.
    const noModeFile = sessionFile("/mem/dcp", "ses_pending_partial_nomode")
    memory.files.set(noModeFile, JSON.stringify(validPersisted({ manualMode: undefined })))
    const noMode = createSessionState()
    noMode.sessionId = "ses_pending_partial_nomode"
    noMode.manualMode = "compress-pending"
    await saveSessionState(noMode, logger, undefined, options)
    const omitted = JSON.parse(memory.files.get(noModeFile)!) as PersistedSessionState
    assert.equal("manualMode" in omitted, false)

    // An inconclusive read must refuse before the in-place write. Without the
    // refusal the empty baseline would overwrite the unknown record.
    const before = memory.files.get(file)
    memory.unreadable.add(file)
    const writesBefore = memory.writes.length
    const renamesBefore = memory.renames.length
    await assert.rejects(
        saveSessionState(pending, logger, undefined, options),
        (error: unknown) => {
            assert.ok(error instanceof OobPublicationBlockedError)
            assert.equal(error.reason, "validation-failed")
            return true
        },
    )
    assert.equal(memory.writes.length, writesBefore)
    assert.equal(memory.renames.length, renamesBefore)
    assert.equal(memory.files.get(file), before)
})

test("saveManualModeSetting refuses an unreadable atomic record without publishing", async () => {
    const memory = memoryIo()
    const options = memOptions(memory)
    const file = sessionFile("/mem/dcp", "ses_manual_unreadable")
    memory.unreadable.add(file)
    const writesBefore = memory.writes.length
    const renamesBefore = memory.renames.length

    await assert.rejects(
        saveManualModeSetting("ses_manual_unreadable", true, logger, options),
        (error: unknown) => {
            assert.ok(error instanceof OobPublicationBlockedError)
            assert.equal(error.reason, "validation-failed")
            return true
        },
    )
    assert.equal(memory.writes.length, writesBefore)
    assert.equal(memory.renames.length, renamesBefore)
    assert.equal(memory.files.has(file), false)
    assert.equal(memory.guards.size, 0, "the guard must be released after the refusal")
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

    state.prune.messages!.byMessageId.set("m3", {
        tokenCount: 1,
        allBlockIds: [1],
        activeBlockIds: [1],
    })
    assert.equal(isMessageCompacted(state, message("m3", "user", 150, [])), true)

    state.prune.messages!.byMessageId.set("m4", {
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
    state.prune.messages!.activeBlockIds.add(1)
    state.prune.messages!.activeBlockIds.add(2)
    assert.equal(getActiveSummaryTokenUsage(state), 0)

    state.prune.messages!.blocksById.set(1, blockFixture(1, "m1", "m1", { summaryTokens: 5 }))
    state.prune.messages!.blocksById.set(2, blockFixture(2, "m2", "m2", { active: false }))
    assert.equal(getActiveSummaryTokenUsage(state), 5)
})

test("resetOnCompaction clears transient state", () => {
    const state = createSessionState()
    state.toolParameters.set("t", {} as any)
    state.prune.tools.set("t", 1)
    state.prune.messages!.byMessageId.set("m", {} as any)
    state.nudges.contextLimitAnchors.add("a")
    resetOnCompaction(state)
    assert.equal(state.toolParameters.size, 0)
    assert.equal(state.prune.tools.size, 0)
    assert.equal(state.prune.messages!.byMessageId.size, 0)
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
    await flushAsync()

    assert.equal(state.lastCompaction, 20)
    assert.equal(state.toolParameters.size, 0)
    assert.equal(memory.files.has(sessionFile("/mem/dcp", "ses_compact")), true)
})

test("ensureSessionInitialized returns early for the same session", async () => {
    const memory = memoryIo()
    const options = memOptions(memory)
    const state = createSessionState()
    state.sessionId = "ses_same"
    let calls = 0
    const baseline = await ensureSessionInitialized(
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
        options,
    )
    assert.equal(calls, 0)
    assert.equal(state.sessionId, "ses_same")
    assert.equal(baseline, undefined)
    assert.equal(memory.reads.length, 0)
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

test("ensureSessionInitialized returns the manual-mode baseline from its single read", async () => {
    const memory = memoryIo()
    const options = memOptions(memory)
    const client = { session: { get: async () => ({ data: {} }) } }
    const sessionId = "ses_snapshot"
    const file = sessionFile("/mem/dcp", sessionId)

    // A missing record: the completed read establishes no stored setting.
    const missing = createSessionState()
    assert.deepEqual(
        await ensureSessionInitialized(client, missing, sessionId, logger, [], false, options),
        { persisted: undefined },
    )
    assert.equal(memory.reads.length, 1)

    // A record without a boolean manualMode keeps the setting undefined.
    memory.files.set(file, JSON.stringify(seededPersisted(undefined)))
    memory.reads.length = 0
    const absent = createSessionState()
    assert.deepEqual(
        await ensureSessionInitialized(client, absent, sessionId, logger, [], false, options),
        { persisted: undefined },
    )
    assert.equal(absent.manualMode, false)
    assert.equal(memory.reads.length, 1)

    // Boolean settings are captured verbatim.
    memory.files.set(file, JSON.stringify(seededPersisted(true)))
    memory.reads.length = 0
    const enabled = createSessionState()
    assert.deepEqual(
        await ensureSessionInitialized(client, enabled, sessionId, logger, [], false, options),
        { persisted: true },
    )
    assert.equal(enabled.manualMode, "active")
    assert.equal(memory.reads.length, 1)

    memory.files.set(file, JSON.stringify(seededPersisted(false)))
    memory.reads.length = 0
    const disabled = createSessionState()
    assert.deepEqual(
        await ensureSessionInitialized(client, disabled, sessionId, logger, [], false, options),
        { persisted: false },
    )
    assert.equal(disabled.manualMode, false)
    assert.equal(memory.reads.length, 1)

    // An inconclusive read has no snapshot for the refresh.
    memory.unreadable.add(file)
    memory.reads.length = 0
    const unreadable = createSessionState()
    assert.equal(
        await ensureSessionInitialized(client, unreadable, sessionId, logger, [], false, options),
        undefined,
    )
    assert.equal(memory.reads.length, 1)
})

test("checkSession cold initialization reads the baseline once for baseline and refresh", async () => {
    const memory = memoryIo()
    const options = memOptions(memory)
    const client = { session: { get: async () => ({ data: {} }) } }
    const sessionId = "ses_cold_once"
    memory.files.set(sessionFile("/mem/dcp", sessionId), JSON.stringify(seededPersisted(true)))
    const state = createSessionState()
    const messages = [
        message("u1", "user", 10, [{ type: "text", text: "hi" }], { sessionID: sessionId }),
    ]

    await checkSession(client, state, logger, messages, false, options)

    assert.equal(state.sessionId, sessionId)
    assert.equal(state.manualMode, "active")
    assert.equal(memory.reads.length, 1, "baseline and refresh share one read")
})

test("ensureSessionInitialized declares the six-argument void overload first", async () => {
    const memory = memoryIo()
    const options = memOptions(memory)
    const client = { session: { get: async () => ({ data: {} }) } }
    const sessionId = "ses_overload_order"
    const file = sessionFile("/mem/dcp", sessionId)
    memory.files.set(file, JSON.stringify(seededPersisted(true)))

    // A warm six-argument call stays in memory and proves the six-argument
    // return type is exactly Promise<void>; the optional-argument baseline
    // overload must not shadow it.
    const warm = createSessionState()
    warm.sessionId = sessionId
    const sixArgResult = ensureSessionInitialized(client, warm, sessionId, logger, [], false)
    type SixArgResult = Awaited<typeof sixArgResult>
    const sixArgIsVoid: [SixArgResult] extends [void]
        ? [void] extends [SixArgResult]
            ? true
            : false
        : false = true
    assert.equal(sixArgIsVoid, true)
    assert.equal(await sixArgResult, undefined)
    assert.equal(memory.reads.length, 0)

    // The seven-argument overload keeps returning the baseline snapshot.
    const baseline: ManualModeBaseline | undefined = await ensureSessionInitialized(
        client,
        createSessionState(),
        sessionId,
        logger,
        [],
        false,
        options,
    )
    assert.deepEqual(baseline, { persisted: true })
    assert.equal(memory.reads.length, 1)
})

test("ensureSessionInitialized saves pending compression durations without a fork migration", async () => {
    const memory = memoryIo()
    const options = { ...memOptions(memory), throwOnError: true }
    const sessionId = "ses_pending_duration_apply"
    const targetFile = sessionFile("/mem/dcp", sessionId)
    memory.files.set(
        targetFile,
        JSON.stringify(
            validPersisted({
                manualMode: true,
                prune: {
                    tools: {},
                    messages: {
                        byMessageId: {},
                        blocksById: {
                            "1": blockFixture(1, "m1", "m2", {
                                compressCallId: "call-1",
                                durationMs: 0,
                            }),
                        },
                        activeBlockIds: [1],
                        activeByAnchorMessageId: { m1: 1 },
                        nextBlockId: 2,
                        nextRunId: 2,
                    },
                },
            }),
        ),
    )
    const guardedTargetReads: string[] = []
    memory.hooks.beforeRead = (path) => {
        if (path === targetFile && memory.guards.size > 0) {
            guardedTargetReads.push(path)
        }
    }
    const client = { session: { get: async () => ({ data: {} }) } }
    const state = createSessionState()
    state.compressionTiming.pendingByCallId.set("m2:call-1", {
        messageId: "m2",
        callId: "call-1",
        durationMs: 37,
    })

    const baseline = await ensureSessionInitialized(
        client,
        state,
        sessionId,
        logger,
        [],
        false,
        options,
    )

    assert.deepEqual(baseline, { persisted: true })
    assert.equal(state.manualMode, "active")
    assert.equal(state.prune.messages.blocksById.get(1)?.durationMs, 37)
    assert.equal(state.compressionTiming.pendingByCallId.size, 0)
    assert.equal(memory.reads.length, 2, "baseline + guarded revalidation only")
    assert.equal(
        memory.reads.filter((path) => path === targetFile).length,
        2,
        "a non-migrated fixture never reads a parent record",
    )
    assert.equal(guardedTargetReads.length, 1)
    assert.equal(memory.writes.length, 1)
    assert.equal(memory.renames.filter((entry) => entry.to === targetFile).length, 1)
    assert.equal(memory.guards.size, 0)
    const stored = JSON.parse(memory.files.get(targetFile)!) as PersistedSessionState
    assert.equal(stored.prune.messages!.blocksById["1"].durationMs, 37)

    // A pending duration with no matching block is present but ineligible, so
    // the non-migrated initialization does not enter the guarded save.
    const skipMemory = memoryIo()
    const skipOptions = { ...memOptions(skipMemory), throwOnError: true }
    const skipId = "ses_pending_duration_skip"
    const skipFile = sessionFile("/mem/dcp", skipId)
    skipMemory.files.set(skipFile, JSON.stringify(seededPersisted(false)))
    const skipState = createSessionState()
    skipState.compressionTiming.pendingByCallId.set("m9:call-9", {
        messageId: "m9",
        callId: "call-9",
        durationMs: 11,
    })
    const skipBaseline = await ensureSessionInitialized(
        client,
        skipState,
        skipId,
        logger,
        [],
        false,
        skipOptions,
    )
    assert.deepEqual(skipBaseline, { persisted: false })
    assert.equal(skipState.compressionTiming.pendingByCallId.size, 1)
    assert.equal(skipMemory.reads.length, 1, "only the baseline read runs")
    assert.equal(skipMemory.writes.length, 0, "ineligible pending durations write nothing")
    assert.equal(skipMemory.renames.length, 0)
    assert.equal(skipMemory.guards.size, 0)
})

test("checkSession skips the refresh read when there is no user message", async () => {
    const memory = memoryIo()
    const options = memOptions(memory)
    const state = createSessionState()
    state.sessionId = "ses_no_user_refresh"

    await checkSession({} as any, state, logger, [], true, options)

    assert.equal(state.manualMode, false)
    assert.equal(memory.reads.length, 0)
})

test("checkSession skips the refresh read while manual compression is pending", async () => {
    const memory = memoryIo()
    const options = memOptions(memory)
    const sessionId = "ses_pending_refresh"
    const state = createSessionState()
    state.sessionId = sessionId
    state.manualMode = "compress-pending"
    const messages = [
        message("u1", "user", 10, [{ type: "text", text: "hi" }], { sessionID: sessionId }),
    ]

    await checkSession({} as any, state, logger, messages, true, options)

    assert.equal(state.manualMode, "compress-pending")
    assert.equal(memory.reads.length, 0)
})

test("checkSession warm refresh still reads the persisted manual-mode setting", async () => {
    const memory = memoryIo()
    const options = memOptions(memory)
    const sessionId = "ses_warm_refresh"
    memory.files.set(sessionFile("/mem/dcp", sessionId), JSON.stringify(seededPersisted(true)))
    const state = createSessionState()
    state.sessionId = sessionId
    state.manualMode = false
    const messages = [
        message("u1", "user", 10, [{ type: "text", text: "hi" }], { sessionID: sessionId }),
    ]

    await checkSession({} as any, state, logger, messages, false, options)

    assert.equal(state.manualMode, "active")
    assert.equal(memory.reads.length, 1)
})

test("checkSession replaces a supplied baseline after re-initializing a changed session", async () => {
    const memory = memoryIo()
    const options = memOptions(memory)
    const sessionId = "ses_changed_baseline"
    memory.files.set(sessionFile("/mem/dcp", sessionId), JSON.stringify(seededPersisted(false)))
    const state = createSessionState()
    state.sessionId = "ses_previous"
    state.manualMode = "active"
    const messages = [
        message("u1", "user", 10, [{ type: "text", text: "hi" }], { sessionID: sessionId }),
    ]

    await checkSession(
        { session: { get: async () => ({ data: {} }) } },
        state,
        logger,
        messages,
        true,
        options,
        undefined,
        { persisted: true },
    )

    assert.equal(state.sessionId, sessionId)
    assert.equal(state.manualMode, false)
    assert.equal(memory.reads.length, 1)
})

test("refreshManualMode consumes a supplied baseline without reading storage", async () => {
    const memory = memoryIo()
    const options = memOptions(memory)

    const inherited = createSessionState()
    await refreshManualMode(inherited, "ses_baseline_default", logger, true, options, {
        persisted: undefined,
    })
    assert.equal(inherited.manualMode, "active")

    const enabled = createSessionState()
    await refreshManualMode(enabled, "ses_baseline_true", logger, false, options, {
        persisted: true,
    })
    assert.equal(enabled.manualMode, "active")

    const disabled = createSessionState()
    await refreshManualMode(disabled, "ses_baseline_false", logger, true, options, {
        persisted: false,
    })
    assert.equal(disabled.manualMode, false)
    assert.equal(memory.reads.length, 0)
})

test("staged loads consume the baseline snapshot without a second read", async () => {
    const memory = memoryIo()
    const options = memOptions(memory)
    const sessionId = "ses_staged_once"
    memory.files.set(sessionFile("/mem/dcp", sessionId), JSON.stringify(seededPersisted(true)))
    const client = { session: { get: async () => ({ data: {} }) } }
    const messages = [
        message("u1", "user", 10, [{ type: "text", text: "hi" }], { sessionID: sessionId }),
    ]

    const staged = await stageSessionState(
        client,
        sessionId,
        logger,
        messages,
        false,
        false,
        options,
    )
    assert.equal(staged.kind, "staged")
    if (staged.kind !== "staged") return
    assert.deepEqual(staged.manualModeBaseline, { persisted: true })
    assert.equal(memory.reads.length, 1)

    await checkSession(
        client,
        staged.state,
        logger,
        messages,
        false,
        options,
        undefined,
        staged.manualModeBaseline,
    )
    assert.equal(staged.state.manualMode, "active")
    assert.equal(memory.reads.length, 1, "the staged refresh consumes the staged snapshot")

    // A staged record without a boolean setting carries an undefined snapshot.
    const absentId = "ses_staged_absent"
    memory.files.set(sessionFile("/mem/dcp", absentId), JSON.stringify(seededPersisted(undefined)))
    memory.reads.length = 0
    const absentMessages = [
        message("u2", "user", 10, [{ type: "text", text: "hi" }], { sessionID: absentId }),
    ]
    const absent = await stageSessionState(
        client,
        absentId,
        logger,
        absentMessages,
        true,
        false,
        options,
    )
    assert.equal(absent.kind, "staged")
    if (absent.kind !== "staged") return
    assert.deepEqual(absent.manualModeBaseline, { persisted: undefined })
    assert.equal(absent.state.manualMode, "active")
    assert.equal(memory.reads.length, 1)
})

test("fork-migration initialization keeps one guarded target read and refuses a moved baseline", async () => {
    const parentPersisted = validPersisted({
        manualMode: true,
        prune: {
            tools: { "parent-tool": 1 },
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
    })
    const parentMessages = [
        message("p1", "user", 10, [{ type: "text", text: "hi" }]),
        message("p2", "assistant", 20, [{ type: "step-start" }]),
    ]
    const forkMessagesFor = (sessionId: string) => [
        message("f1", "user", 10, [{ type: "text", text: "hi" }], { sessionID: sessionId }),
        message("f2", "assistant", 20, [{ type: "step-start" }], { sessionID: sessionId }),
    ]
    const setupMigration = (
        memory: MemoryIo,
        sessionId: string,
        parentId: string,
        mutateBaseline?: (file: string) => void,
    ) => {
        const options = memOptions(memory)
        const targetFile = sessionFile("/mem/dcp", sessionId)
        // An empty own record lets the baseline read attempt fork migration.
        memory.files.set(targetFile, JSON.stringify(validPersisted({ manualMode: false })))
        memory.files.set(sessionFile("/mem/dcp", parentId), JSON.stringify(parentPersisted))
        const guardedTargetReads: string[] = []
        memory.hooks.beforeRead = (path) => {
            if (path === targetFile && memory.guards.size > 0) {
                guardedTargetReads.push(path)
            }
        }
        if (mutateBaseline) {
            memory.hooks.afterGuardAcquire = () => mutateBaseline(targetFile)
        }
        const client = {
            session: {
                get: async () => ({ data: { fork: { sessionID: parentId } } }),
                messages: async () => ({ data: parentMessages }),
            },
        }
        return { options, targetFile, guardedTargetReads, client }
    }

    // The target baseline is read once and revalidated once under the guard:
    // the duplicate refresh read is gone (3 -> 2 target reads).
    const memory = memoryIo()
    const success = setupMigration(memory, "ses_fork_guard_ok", "ses_fork_guard_ok_parent")
    const successMessages = forkMessagesFor("ses_fork_guard_ok")
    const successState = createSessionState()
    const successBaseline = await ensureSessionInitialized(
        success.client,
        successState,
        "ses_fork_guard_ok",
        logger,
        successMessages,
        false,
        success.options,
    )
    assert.equal(successBaseline?.persisted, true)
    assert.equal(successState.manualMode, "active")
    assert.equal(
        memory.reads.filter((path) => path === success.targetFile).length,
        2,
        "baseline + guarded revalidation only",
    )
    assert.equal(success.guardedTargetReads.length, 1)
    assert.equal(memory.renames.filter((entry) => entry.to === success.targetFile).length, 1)
    assert.equal(memory.guards.size, 0)

    // A concurrent publisher commits after guard acquisition: the guarded
    // re-read still happens, sees the moved baseline, and refuses the write.
    const refusalMemory = memoryIo()
    const external = JSON.stringify(
        validPersisted({
            manualMode: false,
            stats: { pruneTokenCounter: 0, totalPruneTokens: 777 },
        }),
    )
    const refusal = setupMigration(
        refusalMemory,
        "ses_fork_guard_refusal",
        "ses_fork_guard_refusal_parent",
        (file) => refusalMemory.files.set(file, external),
    )
    const refusalState = createSessionState()
    await ensureSessionInitialized(
        refusal.client,
        refusalState,
        "ses_fork_guard_refusal",
        logger,
        forkMessagesFor("ses_fork_guard_refusal"),
        false,
        refusal.options,
    )
    assert.equal(refusalState.manualMode, "active")
    assert.equal(refusalMemory.files.get(refusal.targetFile), external)
    assert.equal(
        refusalMemory.reads.filter((path) => path === refusal.targetFile).length,
        2,
        "baseline + guarded revalidation only",
    )
    assert.equal(refusal.guardedTargetReads.length, 1)
    assert.equal(refusalMemory.writes.length, 0, "the refused migration stages no write")
    assert.equal(refusalMemory.renames.length, 0, "the refused migration renames nothing")
    assert.equal(refusalMemory.guards.size, 0)
})

test("staged fork migration keeps its guarded read and refuses a moved baseline", async () => {
    const parentPersisted = validPersisted({
        manualMode: true,
        prune: {
            tools: { "parent-tool": 1 },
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
    })
    const parentMessages = [
        message("p1", "user", 10, [{ type: "text", text: "hi" }]),
        message("p2", "assistant", 20, [{ type: "step-start" }]),
    ]
    const forkMessagesFor = (sessionId: string) => [
        message("f1", "user", 10, [{ type: "text", text: "hi" }], { sessionID: sessionId }),
        message("f2", "assistant", 20, [{ type: "step-start" }], { sessionID: sessionId }),
    ]
    const setupStagedMigration = (
        memory: MemoryIo,
        sessionId: string,
        parentId: string,
        mutateBaseline?: (file: string) => void,
    ) => {
        const options = { ...memOptions(memory), throwOnError: true }
        const targetFile = sessionFile("/mem/dcp", sessionId)
        // An empty own record lets the staged baseline read attempt migration.
        memory.files.set(targetFile, JSON.stringify(validPersisted({ manualMode: false })))
        memory.files.set(sessionFile("/mem/dcp", parentId), JSON.stringify(parentPersisted))
        const guardedTargetReads: string[] = []
        memory.hooks.beforeRead = (path) => {
            if (path === targetFile && memory.guards.size > 0) {
                guardedTargetReads.push(path)
            }
        }
        if (mutateBaseline) {
            memory.hooks.afterGuardAcquire = () => mutateBaseline(targetFile)
        }
        const client = {
            session: {
                get: async () => ({ data: { fork: { sessionID: parentId } } }),
                messages: async () => ({ data: parentMessages }),
            },
        }
        return { options, targetFile, guardedTargetReads, client }
    }

    const memory = memoryIo()
    const success = setupStagedMigration(
        memory,
        "ses_staged_fork_guard_ok",
        "ses_staged_fork_guard_ok_parent",
    )
    const successMessages = forkMessagesFor("ses_staged_fork_guard_ok")
    const staged = await stageSessionState(
        success.client,
        "ses_staged_fork_guard_ok",
        logger,
        successMessages,
        false,
        false,
        success.options,
    )
    assert.equal(staged.kind, "staged")
    if (staged.kind !== "staged") return
    assert.equal(staged.needsSave, true)
    assert.deepEqual(staged.manualModeBaseline, { persisted: true })
    await saveSessionState(staged.state, logger, undefined, {
        ...success.options,
        expectedPersistedBaseline: { token: staged.baselineToken },
    })
    await checkSession(
        success.client,
        staged.state,
        logger,
        successMessages,
        false,
        success.options,
        undefined,
        staged.manualModeBaseline,
    )
    assert.equal(staged.state.manualMode, "active")
    assert.equal(
        memory.reads.filter((path) => path === success.targetFile).length,
        2,
        "baseline + guarded revalidation only",
    )
    assert.equal(success.guardedTargetReads.length, 1)
    assert.equal(memory.renames.filter((entry) => entry.to === success.targetFile).length, 1)
    assert.equal(memory.guards.size, 0)

    const refusalMemory = memoryIo()
    const external = JSON.stringify(
        validPersisted({
            manualMode: false,
            stats: { pruneTokenCounter: 0, totalPruneTokens: 777 },
        }),
    )
    const refusal = setupStagedMigration(
        refusalMemory,
        "ses_staged_fork_guard_refusal",
        "ses_staged_fork_guard_refusal_parent",
        (file) => refusalMemory.files.set(file, external),
    )
    const stagedRefusal = await stageSessionState(
        refusal.client,
        "ses_staged_fork_guard_refusal",
        logger,
        forkMessagesFor("ses_staged_fork_guard_refusal"),
        false,
        false,
        refusal.options,
    )
    assert.equal(stagedRefusal.kind, "staged")
    if (stagedRefusal.kind !== "staged") return
    await assert.rejects(
        saveSessionState(stagedRefusal.state, logger, undefined, {
            ...refusal.options,
            expectedPersistedBaseline: { token: stagedRefusal.baselineToken },
        }),
        (error: unknown) => {
            assert.ok(error instanceof PersistedBaselineChangedError)
            assert.equal(error.reason, "changed")
            return true
        },
    )
    assert.equal(refusalMemory.files.get(refusal.targetFile), external)
    assert.equal(refusal.guardedTargetReads.length, 1)
    assert.equal(
        refusalMemory.reads.filter((path) => path === refusal.targetFile).length,
        2,
        "baseline + guarded revalidation only",
    )
    assert.equal(refusalMemory.writes.length, 0, "the refused migration stages no write")
    assert.equal(refusalMemory.renames.length, 0, "the refused migration renames nothing")
    assert.equal(refusalMemory.guards.size, 0)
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
                    x: {
                        blockId: 3,
                        anchorMessageId: "unknown",
                        compressMessageId: "m1",
                    } as any,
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
    assert.equal(state.prune.messages!.byMessageId.f1?.tokenCount, 5)
    assert.deepEqual(state.prune.messages!.byMessageId.f1?.allBlockIds, [1, 2])
    assert.deepEqual(state.prune.messages!.byMessageId.f1?.activeBlockIds, [1])
    assert.equal(state.prune.messages!.byMessageId.f2?.allBlockIds.length, 1)
    assert.equal(state.prune.messages!.byMessageId.f3, undefined)

    const first = state.prune.messages!.blocksById["1"]
    assert.deepEqual(first.directMessageIds, ["f1"])
    assert.deepEqual(first.effectiveMessageIds, ["f1", "f3"])
    assert.deepEqual(first.directToolIds, ["tool1"])
    assert.deepEqual(first.effectiveToolIds, [])
    assert.deepEqual(first.includedBlockIds, [1, 2])
    assert.deepEqual(first.consumedBlockIds, [2])
    assert.deepEqual(first.parentBlockIds, [])
    assert.equal(first.deactivatedByBlockId, undefined)

    assert.equal(state.prune.messages!.blocksById["4"].active, false)
    assert.equal(state.prune.messages!.blocksById["5"].deactivatedByBlockId, 1)
    assert.equal(state.prune.messages!.blocksById["2"].active, false)

    assert.deepEqual(state.prune.messages!.activeBlockIds, [1, 5])
    assert.deepEqual(state.prune.messages!.activeByAnchorMessageId, { f1: 5 })
    assert.equal(state.prune.messages!.nextBlockId, 6)
    assert.equal(state.prune.messages!.nextRunId, 6)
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
    assert.deepEqual(result.state.prune.messages!.blocksById["1"].includedBlockIds, [])
    assert.deepEqual(result.state.prune.messages!.byMessageId.f1?.allBlockIds, [])
    assert.equal(result.state.prune.messages!.byMessageId.f1?.tokenCount, 0)
    assert.equal(result.state.prune.messages!.byMessageId.f2?.activeBlockIds.length, 0)
    assert.equal(result.state.prune.messages!.blocksById["1"].blockId, 1)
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
    assert.equal(result.state.prune.messages!.nextRunId, 1)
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

function deferred(): { promise: Promise<void>; resolve: () => void } {
    let resolve!: () => void
    const promise = new Promise<void>((done) => {
        resolve = done
    })
    return { promise, resolve }
}

/** Signal seam that records every abort observation persistence makes. */
function observedSignal(controller: AbortController, events: string[]): AbortSignal {
    return {
        get aborted() {
            events.push("abort")
            return controller.signal.aborted
        },
    } as AbortSignal
}

function recordingLogger(): {
    logger: Logger
    entries: Array<{ level: string; message: string; data?: any }>
} {
    const entries: Array<{ level: string; message: string; data?: any }> = []
    const record = (level: string) => (message: string, data?: any) => {
        entries.push({ level, message, data })
    }
    const logger = {
        info: record("info"),
        debug: record("debug"),
        warn: record("warn"),
        error: record("error"),
    } as unknown as Logger
    return { logger, entries }
}

async function seedSession(memory: MemoryIo, sessionId: string, tokens = 1) {
    const options: StorageOptions = {
        ...memOptions(memory),
        throwOnError: true,
        publicationId: `seed-${sessionId}`,
    }
    await saveSessionState(stagedState(sessionId, tokens), logger, undefined, options)
    return options
}

test("staged publication writes under a unique attributed temp and renames once", async () => {
    const memory = memoryIo()
    const events: string[] = []
    const controller = new AbortController()
    const options: StorageOptions = {
        ...memOptions(memory),
        publicationId: "run-1",
        randomUUID: () => "11111111-1111-4111-8111-111111111111",
        signal: observedSignal(controller, events),
        assertOwnership: () => events.push("fence"),
    }
    memory.hooks.beforeWrite = (path): void => {
        events.push("write")
        assert.match(path, /\/mem\/dcp\/ses_staged\.json\.tmp-run-1-[0-9a-f-]+$/)
    }
    const acquire = memory.io.acquirePublicationGuard!
    memory.io.acquirePublicationGuard = async (path, token, signal) => {
        events.push("guard")
        return acquire(path, token, signal)
    }
    const renameSync = memory.io.renameSync!
    memory.io.renameSync = (from, to) => {
        events.push("rename")
        // The guard must still be held while the synchronous swap executes.
        assert.equal(memory.guards.size, 1)
        renameSync(from, to)
    }
    const release = memory.io.releasePublicationGuard!
    memory.io.releasePublicationGuard = async (owner) => {
        events.push("release")
        await release(owner)
    }

    await saveSessionState(stagedState("ses_staged", 7), logger, undefined, options)

    const file = sessionFile("/mem/dcp", "ses_staged")
    assert.equal(memory.renames.length, 1)
    assert.equal(memory.renames[0].to, file)
    assert.deepEqual(tempFiles(memory), [])
    assert.equal(memory.guards.size, 0)
    assert.equal(
        (JSON.parse(memory.files.get(file)!) as PersistedSessionState).stats.totalPruneTokens,
        7,
    )
    // The run id is attribution; the nonce makes the attempt unique.
    assert.equal(memory.writes[0], `${file}.tmp-run-1-11111111-1111-4111-8111-111111111111`)
    // Cancellation is observed before the temp exists, after staging, and
    // inside the guard; the ownership fence runs inside the guard and again
    // at the temp-write boundary.
    assert.deepEqual(events, [
        "fence",
        "abort",
        "fence",
        "abort",
        "write",
        "abort",
        "guard",
        "fence",
        "abort",
        "rename",
        "release",
    ])
    // The guard is released only after the swap has settled.
    assert.ok(events.indexOf("release") > events.indexOf("rename"))
})

test(
    "overlapping publications of one run stage distinct temps and never interfere",
    { timeout: 5000 },
    async () => {
        const memory = memoryIo()
        const bothStaging = deferred()
        let staged = 0
        memory.hooks.beforeWrite = async (): Promise<void> => {
            staged += 1
            if (staged === 2) {
                bothStaging.resolve()
            }
            await bothStaging.promise
        }
        const options: StorageOptions = {
            ...memOptions(memory),
            publicationId: "run-overlap",
            throwOnError: true,
        }

        await Promise.all([
            saveSessionState(stagedState("ses_overlap", 11), logger, undefined, options),
            saveSessionState(stagedState("ses_overlap", 22), logger, undefined, options),
        ])

        assert.equal(memory.writes.length, 2)
        assert.equal(new Set(memory.writes).size, 2)
        for (const stagedPath of memory.writes) {
            assert.match(stagedPath, /\/mem\/dcp\/ses_overlap\.json\.tmp-run-overlap-[0-9a-f-]+$/)
        }
        const file = sessionFile("/mem/dcp", "ses_overlap")
        const persisted = JSON.parse(memory.files.get(file)!) as PersistedSessionState
        assert.ok([11, 22].includes(persisted.stats.totalPruneTokens))
        assert.equal(memory.renames.length, 2)
        assert.deepEqual(tempFiles(memory), [])
        assert.deepEqual(memory.unlinks, [])
        assert.equal(memory.guards.size, 0)
    },
)

test("a failed staged write never exposes a partial prefix on the authoritative file", async () => {
    const memory = memoryIo()
    const options = await seedSession(memory, "ses_torn", 1)
    const file = sessionFile("/mem/dcp", "ses_torn")
    const before = memory.files.get(file)!
    assert.doesNotThrow(() => JSON.parse(before))

    memory.failures.writeFile = new Error("disk full")
    memory.partialWriteBeforeFailure = true
    let intended: string | undefined
    memory.hooks.beforeWrite = (path, content): void => {
        if (path !== file) {
            intended = content
        }
    }
    let observedPartial: string | undefined
    memory.hooks.beforeUnlink = (path): void => {
        if (path.startsWith(`${file}.tmp-`)) {
            observedPartial = memory.files.get(path)
        }
    }
    await assert.rejects(
        () => saveSessionState(stagedState("ses_torn", 2), logger, undefined, options),
        /disk full/,
    )

    const stagedPath = memory.writes[1]
    assert.notEqual(stagedPath, file)
    assert.match(stagedPath, /\/mem\/dcp\/ses_torn\.json\.tmp-seed-ses_torn-/)
    // The fake actually left a partial JSON prefix in the temp file before
    // rejecting; the cleanup observed it and removed the whole temp.
    assert.ok(intended)
    assert.ok(observedPartial)
    assert.equal(observedPartial, memory.partialWrites[0].content)
    assert.ok(observedPartial.length > 0)
    assert.ok(observedPartial.length < intended.length)
    assert.ok(intended.startsWith(observedPartial))
    assert.throws(() => JSON.parse(observedPartial!))
    assert.equal(memory.files.get(file), before)
    assert.equal(memory.files.has(stagedPath), false)
    // Only the seed publication renamed; the torn write never attempted one.
    assert.equal(memory.renames.length, 1)
})

test("a rename failure attempts one rename and unlinks the staged path with the original error", async () => {
    const memory = memoryIo()
    const options = await seedSession(memory, "ses_rename", 1)
    const file = sessionFile("/mem/dcp", "ses_rename")
    const before = memory.files.get(file)

    const renameError = new Error("EXDEV")
    memory.failures.rename = renameError
    await assert.rejects(
        () => saveSessionState(stagedState("ses_rename", 2), logger, undefined, options),
        (error) => {
            // The exact original error object is rethrown, not a copy.
            assert.equal(error, renameError)
            return true
        },
    )

    assert.equal(memory.renames.length, 2)
    const failed = memory.renames[1]
    assert.equal(failed.to, file)
    assert.match(failed.from, /\.tmp-seed-ses_rename-/)
    assert.deepEqual(memory.unlinks, [failed.from])
    assert.equal(memory.files.has(failed.from), false)
    assert.equal(memory.files.get(file), before)
    assert.equal(memory.guards.size, 0)
})

test("losing ownership while staging is pending never renames", async () => {
    const memory = memoryIo()
    const base = await seedSession(memory, "ses_owner", 1)
    const file = sessionFile("/mem/dcp", "ses_owner")
    const before = memory.files.get(file)

    const writeEntered = deferred()
    const releaseWrite = deferred()
    memory.hooks.beforeWrite = async (): Promise<void> => {
        writeEntered.resolve()
        await releaseWrite.promise
    }
    let owned = true
    let checks = 0
    const options: StorageOptions = {
        ...base,
        publicationId: "run-owner",
        assertOwnership: () => {
            checks += 1
            if (!owned) {
                throw new Error("ownership lost")
            }
        },
    }

    const savePromise = saveSessionState(stagedState("ses_owner", 2), logger, undefined, options)
    await writeEntered.promise
    owned = false
    releaseWrite.resolve()
    await assert.rejects(savePromise, /ownership lost/)

    assert.equal(checks, 3)
    assert.equal(memory.renames.length, 1)
    assert.deepEqual(memory.unlinks, [memory.writes[1]])
    assert.equal(memory.files.has(memory.writes[1]), false)
    assert.equal(memory.files.get(file), before)
    assert.equal(memory.guards.size, 0)
})

test("a revoked run writes no temp file before the commit fence can refuse it", async () => {
    const memory = memoryIo()
    let checks = 0
    await assert.rejects(
        saveSessionState(stagedState("ses_revoked_temp", 1), logger, undefined, {
            ...memOptions(memory),
            throwOnError: true,
            assertOwnership: () => {
                checks += 1
                if (checks > 1) {
                    throw new Error("ownership revoked")
                }
            },
        }),
        /ownership revoked/,
    )

    assert.equal(checks, 2, "the temp-write boundary must recheck ownership")
    assert.deepEqual(memory.writes, [], "a revoked run must not stage a temp file")
    assert.deepEqual(memory.renames, [])
})

test("a cancelled publication never renames and removes only its own temp", async () => {
    const memory = memoryIo()
    const base = await seedSession(memory, "ses_abort", 1)
    const file = sessionFile("/mem/dcp", "ses_abort")
    const before = memory.files.get(file)

    const writeEntered = deferred()
    const releaseWrite = deferred()
    memory.hooks.beforeWrite = async (): Promise<void> => {
        writeEntered.resolve()
        await releaseWrite.promise
    }
    const controller = new AbortController()
    const options: StorageOptions = {
        ...base,
        publicationId: "run-abort",
        signal: controller.signal,
    }

    const savePromise = saveSessionState(stagedState("ses_abort", 2), logger, undefined, options)
    await writeEntered.promise
    controller.abort()
    releaseWrite.resolve()
    await assert.rejects(savePromise, /state publication cancelled/)

    assert.equal(memory.renames.length, 1)
    assert.deepEqual(memory.unlinks, [memory.writes[1]])
    assert.equal(memory.files.has(memory.writes[1]), false)
    assert.equal(memory.files.get(file), before)
    assert.equal(memory.guards.size, 0)
})

test("cancellation while waiting for the publication guard never renames", async () => {
    const memory = memoryIo()
    const file = sessionFile("/mem/dcp", "ses_guard_abort")
    const guardPath = `${file}.publish-guard`
    const holder = await memory.io.acquirePublicationGuard!(guardPath, "holder")
    const secondWaiting = deferred()
    memory.hooks.beforeGuardAcquire = (): void => {
        secondWaiting.resolve()
    }
    const controller = new AbortController()

    const second = saveSessionState(stagedState("ses_guard_abort", 2), logger, undefined, {
        ...memOptions(memory),
        publicationId: "run-second",
        throwOnError: true,
        signal: controller.signal,
    })
    await secondWaiting.promise
    controller.abort()
    await memory.io.releasePublicationGuard!(holder)

    await assert.rejects(second, /state publication cancelled/)

    assert.deepEqual(memory.renames, [])
    assert.deepEqual(memory.unlinks, [memory.writes[0]])
    assert.equal(memory.files.has(memory.writes[0]), false)
    assert.equal(memory.files.has(file), false)
    assert.equal(memory.guards.size, 0)
})

test("a pre-cancelled publication creates no temp file or directory", async () => {
    const memory = memoryIo()
    const controller = new AbortController()
    controller.abort()

    await assert.rejects(
        saveSessionState(stagedState("ses_pre_cancel", 1), logger, undefined, {
            ...memOptions(memory),
            throwOnError: true,
            signal: controller.signal,
        }),
        /state publication cancelled/,
    )

    assert.deepEqual(memory.writes, [])
    assert.deepEqual(memory.renames, [])
    assert.equal(memory.dirs.size, 0)
})

test("a pre-cancelled save resolves the default adapter without touching the disk", async () => {
    const controller = new AbortController()
    controller.abort()

    await assert.rejects(
        saveSessionState(stagedState("ses_default_pre_cancel", 1), logger, undefined, {
            baseDir: "/virtual/dcp-never-created",
            throwOnError: true,
            signal: controller.signal,
        }),
        /state publication cancelled/,
    )
})

test("a blocked publication guard fails closed and removes the staged file", async () => {
    const memory = memoryIo()
    const options = await seedSession(memory, "ses_busy", 1)
    const file = sessionFile("/mem/dcp", "ses_busy")
    const before = memory.files.get(file)

    memory.failures.guardAcquire = new PublicationGuardTimeoutError(
        "/mem/dcp/ses_busy.json.publish-guard",
    )
    await assert.rejects(
        () => saveSessionState(stagedState("ses_busy", 2), logger, undefined, options),
        /publication guard/,
    )

    assert.equal(memory.renames.length, 1)
    assert.deepEqual(memory.unlinks, [memory.writes[1]])
    assert.equal(memory.files.has(memory.writes[1]), false)
    assert.equal(memory.files.get(file), before)
})

test("a cleanup unlink failure is logged and the original rename error survives", async () => {
    const memory = memoryIo()
    const options = await seedSession(memory, "ses_cleanup", 1)
    const file = sessionFile("/mem/dcp", "ses_cleanup")
    const before = memory.files.get(file)

    memory.failures.rename = new Error("EXDEV")
    memory.failures.unlink = new Error("EPERM")
    const { logger: testLogger, entries } = recordingLogger()
    await assert.rejects(
        () => saveSessionState(stagedState("ses_cleanup", 2), testLogger, undefined, options),
        /EXDEV/,
    )

    const stagedPath = memory.writes[1]
    assert.deepEqual(memory.unlinks, [stagedPath])
    assert.equal(memory.files.has(stagedPath), true)
    assert.equal(memory.files.get(file), before)
    const cleanupLog = entries.filter(
        (entry) =>
            entry.level === "debug" && entry.message === "Failed to remove a staged session file",
    )
    assert.equal(cleanupLog.length, 1)
    assert.match(String(cleanupLog[0].data.error), /EPERM/)
})

test("a publication-guard release failure is logged without failing the save", async () => {
    const memory = memoryIo()
    memory.failures.guardRelease = new Error("guard unlink failed")
    const { logger: testLogger, entries } = recordingLogger()

    await saveSessionState(stagedState("ses_release", 6), testLogger, undefined, {
        ...memOptions(memory),
        publicationId: "run-release",
    })

    const file = sessionFile("/mem/dcp", "ses_release")
    assert.equal(memory.renames.length, 1)
    assert.equal(
        (JSON.parse(memory.files.get(file)!) as PersistedSessionState).stats.totalPruneTokens,
        6,
    )
    assert.deepEqual(tempFiles(memory), [])
    const releaseLog = entries.filter(
        (entry) =>
            entry.level === "debug" &&
            entry.message === "Failed to release the session publication guard",
    )
    assert.equal(releaseLog.length, 1)
    assert.match(String(releaseLog[0].data.error), /guard unlink failed/)
})

test("atomic adapter selection requires the raw adapter to provide every capability", () => {
    const memory = memoryIo()
    // No injected adapter: the complete Node adapter is eligible.
    assert.equal(selectAtomicStorageIo(undefined, memory.io), memory.io)

    const partial: StorageIo = { ...memory.io }
    Reflect.deleteProperty(partial, "unlink")
    assert.equal(selectAtomicStorageIo(undefined, partial), null)
    // An injected adapter is never completed with Node capabilities.
    assert.equal(selectAtomicStorageIo({ io: partial }, memory.io), null)
    assert.equal(selectAtomicStorageIo({ defaultIo: partial }, memory.io), null)
    assert.equal(selectAtomicStorageIo({ io: memory.io }, memory.io), memory.io)
    assert.equal(selectAtomicStorageIo({ defaultIo: memory.io }, memory.io), memory.io)
})

test("a failed commit under the guard discards the temp and releases the guard", async () => {
    const memory = memoryIo()
    const sessionId = "ses_locked_fail"
    await seedSession(memory, sessionId, 1)
    const file = sessionFile("/mem/dcp", sessionId)
    const before = memory.files.get(file)
    const renameError = new Error("EDQUOT")
    memory.failures.rename = renameError

    await assert.rejects(
        saveManualModeSetting(sessionId, true, logger, {
            ...memOptions(memory),
            publicationId: "run-locked-fail",
            assertOwnership: () => {},
        }),
        (error) => {
            assert.equal(error, renameError)
            return true
        },
    )

    const stagedPath = memory.writes.at(-1)!
    assert.match(stagedPath, /\.tmp-run-locked-fail-/)
    assert.deepEqual(memory.unlinks, [stagedPath])
    assert.equal(memory.files.has(stagedPath), false)
    assert.equal(memory.files.get(file), before)
    assert.equal(memory.guards.size, 0)
})

test("adapters with omitted atomic capabilities fall back to one in-place write", async () => {
    const capabilities = [
        "renameSync",
        "unlink",
        "acquirePublicationGuard",
        "releasePublicationGuard",
    ] as const

    for (const surface of ["io", "defaultIo"] as const) {
        for (const capability of capabilities) {
            const memory = memoryIo()
            // Omit the key entirely: a partial adapter must not inherit the
            // real Node capability through the adapter merge.
            const injected: StorageIo = { ...memory.io }
            Reflect.deleteProperty(injected, capability)
            const sessionId = `ses_direct_${surface}_${capability}`
            let checks = 0
            const common = {
                baseDir: "/mem/dcp",
                now: () => FIXED_NOW,
                assertOwnership: () => {
                    checks += 1
                },
            }
            const options: StorageOptions =
                surface === "io" ? { ...common, io: injected } : { ...common, defaultIo: injected }

            await saveSessionState(stagedState(sessionId, 3), logger, undefined, options)

            const file = sessionFile("/mem/dcp", sessionId)
            const label = `${surface}:${capability}`
            assert.deepEqual(memory.writes, [file], label)
            assert.deepEqual(memory.renames, [], label)
            assert.deepEqual(memory.unlinks, [], label)
            assert.equal(memory.guards.size, 0, label)
            assert.equal(checks, 2, label)
            assert.equal(
                (JSON.parse(memory.files.get(file)!) as PersistedSessionState).stats
                    .totalPruneTokens,
                3,
                label,
            )
        }
    }
})

test("the default adapter selection is injectable for unit coverage", async () => {
    const atomicMemory = memoryIo()
    await saveSessionState(stagedState("ses_default", 4), logger, undefined, {
        baseDir: "/mem/dcp",
        now: () => FIXED_NOW,
        defaultIo: atomicMemory.io,
    })
    const atomicFile = sessionFile("/mem/dcp", "ses_default")
    assert.equal(atomicMemory.renames.length, 1)
    assert.deepEqual(tempFiles(atomicMemory), [])
    assert.equal(
        (JSON.parse(atomicMemory.files.get(atomicFile)!) as PersistedSessionState).stats
            .totalPruneTokens,
        4,
    )

    const directMemory = memoryIo()
    const directIo: StorageIo = { ...directMemory.io }
    Reflect.deleteProperty(directIo, "renameSync")
    Reflect.deleteProperty(directIo, "unlink")
    await saveSessionState(stagedState("ses_default_direct", 5), logger, undefined, {
        baseDir: "/mem/dcp",
        now: () => FIXED_NOW,
        defaultIo: directIo,
    })
    const directFile = sessionFile("/mem/dcp", "ses_default_direct")
    assert.deepEqual(directMemory.writes, [directFile])
    assert.deepEqual(directMemory.renames, [])
    assert.deepEqual(directMemory.unlinks, [])
    assert.equal(directMemory.guards.size, 0)
    assert.equal(
        (JSON.parse(directMemory.files.get(directFile)!) as PersistedSessionState).stats
            .totalPruneTokens,
        5,
    )
})

test("publication nonces come from the injected UUID source, not a process counter", async () => {
    const nonces = ["22222222-2222-4222-8222-222222222222", "33333333-3333-4333-8333-333333333333"]

    for (const [index, nonce] of nonces.entries()) {
        const memory = memoryIo()
        const sessionId = `ses_uuid_${index}`
        await saveSessionState(stagedState(sessionId, 1), logger, undefined, {
            ...memOptions(memory),
            publicationId: "run-uuid",
            randomUUID: () => nonce,
        })

        const file = sessionFile("/mem/dcp", sessionId)
        assert.equal(memory.writes[0], `${file}.tmp-run-uuid-${nonce}`)
        assert.equal(memory.renames[0].from, `${file}.tmp-run-uuid-${nonce}`)
    }

    // Independent storage instances must not share a process-local counter.
    assert.notEqual(nonces[0], nonces[1])
})

test("cancellation dispatched at the commit check cannot interleave with the swap", async () => {
    const memory = memoryIo()
    const base = await seedSession(memory, "ses_dispatch", 1)
    const file = sessionFile("/mem/dcp", "ses_dispatch")
    const controller = new AbortController()
    const events: string[] = []
    let checks = 0

    const renameSync = memory.io.renameSync!
    memory.io.renameSync = (from, to) => {
        events.push("swap")
        assert.equal(controller.signal.aborted, false)
        renameSync(from, to)
    }

    await saveSessionState(stagedState("ses_dispatch", 2), logger, undefined, {
        ...base,
        publicationId: "run-dispatch",
        signal: controller.signal,
        assertOwnership: () => {
            checks += 1
            if (checks === 3) {
                events.push("fence")
                // Dispatch an abort at the first real yield point. Both the
                // re-check and the swap are synchronous, so it must land only
                // after the swap has settled.
                queueMicrotask(() => {
                    events.push("abort-dispatch")
                    controller.abort()
                })
            }
        },
    })

    assert.deepEqual(events, ["fence", "swap", "abort-dispatch"])
    assert.equal(controller.signal.aborted, true)
    assert.equal(
        (JSON.parse(memory.files.get(file)!) as PersistedSessionState).stats.totalPruneTokens,
        2,
    )
})

test("a manual toggle and a concurrent compression never lose each other's data", async () => {
    const memory = memoryIo()
    const sessionId = "ses_interleave_manual"
    const base = await seedSession(memory, sessionId, 1)
    const file = sessionFile("/mem/dcp", sessionId)

    const concurrent = stagedState(sessionId, 9)
    concurrent.manualMode = "active"
    concurrent.prune.tools.set("concurrent-tool", 7)

    let triggered = false
    let concurrentSave: Promise<void> | undefined
    memory.hooks.afterRead = async (path): Promise<void> => {
        if (triggered || path !== file) {
            return
        }
        triggered = true
        // Start a compression publication while the manual toggle is between
        // its read and its commit. It must wait for the publication guard.
        concurrentSave = saveSessionState(concurrent, logger, undefined, {
            ...base,
            publicationId: "run-concurrent",
        })
        await new Promise<void>((resolve) => setImmediate(resolve))
    }

    await saveManualModeSetting(sessionId, true, logger, {
        ...base,
        publicationId: "run-manual",
    })
    await concurrentSave

    const persisted = JSON.parse(memory.files.get(file)!) as PersistedSessionState
    assert.equal(persisted.manualMode, true)
    assert.deepEqual(persisted.prune.tools, { "concurrent-tool": 7 })
    assert.equal(persisted.stats.totalPruneTokens, 9)
    assert.equal(memory.renames.length, 3) // seed, manual commit, compression commit
    assert.equal(memory.guards.size, 0)
})

test("a compress-pending marker and a concurrent manual toggle never lose each other's data", async () => {
    const memory = memoryIo()
    const sessionId = "ses_interleave_marker"
    const base = await seedSession(memory, sessionId, 1)
    const file = sessionFile("/mem/dcp", sessionId)

    const marker = stagedState(sessionId, 5)
    marker.manualMode = "compress-pending"
    marker.prune.tools.set("marker-tool", 3)
    marker.nudges.contextLimitAnchors.add("marker-anchor")

    let triggered = false
    let toggleSave: Promise<void> | undefined
    memory.hooks.afterRead = async (path): Promise<void> => {
        if (triggered || path !== file) {
            return
        }
        triggered = true
        // The user toggles manual mode while the marker save is between its
        // read and its commit. It must wait for the publication guard.
        toggleSave = saveManualModeSetting(sessionId, true, logger, {
            ...base,
            publicationId: "run-toggle",
        })
        await new Promise<void>((resolve) => setImmediate(resolve))
    }

    await saveSessionState(marker, logger, undefined, {
        ...base,
        publicationId: "run-marker",
    })
    await toggleSave

    const persisted = JSON.parse(memory.files.get(file)!) as PersistedSessionState
    assert.equal(persisted.manualMode, true)
    assert.deepEqual(persisted.prune.tools, { "marker-tool": 3 })
    assert.deepEqual(persisted.nudges.contextLimitAnchors, ["marker-anchor"])
    assert.equal(persisted.stats.totalPruneTokens, 5)
    assert.equal(memory.renames.length, 3) // seed, marker commit, toggle commit
    assert.equal(memory.guards.size, 0)
})

test("a legacy manual toggle writes in place and preserves unrelated state", async () => {
    const memory = memoryIo()
    const sessionId = "ses_legacy_manual"
    await seedSession(memory, sessionId, 4)
    const file = sessionFile("/mem/dcp", sessionId)
    const stored = JSON.parse(memory.files.get(file)!) as PersistedSessionState
    stored.prune.tools = { keep: 2 }
    memory.files.set(file, JSON.stringify(stored))

    const legacy: StorageIo = { ...memory.io }
    Reflect.deleteProperty(legacy, "renameSync")
    await saveManualModeSetting(sessionId, true, logger, {
        baseDir: "/mem/dcp",
        io: legacy,
        now: () => FIXED_NOW,
    })

    assert.equal(memory.writes.at(-1), file)
    assert.equal(memory.renames.length, 1) // only the seed publication
    const persisted = JSON.parse(memory.files.get(file)!) as PersistedSessionState
    assert.equal(persisted.manualMode, true)
    assert.deepEqual(persisted.prune.tools, { keep: 2 })
})

test("a legacy manual toggle on a new session starts from empty state", async () => {
    const memory = memoryIo()
    const sessionId = "ses_legacy_new"
    const legacy: StorageIo = { ...memory.io }
    Reflect.deleteProperty(legacy, "renameSync")

    await saveManualModeSetting(sessionId, true, logger, {
        baseDir: "/mem/dcp",
        io: legacy,
        now: () => FIXED_NOW,
    })

    const file = sessionFile("/mem/dcp", sessionId)
    assert.deepEqual(memory.writes, [file])
    assert.deepEqual(memory.renames, [])
    const persisted = JSON.parse(memory.files.get(file)!) as PersistedSessionState
    assert.equal(persisted.manualMode, true)
    assert.deepEqual(persisted.prune.tools, {})
    assert.deepEqual(persisted.stats, { pruneTokenCounter: 0, totalPruneTokens: 0 })
})

test("a legacy compress-pending save preserves the stored manual mode in place", async () => {
    const memory = memoryIo()
    const sessionId = "ses_legacy_marker"
    await seedSession(memory, sessionId, 4)
    const file = sessionFile("/mem/dcp", sessionId)
    const stored = JSON.parse(memory.files.get(file)!) as PersistedSessionState
    stored.manualMode = true
    memory.files.set(file, JSON.stringify(stored))

    const marker = stagedState(sessionId, 6)
    marker.manualMode = "compress-pending"
    marker.prune.tools.set("legacy-tool", 1)

    const legacy: StorageIo = { ...memory.io }
    Reflect.deleteProperty(legacy, "renameSync")
    await saveSessionState(marker, logger, undefined, {
        baseDir: "/mem/dcp",
        io: legacy,
        now: () => FIXED_NOW,
        publicationId: "run-legacy-marker",
    })

    assert.equal(memory.writes.at(-1), file)
    assert.equal(memory.renames.length, 1) // only the seed publication
    const persisted = JSON.parse(memory.files.get(file)!) as PersistedSessionState
    assert.equal(persisted.manualMode, true)
    assert.deepEqual(persisted.prune.tools, { "legacy-tool": 1 })
    assert.equal(persisted.stats.totalPruneTokens, 6)
})
