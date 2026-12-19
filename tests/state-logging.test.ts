import assert from "node:assert/strict"
import test from "node:test"
import { Logger } from "../lib/logger"
import { DCP_EVENTS, type DcpEventFields, type DcpEventName } from "../lib/logging/catalog"
import { migrateForkStateForSession } from "../lib/state/fork-migration"
import {
    loadSessionStateResult,
    logStateEvent,
    PersistedBaselineChangedError,
    persistedStateToken,
    PublicationGuardTimeoutError,
    saveManualModeSetting,
    saveSessionState,
    type PersistedSessionState,
    type StatePersistenceLogger,
    type StorageIo,
    type StorageOptions,
} from "../lib/state/persistence"
import { createSessionState } from "../lib/state/state"
import type { SessionState, WithParts } from "../lib/state/types"

/**
 * State persistence emits metadata-only load/save/refusal/migration events
 * through the injected structured logger port. These tests pin the event
 * vocabulary and privacy envelope and prove logging is a fail-open side
 * channel that never changes a persistence result.
 */

const STATE_DIR = "/mem/state-logging"
const FIXED_NOW = 1_700_000_000_000
const SESSION_ID = "ses_state_logging"
const PARENT_ID = "ses_state_logging_parent"

const logger = new Logger(false, {
    env: { XDG_CONFIG_HOME: "/virtual/config" },
    homedir: () => {
        throw new Error("real home directory must not be read")
    },
    captureStack: () => [],
})

interface LogCall {
    level: string
    event: string
    fields: DcpEventFields | undefined
}

function recordingLog(options: { enabled?: boolean; throwOn?: string } = {}): {
    log: StatePersistenceLogger
    calls: LogCall[]
} {
    const calls: LogCall[] = []
    const record =
        (level: string) =>
        (event: DcpEventName, fields?: DcpEventFields): void => {
            if (options.throwOn === level) {
                throw new Error("injected logger failure")
            }
            calls.push({ level, event, fields })
        }
    return {
        calls,
        log: {
            isEnabled: () => {
                if (options.throwOn === "isEnabled") {
                    throw new Error("injected logger failure")
                }
                return options.enabled ?? true
            },
            error: record("error"),
            warn: record("warn"),
            info: record("info"),
            debug: record("debug"),
        },
    }
}

interface MemoryIo {
    io: StorageIo
    files: Map<string, string>
}

function memoryIo(
    options: { atomic?: boolean; readError?: unknown; writeError?: unknown } = {},
): MemoryIo {
    const files = new Map<string, string>()
    const io: StorageIo = {
        existsSync: () => false,
        mkdir: async () => {},
        readFile: async (path) => {
            if (options.readError !== undefined) {
                throw options.readError
            }
            const content = files.get(path)
            if (content === undefined) {
                const error = new Error("ENOENT: missing") as NodeJS.ErrnoException
                error.code = "ENOENT"
                throw error
            }
            return content
        },
        writeFile: async (path, content) => {
            if (options.writeError !== undefined) {
                throw options.writeError
            }
            files.set(path, content)
        },
        readdir: async () => [],
    }
    if (options.atomic) {
        io.renameSync = (from, to) => {
            const content = files.get(from)
            if (content === undefined) {
                throw new Error("ENOENT: staged file")
            }
            files.delete(from)
            files.set(to, content)
        }
        io.unlink = async (path) => {
            files.delete(path)
        }
        io.acquirePublicationGuard = async (path) => ({ path, dev: 1, ino: 2 })
        io.releasePublicationGuard = async () => {}
    }
    return { io, files }
}

function storage(options: StorageOptions & { io: StorageIo }): StorageOptions {
    return {
        baseDir: STATE_DIR,
        now: () => FIXED_NOW,
        ...options,
    }
}

function persistedState(overrides: Partial<PersistedSessionState> = {}): PersistedSessionState {
    return {
        sessionName: "PRIVATE_SESSION_NAME",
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

function sessionState(overrides: Partial<SessionState> = {}): SessionState {
    const base = createSessionState()
    base.sessionId = SESSION_ID
    return { ...base, ...overrides }
}

function message(id: string, role: "user" | "assistant", created: number): WithParts {
    return { info: { id, role, time: { created } }, parts: [] } as unknown as WithParts
}

function stateFilePath(sessionId: string): string {
    return `${STATE_DIR}/${sessionId}.json`
}

function stateEvents(calls: LogCall[], event: string): LogCall[] {
    return calls.filter((call) => call.event === event)
}

test("state events are stable catalog names", () => {
    assert.equal(DCP_EVENTS.stateLoad, "dcp.state.load")
    assert.equal(DCP_EVENTS.stateSave, "dcp.state.save")
    assert.equal(DCP_EVENTS.stateRefused, "dcp.state.refused")
    assert.equal(DCP_EVENTS.stateMigrated, "dcp.state.migrated")
})

test("a missing record emits a skipped load and preserves the missing result", async () => {
    const { io } = memoryIo()
    const { log, calls } = recordingLog()

    const result = await loadSessionStateResult(
        "ses_state_logging_missing",
        logger,
        storage({ io, log }),
    )

    assert.deepEqual(result, { kind: "missing" })
    assert.deepEqual(calls, [
        {
            level: "info",
            event: "dcp.state.load",
            fields: {
                sessionId: "ses_state_logging_missing",
                outcome: "skipped",
                reason: "not_found",
            },
        },
    ])
})

test("a loaded record emits one completed load without content or path leaks", async () => {
    const { io, files } = memoryIo()
    files.set(stateFilePath("ses_state_logging_loaded"), JSON.stringify(persistedState()))
    const { log, calls } = recordingLog()

    const result = await loadSessionStateResult(
        "ses_state_logging_loaded",
        logger,
        storage({ io, log }),
    )

    assert.equal(result.kind, "loaded")
    assert.deepEqual(calls, [
        {
            level: "info",
            event: "dcp.state.load",
            fields: { sessionId: "ses_state_logging_loaded", outcome: "completed" },
        },
    ])
    const encoded = JSON.stringify(calls)
    assert.equal(encoded.includes("PRIVATE_SESSION_NAME"), false)
    assert.equal(encoded.includes(STATE_DIR), false)
})

test("an invalid record emits a failed load and keeps the failed result", async () => {
    const { io, files } = memoryIo()
    files.set(stateFilePath("ses_state_logging_invalid"), "{}")
    const { log, calls } = recordingLog()

    const result = await loadSessionStateResult(
        "ses_state_logging_invalid",
        logger,
        storage({ io, log }),
    )

    assert.equal(result.kind, "failed")
    assert.deepEqual(calls, [
        {
            level: "warn",
            event: "dcp.state.load",
            fields: {
                sessionId: "ses_state_logging_invalid",
                outcome: "failed",
                reason: "invalid_request",
            },
        },
    ])
})

test("an unreadable record emits a fixed internal reason and returns the raw error", async () => {
    const rawError = Object.assign(new Error("SECRET_LOAD_FAILURE"), { code: "EACCES" })
    const { io } = memoryIo({ readError: rawError })
    const { log, calls } = recordingLog()

    const result = await loadSessionStateResult(
        "ses_state_logging_unreadable",
        logger,
        storage({ io, log }),
    )

    assert.equal(result.kind, "failed")
    assert.equal(result.kind === "failed" ? result.error : undefined, rawError)
    assert.deepEqual(calls, [
        {
            level: "warn",
            event: "dcp.state.load",
            fields: {
                sessionId: "ses_state_logging_unreadable",
                outcome: "failed",
                reason: "internal",
            },
        },
    ])
    assert.equal(JSON.stringify(calls).includes("SECRET_LOAD_FAILURE"), false)
})

test("an in-place save emits one completed event with token counts only", async () => {
    const { io, files } = memoryIo()
    const { log, calls } = recordingLog()
    const state = sessionState()
    state.stats = { pruneTokenCounter: 7, totalPruneTokens: 42 }

    await saveSessionState(state, logger, "PRIVATE_SESSION_NAME", storage({ io, log }))

    assert.deepEqual(calls, [
        {
            level: "info",
            event: "dcp.state.save",
            fields: { sessionId: SESSION_ID, outcome: "completed", counts: { tokens: 42 } },
        },
    ])
    const persisted = JSON.parse(files.get(stateFilePath(SESSION_ID)) ?? "") as Record<
        string,
        unknown
    >
    assert.equal(persisted.sessionName, "PRIVATE_SESSION_NAME")
    const encoded = JSON.stringify(calls)
    assert.equal(encoded.includes("PRIVATE_SESSION_NAME"), false)
    assert.equal(encoded.includes(STATE_DIR), false)
})

test("a guarded baseline save emits its load and exactly one completed publish", async () => {
    const { io } = memoryIo({ atomic: true })
    const { log, calls } = recordingLog()

    await saveSessionState(sessionState(), logger, undefined, {
        ...storage({ io, log }),
        expectedPersistedBaseline: { token: null },
    })

    assert.deepEqual(calls, [
        {
            level: "info",
            event: "dcp.state.load",
            fields: { sessionId: SESSION_ID, outcome: "skipped", reason: "not_found" },
        },
        {
            level: "info",
            event: "dcp.state.save",
            fields: { sessionId: SESSION_ID, outcome: "completed", counts: { tokens: 0 } },
        },
    ])
})

test("manual mode persistence uses the guarded publish and emits one save", async () => {
    const { io } = memoryIo({ atomic: true })
    const { log, calls } = recordingLog()

    await saveManualModeSetting(SESSION_ID, true, logger, storage({ io, log }))

    assert.equal(stateEvents(calls, DCP_EVENTS.stateLoad).length, 1)
    assert.deepEqual(stateEvents(calls, DCP_EVENTS.stateSave), [
        {
            level: "info",
            event: "dcp.state.save",
            fields: { sessionId: SESSION_ID, outcome: "completed", counts: { tokens: 0 } },
        },
    ])
})

test("a failed in-place save emits write_failed and preserves throwOnError", async () => {
    const writeError = new Error("SECRET_WRITE_FAILURE")
    const { io } = memoryIo({ writeError })
    const { log, calls } = recordingLog()

    await saveSessionState(sessionState(), logger, undefined, storage({ io, log }))
    assert.deepEqual(stateEvents(calls, DCP_EVENTS.stateSave), [
        {
            level: "warn",
            event: "dcp.state.save",
            fields: { sessionId: SESSION_ID, outcome: "failed", reason: "write_failed" },
        },
    ])

    await assert.rejects(
        saveSessionState(sessionState(), logger, undefined, {
            ...storage({ io, log }),
            throwOnError: true,
        }),
        writeError,
    )
    assert.equal(JSON.stringify(calls).includes("SECRET_WRITE_FAILURE"), false)
})

test("a permission save failure maps to failed/permission and keeps rethrowing", async () => {
    for (const code of ["EACCES", "EPERM"]) {
        const writeError = Object.assign(new Error(`SECRET_PERMISSION_${code}`), { code })
        const { io } = memoryIo({ writeError })
        const { log, calls } = recordingLog()

        await assert.rejects(
            saveSessionState(sessionState(), logger, undefined, {
                ...storage({ io, log }),
                throwOnError: true,
            }),
            (error: unknown) => error === writeError,
        )
        assert.deepEqual(stateEvents(calls, DCP_EVENTS.stateSave), [
            {
                level: "warn",
                event: "dcp.state.save",
                fields: { sessionId: SESSION_ID, outcome: "failed", reason: "permission" },
            },
        ])
        assert.equal(JSON.stringify(calls).includes(`SECRET_PERMISSION_${code}`), false)
    }
})

test("a busy or existing save target maps to failed/conflict", async () => {
    for (const code of ["EBUSY", "EEXIST"]) {
        const writeError = Object.assign(new Error(`SECRET_CONFLICT_${code}`), { code })
        const { io } = memoryIo({ writeError })
        const { log, calls } = recordingLog()

        await assert.rejects(
            saveSessionState(sessionState(), logger, undefined, {
                ...storage({ io, log }),
                throwOnError: true,
            }),
            (error: unknown) => error === writeError,
        )
        assert.deepEqual(stateEvents(calls, DCP_EVENTS.stateSave), [
            {
                level: "warn",
                event: "dcp.state.save",
                fields: { sessionId: SESSION_ID, outcome: "failed", reason: "conflict" },
            },
        ])
        assert.equal(JSON.stringify(calls).includes(`SECRET_CONFLICT_${code}`), false)
    }
})

test("a non-Error save failure is still classified as write_failed", async () => {
    const { io } = memoryIo({ writeError: "raw failure" })
    const { log, calls } = recordingLog()

    await assert.rejects(
        saveSessionState(sessionState(), logger, undefined, {
            ...storage({ io, log }),
            throwOnError: true,
        }),
        (error: unknown) => error === "raw failure",
    )
    assert.deepEqual(stateEvents(calls, DCP_EVENTS.stateSave), [
        {
            level: "warn",
            event: "dcp.state.save",
            fields: { sessionId: SESSION_ID, outcome: "failed", reason: "write_failed" },
        },
    ])
})

test("an aborted save emits cancelled and rethrows the same AbortError", async () => {
    const { io } = memoryIo()
    const { log, calls } = recordingLog()
    const controller = new AbortController()
    controller.abort()

    await assert.rejects(
        saveSessionState(sessionState(), logger, undefined, {
            ...storage({ io, log }),
            signal: controller.signal,
            throwOnError: true,
        }),
        (error: unknown) => error instanceof Error && error.name === "AbortError",
    )
    assert.deepEqual(stateEvents(calls, DCP_EVENTS.stateSave), [
        {
            level: "warn",
            event: "dcp.state.save",
            fields: { sessionId: SESSION_ID, outcome: "cancelled", reason: undefined },
        },
    ])
})

test("a publication guard timeout emits failed/timeout", async () => {
    const { io } = memoryIo({ atomic: true })
    io.acquirePublicationGuard = async () => {
        throw new PublicationGuardTimeoutError("/mem/guard")
    }
    const { log, calls } = recordingLog()

    await assert.rejects(
        saveSessionState(sessionState(), logger, undefined, {
            ...storage({ io, log }),
            expectedPersistedBaseline: { token: null },
            throwOnError: true,
        }),
        PublicationGuardTimeoutError,
    )
    assert.deepEqual(stateEvents(calls, DCP_EVENTS.stateSave), [
        {
            level: "warn",
            event: "dcp.state.save",
            fields: { sessionId: SESSION_ID, outcome: "failed", reason: "timeout" },
        },
    ])
})

test("a changed baseline is refused once with conflict and never written", async () => {
    const { io, files } = memoryIo({ atomic: true })
    const existing = JSON.stringify(persistedState())
    files.set(stateFilePath(SESSION_ID), existing)
    const { log, calls } = recordingLog()

    await assert.rejects(
        saveSessionState(sessionState(), logger, undefined, {
            ...storage({ io, log }),
            expectedPersistedBaseline: { token: "SECRET_STALE_TOKEN" },
            throwOnError: true,
        }),
        (error: unknown) =>
            error instanceof PersistedBaselineChangedError && error.reason === "changed",
    )
    assert.deepEqual(stateEvents(calls, DCP_EVENTS.stateRefused), [
        {
            level: "warn",
            event: "dcp.state.refused",
            fields: { sessionId: SESSION_ID, outcome: "skipped", reason: "conflict" },
        },
    ])
    assert.equal(stateEvents(calls, DCP_EVENTS.stateSave).length, 0)
    assert.equal(files.get(stateFilePath(SESSION_ID)), existing)
    assert.equal(JSON.stringify(calls).includes("SECRET_STALE_TOKEN"), false)
})

test("an unreadable baseline is refused once with unavailable on both save paths", async () => {
    const rawError = Object.assign(new Error("SECRET_BASELINE_FAILURE"), { code: "EACCES" })
    const { io } = memoryIo({ atomic: true, readError: rawError })
    const { log, calls } = recordingLog()

    await assert.rejects(
        saveSessionState(sessionState(), logger, undefined, {
            ...storage({ io, log }),
            expectedPersistedBaseline: { token: persistedStateToken(null) },
            throwOnError: true,
        }),
        (error: unknown) =>
            error instanceof PersistedBaselineChangedError && error.reason === "unreadable",
    )
    assert.deepEqual(stateEvents(calls, DCP_EVENTS.stateRefused), [
        {
            level: "warn",
            event: "dcp.state.refused",
            fields: { sessionId: SESSION_ID, outcome: "skipped", reason: "unavailable" },
        },
    ])
    assert.equal(stateEvents(calls, DCP_EVENTS.stateSave).length, 0)

    const second = recordingLog()
    const marker = sessionState({ manualMode: "compress-pending" })
    await saveSessionState(marker, logger, undefined, storage({ io, log: second.log }))
    assert.deepEqual(stateEvents(second.calls, DCP_EVENTS.stateRefused), [
        {
            level: "warn",
            event: "dcp.state.refused",
            fields: { sessionId: SESSION_ID, outcome: "skipped", reason: "unavailable" },
        },
    ])
    assert.equal(stateEvents(second.calls, DCP_EVENTS.stateSave).length, 0)
    assert.equal(JSON.stringify(calls).includes("SECRET_BASELINE_FAILURE"), false)
})

test("a partial adapter refuses an unreadable marker save without a failed event", async () => {
    const readError = Object.assign(new Error("SECRET_PARTIAL_FAILURE"), { code: "EACCES" })
    const { io } = memoryIo({ readError })
    const { log, calls } = recordingLog()

    await saveSessionState(
        sessionState({ manualMode: "compress-pending" }),
        logger,
        undefined,
        storage({ io, log }),
    )

    assert.deepEqual(stateEvents(calls, DCP_EVENTS.stateRefused), [
        {
            level: "warn",
            event: "dcp.state.refused",
            fields: { sessionId: SESSION_ID, outcome: "skipped", reason: "unavailable" },
        },
    ])
    assert.equal(stateEvents(calls, DCP_EVENTS.stateSave).length, 0)
    assert.equal(JSON.stringify(calls).includes("SECRET_PARTIAL_FAILURE"), false)
})

test("manual mode persistence emits write_failed and keeps rethrowing", async () => {
    const writeError = new Error("SECRET_MANUAL_WRITE")
    const { io } = memoryIo({ writeError })
    const { log, calls } = recordingLog()

    await assert.rejects(
        saveManualModeSetting(SESSION_ID, true, logger, storage({ io, log })),
        writeError,
    )
    assert.deepEqual(stateEvents(calls, DCP_EVENTS.stateSave), [
        {
            level: "warn",
            event: "dcp.state.save",
            fields: { sessionId: SESSION_ID, outcome: "failed", reason: "write_failed" },
        },
    ])
})

test("a disabled logger emits nothing and preserves the save result", async () => {
    const { io, files } = memoryIo()
    const { log, calls } = recordingLog({ enabled: false })

    await saveSessionState(sessionState(), logger, undefined, storage({ io, log }))
    assert.deepEqual(calls, [])
    assert.ok(files.has(stateFilePath(SESSION_ID)))
})

test("a throwing logger never changes a save result", async () => {
    const { io, files } = memoryIo()
    const throwing = recordingLog({ throwOn: "info" })

    await saveSessionState(sessionState(), logger, undefined, storage({ io, log: throwing.log }))
    assert.deepEqual(throwing.calls, [])
    assert.ok(files.has(stateFilePath(SESSION_ID)))

    const throwingEnabled = recordingLog({ throwOn: "isEnabled" })
    await saveSessionState(sessionState(), logger, undefined, {
        ...storage({ io, log: throwingEnabled.log }),
        throwOnError: true,
    })
    assert.ok(files.has(stateFilePath(SESSION_ID)))
})

test("fork migration success emits one completed migration with mapped counts", async () => {
    const { io, files } = memoryIo()
    files.set(
        stateFilePath(PARENT_ID),
        JSON.stringify(
            persistedState({
                prune: {
                    tools: {},
                    messages: {
                        byMessageId: {
                            p1: { tokenCount: 10, allBlockIds: [], activeBlockIds: [] },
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
    const { log, calls } = recordingLog()
    const client = {
        session: {
            get: async () => ({ data: { fork: { sessionID: PARENT_ID } } }),
            messages: async () => ({ data: [message("p1", "user", 1)] }),
        },
    }

    const migrated = await migrateForkStateForSession(
        client,
        "ses_state_logging_fork_ok",
        [message("f1", "user", 1)],
        logger,
        storage({ io, log }),
    )

    assert.ok(migrated)
    assert.deepEqual(stateEvents(calls, DCP_EVENTS.stateMigrated), [
        {
            level: "info",
            event: "dcp.state.migrated",
            fields: {
                sessionId: "ses_state_logging_fork_ok",
                outcome: "completed",
                counts: { messages: 1 },
            },
        },
    ])
    // The parent record load is a real guarded load and is recorded once.
    assert.deepEqual(stateEvents(calls, DCP_EVENTS.stateLoad), [
        {
            level: "info",
            event: "dcp.state.load",
            fields: { sessionId: PARENT_ID, outcome: "completed" },
        },
    ])
    assert.equal(JSON.stringify(calls).includes("PRIVATE_SESSION_NAME"), false)
})

test("fork migration skips without a fork, parent record, or parent messages", async () => {
    const noFork = recordingLog()
    const skippedNoFork = await migrateForkStateForSession(
        { session: { get: async () => ({ data: {} }), messages: async () => ({ data: [] }) } },
        "ses_state_logging_no_fork",
        [],
        logger,
        storage({ io: memoryIo().io, log: noFork.log }),
    )
    assert.equal(skippedNoFork, null)
    assert.deepEqual(stateEvents(noFork.calls, DCP_EVENTS.stateMigrated), [
        {
            level: "info",
            event: "dcp.state.migrated",
            fields: {
                sessionId: "ses_state_logging_no_fork",
                outcome: "skipped",
                reason: "not_found",
            },
        },
    ])

    const noParent = recordingLog()
    const skippedNoParent = await migrateForkStateForSession(
        {
            session: {
                get: async () => ({ data: { fork: { sessionID: PARENT_ID } } }),
                messages: async () => ({ data: [message("p1", "user", 1)] }),
            },
        },
        "ses_state_logging_no_parent",
        [message("f1", "user", 1)],
        logger,
        storage({ io: memoryIo().io, log: noParent.log }),
    )
    assert.equal(skippedNoParent, null)
    assert.deepEqual(stateEvents(noParent.calls, DCP_EVENTS.stateMigrated), [
        {
            level: "info",
            event: "dcp.state.migrated",
            fields: {
                sessionId: "ses_state_logging_no_parent",
                outcome: "skipped",
                reason: "not_found",
            },
        },
    ])

    const { io, files } = memoryIo()
    files.set(stateFilePath(PARENT_ID), JSON.stringify(persistedState()))
    const noMessages = recordingLog()
    const skippedNoMessages = await migrateForkStateForSession(
        {
            session: {
                get: async () => ({ data: { fork: { sessionID: PARENT_ID } } }),
                messages: async () => ({ data: [] }),
            },
        },
        "ses_state_logging_no_messages",
        [message("f1", "user", 1)],
        logger,
        storage({ io, log: noMessages.log }),
    )
    assert.equal(skippedNoMessages, null)
    assert.deepEqual(stateEvents(noMessages.calls, DCP_EVENTS.stateMigrated), [
        {
            level: "info",
            event: "dcp.state.migrated",
            fields: {
                sessionId: "ses_state_logging_no_messages",
                outcome: "skipped",
                reason: "not_found",
            },
        },
    ])
})

test("fork migration keeps not_found for a missing parent and unavailable for an unreadable one", async () => {
    const missing = recordingLog()
    const skippedMissing = await migrateForkStateForSession(
        {
            session: {
                get: async () => ({ data: { fork: { sessionID: PARENT_ID } } }),
                messages: async () => ({ data: [message("p1", "user", 1)] }),
            },
        },
        "ses_state_logging_missing_parent",
        [message("f1", "user", 1)],
        logger,
        storage({ io: memoryIo().io, log: missing.log }),
    )
    assert.equal(skippedMissing, null)
    assert.deepEqual(stateEvents(missing.calls, DCP_EVENTS.stateMigrated), [
        {
            level: "info",
            event: "dcp.state.migrated",
            fields: {
                sessionId: "ses_state_logging_missing_parent",
                outcome: "skipped",
                reason: "not_found",
            },
        },
    ])

    const readError = Object.assign(new Error("SECRET_PARENT_READ_FAILURE"), { code: "EACCES" })
    const unreadable = recordingLog()
    const skippedUnreadable = await migrateForkStateForSession(
        {
            session: {
                get: async () => ({ data: { fork: { sessionID: PARENT_ID } } }),
                messages: async () => ({ data: [message("p1", "user", 1)] }),
            },
        },
        "ses_state_logging_unreadable_parent",
        [message("f1", "user", 1)],
        logger,
        storage({ io: memoryIo({ readError }).io, log: unreadable.log }),
    )
    assert.equal(skippedUnreadable, null)
    assert.deepEqual(stateEvents(unreadable.calls, DCP_EVENTS.stateMigrated), [
        {
            level: "info",
            event: "dcp.state.migrated",
            fields: {
                sessionId: "ses_state_logging_unreadable_parent",
                outcome: "skipped",
                reason: "unavailable",
            },
        },
    ])
    // The leaf load still records its own failed read exactly once.
    assert.deepEqual(stateEvents(unreadable.calls, DCP_EVENTS.stateLoad), [
        {
            level: "warn",
            event: "dcp.state.load",
            fields: { sessionId: PARENT_ID, outcome: "failed", reason: "internal" },
        },
    ])
    assert.equal(JSON.stringify(unreadable.calls).includes("SECRET_PARENT_READ_FAILURE"), false)
})

test("fork migration skips when the parent prefix cannot be reconstructed", async () => {
    const { io, files } = memoryIo()
    files.set(
        stateFilePath(PARENT_ID),
        JSON.stringify(
            persistedState({
                prune: {
                    tools: {},
                    messages: {
                        byMessageId: {
                            p1: { tokenCount: 10, allBlockIds: [], activeBlockIds: [] },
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
    const { log, calls } = recordingLog()

    const migrated = await migrateForkStateForSession(
        {
            session: {
                get: async () => ({ data: { fork: { sessionID: PARENT_ID } } }),
                messages: async () => ({ data: [message("p1", "user", 1)] }),
            },
        },
        "ses_state_logging_no_prefix",
        [message("f1", "assistant", 99)],
        logger,
        storage({ io, log }),
    )

    assert.equal(migrated, null)
    assert.deepEqual(stateEvents(calls, DCP_EVENTS.stateMigrated), [
        {
            level: "info",
            event: "dcp.state.migrated",
            fields: {
                sessionId: "ses_state_logging_no_prefix",
                outcome: "skipped",
                reason: "unsupported",
            },
        },
    ])
})

test("fork migration failure emits a fixed internal reason and never retries", async () => {
    const { log, calls } = recordingLog()
    const client = {
        session: {
            get: async () => {
                throw new Error("SECRET_MIGRATION_FAILURE")
            },
            messages: async () => ({ data: [] }),
        },
    }

    const migrated = await migrateForkStateForSession(
        client,
        "ses_state_logging_migration_failed",
        [],
        logger,
        storage({ io: memoryIo().io, log }),
    )

    assert.equal(migrated, null)
    assert.deepEqual(stateEvents(calls, DCP_EVENTS.stateMigrated), [
        {
            level: "warn",
            event: "dcp.state.migrated",
            fields: {
                sessionId: "ses_state_logging_migration_failed",
                outcome: "failed",
                reason: "internal",
            },
        },
    ])
    assert.equal(JSON.stringify(calls).includes("SECRET_MIGRATION_FAILURE"), false)

    const retry = await migrateForkStateForSession(
        client,
        "ses_state_logging_migration_failed",
        [],
        logger,
        storage({ io: memoryIo().io, log }),
    )
    assert.equal(retry, null)
    assert.equal(stateEvents(calls, DCP_EVENTS.stateMigrated).length, 1)
})

test("the emit helper fails open when no logger, a disabled level, or a throwing call", () => {
    logStateEvent(undefined, "info", DCP_EVENTS.stateLoad, { sessionId: SESSION_ID })

    const disabled = recordingLog({ enabled: false })
    logStateEvent(disabled.log, "info", DCP_EVENTS.stateLoad, { sessionId: SESSION_ID })

    const throwing = recordingLog({ throwOn: "warn" })
    logStateEvent(throwing.log, "warn", DCP_EVENTS.stateRefused, { sessionId: SESSION_ID })

    assert.deepEqual(disabled.calls, [])
    assert.deepEqual(throwing.calls, [])
})
