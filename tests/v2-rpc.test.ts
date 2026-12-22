import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import test from "node:test"
import type { ConfigOptions, PluginConfig } from "../lib/config"
import type { PromptStoreOptions } from "../lib/prompts/store"
import type {
    OutOfBandAgentInput,
    OutOfBandResult,
    OutOfBandRuntime,
    OutOfBandSessionApi,
    OutOfBandToolHost,
    OobRun,
    OobRunOwnership,
} from "../lib/compress/oob"
import {
    OobPermissionDeniedError,
    OobPersistenceError,
    OobPublicationBlockedError,
    OobWriteRevokedError,
    createOutOfBandRuntime,
    runOutOfBandAgent,
} from "../lib/compress/oob"
import {
    CompressionInProgressError,
    OOB_LOCK_HEARTBEAT_MS,
    OOB_LOCK_LEASE_MS,
    OobLockedError,
    createOobActiveRunRegistry,
    createOobSessionLock,
    type OobActiveRunRegistry,
    type OobActiveRunRegistryFileSystem,
    type OobLockFileHandle,
    type OobLockFileStat,
    type OobLockFileSystem,
    type OobLockHandle,
    type OobSessionLock,
} from "../lib/compress/oob-lock"
import {
    carryVolatileSessionState,
    checkSession,
    createSessionState,
    ensureSessionInitialized,
    loadAllSessionStats,
    type PublicationGuardOwner,
    type SessionState,
    type StorageIo,
    type StorageOptions,
    type WithParts,
} from "../lib/state"
import { Logger, type LoggerDependencies } from "../lib/logger"
import { setCommandStorageDefault } from "../lib/hooks"
import {
    COMPRESS_PUBLIC_ERRORS,
    MAX_TIMEOUT_MINUTES,
    createCompressRpcHandler,
    createHeldLock,
    createOutOfBandRunAdapter,
    createRoundObservingRuntime,
    normalizeTimeoutMinutes,
    type CompressEmit,
    type CompressFailureType,
    type CompressRpcDeps,
    type CompressRunInput,
} from "../lib/v2/compress-rpc"
import { rpc, type CompressInput, type CompressResult } from "../lib/v2/rpc"
import type { BoundaryLogger } from "../lib/v2/observability"
import { getV2CommandHost } from "../lib/v2/command-host"
import {
    createStagedPublicationFence,
    persistStagedSessionState,
    publishStagedSessionState,
    setup,
    stagedPublicationFenceBrand,
} from "../lib/v2/index"

const SESSION_ID = "ses_rpc_compress"
/** Fixed fixture path: every registration dependency is injected. */
const FIXED_RPC_PROJECT = "/mem/project"

/**
 * Tiny in-memory lock filesystem for regressions that must exercise the real
 * lease measurement in `createOobSessionLock` rather than a stubbed handle.
 */
class MemoryLockFileSystem implements OobLockFileSystem {
    inodes = new Map<number, { data: string; mtimeMs: number; closed: boolean }>()
    paths = new Map<string, number>()
    directories = new Set<string>()
    nextIno = 1
    now = () => 0
    afterFutimes?: (path: string) => void

    private error(code: string): NodeJS.ErrnoException {
        const error = new Error(code) as NodeJS.ErrnoException
        error.code = code
        return error
    }

    async mkdir(path: string): Promise<unknown> {
        this.directories.add(path)
        return path
    }

    async readFile(path: string): Promise<string> {
        const ino = this.paths.get(path)
        if (ino === undefined) throw this.error("ENOENT")
        return this.inodes.get(ino)!.data
    }

    async open(path: string): Promise<OobLockFileHandle> {
        if (this.paths.has(path)) throw this.error("EEXIST")
        const ino = this.nextIno++
        const inode = { data: "", mtimeMs: this.now(), closed: false }
        this.inodes.set(ino, inode)
        this.paths.set(path, ino)
        return {
            write: async (data: string) => {
                inode.data = data
                inode.mtimeMs = this.now()
            },
            stat: async () => ({ mtimeMs: inode.mtimeMs, dev: 1, ino }),
            futimes: async (mtimeMs: number) => {
                inode.mtimeMs = mtimeMs
                this.afterFutimes?.(path)
            },
            close: async () => {
                inode.closed = true
            },
        }
    }

    async unlink(path: string): Promise<void> {
        if (!this.paths.delete(path)) throw this.error("ENOENT")
    }

    async stat(path: string): Promise<OobLockFileStat> {
        const ino = this.paths.get(path)
        if (ino === undefined) throw this.error("ENOENT")
        return { mtimeMs: this.inodes.get(ino)!.mtimeMs, dev: 1, ino }
    }

    async readdir(path: string): Promise<string[]> {
        const prefix = path.endsWith("/") ? path : `${path}/`
        const names: string[] = []
        for (const full of this.paths.keys()) {
            if (full.startsWith(prefix) && !full.slice(prefix.length).includes("/")) {
                names.push(full.slice(prefix.length))
            }
        }
        return names
    }

    async rename(from: string, to: string): Promise<void> {
        const ino = this.paths.get(from)
        if (ino === undefined) throw this.error("ENOENT")
        this.paths.delete(to)
        this.paths.delete(from)
        this.paths.set(to, ino)
    }

    async link(from: string, to: string): Promise<void> {
        const ino = this.paths.get(from)
        if (ino === undefined) throw this.error("ENOENT")
        if (this.paths.has(to)) throw this.error("EEXIST")
        this.paths.set(to, ino)
    }
}

function runOwnership(runId: string): OobRunOwnership {
    return { runId, active: true, controller: new AbortController() }
}

function result(overrides: Partial<OutOfBandResult> = {}): OutOfBandResult {
    return {
        chunks: 2,
        rounds: 1,
        before: 100,
        after: 40,
        stopped: "completed",
        blocks: 3,
        blocksBefore: 1,
        runId: "run-1",
        childSessionID: "child-1",
        ...overrides,
    }
}

interface LockCalls {
    acquire: number
    release: number
    heartbeat: number
    held: boolean
}

function lockHandle(calls: LockCalls): OobLockHandle {
    return {
        sessionID: SESSION_ID,
        lockPath: `/locks/${SESSION_ID}.lock`,
        metadata: {
            sessionID: SESSION_ID,
            runId: "run-1",
            pid: 1,
            hostname: "host",
            startedAt: 1,
            heartbeatAt: 1,
        },
        isHeld: () => calls.held,
        freshFor: () => calls.held,
        leaseRemainingMs: () => OOB_LOCK_LEASE_MS,
        heartbeat: async () => {
            calls.heartbeat += 1
            return true
        },
        renew: async (minRemainingMs) => calls.held && OOB_LOCK_LEASE_MS >= minRemainingMs,
        release: async () => {
            calls.release += 1
        },
    }
}

interface HarnessOptions {
    permission?: "ask" | "allow" | "deny"
    configPermission?: "ask" | "allow" | "deny"
    subAgent?: boolean
    allowSubAgents?: boolean
    verifyTarget?: (sessionID: string) => Promise<void>
    tryAcquire?: (sessionID: string) => Promise<OobLockHandle>
    load?: (
        sessionID: string,
        options: { signal?: AbortSignal; assertOwnership?: () => void },
    ) => Promise<{ state: SessionState; messages: WithParts[] }>
    loadPlan?: (sessionID: string) => Promise<{ state: SessionState; messages: WithParts[] }>
    run?: (input: CompressRunInput) => Promise<OutOfBandResult>
    emit?: CompressEmit
    now?: () => number
    releaseTimeoutMs?: number
    logger?: BoundaryLogger
}

interface RecordedLog {
    level: string
    event: string
    fields: Record<string, unknown> | undefined
}

function recordingLogger(options: { enabled?: boolean; throwOn?: string } = {}): {
    logger: BoundaryLogger
    calls: RecordedLog[]
} {
    const calls: RecordedLog[] = []
    const record =
        (level: string) =>
        (event: string, fields?: unknown): void => {
            if (options.throwOn === level) {
                throw new Error("injected logger failure carries no product meaning")
            }
            calls.push({
                level,
                event,
                fields: fields as Record<string, unknown> | undefined,
            })
        }
    return {
        calls,
        logger: {
            isEnabled: () => options.enabled ?? true,
            error: record("error"),
            warn: record("warn"),
            info: record("info"),
            debug: record("debug"),
        },
    }
}

function failWith(
    type: CompressFailureType,
    message: string,
    data: { sessionID: string },
): { type: CompressFailureType; message: string; data: { sessionID: string } } {
    return { type, message, data }
}

function harness(options: HarnessOptions = {}) {
    const state = createSessionState("compact")
    state.sessionId = SESSION_ID
    state.compressPermission = "permission" in options ? options.permission : "allow"
    state.isSubAgent = options.subAgent ?? false

    const lockCalls: LockCalls = { acquire: 0, release: 0, heartbeat: 0, held: true }
    const held = lockHandle(lockCalls)
    const events: Array<{ name: string; data: unknown }> = []
    const calls = {
        verifyTarget: 0,
        load: 0,
        loadPlan: 0,
        run: 0,
        created: [] as string[],
        removed: [] as string[],
    }

    const emit: CompressEmit =
        options.emit ??
        (async (name, data) => {
            events.push({ name, data: data as unknown })
        })
    const lock: OobSessionLock = {
        directory: "/locks",
        tryAcquire: async (sessionID) => {
            lockCalls.acquire += 1
            if (options.tryAcquire) {
                return options.tryAcquire(sessionID)
            }
            return held
        },
    }
    const deps: CompressRpcDeps = {
        config: {
            compress: { permission: options.configPermission ?? "allow" },
            experimental: { allowSubAgents: options.allowSubAgents ?? false },
        } as PluginConfig,
        verifyTarget: async (sessionID) => {
            calls.verifyTarget += 1
            if (options.verifyTarget) {
                await options.verifyTarget(sessionID)
            }
            return { parentID: options.subAgent ? "ses_parent" : undefined }
        },
        load: async (sessionID, loadOptions) => {
            calls.load += 1
            if (options.load) {
                return options.load(sessionID, loadOptions)
            }
            return { state, messages: [] }
        },
        loadPlan: async (sessionID) => {
            calls.loadPlan += 1
            if (options.loadPlan) {
                return options.loadPlan(sessionID)
            }
            return { state, messages: [] }
        },
        lock,
        run: async (input) => {
            calls.run += 1
            if (options.run) {
                return options.run(input)
            }
            return result()
        },
        now: options.now,
        releaseTimeoutMs: options.releaseTimeoutMs,
        emit,
        logger: options.logger,
        onChildSessionCreated: (childSessionID) => calls.created.push(childSessionID),
        onChildSessionRemoved: (childSessionID) => calls.removed.push(childSessionID),
    }

    return {
        handler: createCompressRpcHandler(deps),
        state,
        events,
        calls,
        lockCalls,
        held,
    }
}

function input(overrides: Partial<CompressInput> = {}): CompressInput {
    return { sessionID: SESSION_ID, ...overrides }
}

function eventNames(events: Array<{ name: string }>): string[] {
    return events.map((event) => event.name)
}

function failureType(output: unknown): string | undefined {
    return (output as { type?: string }).type
}

test("the RPC definition keeps existing methods and adds compress streaming", () => {
    assert.deepEqual(Object.keys(rpc.methods), ["status", "snapshot", "manual", "compress"])
    assert.deepEqual(Object.keys(rpc.events), [
        "compressProgress",
        "compressRound",
        "compressResult",
        "compressError",
    ])
    assert.deepEqual(Object.keys(rpc.methods.compress.errors), [
        "alreadyRunning",
        "permissionDenied",
        "runFailed",
    ])
})

test("the progress event advertises only phases the handler emits", () => {
    // A caller must not be able to wait for a state the handler never sends.
    const schema = rpc.events.compressProgress.schema as {
        properties?: { phase?: { enum?: string[] } }
    }
    assert.deepEqual(schema.properties?.phase?.enum, ["preparing", "locked"])
})

test("RPC request schemas tolerate unknown keys like the legacy Zod inputs", () => {
    // The legacy tool schemas stripped unknown properties; the portable JSON
    // Schema migration must not turn that tolerance into a hard rejection for
    // status, snapshot, manual, or the new compress request.
    for (const method of ["status", "snapshot", "manual", "compress"] as const) {
        const schema = rpc.methods[method].input as {
            type?: string
            additionalProperties?: boolean
        }
        assert.equal(schema.type, "object")
        assert.equal(
            schema.additionalProperties,
            true,
            `${method} input must accept unknown keys for client compatibility`,
        )
    }
})

test("normalizes timeout minutes to a Node-safe positive deadline", () => {
    assert.equal(normalizeTimeoutMinutes(undefined), 30)
    assert.equal(normalizeTimeoutMinutes(Number.NaN), 30)
    assert.equal(normalizeTimeoutMinutes(Number.POSITIVE_INFINITY), 30)
    assert.equal(normalizeTimeoutMinutes(0), 30)
    assert.equal(normalizeTimeoutMinutes(-5), 30)
    assert.equal(normalizeTimeoutMinutes(5), 5)
    assert.equal(normalizeTimeoutMinutes(MAX_TIMEOUT_MINUTES + 10), MAX_TIMEOUT_MINUTES)
})

test("public failure text never carries raw SDK errors or credentials", () => {
    const values = Object.values(COMPRESS_PUBLIC_ERRORS)
    assert.ok(values.length > 0)
    for (const message of values) {
        assert.equal(typeof message, "string")
        assert.ok(message.length > 0)
        assert.doesNotMatch(message, /token=|password|authorization|https?:\/\//i)
    }
})

test("round observer delegates to the shared runtime and never breaks it", async () => {
    const runs = new Map<string, OobRun>()
    const runtime: OutOfBandRuntime = {
        runs,
        register: (run) => {
            runs.set(run.childSessionID, run)
        },
        revoke: (childSessionID) => {
            runs.delete(childSessionID)
        },
        findActiveForTarget: (targetSessionID) =>
            [...runs.values()].find((run) => run.targetSessionID === targetSessionID),
    }
    const rounds: Array<{ runId: string; childSessionID: string }> = []
    const observed = createRoundObservingRuntime(runtime, (round) => {
        rounds.push(round)
    })
    assert.equal(observed.runs, runtime.runs)

    const run = {
        targetSessionID: "target",
        childSessionID: "child-1",
        runId: "run-1",
        status: "running",
        now: () => 0,
        ownership: runOwnership("run-1"),
    } as OobRun
    observed.register(run)
    assert.deepEqual(rounds, [{ runId: "run-1", childSessionID: "child-1" }])
    assert.equal(observed.findActiveForTarget("target")?.runId, "run-1")
    observed.revoke("child-1")
    assert.equal(observed.findActiveForTarget("target"), undefined)

    const throwing = createRoundObservingRuntime(runtime, () => {
        throw new Error("progress listener failed")
    })
    assert.doesNotThrow(() =>
        throwing.register({
            targetSessionID: "target-2",
            childSessionID: "child-2",
            runId: "run-2",
            status: "running",
            now: () => 0,
            ownership: runOwnership("run-2"),
        } as OobRun),
    )

    const rejecting = createRoundObservingRuntime(runtime, async () => {
        throw new Error("async progress listener failed")
    })
    assert.doesNotThrow(() =>
        rejecting.register({
            targetSessionID: "target-3",
            childSessionID: "child-3",
            runId: "run-3",
            status: "running",
            now: () => 0,
            ownership: runOwnership("run-3"),
        } as OobRun),
    )
    await new Promise((resolve) => setImmediate(resolve))
})

test("run adapter binds the plugin runner, shared runtime, and held lock", async () => {
    const runtime: OutOfBandRuntime = {
        runs: new Map<string, OobRun>(),
        register() {},
        revoke() {},
        findActiveForTarget() {
            return undefined
        },
    }
    const host = {
        config: {} as PluginConfig,
        logger: {},
        runtime,
        loadTarget: async () => ({ state: createSessionState(), messages: [] }),
        legacyFor: () => ({ execute: async () => "" }),
    } as unknown as OutOfBandToolHost
    let captured: OutOfBandAgentInput | undefined
    const storage = { baseDir: "/mem/adapter" }
    const adapter = createOutOfBandRunAdapter({
        run: async (agentInput) => {
            captured = agentInput
            return result()
        },
        session: {} as OutOfBandSessionApi,
        host,
        runtime,
        directory: "/project",
        storage,
    })
    const rounds: Array<{ runId: string; childSessionID: string }> = []
    const lockCalls: LockCalls = { acquire: 0, release: 0, heartbeat: 0, held: true }
    const runInput: CompressRunInput = {
        sessionID: SESSION_ID,
        state: createSessionState("compact"),
        messages: [],
        instruction: "go",
        timeoutMs: 1234,
        lock: {
            directory: "/locks",
            tryAcquire: async () => lockHandle(lockCalls),
        },
        onChildSessionCreated() {},
        onChildSessionRemoved() {},
        onRound: (round) => {
            rounds.push(round)
        },
    }

    const output = await adapter(runInput)

    assert.equal(output.stopped, "completed")
    assert.equal(captured?.sessionID, SESSION_ID)
    assert.equal(captured?.directory, "/project")
    assert.equal(captured?.instruction, "go")
    assert.equal(captured?.timeoutMs, 1234)
    assert.equal(captured?.lock, runInput.lock)
    assert.equal(captured?.storage, storage)
    assert.equal(captured?.host.runtime.runs, runtime.runs)

    captured?.host.runtime.register({
        targetSessionID: "target",
        childSessionID: "child-1",
        runId: "run-1",
        status: "running",
        now: () => 0,
        ownership: runOwnership("run-1"),
    } as OobRun)
    assert.deepEqual(rounds, [{ runId: "run-1", childSessionID: "child-1" }])
})

test("held lock wraps the real handle without releasing it", async () => {
    const lockCalls: LockCalls = { acquire: 0, release: 0, heartbeat: 0, held: true }
    const real = lockHandle(lockCalls)
    const lock = createHeldLock("/locks", real)

    assert.equal(lock.directory, "/locks")
    const passthrough = await lock.tryAcquire(SESSION_ID)
    assert.equal(passthrough.sessionID, real.sessionID)
    assert.equal(passthrough.lockPath, real.lockPath)
    assert.deepEqual(passthrough.metadata, real.metadata)
    assert.equal(passthrough.isHeld(), true)
    assert.equal(await passthrough.heartbeat(), true)
    await passthrough.release()

    assert.equal(lockCalls.release, 0)
    assert.equal(lockCalls.heartbeat, 1)
})

test("success streams progress, rounds, and a final result under one lock", async () => {
    const h = harness({
        run: async (runInput) => {
            assert.equal(runInput.instruction.includes("Reduce the context"), true)
            assert.ok(
                runInput.timeoutMs > 0 && runInput.timeoutMs <= 30 * 60_000,
                "the run receives the remaining RPC deadline",
            )
            const held = await runInput.lock.tryAcquire(SESSION_ID)
            assert.equal(held.sessionID, SESSION_ID)
            assert.equal(held.isHeld(), true)
            assert.equal(await held.heartbeat(), true)
            runInput.onChildSessionCreated("child-1")
            await runInput.onRound({ runId: "round-1", childSessionID: "child-1" })
            await runInput.onRound({ runId: "round-2", childSessionID: "child-2" })
            runInput.onChildSessionRemoved("child-1")
            await held.release()
            return result()
        },
    })

    const output = (await h.handler(input({ timeoutMinutes: 30 }), failWith)) as CompressResult

    assert.deepEqual(output, {
        sessionID: SESSION_ID,
        dryRun: false,
        stopped: "completed",
        chunks: 2,
        rounds: 1,
        before: 100,
        after: 40,
        blocks: 3,
        blocksBefore: 1,
        runId: "run-1",
        childSessionID: "child-1",
    })
    assert.equal(h.lockCalls.acquire, 1)
    assert.equal(h.lockCalls.release, 1)
    assert.equal(h.lockCalls.heartbeat, 1)
    assert.equal(h.calls.load, 1)
    assert.equal(h.calls.run, 1)
    assert.deepEqual(h.calls.created, ["child-1"])
    assert.deepEqual(h.calls.removed, ["child-1"])
    assert.deepEqual(eventNames(h.events), [
        "compressProgress",
        "compressProgress",
        "compressRound",
        "compressRound",
        "compressResult",
    ])
    assert.deepEqual(h.events[2]?.data, {
        sessionID: SESSION_ID,
        round: 1,
        runId: "round-1",
        childSessionID: "child-1",
    })
    assert.deepEqual(h.events[3]?.data, {
        sessionID: SESSION_ID,
        round: 2,
        runId: "round-2",
        childSessionID: "child-2",
    })
    assert.equal((h.events[4]?.data as CompressResult).stopped, "completed")
})

test("a completed compress run logs metadata-only OOB boundaries", async () => {
    const { logger, calls } = recordingLogger()
    const h = harness({
        logger,
        now: () => 500,
        run: async () =>
            result({
                runId: "run-logged",
                report: "SECRET REPORT BODY",
                childSessionID: "ses_child_logged",
            }),
    })

    const output = (await h.handler(
        input({ instruction: "SECRET INSTRUCTION TEXT" }),
        failWith,
    )) as CompressResult

    assert.equal(output.stopped, "completed")
    assert.deepEqual(
        calls.map((call) => call.event),
        ["dcp.oob.start", "dcp.oob.end"],
    )
    assert.deepEqual(calls[0]?.fields, { sessionId: SESSION_ID, outcome: "started" })
    assert.deepEqual(calls[1]?.fields, {
        sessionId: SESSION_ID,
        runId: "run-logged",
        outcome: "completed",
        reason: undefined,
        durationMs: 0,
        counts: { afterTokens: 40 },
    })
    const encoded = JSON.stringify(calls)
    for (const forbidden of [
        "SECRET",
        "instruction",
        "report",
        "child",
        "/locks",
        "/mem",
        "opencode-dynamic",
    ]) {
        assert.equal(encoded.includes(forbidden), false)
    }
})

test("a failing compress run logs a fixed reason and preserves the product failure", async () => {
    const { logger, calls } = recordingLogger()
    const h = harness({
        logger,
        now: () => 900,
        run: async () => {
            throw new OobPersistenceError("SECRET PERSISTENCE DETAIL")
        },
    })

    const output = await h.handler(input({ instruction: "SECRET INSTRUCTION TEXT" }), failWith)

    assert.equal(failureType(output), "runFailed")
    assert.equal((output as { message: string }).message, COMPRESS_PUBLIC_ERRORS.persistFailed)
    assert.deepEqual(
        calls.map((call) => call.event),
        ["dcp.oob.start", "dcp.oob.end"],
    )
    assert.deepEqual(calls[1]?.fields, {
        sessionId: SESSION_ID,
        outcome: "failed",
        reason: "write_failed",
        durationMs: 0,
    })
    assert.equal(JSON.stringify(calls).includes("SECRET"), false)
})

test("a held lock logs a conflict skip with no run", async () => {
    const { logger, calls } = recordingLogger()
    const h = harness({
        logger,
        tryAcquire: async () => {
            throw new OobLockedError("busy", SESSION_ID, `/locks/${SESSION_ID}.lock`)
        },
    })

    const output = await h.handler(input(), failWith)

    assert.equal(failureType(output), "alreadyRunning")
    assert.deepEqual(calls, [
        {
            level: "info",
            event: "dcp.compression.skipped",
            fields: { sessionId: SESSION_ID, outcome: "skipped", reason: "conflict" },
        },
    ])
})

test("a disabled logger records nothing and leaves results unchanged", async () => {
    const disabled = recordingLogger({ enabled: false })
    const h = harness({ logger: disabled.logger, run: async () => result() })

    const output = (await h.handler(input(), failWith)) as CompressResult

    assert.equal(output.stopped, "completed")
    assert.deepEqual(disabled.calls, [])
})

test("a throwing logger never changes a product result or failure", async () => {
    const success = harness({
        logger: recordingLogger({ throwOn: "info" }).logger,
        run: async () => result(),
    })
    const successOutput = (await success.handler(input(), failWith)) as CompressResult
    assert.equal(successOutput.stopped, "completed")

    const failure = harness({
        logger: recordingLogger({ throwOn: "info" }).logger,
        run: async () => {
            throw new OobWriteRevokedError("SECRET REVOCATION DETAIL")
        },
    })
    const failureOutput = await failure.handler(input(), failWith)
    assert.equal(failureType(failureOutput), "runFailed")
})

test("dry run returns the plan from the read-only loader without a lock, run, or persistence", async () => {
    const h = harness({ permission: "deny" })
    const output = (await h.handler(
        input({ dryRun: true, instruction: "  keep secrets  ", timeoutMinutes: 0 }),
        failWith,
    )) as CompressResult

    assert.equal(output.dryRun, true)
    assert.equal(output.plan?.instruction, "  keep secrets  ")
    assert.equal(output.plan?.timeoutMinutes, 30)
    assert.equal(output.plan?.permission, "deny")
    assert.equal(output.plan?.before, 0)
    assert.equal(h.calls.verifyTarget, 1)
    assert.equal(h.calls.load, 0)
    assert.equal(h.calls.loadPlan, 1)
    assert.equal(h.lockCalls.acquire, 0)
    assert.equal(h.calls.run, 0)
    assert.deepEqual(eventNames(h.events), ["compressProgress", "compressResult"])
    assert.deepEqual(h.events[1]?.data, { sessionID: SESSION_ID, dryRun: true })
    assert.ok(!JSON.stringify(h.events).includes("keep secrets"))
})

test("permission deny and ask fail before the lock is touched", async () => {
    for (const permission of ["deny", "ask"] as const) {
        const h = harness({ permission })
        const output = await h.handler(input(), failWith)

        assert.equal(failureType(output), "permissionDenied")
        assert.equal(h.lockCalls.acquire, 0)
        assert.equal(h.calls.loadPlan, 1)
        assert.equal(h.calls.load, 0)
        assert.equal(h.calls.run, 0)
        assert.equal(h.events.at(-1)?.name, "compressError")
        assert.equal((h.events.at(-1)?.data as { code: string }).code, "permission-denied")
    }
})

test("config permission applies when the state has no explicit permission", async () => {
    const h = harness({ permission: undefined, configPermission: "deny" })
    const output = await h.handler(input(), failWith)
    assert.equal(failureType(output), "permissionDenied")
    assert.equal(h.lockCalls.acquire, 0)
})

test("already-running lock failure is typed and starts no run", async () => {
    const h = harness({
        tryAcquire: async () => {
            throw new OobLockedError("busy", SESSION_ID, `/locks/${SESSION_ID}.lock`)
        },
    })
    const output = await h.handler(input(), failWith)

    assert.equal(failureType(output), "alreadyRunning")
    assert.equal(h.lockCalls.acquire, 1)
    assert.equal(h.lockCalls.release, 0)
    assert.equal(h.calls.loadPlan, 1)
    assert.equal(h.calls.load, 0)
    assert.equal(h.calls.run, 0)
    assert.equal((h.events.at(-1)?.data as { code: string }).code, "already-running")
})

test("a target load failure fails with fixed public text before locking", async () => {
    const h = harness({
        loadPlan: async () => {
            throw new Error("session lookup failed with token=super-secret")
        },
    })
    const output = await h.handler(input(), failWith)

    assert.equal(failureType(output), "runFailed")
    assert.equal(h.calls.verifyTarget, 1)
    assert.equal(h.calls.loadPlan, 1)
    assert.equal(h.calls.load, 0)
    assert.equal(h.lockCalls.acquire, 0)
    assert.equal(h.events.at(-1)?.name, "compressError")
    assert.equal(
        (h.events.at(-1)?.data as { message: string }).message,
        COMPRESS_PUBLIC_ERRORS.loadFailed,
    )
    assert.ok(!JSON.stringify(h.events).includes("super-secret"))
})

test("a load failure under the acquired lock releases it and starts no run", async () => {
    const h = harness({
        load: async () => {
            throw new Error("persisted state read failed")
        },
    })
    const output = await h.handler(input(), failWith)

    assert.equal(failureType(output), "runFailed")
    assert.equal(h.calls.loadPlan, 2)
    assert.equal(h.calls.load, 1)
    assert.equal(h.lockCalls.acquire, 1)
    assert.equal(h.lockCalls.release, 1)
    assert.equal(h.calls.run, 0)
    assert.equal(
        (h.events.at(-1)?.data as { message: string }).message,
        COMPRESS_PUBLIC_ERRORS.loadFailed,
    )
})

test("a load that stalls under the lock is bounded, cancelled, and returns the timeout partial", async () => {
    let loadSignal: AbortSignal | undefined
    const h = harness({
        load: (_sessionID, options) => {
            loadSignal = options?.signal
            return new Promise(() => {})
        },
    })
    const output = (await h.handler(input({ timeoutMinutes: 0.0005 }), failWith)) as CompressResult

    assert.equal(output.stopped, "timeout")
    assert.equal(output.dryRun, false)
    assert.equal(output.chunks, 0)
    assert.equal(output.rounds, 0)
    assert.equal(output.before, output.after, "the caller's verified baseline is reported")
    assert.equal(output.blocks, output.blocksBefore)
    assert.equal(h.calls.load, 1)
    assert.equal(h.lockCalls.acquire, 1)
    assert.equal(h.lockCalls.release, 1)
    assert.equal(h.calls.run, 0)
    assert.equal(loadSignal?.aborted, true, "the stalled load must be cancelled")
    assert.equal(h.events.at(-1)?.name, "compressResult")
    assert.equal((h.events.at(-1)?.data as CompressResult).stopped, "timeout")
})

test("a post-lock plan that stalls is bounded and returns the verified timeout partial", async () => {
    let plans = 0
    const h = harness({
        loadPlan: async () => {
            plans += 1
            if (plans === 2) return new Promise(() => {})
            return { state: h.state, messages: [] }
        },
    })
    const output = (await h.handler(input({ timeoutMinutes: 0.0005 }), failWith)) as CompressResult

    assert.equal(output.stopped, "timeout")
    assert.equal(output.chunks, 0)
    assert.equal(output.rounds, 0)
    assert.equal(output.before, output.after)
    assert.equal(output.blocks, output.blocksBefore)
    assert.equal(h.calls.loadPlan, 2)
    assert.equal(h.calls.load, 0, "no write-capable load may start after the plan stalls")
    assert.equal(h.calls.run, 0)
    assert.equal(h.lockCalls.acquire, 1)
    assert.equal(h.lockCalls.release, 1)
    assert.equal(h.events.at(-1)?.name, "compressResult")
    assert.equal((h.events.at(-1)?.data as CompressResult).stopped, "timeout")
})

test("a permission revoked between planning and the lock is denied before any write-capable load", async () => {
    const denyState = createSessionState("compact")
    denyState.sessionId = SESSION_ID
    denyState.compressPermission = "deny"
    let plans = 0
    const h = harness({
        loadPlan: async () => {
            plans += 1
            return plans === 1
                ? { state: h.state, messages: [] }
                : { state: denyState, messages: [] }
        },
    })
    const output = await h.handler(input(), failWith)

    assert.equal(failureType(output), "permissionDenied")
    assert.equal(h.calls.loadPlan, 2)
    assert.equal(h.calls.load, 0, "the write-capable loader must not run")
    assert.equal(h.lockCalls.acquire, 1)
    assert.equal(h.lockCalls.release, 1)
    assert.equal(h.calls.run, 0)
    assert.equal((h.events.at(-1)?.data as { code: string }).code, "permission-denied")
})

test("a target location mismatch is rejected before any load, lock, or run", async () => {
    const h = harness({
        verifyTarget: async () => {
            throw new Error(`target lives in /other; token=${"secret"}`)
        },
    })
    const output = await h.handler(input(), failWith)

    assert.equal(failureType(output), "runFailed")
    assert.equal(h.calls.verifyTarget, 1)
    assert.equal(h.calls.load, 0)
    assert.equal(h.calls.loadPlan, 0)
    assert.equal(h.lockCalls.acquire, 0)
    assert.equal(h.calls.run, 0)
    assert.equal(
        (h.events.at(-1)?.data as { message: string }).message,
        COMPRESS_PUBLIC_ERRORS.loadFailed,
    )
    assert.ok(!JSON.stringify(h.events).includes("secret"))
})

test("a subagent is denied before the lock when allowSubAgents is false", async () => {
    const h = harness({ subAgent: true })
    const output = await h.handler(input(), failWith)

    assert.equal(failureType(output), "permissionDenied")
    assert.equal(h.lockCalls.acquire, 0)
    assert.equal(h.calls.run, 0)
    assert.equal(h.events.at(-1)?.name, "compressError")
    assert.equal((h.events.at(-1)?.data as { code: string }).code, "permission-denied")
    assert.equal(
        (h.events.at(-1)?.data as { message: string }).message,
        COMPRESS_PUBLIC_ERRORS.subagentDenied,
    )
})

test("a subagent is allowed when allowSubAgents is true", async () => {
    const h = harness({ subAgent: true, allowSubAgents: true })
    const output = (await h.handler(input(), failWith)) as CompressResult

    assert.equal(output.stopped, "completed")
    assert.equal(h.lockCalls.acquire, 1)
    assert.equal(h.calls.run, 1)
})

test("a lock acquisition that stalls returns the verified timeout partial and starts no run", async () => {
    const h = harness({
        tryAcquire: () => new Promise(() => {}),
    })
    const output = (await h.handler(input({ timeoutMinutes: 0.0005 }), failWith)) as CompressResult

    assert.equal(failureType(output), undefined)
    assert.equal(output.stopped, "timeout")
    assert.equal(output.chunks, 0)
    assert.equal(output.rounds, 0)
    assert.equal(output.before, output.after, "the caller's verified baseline is reported")
    assert.equal(output.blocks, output.blocksBefore)
    assert.equal(h.calls.run, 0)
    assert.equal(h.calls.load, 0)
    assert.equal(h.lockCalls.acquire, 1)
    // The acquisition never settled, so there is no handle to release; the
    // late-release continuation only runs if a handle eventually arrives.
    assert.equal(h.lockCalls.release, 0)
    assert.equal(h.events.at(-1)?.name, "compressResult")
    assert.equal((h.events.at(-1)?.data as CompressResult).stopped, "timeout")
})

test("a post-lock plan failure releases the lock and starts no run", async () => {
    let plans = 0
    const h = harness({
        loadPlan: async () => {
            plans += 1
            if (plans === 2) throw new Error("plan read failed")
            return { state: h.state, messages: [] }
        },
    })
    const output = await h.handler(input(), failWith)

    assert.equal(failureType(output), "runFailed")
    assert.equal(h.calls.loadPlan, 2)
    assert.equal(h.calls.load, 0)
    assert.equal(h.calls.run, 0)
    assert.equal(h.lockCalls.acquire, 1)
    assert.equal(h.lockCalls.release, 1)
    assert.equal(
        (h.events.at(-1)?.data as { message: string }).message,
        COMPRESS_PUBLIC_ERRORS.loadFailed,
    )
})

test("a post-lock plan that resolves after the deadline returns the verified timeout partial", async () => {
    let clock = 0
    let plans = 0
    const h = harness({
        now: () => clock,
        loadPlan: async () => {
            plans += 1
            if (plans === 2) {
                // The fast post-lock plan returns after the absolute deadline.
                clock = 120_000
            }
            return { state: h.state, messages: [] }
        },
    })
    const output = (await h.handler(input({ timeoutMinutes: 1 }), failWith)) as CompressResult

    assert.equal(output.stopped, "timeout")
    assert.equal(output.dryRun, false)
    assert.equal(output.chunks, 0)
    assert.equal(output.rounds, 0)
    assert.equal(output.before, output.after, "the verified baseline is reported unchanged")
    assert.equal(output.blocks, output.blocksBefore)
    assert.equal(h.calls.loadPlan, 2)
    assert.equal(h.calls.load, 0, "no write-capable load may start after the deadline")
    assert.equal(h.calls.run, 0)
    assert.equal(h.lockCalls.acquire, 1)
    assert.equal(h.lockCalls.release, 1)
    assert.equal(h.events.at(-1)?.name, "compressResult")
    assert.equal((h.events.at(-1)?.data as CompressResult).stopped, "timeout")
})

test("a post-lock plan rejection after the deadline returns the verified timeout partial", async () => {
    let clock = 0
    let plans = 0
    const h = harness({
        now: () => clock,
        loadPlan: async () => {
            plans += 1
            if (plans === 2) {
                // The plan rejects quickly, but after the monotonic deadline.
                clock = 120_000
                throw new Error("post-lock plan read failed")
            }
            return { state: h.state, messages: [] }
        },
    })
    h.state.systemPromptTokens = 1_234
    const output = (await h.handler(input({ timeoutMinutes: 1 }), failWith)) as CompressResult

    assert.equal(output.stopped, "timeout")
    assert.equal(output.before, 1_234, "carries the caller's nonzero verified baseline")
    assert.equal(output.after, 1_234)
    assert.equal(h.calls.load, 0)
    assert.equal(h.calls.run, 0)
    assert.equal(h.lockCalls.acquire, 1)
    assert.equal(h.lockCalls.release, 1)
    assert.equal(h.events.at(-1)?.name, "compressResult")
    assert.equal((h.events.at(-1)?.data as CompressResult).stopped, "timeout")
})

test("a write-capable load rejection after the deadline is aborted before its pending write commits", async () => {
    let clock = 0
    let loadSignal: AbortSignal | undefined
    let persistence: Promise<void> | undefined
    let writes = 0
    const h = harness({
        now: () => clock,
        load: (_sessionID, options) => {
            loadSignal = options?.signal
            clock = 120_000
            const signal = options?.signal
            // A write-capable loader begins a persistence attempt before it
            // fails. The attempt is pending and abort-aware: the handler's
            // cancellation settles it as aborted. If the handler never cancels
            // the load, the attempt reaches its commit path and the write
            // counter below fails the assertion.
            persistence = new Promise<"aborted" | "committed">((resolve) => {
                if (!signal) {
                    resolve("committed")
                    return
                }
                if (signal.aborted) {
                    resolve("aborted")
                    return
                }
                signal.addEventListener("abort", () => resolve("aborted"), { once: true })
                setTimeout(() => resolve("committed"), 10)
            }).then((outcome) => {
                if (outcome === "committed") {
                    writes += 1
                }
            })
            throw new Error("write-capable load read failed")
        },
    })
    h.state.systemPromptTokens = 2_500
    const output = (await h.handler(input({ timeoutMinutes: 1 }), failWith)) as CompressResult
    await persistence

    assert.equal(output.stopped, "timeout")
    assert.equal(output.before, 2_500, "carries the caller's nonzero verified baseline")
    assert.equal(output.after, 2_500)
    assert.equal(h.calls.load, 1)
    assert.equal(h.calls.run, 0)
    assert.equal(loadSignal?.aborted, true, "the failed load must be cancelled")
    assert.equal(writes, 0, "the aborted persistence attempt must record zero writes")
    assert.equal(h.lockCalls.acquire, 1)
    assert.equal(h.lockCalls.release, 1)
    assert.equal((h.events.at(-1)?.data as CompressResult).stopped, "timeout")
})

test("a post-lock plan rejection before the deadline still fails as runFailed", async () => {
    let plans = 0
    const h = harness({
        now: () => 0,
        loadPlan: async () => {
            plans += 1
            if (plans === 2) {
                throw new Error("post-lock plan read failed before the deadline")
            }
            return { state: h.state, messages: [] }
        },
    })
    const output = await h.handler(input({ timeoutMinutes: 1 }), failWith)

    assert.equal(failureType(output), "runFailed")
    assert.equal(h.calls.load, 0)
    assert.equal(h.calls.run, 0)
    assert.equal(h.lockCalls.acquire, 1)
    assert.equal(h.lockCalls.release, 1)
    assert.equal(
        (h.events.at(-1)?.data as { message: string }).message,
        COMPRESS_PUBLIC_ERRORS.loadFailed,
    )
})

test("the write-capable load's storage fence rejects a load that crosses the deadline", async () => {
    let clock = 0
    let writes = 0
    const h = harness({
        now: () => clock,
        load: async (_sessionID, loadOptions) => {
            // The loader calls the handler fence only after the clock moved, so
            // the fence, not the pre-load stage check, must stop the run. The
            // callback is required: an optional no-op callback would let this
            // test pass on the handler's later deadline check alone.
            assert.equal(
                typeof loadOptions.assertOwnership,
                "function",
                "the handler must supply a storage fence to the write-capable load",
            )
            clock = 120_000
            loadOptions.assertOwnership!()
            // A fake write immediately after the fence. It may only commit if
            // the fence allowed the load to continue.
            writes += 1
            return { state: h.state, messages: [] }
        },
    })
    const output = (await h.handler(input({ timeoutMinutes: 1 }), failWith)) as CompressResult

    assert.equal(output.stopped, "timeout")
    assert.equal(output.before, output.after)
    assert.equal(h.calls.load, 1)
    assert.equal(h.calls.run, 0)
    assert.equal(writes, 0, "the rejected fence must stop the write that follows it")
    assert.equal(h.lockCalls.release, 1)
})

test("a lock that settles after the deadline returns the timeout partial without loading", async () => {
    let clock = 0
    const h = harness({
        now: () => clock,
        tryAcquire: async () => {
            clock = 120_000
            return h.held
        },
    })
    const output = (await h.handler(input({ timeoutMinutes: 1 }), failWith)) as CompressResult

    assert.equal(output.stopped, "timeout")
    assert.equal(h.calls.loadPlan, 1, "only the preflight plan runs")
    assert.equal(h.calls.load, 0)
    assert.equal(h.calls.run, 0)
    assert.equal(h.lockCalls.acquire, 1)
    assert.equal(h.lockCalls.release, 1)
})

test("a write-capable load that returns after the deadline starts no worker", async () => {
    let clock = 0
    const h = harness({
        now: () => clock,
        load: async () => {
            clock = 120_000
            return { state: h.state, messages: [] }
        },
    })
    const output = (await h.handler(input({ timeoutMinutes: 1 }), failWith)) as CompressResult

    assert.equal(output.stopped, "timeout")
    assert.equal(h.calls.load, 1)
    assert.equal(h.calls.run, 0)
    assert.equal(h.lockCalls.release, 1)
})

test("a permission revoked at the write-capable reload is denied defensively", async () => {
    const denyState = createSessionState("compact")
    denyState.sessionId = SESSION_ID
    denyState.compressPermission = "deny"
    const h = harness({ load: async () => ({ state: denyState, messages: [] }) })
    const output = await h.handler(input(), failWith)

    assert.equal(failureType(output), "permissionDenied")
    assert.equal(h.calls.load, 1)
    assert.equal(h.calls.run, 0)
    assert.equal(h.lockCalls.acquire, 1)
    assert.equal(h.lockCalls.release, 1)
    assert.equal((h.events.at(-1)?.data as { code: string }).code, "permission-denied")
})

test("a lock acquired after the deadline returns the verified timeout partial and releases once", async () => {
    const calls: LockCalls = { acquire: 0, release: 0, heartbeat: 0, held: true }
    const late = lockHandle(calls)
    let resolveAcquire: (handle: OobLockHandle) => void = () => {}
    const acquisition = new Promise<OobLockHandle>((resolve) => {
        resolveAcquire = resolve
    })
    const h = harness({ tryAcquire: () => acquisition })
    const output = (await h.handler(input({ timeoutMinutes: 0.0005 }), failWith)) as CompressResult

    // The preflight verified a baseline before the lock; expiry is a partial
    // timeout, not a discarded run failure, and starts no load or write.
    assert.equal(output.stopped, "timeout")
    assert.equal(output.chunks, 0)
    assert.equal(output.rounds, 0)
    assert.equal(output.after, output.before, "the verified baseline is preserved verbatim")
    assert.equal(output.blocks, output.blocksBefore)
    assert.equal(h.calls.loadPlan, 1, "only the preflight plan ran")
    assert.equal(h.calls.load, 0, "no write-capable load ran")
    assert.equal(h.calls.run, 0)
    assert.equal(h.lockCalls.release, 0, "no handle existed at timeout")

    // The acquisition only settles after the caller already returned.
    resolveAcquire(late)
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(calls.release, 1, "the late handle must be released exactly once")
})

test("a late-acquired handle whose release throws is ignored", async () => {
    let releaseAttempts = 0
    let resolveAcquire: (handle: OobLockHandle) => void = () => {}
    const acquisition = new Promise<OobLockHandle>((resolve) => {
        resolveAcquire = resolve
    })
    const h = harness({ tryAcquire: () => acquisition })
    const output = (await h.handler(input({ timeoutMinutes: 0.0005 }), failWith)) as CompressResult
    assert.equal(output.stopped, "timeout")

    resolveAcquire({
        sessionID: SESSION_ID,
        lockPath: `/locks/${SESSION_ID}.lock`,
        metadata: {
            sessionID: SESSION_ID,
            runId: "late",
            pid: 1,
            hostname: "host",
            startedAt: 1,
            heartbeatAt: 1,
        },
        isHeld: () => true,
        freshFor: () => true,
        leaseRemainingMs: () => OOB_LOCK_LEASE_MS,
        heartbeat: async () => true,
        renew: async () => true,
        release: async () => {
            releaseAttempts += 1
            throw new Error("handle already gone")
        },
    })
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(releaseAttempts, 1)
})

test("a late lock acquisition failure after the deadline is ignored", async () => {
    let rejectAcquire: (error: unknown) => void = () => {}
    const acquisition = new Promise<OobLockHandle>((_, reject) => {
        rejectAcquire = reject
    })
    const h = harness({ tryAcquire: () => acquisition })
    const output = (await h.handler(input({ timeoutMinutes: 0.0005 }), failWith)) as CompressResult
    assert.equal(output.stopped, "timeout")

    rejectAcquire(new Error("acquisition failed late"))
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(h.lockCalls.release, 0)
})

test("a release that never settles is bounded and cannot replace the mapped outcome", async () => {
    const h = harness({
        tryAcquire: async () => ({
            ...lockHandle({ acquire: 1, release: 0, heartbeat: 0, held: true }),
            release: () => new Promise<never>(() => {}),
        }),
        releaseTimeoutMs: 20,
    })
    const started = Date.now()
    const output = (await h.handler(input(), failWith)) as CompressResult

    assert.equal(output.stopped, "completed")
    assert.ok(Date.now() - started < 1_000, "the bounded release must settle the RPC")
    assert.equal(h.calls.run, 1)
})

test("a rejecting release leaves the mapped failure intact and runs exactly once", async () => {
    let releases = 0
    const h = harness({
        tryAcquire: async () => ({
            ...lockHandle({ acquire: 1, release: 0, heartbeat: 0, held: true }),
            release: async () => {
                releases += 1
                throw new Error("release adapter exploded")
            },
        }),
        run: async () => {
            throw new Error("worker exploded")
        },
    })
    const output = await h.handler(input(), failWith)

    assert.equal(failureType(output), "runFailed")
    assert.equal(
        (output as { message: string }).message,
        COMPRESS_PUBLIC_ERRORS.runFailed,
        "the release failure must not replace the mapped response",
    )
    assert.equal(releases, 1, "release runs exactly once")
})

test("an unexpected lock acquisition error fails the request", async () => {
    const h = harness({
        tryAcquire: async () => {
            throw new Error("lock directory unavailable")
        },
    })
    const output = await h.handler(input(), failWith)

    assert.equal(failureType(output), "runFailed")
    assert.equal(h.lockCalls.acquire, 1)
    assert.equal(h.calls.run, 0)
    assert.equal((h.events.at(-1)?.data as { code: string }).code, "run-failed")
    assert.equal(
        (h.events.at(-1)?.data as { message: string }).message,
        COMPRESS_PUBLIC_ERRORS.lockFailed,
    )
})

test("timeout and budget return partial results instead of errors", async () => {
    const budget = harness({ run: async () => result({ stopped: "budget", after: 90 }) })
    const budgetOutput = (await budget.handler(input(), failWith)) as CompressResult
    assert.equal(budgetOutput.stopped, "budget")
    assert.equal(budgetOutput.after, 90)
    assert.equal(budget.lockCalls.release, 1)

    // A stalled prompt must be bounded by the runner's wall clock. The old
    // runner created its timeout race only after session.prompt resolved, so a
    // never-settling submission stranded the RPC request and the lock.
    const runtime = createOutOfBandRuntime()
    const storage = memoryStorage()
    const sessionCalls = { prompts: 0, interrupts: 0, removals: 0 }
    const stalledSession = {
        async create() {
            return { id: "child-stalled" }
        },
        prompt() {
            sessionCalls.prompts += 1
            return new Promise(() => {})
        },
        async wait() {},
        async context() {
            return []
        },
        async get() {
            return {
                id: "child-stalled",
                agent: "build",
                model: { providerID: "provider", id: "model" },
            }
        },
        async synthetic() {},
        async interrupt() {
            sessionCalls.interrupts += 1
        },
    }
    let h: ReturnType<typeof harness>
    const host: OutOfBandToolHost = {
        config: {
            compress: { outOfBandMaxChunks: 1 },
            experimental: { allowSubAgents: false },
        } as unknown as PluginConfig,
        logger: {
            info() {},
            debug() {},
            warn() {},
            error() {},
            saveContext: async () => {},
        } as any,
        runtime,
        loadTarget: async () => ({ state: h.state, messages: [] }),
        legacyFor: () => ({ execute: async () => "" }),
    }
    h = harness({
        run: createOutOfBandRunAdapter({
            run: runOutOfBandAgent,
            session: stalledSession as unknown as OutOfBandSessionApi,
            host,
            runtime,
            directory: "/project",
            storage: storage.storage,
            removeChild: async () => {
                sessionCalls.removals += 1
            },
        }),
    })

    const output = (await h.handler(input({ timeoutMinutes: 0.001 }), failWith)) as CompressResult

    assert.equal(output.stopped, "timeout")
    assert.equal(output.rounds, 1)
    assert.equal(sessionCalls.prompts, 1)
    assert.equal(sessionCalls.removals, 1, "disposal owns the single interrupt")
    assert.equal(h.lockCalls.acquire, 1)
    assert.equal(h.lockCalls.release, 1)
    // The publication fence forbids any save once the deadline has passed:
    // the timeout partial is returned without publishing new state.
    assert.equal(storage.writes.length, 0, "no write may run after the deadline")
    assert.equal(storage.files.size, 0)
    assert.equal(h.events.at(-1)?.name, "compressResult")
})

test("run failures emit an error and release the lock", async () => {
    const h = harness({
        run: async () => {
            throw new Error("worker exploded")
        },
    })
    const output = await h.handler(input(), failWith)

    assert.equal(failureType(output), "runFailed")
    assert.equal(h.lockCalls.release, 1)
    assert.equal(h.events.at(-1)?.name, "compressError")
    assert.equal(
        (h.events.at(-1)?.data as { message: string }).message,
        COMPRESS_PUBLIC_ERRORS.runFailed,
    )
    assert.ok(!JSON.stringify(h.events).includes("worker exploded"))
})

test("a lost run lock is reported as already running and the lock is released", async () => {
    const h = harness({
        run: async () => {
            throw new OobLockedError("busy", SESSION_ID, `/locks/${SESSION_ID}.lock`)
        },
    })
    const output = await h.handler(input(), failWith)

    assert.equal(failureType(output), "alreadyRunning")
    assert.equal(h.lockCalls.release, 1)
    assert.equal((h.events.at(-1)?.data as { code: string }).code, "already-running")
})

test("a runner persistence failure fails the request and releases the lock", async () => {
    const h = harness({
        run: async () => {
            throw new OobPersistenceError()
        },
    })
    const output = await h.handler(input({ instruction: "compress it" }), failWith)

    assert.equal(failureType(output), "runFailed")
    assert.equal(h.calls.run, 1)
    assert.equal(h.lockCalls.release, 1)
    assert.equal(h.events.at(-1)?.name, "compressError")
    assert.equal(
        (h.events.at(-1)?.data as { message: string }).message,
        COMPRESS_PUBLIC_ERRORS.persistFailed,
    )
})

test("rejected progress, round, and result emits never gate a successful run", async () => {
    for (const rejected of ["compressProgress", "compressRound", "compressResult"] as const) {
        const h = harness({
            emit: async (name) => {
                if (name === rejected) throw new Error("stream dropped")
            },
            run: async (runInput) => {
                await runInput.onRound({ runId: "round-1", childSessionID: "child-1" })
                return result()
            },
        })
        const output = (await h.handler(input(), failWith)) as CompressResult

        assert.equal(output.stopped, "completed")
        assert.equal(h.calls.run, 1)
        assert.equal(h.lockCalls.release, 1)
    }
})

test("a rejected error emit still returns the typed failure and releases the lock", async () => {
    const h = harness({
        emit: async (name) => {
            if (name === "compressError") throw new Error("error stream dropped")
        },
        run: async () => {
            throw new Error("worker exploded")
        },
    })
    const output = await h.handler(input(), failWith)

    assert.equal(failureType(output), "runFailed")
    assert.equal(h.lockCalls.release, 1)
})

test("a synchronously throwing event transport never gates the run", async () => {
    const h = harness({
        emit: ((name: string) => {
            if (name === "compressRound") throw new Error("sync stream failure")
        }) as unknown as CompressEmit,
        run: async (runInput) => {
            await runInput.onRound({ runId: "round-1", childSessionID: "child-1" })
            return result()
        },
    })
    const output = (await h.handler(input(), failWith)) as CompressResult

    assert.equal(output.stopped, "completed")
    assert.equal(h.lockCalls.release, 1)
})

test("a never-settling event transport never blocks the run or strands the lock", async () => {
    const stalled = new Promise<void>(() => {})
    const h = harness({
        emit: () => stalled,
        run: async (runInput) => {
            await runInput.onRound({ runId: "round-1", childSessionID: "child-1" })
            return result()
        },
    })
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("handler awaited a stalled emit")), 500)
    })
    try {
        const output = (await Promise.race([
            h.handler(input(), failWith),
            timeout,
        ])) as CompressResult

        assert.equal(output.stopped, "completed")
        assert.equal(h.lockCalls.release, 1)
    } finally {
        if (timer) clearTimeout(timer)
    }
})

interface FakeSessionInfo {
    id: string
    parentID?: string
    agent?: string
    model?: { providerID: string; id: string; variant?: string }
    location?: { directory: string; workspaceID?: string }
    permissions?: Array<{ action: string; resource: string; effect: "allow" | "deny" | "ask" }>
    metadata?: Record<string, unknown>
}

function memoryRunRegistry(sharedFiles?: Map<string, string>): {
    registry: OobActiveRunRegistry
    files: Map<string, string>
    calls: { reads: number; writes: number; unlinks: number }
} {
    const files = sharedFiles ?? new Map<string, string>()
    const calls = { reads: 0, writes: 0, unlinks: 0 }
    const fileSystem: OobActiveRunRegistryFileSystem = {
        mkdir: async () => {},
        readFile: async (path) => {
            const content = files.get(path)
            if (content === undefined) {
                const error = new Error(`ENOENT: ${path}`) as Error & { code?: string }
                error.code = "ENOENT"
                throw error
            }
            calls.reads += 1
            return content
        },
        writeFile: async (path, data) => {
            calls.writes += 1
            files.set(path, data)
        },
        unlink: async (path) => {
            calls.unlinks += 1
            files.delete(path)
        },
    }
    return {
        registry: createOobActiveRunRegistry({ directory: "/mem/runs", fileSystem }),
        files,
        calls,
    }
}

function memoryStorage(): {
    storage: StorageOptions
    files: Map<string, string>
    writes: string[]
    reads: string[]
} {
    const files = new Map<string, string>()
    const dirs = new Set<string>()
    const writes: string[] = []
    const reads: string[] = []
    const io: StorageIo = {
        existsSync: (path) => files.has(path) || dirs.has(path),
        mkdir: async (path) => {
            dirs.add(path)
        },
        readFile: async (path) => {
            const content = files.get(path)
            if (content === undefined) {
                throw new Error(`ENOENT: ${path}`)
            }
            reads.push(path)
            return content
        },
        writeFile: async (path, content) => {
            writes.push(path)
            files.set(path, content)
        },
        readdir: async (path) =>
            [...files.keys()]
                .filter((file) => file.startsWith(`${path}/`))
                .map((file) => file.slice(path.length + 1)),
    }
    return { storage: { baseDir: "/mem/dcp", io }, files, writes, reads }
}

interface AtomicMemoryStorage {
    storage: StorageOptions
    files: Map<string, string>
    writes: string[]
    renames: Array<{ from: string; to: string }>
    /** Reads served while this adapter's publication guard was held. */
    guardedReads: string[]
    /** Staged token recorded for a held guard path, or undefined when free. */
    guardToken: (guardPath: string) => string | undefined
    /** Absolute path of the current guard holder, or null when free. */
    guardHolder: () => string | null
    /** Commit through the same guard/stage/rename path another process uses. */
    commitExternally: (path: string, content: string) => Promise<void>
}

/**
 * In-memory adapter that models the production atomic publication surface: a
 * publication guard is an exclusive section, a commit stages a temp file and
 * atomically renames it, and a discarded stage is unlinked. The migration
 * concurrency tests use it so the guarded `mutatePersistedStateUnderGuard`
 * branch runs instead of the legacy partial-adapter fallback.
 */
function atomicMemoryStorage(): AtomicMemoryStorage {
    const files = new Map<string, string>()
    const dirs = new Set<string>()
    const writes: string[] = []
    const renames: Array<{ from: string; to: string }> = []
    const guardedReads: string[] = []
    interface GuardWaiter {
        token: string
        signal?: AbortSignal
        resolve: (owner: PublicationGuardOwner) => void
        reject: (error: Error) => void
        onAbort?: () => void
    }
    const guards = new Map<string, PublicationGuardOwner>()
    const guardTokens = new Map<string, string>()
    const waiters = new Map<string, GuardWaiter[]>()
    let nextGuardIno = 1
    let externalNonce = 0

    function abortError(): Error {
        return Object.assign(new Error("publication guard wait aborted"), {
            name: "AbortError",
        })
    }

    function grant(guardPath: string, token: string): PublicationGuardOwner {
        const owner = { path: guardPath, dev: 1, ino: nextGuardIno++ }
        guards.set(guardPath, owner)
        guardTokens.set(guardPath, token)
        return owner
    }

    function removeWaiter(guardPath: string, waiter: GuardWaiter): void {
        const queue = waiters.get(guardPath)
        if (!queue) {
            return
        }
        const index = queue.indexOf(waiter)
        if (index >= 0) {
            queue.splice(index, 1)
        }
        if (queue.length === 0) {
            waiters.delete(guardPath)
        }
        if (waiter.onAbort) {
            waiter.signal?.removeEventListener("abort", waiter.onAbort)
        }
    }

    function acquire(
        guardPath: string,
        token: string,
        signal?: AbortSignal,
    ): Promise<PublicationGuardOwner> {
        if (signal?.aborted) {
            return Promise.reject(abortError())
        }
        if (!guards.has(guardPath)) {
            return Promise.resolve(grant(guardPath, token))
        }
        const heldToken = guardTokens.get(guardPath)
        if (heldToken !== token) {
            // The production guard refuses to publish a baseline that no longer
            // matches what was staged, so a mismatched token never waits.
            return Promise.reject(
                new Error(
                    `publication guard token mismatch for ${guardPath}: ` +
                        `held ${heldToken ?? "none"}, requested ${token}`,
                ),
            )
        }
        return new Promise((resolve, reject) => {
            const waiter: GuardWaiter = { token, signal, resolve, reject }
            const queue = waiters.get(guardPath) ?? []
            queue.push(waiter)
            waiters.set(guardPath, queue)
            if (signal) {
                waiter.onAbort = () => {
                    removeWaiter(guardPath, waiter)
                    reject(abortError())
                }
                signal.addEventListener("abort", waiter.onAbort, { once: true })
            }
        })
    }

    function release(owner: PublicationGuardOwner): void {
        const holder = guards.get(owner.path)
        if (!holder || holder.ino !== owner.ino) {
            throw new Error(`release without ownership: ${owner.path}`)
        }
        guards.delete(owner.path)
        guardTokens.delete(owner.path)
        const queue = waiters.get(owner.path)
        const waiter = queue?.shift()
        if (!queue || queue.length === 0) {
            waiters.delete(owner.path)
        }
        if (waiter) {
            if (waiter.onAbort) {
                waiter.signal?.removeEventListener("abort", waiter.onAbort)
            }
            waiter.resolve(grant(owner.path, waiter.token))
        }
    }

    function renameSync(from: string, to: string): void {
        renames.push({ from, to })
        const content = files.get(from)
        if (content === undefined) {
            throw new Error(`ENOENT: ${from}`)
        }
        files.delete(from)
        files.set(to, content)
    }

    const io: StorageIo = {
        existsSync: (path) => files.has(path) || dirs.has(path),
        mkdir: async (path) => {
            dirs.add(path)
        },
        readFile: async (path) => {
            const content = files.get(path)
            if (content === undefined) {
                throw new Error(`ENOENT: ${path}`)
            }
            if (guards.has(`${path}.publish-guard`)) {
                guardedReads.push(path)
            }
            return content
        },
        writeFile: async (path, content) => {
            writes.push(path)
            files.set(path, content)
        },
        readdir: async (path) =>
            [...files.keys()]
                .filter((file) => file.startsWith(`${path}/`))
                .map((file) => file.slice(path.length + 1)),
        renameSync,
        unlink: async (path) => {
            if (!files.delete(path)) {
                throw new Error(`ENOENT: ${path}`)
            }
        },
        acquirePublicationGuard: (guardPath, token, signal) => acquire(guardPath, token, signal),
        releasePublicationGuard: async (owner) => release(owner),
    }

    return {
        storage: { baseDir: "/mem/dcp", io },
        files,
        writes,
        renames,
        guardedReads,
        guardToken: (guardPath) => guardTokens.get(guardPath),
        guardHolder: () => guards.keys().next().value ?? null,
        commitExternally: async (path, content) => {
            const guardPath = `${path}.publish-guard`
            const owner = await acquire(guardPath, "state")
            try {
                const tempPath = `${path}.tmp-external-${externalNonce++}`
                writes.push(tempPath)
                files.set(tempPath, content)
                renameSync(tempPath, path)
            } finally {
                release(owner)
            }
        },
    }
}

interface MemoryConfig {
    options: ConfigOptions
    files: Map<string, string>
    dirs: Set<string>
    writes: string[]
    configPath: string
}

function memoryConfig(): MemoryConfig {
    const homeDir = "/mem/home"
    const files = new Map<string, string>()
    const dirs = new Set<string>()
    const writes: string[] = []
    const options: ConfigOptions = {
        env: {},
        homeDir,
        exists: (path) => files.has(path) || dirs.has(path),
        stat: () => ({ isDirectory: () => true }),
        mkdir: (path) => {
            dirs.add(path)
        },
        readFile: (path) => {
            const content = files.get(path)
            if (content === undefined) {
                throw new Error(`ENOENT: ${path}`)
            }
            return content
        },
        writeFile: (path, content) => {
            writes.push(path)
            files.set(path, content)
        },
        schedule: () => {},
        parseJson: (text) => JSON.parse(text),
    }
    return {
        options,
        files,
        dirs,
        writes,
        configPath: join(homeDir, ".config", "opencode", "dcp.json"),
    }
}

function memoryPromptStore(): PromptStoreOptions {
    const files = new Map<string, string>()
    const dirs = new Set<string>()
    return {
        fileSystem: {
            existsSync: (path) => files.has(path) || dirs.has(path),
            statSync: () => ({ isDirectory: () => true }),
            readFileSync: (path) => {
                const content = files.get(path)
                if (content === undefined) throw new Error(`ENOENT: ${path}`)
                return content
            },
            writeFileSync: (path, content) => {
                files.set(path, content)
            },
            mkdirSync: (path) => {
                dirs.add(path)
            },
        },
        environment: {
            get: () => undefined,
            homedir: () => "/mem/home",
        },
    }
}

function memoryLogger(): LoggerDependencies {
    return {
        env: {},
        homedir: () => "/mem/home",
        existsSync: () => false,
        mkdir: async () => {},
        writeFile: async () => {},
        now: () => new Date(0),
        captureStack: () => [],
    }
}

function pluginHarness(options: {
    directory: string
    workspaceID?: string
    sessions: Map<string, FakeSessionInfo>
    entries: (sessionID: string) => unknown[]
    permissionEffect?: "allow" | "deny" | "ask"
    permissions?: Array<{ action: string; resource: string; effect: "allow" | "deny" | "ask" }>
    /** Overrides a session lookup; `attempt` counts reads per session. */
    getSession?: (sessionID: string, attempt: number) => FakeSessionInfo | undefined
    /** Returns an agent record with no permissions list. */
    agentWithoutPermissions?: boolean
    /** Injects persistence; defaults to an in-memory adapter. */
    storage?: StorageOptions
    /** Injects the shared OOB lock; defaults to an in-memory adapter. */
    lock?: OobSessionLock
    /** Injects the persisted active-run registry; defaults to an in-memory adapter. */
    runRegistry?: OobActiveRunRegistry
    /** Injects configuration I/O; defaults to an in-memory config home. */
    config?: MemoryConfig
    /** Injects prompt-store I/O; defaults to an in-memory adapter. */
    prompts?: PromptStoreOptions
    /** Models reported by the model registry; populates the context limits. */
    models?: Array<{ providerID: string; id: string; limit: { context: number } }>
    /** Captures registered session hook callbacks by name. */
    hooks?: Map<string, (event: any) => Promise<unknown>>
    /** Clock for the fake shared lock's lease metadata; defaults to Date.now. */
    now?: () => number
    /** Records a permission prompt raised by an in-band tool execution. */
    assertPermission?: (input: {
        sessionID: string
        agent?: string
        action: string
        resources: string[]
        save?: string[]
        source?: { type: "tool"; messageID: string; id: string }
    }) => Promise<void>
}) {
    const configIo = options.config ?? memoryConfig()
    const promptStore = options.prompts ?? memoryPromptStore()
    const logger = memoryLogger()
    const lockNow = options.now ?? (() => Date.now())
    const handlers: Record<string, (input: any, context: any) => Promise<any>> = {}
    const events: Array<{ name: string; data: any }> = []
    const created: string[] = []
    const childSessions = new Set<string>()
    const removed: string[] = []
    const synthetics: string[] = []
    const prompts: string[] = []
    const tools = new Map<string, any>()
    const commands = new Map<string, any>()
    const getAttempts = new Map<string, number>()
    let agentGets = 0
    const memory = memoryStorage()
    const lockCalls = { acquire: 0, release: 0, heartbeat: 0 }
    const runRegistry = options.runRegistry ?? memoryRunRegistry().registry
    const lock: OobSessionLock = options.lock ?? {
        directory: "/mem/locks",
        tryAcquire: async (sessionID) => {
            lockCalls.acquire += 1
            const acquiredAt = lockNow()
            const metadata: OobLockHandle["metadata"] = {
                sessionID,
                runId: "run-registered",
                pid: 1,
                hostname: "host",
                startedAt: acquiredAt,
                heartbeatAt: acquiredAt,
            }
            return {
                sessionID,
                lockPath: `/mem/locks/${sessionID}.lock`,
                metadata,
                isHeld: () => true,
                freshFor: (minRemainingMs) =>
                    OOB_LOCK_LEASE_MS - (lockNow() - metadata.heartbeatAt) >= minRemainingMs,
                leaseRemainingMs: () =>
                    Math.max(0, OOB_LOCK_LEASE_MS - (lockNow() - metadata.heartbeatAt)),
                heartbeat: async () => {
                    lockCalls.heartbeat += 1
                    metadata.heartbeatAt = lockNow()
                    return true
                },
                renew: async (minRemainingMs) => {
                    lockCalls.heartbeat += 1
                    metadata.heartbeatAt = lockNow()
                    return OOB_LOCK_LEASE_MS >= minRemainingMs
                },
                release: async () => {
                    lockCalls.release += 1
                },
            }
        },
    }

    const ctx = {
        location: {
            directory: options.directory,
            workspaceID: options.workspaceID,
            project: {
                id: "project-1",
                directory: options.directory,
                canonical: options.directory,
            },
        },
        model: {
            transform: async (callback: (editor: any) => void) => {
                callback({ list: () => options.models ?? [] })
                return { dispose: async () => {} }
            },
        },
        session: {
            hook: async (name: string, callback: (event: any) => Promise<unknown>) => {
                options.hooks?.set(name, callback)
                return { dispose: async () => {} }
            },
            get: async ({ sessionID }: { sessionID: string }) => {
                const attempt = getAttempts.get(sessionID) ?? 0
                getAttempts.set(sessionID, attempt + 1)
                const info = options.getSession
                    ? options.getSession(sessionID, attempt)
                    : options.sessions.get(sessionID)
                if (!info) {
                    // The out-of-band runner reads the child record to learn
                    // its terminal outcome. Keep the fake as capable as the SDK
                    // by returning a successful child record for created ids.
                    if (childSessions.has(sessionID)) {
                        return {
                            id: sessionID,
                            agent: "build",
                            model: { providerID: "provider", id: "model" },
                            outcome: "succeeded",
                        }
                    }
                    throw new Error("unknown session")
                }
                return info
            },
            context: async ({ sessionID }: { sessionID: string }) => options.entries(sessionID),
            create: async () => {
                const id = `child-${created.length + 1}`
                created.push(id)
                childSessions.add(id)
                return { id }
            },
            prompt: async (input: any) => {
                prompts.push(input?.path?.id ?? input?.sessionID ?? "unknown")
            },
            wait: async () => {},
            synthetic: async (input: { text: string }) => {
                synthetics.push(input.text)
            },
            // Production disposes children through the adapter's supported
            // interrupt/abort surface; the fake exposes exactly that.
            interrupt: async ({ sessionID }: { sessionID: string }) => {
                removed.push(sessionID)
            },
        },
        agent: {
            get: async ({ agentID }: { agentID: string }) => {
                agentGets += 1
                return options.agentWithoutPermissions
                    ? { data: { id: agentID } }
                    : {
                          data: {
                              id: agentID,
                              permissions:
                                  options.permissions ??
                                  (options.permissionEffect
                                      ? [
                                            {
                                                action: "compress",
                                                resource: "*",
                                                effect: options.permissionEffect,
                                            },
                                        ]
                                      : []),
                          },
                      }
            },
        },
        permission: { assert: options.assertPermission },
        command: {
            transform: async (callback: (editor: any) => void) => {
                callback({
                    add: (entry: { name: string }) => {
                        commands.set(entry.name, entry)
                    },
                })
                return { dispose: async () => {} }
            },
        },
        tool: {
            transform: async (callback: (editor: any) => void) => {
                callback({
                    add: (entry: { name: string }) => {
                        tools.set(entry.name, entry)
                    },
                })
                return { dispose: async () => {} }
            },
        },
        rpc: {
            register: async (_definition: unknown, registered: Record<string, unknown>) => {
                Object.assign(handlers, registered)
                return {
                    events: {
                        emit: async (name: string, data: unknown) => {
                            events.push({ name, data })
                        },
                    },
                    dispose: async () => {},
                }
            },
        },
    }

    return {
        ctx,
        handlers,
        events,
        created,
        removed,
        synthetics,
        prompts,
        promptStore,
        logger,
        tools,
        commands,
        storage: options.storage ?? memory.storage,
        memory,
        lock,
        lockCalls,
        runRegistry,
        config: configIo,
        agentGets: () => agentGets,
        sessionGets: () => [...getAttempts.values()].reduce((total, count) => total + count, 0),
    }
}

function rpcCallContext() {
    return {
        signal: new AbortController().signal,
        error: (type: string, message: string, data: unknown) => ({ type, message, data }),
    }
}

function nextTick(): Promise<void> {
    return new Promise((resolve) => setImmediate(resolve))
}

/**
 * Await a request that must settle immediately. A request stuck in a per-session
 * or admission queue would otherwise hang the whole test run.
 */
function immediateOutcome<T>(
    promise: Promise<T>,
    timeoutMs = 100,
): Promise<{ kind: "value"; value: T } | { kind: "error"; error: unknown } | { kind: "timeout" }> {
    let timer!: ReturnType<typeof setTimeout>
    const timeout = new Promise<{ kind: "timeout" }>((resolve) => {
        timer = setTimeout(() => resolve({ kind: "timeout" }), timeoutMs)
    })
    return Promise.race([
        promise.then(
            (value) => ({ kind: "value" as const, value }),
            (error) => ({ kind: "error" as const, error }),
        ),
        timeout,
    ]).finally(() => {
        clearTimeout(timer)
    })
}

test("the registered compress handler runs end to end and keeps raw text off the channel", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = `ses_rpc_registration_${Date.now()}`
    let entries: unknown[] = []
    const sessions = new Map<string, FakeSessionInfo>([
        [
            sessionID,
            {
                id: sessionID,
                agent: "build",
                model: { providerID: "provider", id: "model" },
                location: { directory, workspaceID: "ws-1" },
                permissions: [],
            },
        ],
        [
            "ses_rpc_other",
            {
                id: "ses_rpc_other",
                agent: "build",
                location: { directory: join(directory, "other") },
                permissions: [],
            },
        ],
        [
            "ses_rpc_ws_other",
            {
                id: "ses_rpc_ws_other",
                agent: "build",
                location: { directory, workspaceID: "ws-2" },
                permissions: [],
            },
        ],
        [
            "ses_rpc_ws_missing",
            {
                id: "ses_rpc_ws_missing",
                agent: "build",
                location: { directory },
                permissions: [],
            },
        ],
        [
            "ses_rpc_moving",
            {
                id: "ses_rpc_moving",
                agent: "build",
                location: { directory, workspaceID: "ws-1" },
                permissions: [],
            },
        ],
    ])
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions,
        entries: (id) => (id === sessionID ? entries : []),
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        getSession: (id, attempt) =>
            id === "ses_rpc_moving" && attempt > 0
                ? {
                      id,
                      agent: "build",
                      location: { directory: join(directory, "moved") },
                      permissions: [],
                  }
                : sessions.get(id),
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })

    try {
        const output = await h.handlers.compress!(
            { sessionID, instruction: "compress the auth decisions", timeoutMinutes: 5 },
            rpcCallContext(),
        )

        assert.equal(output.stopped, "completed")
        assert.deepEqual(
            h.events.map((event) => event.name),
            ["compressProgress", "compressProgress", "compressRound", "compressResult"],
        )
        assert.equal(h.created.length, 1)
        assert.deepEqual(h.removed, h.created)
        assert.ok(!JSON.stringify(h.events).includes("compress the auth decisions"))
        // RPC-driven runs must not copy worker text, instructions, paths, or
        // credentials into the public synthetic transcript.
        assert.deepEqual(h.synthetics, [])
        assert.ok(h.memory.writes.length > 0, "the injected writer must observe the save")
        assert.equal(h.lockCalls.acquire, 1)
        assert.equal(h.lockCalls.release, 1)

        const stateFile = join("/mem/dcp", `${sessionID}.json`)
        const persistedBefore = h.memory.files.get(stateFile)
        assert.ok(persistedBefore)
        assert.equal(JSON.parse(persistedBefore).manualMode, false)
        // The real runner's cleanup save must go through the injected storage,
        // so the state only exists in the in-memory adapter. Setup may write a
        // default config, but only through the injected config adapter.
        assert.ok(h.memory.writes.includes(stateFile))
        assert.ok(
            h.config.writes.every((path) => path.startsWith("/mem/home/")),
            "setup must only write through the injected config adapter",
        )

        // A real user turn plus a completed compaction would make the
        // write-capable loader reset and save. The dry-run planner must not.
        h.memory.writes.length = 0
        entries = [
            { id: "u-1", type: "user", text: "hello", time: { created: 1 } },
            {
                id: "cmp-1",
                type: "compaction",
                status: "completed",
                time: { created: 9_999_999 },
            },
        ]
        const dry = await h.handlers.compress!(
            { sessionID, dryRun: true, instruction: "raw planner instruction" },
            rpcCallContext(),
        )

        assert.equal(dry.dryRun, true)
        assert.equal(dry.plan.instruction, "raw planner instruction")
        assert.equal(h.memory.files.get(stateFile), persistedBefore)
        assert.deepEqual(h.memory.writes, [])
        assert.ok(!JSON.stringify(h.events).includes("raw planner instruction"))
        assert.deepEqual(h.events.at(-1)?.data, { sessionID, dryRun: true })

        const createdBefore = h.created.length
        const mismatch = await h.handlers.compress!(
            { sessionID: "ses_rpc_other" },
            rpcCallContext(),
        )

        assert.equal(mismatch.type, "runFailed")
        assert.equal(mismatch.message, COMPRESS_PUBLIC_ERRORS.loadFailed)
        assert.equal(h.created.length, createdBefore)
        assert.equal(h.events.at(-1)?.data.code, "run-failed")
        assert.equal(h.events.at(-1)?.data.message, COMPRESS_PUBLIC_ERRORS.loadFailed)

        const workspaceMismatch = await h.handlers.compress!(
            { sessionID: "ses_rpc_ws_other" },
            rpcCallContext(),
        )

        assert.equal(workspaceMismatch.type, "runFailed")
        assert.equal(h.created.length, createdBefore)
        assert.equal(h.events.at(-1)?.data.message, COMPRESS_PUBLIC_ERRORS.loadFailed)

        // The installed host omits the workspace ID for local sessions. A
        // same-directory target with no workspace ID must still be accepted.
        const missingWorkspace = await h.handlers.compress!(
            { sessionID: "ses_rpc_ws_missing", dryRun: true },
            rpcCallContext(),
        )
        assert.equal(missingWorkspace.dryRun, true)
        assert.equal(missingWorkspace.plan.sessionID, "ses_rpc_ws_missing")
        assert.equal(h.created.length, createdBefore)

        // A target that moves after the preflight verify must be rejected by
        // the loader's own record check before any agent lookup or state work.
        const agentGetsBefore = h.agentGets()
        const writesBefore = h.memory.writes.length
        const moving = await h.handlers.compress!({ sessionID: "ses_rpc_moving" }, rpcCallContext())
        assert.equal(moving.type, "runFailed")
        assert.equal(moving.message, COMPRESS_PUBLIC_ERRORS.loadFailed)
        assert.equal(h.created.length, createdBefore)
        assert.equal(h.agentGets(), agentGetsBefore)
        assert.equal(h.memory.writes.length, writesBefore)
    } finally {
        await cleanup?.()
    }
})

test("a write-capable load whose record id differs from the request is rejected", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = `ses_rpc_record_id_${Date.now()}`
    const record: FakeSessionInfo = {
        id: sessionID,
        agent: "build",
        model: { providerID: "provider", id: "model" },
        location: { directory, workspaceID: "ws-1" },
        permissions: [],
    }
    const sessions = new Map<string, FakeSessionInfo>([[sessionID, record]])
    let contexts = 0
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions,
        entries: (id) => {
            if (id === sessionID) contexts += 1
            return []
        },
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        // Attempt 3 is the write-capable load: same location, different id.
        getSession: (id, attempt) =>
            id === sessionID && attempt === 3
                ? { ...record, id: "ses_other_id" }
                : sessions.get(id),
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })

    try {
        const output = await h.handlers.compress!(
            { sessionID, timeoutMinutes: 1 },
            rpcCallContext(),
        )

        assert.equal(output.type, "runFailed")
        assert.equal(output.message, COMPRESS_PUBLIC_ERRORS.loadFailed)
        assert.equal(contexts, 2, "only the read-only plans read the context")
        assert.equal(h.agentGets(), 2, "no agent lookup for the mismatched record")
        assert.equal(h.memory.writes.length, 0)
        assert.equal(h.lockCalls.acquire, 1)
        assert.equal(h.lockCalls.release, 1)
    } finally {
        await cleanup?.()
    }
})

test("worker tools register through the V2 JSON schema and typed executor", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_v2_worker_tools"
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [],
                },
            ],
        ]),
        entries: () => [],
        permissions: [],
        config: memoryConfig(),
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        for (const name of ["dcp_oob_overview", "dcp_oob_read", "dcp_oob_compress"]) {
            const tool = h.tools.get(name)
            assert.ok(tool, `${name} must be registered`)
            assert.equal(tool.input.type, "object")
            assert.equal(tool.input.additionalProperties, false)
            assert.equal(tool.output.type, "string")
            assert.equal(typeof tool.execute, "function")
            assert.equal(
                "parse" in tool.input,
                false,
                "the registry must not receive a legacy Zod schema",
            )
        }
        const compress = h.tools.get("dcp_oob_compress")!
        assert.equal(compress.input.properties.startId.type, "string")
        assert.deepEqual(compress.input.required, ["topic", "startId", "endId", "summary"])

        const source = await readFile(new URL("../lib/v2/index.ts", import.meta.url), "utf8")
        assert.equal(
            source.includes("@opencode-ai/plugin"),
            false,
            "lib/v2/index.ts must not import the legacy V1 plugin API",
        )
    } finally {
        await cleanup!()
    }

    const messageConfig = memoryConfig()
    messageConfig.files.set(
        messageConfig.configPath,
        JSON.stringify({ compress: { mode: "message" } }),
    )
    const mh = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map(),
        entries: () => [],
        permissions: [],
        config: messageConfig,
    })
    const messageCleanup = await setup(mh.ctx as any, {
        runRegistry: mh.runRegistry,
        storage: mh.storage,
        lock: mh.lock,
        config: mh.config.options,
        prompts: mh.promptStore,
        logger: mh.logger,
    })
    try {
        const compress = mh.tools.get("compress")!
        const entry = compress.input.properties.content.items.properties
        assert.equal(entry.messageId.type, "string")
        assert.equal(entry.startId, undefined)
        assert.equal(
            compress.input.properties.content.description,
            "Batch of individual message summaries to create in one tool call.",
        )
    } finally {
        await messageCleanup!()
    }
})

test("the registered worker tools write through the injected storage", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_registered_writes"
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [],
                },
            ],
        ]),
        entries: (id) =>
            id === sessionID
                ? [
                      { id: "m1", type: "user", text: "hello", time: { created: 1 } },
                      {
                          id: "m2",
                          type: "assistant",
                          agent: "build",
                          time: { created: 2 },
                          content: [{ type: "text", text: "done" }],
                          tokens: {
                              input: 0,
                              output: 0,
                              reasoning: 0,
                              cache: { read: 0, write: 0 },
                          },
                      },
                  ]
                : [],
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        config: memoryConfig(),
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        // Drive the real registered tool definitions from the worker's wait.
        h.ctx.session.wait = async () => {
            const child = h.created.at(-1)!
            const read = h.tools.get("dcp_oob_read")!
            const compress = h.tools.get("dcp_oob_compress")!
            assert.ok(read && compress, "both worker write tools must be registered")
            await read.execute(
                { startRef: "@1@", endRef: "@2@" },
                { sessionID: child, messageID: "m2", id: "call-1", progress: () => {} },
            )
            await compress.execute(
                {
                    topic: "registered write",
                    startId: "@1@",
                    endId: "@2@",
                    summary: "Trimmed the opening exchange.",
                },
                { sessionID: child, messageID: "m2", id: "call-1", progress: () => {} },
            )
        }

        const output = await h.handlers.compress!({ sessionID }, rpcCallContext())

        assert.equal(output.stopped, "completed")
        const stateFile = join("/mem/dcp", `${sessionID}.json`)
        assert.ok(h.memory.writes.includes(stateFile), "worker write must use the injected storage")
        const persisted = JSON.parse(h.memory.files.get(stateFile)!) as {
            manualMode: boolean
            prune: { messages: { blocksById: Record<string, unknown> } }
        }
        assert.equal(Object.keys(persisted.prune.messages.blocksById).length, 1)
        assert.equal(persisted.manualMode, false)
        assert.equal(h.lockCalls.acquire, 1)
        assert.equal(h.lockCalls.release, 1)
    } finally {
        await cleanup?.()
    }
})

test("an overview, read, and write on a compacted target share one revision", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_compacted_revision"
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [],
                },
            ],
        ]),
        entries: (id) =>
            id === sessionID
                ? [
                      { id: "u-old", type: "user", text: "archived", time: { created: 1 } },
                      {
                          id: "c-1",
                          type: "compaction",
                          status: "completed",
                          content: [{ type: "text", text: "Compacted history." }],
                          time: { created: 50 },
                      },
                      { id: "u-1", type: "user", text: "live question", time: { created: 60 } },
                      {
                          id: "a-1",
                          type: "assistant",
                          agent: "build",
                          content: [{ type: "text", text: "live answer" }],
                          time: { created: 61 },
                          tokens: {
                              input: 0,
                              output: 0,
                              reasoning: 0,
                              cache: { read: 0, write: 0 },
                          },
                      },
                  ]
                : [],
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        config: memoryConfig(),
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        let overviewOutput = ""
        h.ctx.session.wait = async () => {
            const child = h.created.at(-1)!
            const overview = h.tools.get("dcp_oob_overview")!
            const read = h.tools.get("dcp_oob_read")!
            const compress = h.tools.get("dcp_oob_compress")!
            const toolContext = {
                sessionID: child,
                messageID: "a-1",
                id: "call-1",
                progress: () => {},
            }
            overviewOutput = (await overview.execute({}, toolContext)).output
            await read.execute({ startRef: "@3@", endRef: "@4@" }, toolContext)
            await compress.execute(
                {
                    topic: "live exchange",
                    startId: "@3@",
                    endId: "@4@",
                    summary: "Trimmed the post-compaction exchange.",
                },
                toolContext,
            )
        }

        const output = await h.handlers.compress!({ sessionID }, rpcCallContext())

        assert.equal(failureType(output), undefined, JSON.stringify(output))
        assert.equal((output as CompressResult).stopped, "completed")
        // The archived pre-compaction user message (@1@) must not be offered
        // as a candidate on the read-only path: the first candidate starts at
        // the compaction boundary. Overview prints refs, not raw message IDs,
        // so assert on the refs it actually reports.
        const candidateRefs = [
            ...overviewOutput.matchAll(/- startRef: (@\d+@) \| endRef: (@\d+@)/g),
        ].map((match) => `${match[1]}..${match[2]}`)
        assert.deepEqual(
            candidateRefs,
            ["@2@..@2@"],
            "the archived message must never be offered as a candidate",
        )
        const persisted = JSON.parse(
            h.memory.files.get(join("/mem/dcp", `${sessionID}.json`))!,
        ) as { prune: { messages: { blocksById: Record<string, unknown> } } }
        assert.equal(
            Object.keys(persisted.prune.messages.blocksById).length,
            1,
            "the overview revision must match the write path's compacted target",
        )
    } finally {
        await cleanup!()
    }
})

test("a warm cache keeps read-only and write-path message refs identical", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_warm_ref_parity"
    const baseEntries = [
        { id: "u0", type: "user", text: "archived opening", time: { created: 1 } },
        { id: "u1", type: "user", text: "first request", time: { created: 2 } },
        {
            id: "a1",
            type: "assistant",
            agent: "build",
            time: { created: 3 },
            content: [{ type: "text", text: "first answer" }],
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        },
    ]
    let entries: any[] = baseEntries
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [],
                },
            ],
        ]),
        entries: (id) => (id === sessionID ? entries : []),
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        config: memoryConfig(),
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        // The first write-capable load warms the live cache: u0=@1@,
        // u1=@2@, a1=@3@.
        h.ctx.session.wait = async () => {}
        const first = (await h.handlers.compress!(
            { sessionID },
            rpcCallContext(),
        )) as CompressResult
        assert.equal(failureType(first), undefined, JSON.stringify(first))
        assert.equal(first.stopped, "completed")

        // The archived opening disappears and a live request arrives. A fresh
        // history-order allocation would renumber u1 to @1@, but the writer
        // preserves the cached refs; the read-only overview and read must
        // advertise the same refs the write path resolves.
        entries = [
            baseEntries[1],
            baseEntries[2],
            { id: "u2", type: "user", text: "live question", time: { created: 4 } },
        ]
        let overviewOutput = ""
        let workerError: unknown
        h.ctx.session.wait = async () => {
            const child = h.created.at(-1)!
            const toolContext = {
                sessionID: child,
                messageID: "a1",
                id: "call-parity",
                progress: () => {},
            }
            const overview = h.tools.get("dcp_oob_overview")!
            const read = h.tools.get("dcp_oob_read")!
            const compress = h.tools.get("dcp_oob_compress")!
            try {
                overviewOutput = (await overview.execute({}, toolContext)).output
                const startRef = overviewOutput.match(/- startRef: (@\d+@)/)?.[1]
                const endRef = overviewOutput.match(/endRef: (@\d+@)/)?.[1]
                assert.ok(startRef && endRef, overviewOutput)
                await read.execute({ startRef, endRef }, toolContext)
                await compress.execute(
                    {
                        topic: "warm refs",
                        startId: startRef,
                        endId: endRef,
                        summary: "Trimmed the archived opening.",
                    },
                    toolContext,
                )
            } catch (error) {
                workerError = error
                throw error
            }
        }

        const second = (await h.handlers.compress!(
            { sessionID },
            rpcCallContext(),
        )) as CompressResult
        assert.equal(
            failureType(second),
            undefined,
            `${JSON.stringify(second)} workerError=${String(workerError)} overview=${overviewOutput}`,
        )
        assert.equal(second.stopped, "completed")
        const candidateRefs = [
            ...overviewOutput.matchAll(/- startRef: (@\d+@) \| endRef: (@\d+@)/g),
        ].map((match) => `${match[1]}..${match[2]}`)
        assert.deepEqual(
            candidateRefs,
            ["@2@..@3@"],
            "the overview must advertise the refs the writer preserves from the warm cache",
        )
        const persisted = JSON.parse(
            h.memory.files.get(join("/mem/dcp", `${sessionID}.json`))!,
        ) as { prune: { messages: { blocksById: Record<string, unknown> } } }
        assert.equal(
            Object.keys(persisted.prune.messages.blocksById).length,
            1,
            "the write path must resolve the refs the overview advertised",
        )
    } finally {
        await cleanup!()
    }
})

test("a write-capable loader that resolves after the run ends publishes nothing", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_late_loader_fenced"
    const parentID = "ses_rpc_late_loader_parent"
    const memory = memoryStorage()
    const stateFile = join("/mem/dcp", `${sessionID}.json`)
    const parentStateFile = join("/mem/dcp", `${parentID}.json`)
    const persisted = (
        totalPruneTokens: number,
        tools: Record<string, number>,
        byMessageId: Record<
            string,
            { tokenCount: number; allBlockIds: number[]; activeBlockIds: number[] }
        > = {},
    ) =>
        JSON.stringify({
            manualMode: false,
            prune: {
                tools,
                messages: {
                    byMessageId,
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
            stats: { pruneTokenCounter: 0, totalPruneTokens },
            lastUpdated: "2026-01-01T00:00:00.000Z",
        })
    memory.files.set(stateFile, persisted(0, {}))
    memory.files.set(
        parentStateFile,
        persisted(
            5,
            { "parent-tool": 1 },
            {
                "u-1": { tokenCount: 1, allBlockIds: [], activeBlockIds: [] },
            },
        ),
    )
    const entriesFor = (id: string) =>
        id === sessionID || id === parentID
            ? [{ id: "u-1", type: "user", text: "hello", time: { created: 1 } }]
            : []
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [],
                    fork: { sessionID: parentID },
                } as FakeSessionInfo,
            ],
            [
                parentID,
                {
                    id: parentID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [],
                },
            ],
        ]),
        entries: entriesFor,
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        storage: memory.storage,
        config: memoryConfig(),
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        const baseContext = h.ctx.session.context
        let contextCalls = 0
        let releaseLoad!: () => void
        const loadGate = new Promise<void>((resolve) => {
            releaseLoad = resolve
        })
        let stalled = false
        h.ctx.session.context = async (input: { sessionID: string }) => {
            contextCalls += 1
            // Call 4 is the fork-migration parent lookup inside the staged
            // write load, after it has read the persisted baseline.
            if (contextCalls === 4) {
                stalled = true
                await loadGate
            }
            return baseContext(input)
        }

        const writesBefore = memory.writes.length
        const output = (await h.handlers.compress!(
            { sessionID, timeoutMinutes: 0.002 },
            rpcCallContext(),
        )) as CompressResult

        assert.equal(output.stopped, "timeout")
        assert.equal(stalled, true, "the write-capable load must reach the staged migration")
        // The next holder publishes a newer state after this run released the
        // lock. A loader that resumes now owns nothing and must not resurrect
        // the baseline it read before the timeout.
        memory.files.set(stateFile, persisted(777, { "next-tool": 1 }))
        releaseLoad()
        // The snapshot queues behind the stalled loader, so it observes the
        // cache only after the late load has settled.
        const snapshot = await h.handlers.snapshot!({ sessionID }, rpcCallContext())

        assert.equal(
            memory.writes.length,
            writesBefore,
            "a loader resolving after run end may not persist state",
        )
        assert.equal(
            snapshot.stats.sessionTokens,
            777,
            "the late loader must not publish its older snapshot into the cache",
        )
    } finally {
        await cleanup!()
    }
})

test("a staged migration refuses to overwrite a baseline committed while it awaited the parent", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_migration_stale"
    const parentID = "ses_rpc_migration_stale_parent"
    const memory = atomicMemoryStorage()
    const stateFile = join("/mem/dcp", `${sessionID}.json`)
    const parentStateFile = join("/mem/dcp", `${parentID}.json`)
    const persisted = (
        totalPruneTokens: number,
        tools: Record<string, number>,
        byMessageId: Record<
            string,
            { tokenCount: number; allBlockIds: number[]; activeBlockIds: number[] }
        > = {},
    ) =>
        JSON.stringify({
            manualMode: false,
            prune: {
                tools,
                messages: {
                    byMessageId,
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
            stats: { pruneTokenCounter: 0, totalPruneTokens },
            lastUpdated: "2026-01-01T00:00:00.000Z",
        })
    // The fork's own file is empty, so the staged load must migrate the
    // parent's committed prune state.
    memory.files.set(stateFile, persisted(0, {}))
    memory.files.set(
        parentStateFile,
        persisted(
            5,
            { "parent-tool": 1 },
            { "u-1": { tokenCount: 1, allBlockIds: [], activeBlockIds: [] } },
        ),
    )
    const entriesFor = (id: string) =>
        id === sessionID || id === parentID
            ? [
                  { id: "u-1", type: "user", text: "hello", time: { created: 1 } },
                  {
                      id: "a-1",
                      type: "assistant",
                      agent: "build",
                      time: { created: 2 },
                      content: [{ type: "text", text: "done" }],
                  },
              ]
            : []
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [],
                    fork: { sessionID: parentID },
                } as FakeSessionInfo,
            ],
            [
                parentID,
                {
                    id: parentID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [],
                },
            ],
        ]),
        entries: entriesFor,
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        storage: memory.storage,
        config: memoryConfig(),
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        const baseContext = h.ctx.session.context
        let contextCalls = 0
        let releaseLoad!: () => void
        const loadGate = new Promise<void>((resolve) => {
            releaseLoad = resolve
        })
        let stalled = false
        h.ctx.session.context = async (input: { sessionID: string }) => {
            contextCalls += 1
            // Call 4 is the fork-migration parent lookup inside the staged
            // write load, after it read the persisted baseline.
            if (contextCalls === 4) {
                stalled = true
                await loadGate
            }
            return baseContext(input)
        }
        h.ctx.session.wait = async () => {}

        const run = h.handlers.compress!({ sessionID }, rpcCallContext())
        while (!stalled) {
            await new Promise((resolve) => setImmediate(resolve))
        }

        // Another process commits in-band state (toggling manual mode on)
        // through the same atomic adapter while the migration awaits the
        // parent. Its record must survive, and the stale migration must be
        // refused instead of overwriting it.
        const committed = JSON.stringify({
            ...JSON.parse(persisted(777, { "in-band-tool": 1 })),
            manualMode: true,
        })
        await memory.commitExternally(stateFile, committed)
        const writesBefore = memory.writes.length
        const renamesBefore = memory.renames.length
        const guardedReadsBefore = memory.guardedReads.length
        releaseLoad()

        const output = (await run) as CompressResult
        assert.equal(failureType(output), "runFailed", JSON.stringify(output))
        assert.equal(h.created.length, 0, "a refused migration must not start a worker")
        assert.equal(memory.files.get(stateFile), committed, "the in-band commit must survive")
        assert.equal(
            (JSON.parse(memory.files.get(stateFile)!) as { manualMode?: boolean }).manualMode,
            true,
            "the concurrent manual-mode toggle must not be replaced by the staged projection",
        )
        assert.equal(
            memory.guardedReads.length,
            guardedReadsBefore + 1,
            "the save must re-read the persisted record under the guard",
        )
        assert.ok(
            memory.guardedReads.includes(stateFile),
            "the guarded re-read must inspect the target record",
        )
        assert.equal(
            memory.writes.length,
            writesBefore,
            "the stale migration must not stage a write",
        )
        assert.equal(memory.renames.length, renamesBefore, "the stale migration must not rename")
        assert.equal(memory.guardHolder(), null, "the refused save must release the guard")
    } finally {
        await cleanup!()
    }
})

test("the shared loader revalidates its fork-migration baseline under the guard", async () => {
    const sessionID = "ses_shared_migration_guard"
    const parentID = "ses_shared_migration_guard_parent"
    const stateFile = join("/mem/dcp", `${sessionID}.json`)
    const memory = atomicMemoryStorage()
    const persisted = (
        totalPruneTokens: number,
        tools: Record<string, number>,
        byMessageId: Record<
            string,
            { tokenCount: number; allBlockIds: number[]; activeBlockIds: number[] }
        > = {},
        manualMode = false,
    ) =>
        JSON.stringify({
            manualMode,
            prune: {
                tools,
                messages: {
                    byMessageId,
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
            stats: { pruneTokenCounter: 0, totalPruneTokens },
            lastUpdated: "2026-01-01T00:00:00.000Z",
        })
    // The fork has no committed state of its own, so initialization migrates
    // the parent's committed prune state.
    memory.files.set(stateFile, persisted(0, {}))
    memory.files.set(
        join("/mem/dcp", `${parentID}.json`),
        persisted(
            5,
            { "parent-tool": 1 },
            { "u-1": { tokenCount: 1, allBlockIds: [], activeBlockIds: [] } },
        ),
    )
    const messages = [
        {
            info: { id: "u-1", role: "user", time: { created: 1 }, sessionID },
            parts: [{ type: "tool", callID: "parent-tool" }],
        },
        { info: { id: "a-1", role: "assistant", time: { created: 2 }, sessionID }, parts: [] },
    ] as WithParts[]
    // A concurrent non-OOB process toggles manual mode on while the migration
    // is still resolving the parent prefix, after the baseline read. It commits
    // through the same atomic adapter the save will later guard.
    const committed = persisted(777, { "in-band-tool": 1 }, {}, true)
    const client = {
        session: {
            get: async ({ path }: { path: { id: string } }) => ({
                data:
                    path.id === sessionID
                        ? { id: sessionID, fork: { sessionID: parentID } }
                        : { id: parentID },
            }),
            messages: async () => {
                await memory.commitExternally(stateFile, committed)
                return { data: messages }
            },
        },
    }
    const state = createSessionState("compact")

    await ensureSessionInitialized(
        client,
        state,
        sessionID,
        new Logger(false, memoryLogger()),
        messages,
        false,
        memory.storage,
    )

    // The migration still populates the in-memory projection ...
    assert.equal(state.prune.tools.get("parent-tool"), 1)
    // ... but the guarded save sees the concurrent commit and refuses it.
    assert.equal(memory.writes.length, 1, "only the concurrent commit may stage a write")
    assert.equal(memory.renames.length, 1, "only the concurrent commit may rename")
    assert.ok(
        memory.guardedReads.includes(stateFile),
        "the save must re-read the persisted record under the guard",
    )
    assert.equal(memory.guardHolder(), null, "the refused save must release the guard")
    assert.equal(memory.files.get(stateFile), committed, "the concurrent commit must survive")
    assert.equal(
        (JSON.parse(memory.files.get(stateFile)!) as { manualMode?: boolean }).manualMode,
        true,
        "the concurrent manual-mode toggle must survive the refused migration",
    )
})

test("the shared loader refuses to initialize over an unreadable record", async () => {
    const sessionID = "ses_shared_unreadable"
    const memory = memoryStorage()
    const io = memory.storage.io!
    const read = io.readFile!.bind(io)
    io.readFile = async (...args: Parameters<NonNullable<StorageIo["readFile"]>>) => {
        if (args[0] === join("/mem/dcp", `${sessionID}.json`)) {
            throw new Error("EIO: transient read failure")
        }
        return read(...args)
    }
    const state = createSessionState("compact")

    await ensureSessionInitialized(
        { session: { get: async () => ({ data: { id: sessionID } }) } },
        state,
        sessionID,
        new Logger(false, memoryLogger()),
        [],
        false,
        memory.storage,
    )

    // An unreadable record is not an empty one: initialization applies no
    // persisted state and never writes over the record it could not read.
    assert.equal(state.sessionId, sessionID)
    assert.equal(state.prune.tools.size, 0)
    assert.equal(memory.writes.length, 0)
})

test("publishStagedSessionState revokes a loader whose token expired", () => {
    const sessionID = "ses_staged_publication"
    const sessions = new Map<string, SessionState>()
    const cached = createSessionState("compact")
    cached.sessionId = sessionID
    cached.lastCompaction = 50
    sessions.set(sessionID, cached)
    const staged = createSessionState("compact")
    staged.sessionId = sessionID
    staged.lastCompaction = 25

    const expired = new AbortController()
    expired.abort()
    assert.throws(
        () =>
            publishStagedSessionState(
                sessions,
                sessionID,
                staged,
                createStagedPublicationFence({ signal: expired.signal }),
            ),
        OobWriteRevokedError,
    )
    assert.equal(sessions.get(sessionID), cached, "a revoked loader may not mutate the cache")

    let checked = 0
    assert.throws(
        () =>
            publishStagedSessionState(
                sessions,
                sessionID,
                staged,
                createStagedPublicationFence({
                    assertOwnership: () => {
                        checked += 1
                        throw new OobWriteRevokedError()
                    },
                }),
            ),
        OobWriteRevokedError,
    )
    assert.equal(checked, 1)
    assert.equal(sessions.get(sessionID), cached)

    // A newer cached projection must win over the stale staged snapshot.
    assert.throws(
        () =>
            publishStagedSessionState(
                sessions,
                sessionID,
                staged,
                createStagedPublicationFence({}),
            ),
        OobWriteRevokedError,
    )
    assert.equal(sessions.get(sessionID), cached)

    // Even at the same compaction watermark, a staged block sequence behind
    // the cached one is a stale projection.
    const behind = createSessionState("compact")
    behind.sessionId = sessionID
    behind.lastCompaction = 50
    cached.prune.messages.nextBlockId = 3
    assert.throws(
        () =>
            publishStagedSessionState(
                sessions,
                sessionID,
                behind,
                createStagedPublicationFence({}),
            ),
        OobWriteRevokedError,
    )
    assert.equal(sessions.get(sessionID), cached)

    // A staged projection that observed a newer compaction wins even though
    // the reset block sequence is lower than the cached one.
    const compacted = createSessionState("compact")
    compacted.sessionId = sessionID
    compacted.lastCompaction = 75
    publishStagedSessionState(sessions, sessionID, compacted, createStagedPublicationFence({}))
    assert.equal(sessions.get(sessionID), compacted)

    // The current owner publishes an equally fresh projection.
    const fresh = createSessionState("compact")
    fresh.sessionId = sessionID
    fresh.lastCompaction = 75
    publishStagedSessionState(sessions, sessionID, fresh, createStagedPublicationFence({}))
    assert.equal(sessions.get(sessionID), fresh)
})

test("a staged publication fence carries its factory brand", () => {
    const fence = createStagedPublicationFence({})
    assert.equal(fence[stagedPublicationFenceBrand], true)
    assert.equal(fence.signal, undefined)
    assert.equal(fence.assertOwnership, undefined)
})

test("the atomic storage fake serializes publication guard ownership", async () => {
    const memory = atomicMemoryStorage()
    const io = memory.storage.io!
    const guardPath = "/mem/dcp/ses_guard.json.publish-guard"
    const first = await io.acquirePublicationGuard!(guardPath, "state")
    assert.equal(memory.guardToken(guardPath), "state")
    let secondAcquired = false
    const second = io.acquirePublicationGuard!(guardPath, "state").then((owner) => {
        secondAcquired = true
        return owner
    })
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(secondAcquired, false, "a second writer must wait for the guard")
    assert.equal(memory.guardHolder(), guardPath)
    await io.releasePublicationGuard!(first)
    const owner = await second
    assert.equal(secondAcquired, true, "releasing the guard admits the next writer")
    assert.equal(owner.path, guardPath)
    assert.equal(memory.guardToken(guardPath), "state")
    await io.releasePublicationGuard!(owner)
    assert.equal(memory.guardHolder(), null)
    assert.equal(memory.guardToken(guardPath), undefined)
})

test("the atomic storage fake keys guards by path", async () => {
    const memory = atomicMemoryStorage()
    const io = memory.storage.io!
    const firstPath = "/mem/dcp/first.json.publish-guard"
    const secondPath = "/mem/dcp/second.json.publish-guard"
    const first = await io.acquirePublicationGuard!(firstPath, "state")
    // A different target's guard is independent: it must not wait for the
    // first path and must record its own token.
    const second = await io.acquirePublicationGuard!(secondPath, "state")
    assert.equal(memory.guardToken(firstPath), "state")
    assert.equal(memory.guardToken(secondPath), "state")
    await io.releasePublicationGuard!(first)
    assert.equal(memory.guardToken(firstPath), undefined)
    assert.equal(memory.guardToken(secondPath), "state")
    await io.releasePublicationGuard!(second)
    assert.equal(memory.guardHolder(), null)
})

test("the atomic storage fake rejects mismatched tokens and aborted waits", async () => {
    const memory = atomicMemoryStorage()
    const io = memory.storage.io!
    const guardPath = "/mem/dcp/ses_guard.json.publish-guard"
    const first = await io.acquirePublicationGuard!(guardPath, "state")
    await assert.rejects(
        io.acquirePublicationGuard!(guardPath, "other"),
        /publication guard token mismatch/,
    )

    const preAborted = new AbortController()
    preAborted.abort()
    await assert.rejects(
        io.acquirePublicationGuard!(
            "/mem/dcp/pre-aborted.json.publish-guard",
            "state",
            preAborted.signal,
        ),
        { name: "AbortError" },
    )

    const controller = new AbortController()
    let waiterSettled = false
    const waiting = io.acquirePublicationGuard!(guardPath, "state", controller.signal)
    waiting.then(
        () => {
            waiterSettled = true
        },
        () => {
            waiterSettled = true
        },
    )
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(waiterSettled, false, "a waiter must stay pending until it is aborted")
    controller.abort()
    await assert.rejects(waiting, { name: "AbortError" })
    assert.equal(waiterSettled, true, "aborting the wait must settle the waiter")
    // The aborted waiter was removed, so release admits nobody and the guard
    // stays free instead of being granted to a cancelled publication.
    await io.releasePublicationGuard!(first)
    assert.equal(memory.guardHolder(), null)
    assert.equal(memory.guardToken(guardPath), undefined)
})

test("persistStagedSessionState writes nothing when the fence revokes", async () => {
    const sessionID = "ses_staged_persist"
    const sessions = new Map<string, SessionState>()
    const cached = createSessionState("compact")
    cached.sessionId = sessionID
    cached.lastCompaction = 50
    sessions.set(sessionID, cached)
    const staged = createSessionState("compact")
    staged.sessionId = sessionID
    staged.lastCompaction = 25
    const writes: string[] = []
    const persist = async () => {
        writes.push(sessionID)
    }

    const expired = new AbortController()
    expired.abort()
    await assert.rejects(
        persistStagedSessionState(
            sessions,
            sessionID,
            {
                state: staged,
                baselineToken: null,
                needsSave: true,
                manualModeBaseline: { persisted: undefined },
            },
            createStagedPublicationFence({ signal: expired.signal }),
            persist,
        ),
        OobWriteRevokedError,
    )
    assert.deepEqual(writes, [], "an expired token must not reach the disk")

    await assert.rejects(
        persistStagedSessionState(
            sessions,
            sessionID,
            {
                state: staged,
                baselineToken: null,
                needsSave: true,
                manualModeBaseline: { persisted: undefined },
            },
            createStagedPublicationFence({
                assertOwnership: () => {
                    throw new OobWriteRevokedError()
                },
            }),
            persist,
        ),
        OobWriteRevokedError,
    )
    assert.deepEqual(writes, [], "a lost lock must not reach the disk")

    // A newer cached projection outranks the staged one: the fence must reject
    // before the save, not after it.
    await assert.rejects(
        persistStagedSessionState(
            sessions,
            sessionID,
            {
                state: staged,
                baselineToken: null,
                needsSave: true,
                manualModeBaseline: { persisted: undefined },
            },
            createStagedPublicationFence({}),
            persist,
        ),
        OobWriteRevokedError,
    )
    assert.deepEqual(writes, [], "an outranked projection must not reach the disk")

    // A loader that only published its cache projection never writes anything.
    const fresh = createSessionState("compact")
    fresh.sessionId = sessionID
    fresh.lastCompaction = 75
    await persistStagedSessionState(
        sessions,
        sessionID,
        {
            state: fresh,
            baselineToken: null,
            needsSave: false,
            manualModeBaseline: { persisted: undefined },
        },
        createStagedPublicationFence({}),
        persist,
    )
    assert.deepEqual(writes, [])

    // Only a still-owned projection that actually needs a save writes once.
    await persistStagedSessionState(
        sessions,
        sessionID,
        {
            state: fresh,
            baselineToken: null,
            needsSave: true,
            manualModeBaseline: { persisted: undefined },
        },
        createStagedPublicationFence({}),
        persist,
    )
    assert.deepEqual(writes, [sessionID])
    assert.equal(sessions.get(sessionID), cached, "persisting alone must not publish")
})

test("carryVolatileSessionState keeps in-memory-only fields across a staged publish", () => {
    const cached = createSessionState("compact")
    const staged = createSessionState("compact")

    cached.manualMode = "compress-pending"
    cached.pendingManualTrigger = { sessionId: "ses_carry", prompt: "compress now" }
    cached.toolParameters.set("cached-call", {
        tool: "compress",
        parameters: { from: "cache" },
        turn: 1,
    })
    staged.toolParameters.set("staged-call", {
        tool: "read",
        parameters: { from: "stage" },
        turn: 2,
    })
    cached.subAgentResultCache.set("child", "cached result")
    staged.subAgentResultCache.set("child", "staged result")
    staged.subAgentResultCache.set("staged-child", "staged only")
    cached.toolIdList = ["call-cached"]
    staged.toolIdList = ["call-staged"]
    cached.messageIds.byRawId.set("msg-cached", "@1@")
    cached.messageIds.byRef.set("@1@", "msg-cached")
    cached.messageIds.nextRef = 5
    staged.messageIds.byRawId.set("msg-staged", "@2@")
    staged.messageIds.byRef.set("@2@", "msg-staged")
    staged.messageIds.nextRef = 3
    cached.compressionTiming.startsByCallId.set("cached:call", 100)
    staged.compressionTiming.startsByCallId.set("staged:call", 200)
    cached.compressionTiming.pendingByCallId.set("cached:call", {
        messageId: "cached",
        callId: "call",
        durationMs: 40,
    })
    cached.modelContextLimit = 1000
    staged.systemPromptTokens = 700
    staged.manualMode = "active"

    carryVolatileSessionState(staged, cached)

    assert.equal(staged.manualMode, "compress-pending", "the manual-mode marker survives")
    assert.deepEqual(staged.pendingManualTrigger, {
        sessionId: "ses_carry",
        prompt: "compress now",
    })
    assert.deepEqual([...staged.toolParameters.keys()].sort(), ["cached-call", "staged-call"])
    assert.equal(
        staged.subAgentResultCache.get("child"),
        "staged result",
        "a value the staged load already computed wins over the older cached copy",
    )
    assert.equal(staged.subAgentResultCache.get("staged-child"), "staged only")
    assert.deepEqual(staged.toolIdList, ["call-cached", "call-staged"])
    assert.equal(staged.messageIds.nextRef, 5, "refs already handed out must not be reallocated")
    assert.deepEqual([...staged.messageIds.byRawId.keys()].sort(), ["msg-cached", "msg-staged"])
    assert.deepEqual([...staged.messageIds.byRef.keys()].sort(), ["@1@", "@2@"])
    assert.deepEqual([...staged.compressionTiming.startsByCallId.keys()].sort(), [
        "cached:call",
        "staged:call",
    ])
    assert.deepEqual([...staged.compressionTiming.pendingByCallId.keys()], ["cached:call"])
    assert.equal(staged.modelContextLimit, 1000)
    assert.equal(staged.systemPromptTokens, 700)

    // A live state that is not mid-trigger keeps the staged manual mode, and a
    // value the staged load derived wins over the cached one.
    const live = createSessionState("compact")
    const fresh = createSessionState("compact")
    fresh.manualMode = "active"
    fresh.modelContextLimit = 900
    fresh.systemPromptTokens = 300
    carryVolatileSessionState(fresh, live)
    assert.equal(fresh.manualMode, "active")
    assert.equal(fresh.modelContextLimit, 900)
    assert.equal(fresh.systemPromptTokens, 300)
    assert.equal(fresh.pendingManualTrigger, null)
})

test("a cold snapshot load reads the persisted baseline once", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_snapshot_baseline_once"
    const stateFile = join("/mem/dcp", `${sessionID}.json`)
    const memory = memoryStorage()
    memory.files.set(
        stateFile,
        JSON.stringify({
            manualMode: true,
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
            nudges: { contextLimitAnchors: [], turnNudgeAnchors: [], iterationNudgeAnchors: [] },
            stats: { pruneTokenCounter: 0, totalPruneTokens: 0 },
            lastUpdated: "2026-01-01T00:00:00.000Z",
        }),
    )
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [{ action: "compress", resource: "*", effect: "allow" }],
                },
            ],
        ]),
        entries: (id) =>
            id === sessionID
                ? [
                      { id: "u1", type: "user", text: "hello", time: { created: 1 } },
                      {
                          id: "a1",
                          type: "assistant",
                          agent: "build",
                          time: { created: 2 },
                          content: [{ type: "text", text: "done" }],
                      },
                  ]
                : [],
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        storage: memory.storage,
        config: memoryConfig(),
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        const output = (await h.handlers.snapshot!({ sessionID }, rpcCallContext())) as {
            manualMode: boolean
        }
        assert.equal(output.manualMode, true)
        assert.deepEqual(memory.reads, [stateFile], "baseline and refresh share one read")
    } finally {
        await cleanup!()
    }
})

test("each staged compression load reads the seeded baseline once", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_staged_baseline_once"
    const stateFile = join("/mem/dcp", `${sessionID}.json`)
    const memory = memoryStorage()
    memory.files.set(
        stateFile,
        JSON.stringify({
            manualMode: false,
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
            nudges: { contextLimitAnchors: [], turnNudgeAnchors: [], iterationNudgeAnchors: [] },
            stats: { pruneTokenCounter: 0, totalPruneTokens: 0 },
            lastUpdated: "2026-01-01T00:00:00.000Z",
        }),
    )
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [{ action: "compress", resource: "*", effect: "allow" }],
                },
            ],
        ]),
        entries: (id) =>
            id === sessionID
                ? [
                      { id: "u1", type: "user", text: "hello", time: { created: 1 } },
                      {
                          id: "a1",
                          type: "assistant",
                          agent: "build",
                          time: { created: 2 },
                          content: [{ type: "text", text: "done" }],
                      },
                  ]
                : [],
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        storage: memory.storage,
        config: memoryConfig(),
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        let readsAtFirstChild: number | undefined
        const create = h.ctx.session.create
        h.ctx.session.create = async (...args: Parameters<typeof create>) => {
            readsAtFirstChild ??= memory.reads.filter((path) => path === stateFile).length
            return create(...args)
        }
        h.ctx.session.wait = async () => {}

        const output = (await h.handlers.compress!(
            { sessionID },
            rpcCallContext(),
        )) as CompressResult
        assert.equal(failureType(output), undefined, JSON.stringify(output))
        assert.equal(output.stopped, "completed")
        assert.equal(h.created.length, 1, "the run must reach the staged write load")
        assert.equal(
            readsAtFirstChild,
            5,
            "two plans + one baseline read for each staged load before the first child",
        )
    } finally {
        await cleanup!()
    }
})

test("a staged load keeps the live manual-mode marker", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_staged_marker"
    const memory = memoryStorage()
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [{ action: "compress", resource: "*", effect: "allow" }],
                },
            ],
        ]),
        entries: (id) =>
            id === sessionID
                ? [
                      { id: "u1", type: "user", text: "hello", time: { created: 1 } },
                      {
                          id: "a1",
                          type: "assistant",
                          agent: "build",
                          time: { created: 2 },
                          content: [{ type: "text", text: "done" }],
                      },
                  ]
                : [],
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        storage: memory.storage,
        config: memoryConfig(),
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        // Manual mode is off, so the persisted baseline projects `false`. The
        // command's normal decision still leaves the internal marker on the
        // live cache; the command wrapper consumes the pending trigger in the
        // same serial section, so the trigger itself is covered by the
        // carryVolatileSessionState unit test.
        const command = h.commands.get("dcp")
        assert.ok(command, "the command must be registered")
        await command.execute({ sessionID, prompt: { text: "compress" }, delivery: "prompt" })
        assert.ok(
            !h.synthetics.some((notice) => notice.includes("DCP command failed")),
            "the command must not fail",
        )
        const before = (await h.handlers.snapshot!({ sessionID }, rpcCallContext())) as {
            manualMode: boolean
        }
        assert.equal(before.manualMode, true, "the command must set the live manual-mode marker")

        // A write-capable load rebuilds the whole projected state from storage
        // and publishes it. The in-memory marker must survive that publication
        // even though no compression ran.
        h.ctx.session.wait = async () => {}
        const output = (await h.handlers.compress!(
            { sessionID },
            rpcCallContext(),
        )) as CompressResult
        assert.equal(failureType(output), undefined, JSON.stringify(output))
        assert.equal(output.stopped, "completed")
        assert.equal(h.created.length, 1, "the run must reach the staged write load")

        const after = (await h.handlers.snapshot!({ sessionID }, rpcCallContext())) as {
            manualMode: boolean
        }
        assert.equal(
            after.manualMode,
            true,
            "a staged publication must not drop the live manual-mode marker",
        )
    } finally {
        await cleanup!()
    }
})

test("an unreadable state file fails the write load closed", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_unreadable_state"
    const stateFile = join("/mem/dcp", `${sessionID}.json`)
    const memory = memoryStorage()
    const persistedState = JSON.stringify({
        manualMode: false,
        prune: {
            tools: { "kept-tool": 2 },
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
        stats: { pruneTokenCounter: 0, totalPruneTokens: 5 },
        lastUpdated: "2026-01-01T00:00:00.000Z",
    })
    memory.files.set(stateFile, persistedState)
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [{ action: "compress", resource: "*", effect: "allow" }],
                },
            ],
        ]),
        entries: (id) =>
            id === sessionID
                ? [
                      { id: "u1", type: "user", text: "hello", time: { created: 1 } },
                      {
                          id: "a1",
                          type: "assistant",
                          agent: "build",
                          time: { created: 2 },
                          content: [{ type: "text", text: "done" }],
                      },
                  ]
                : [],
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        storage: memory.storage,
        config: memoryConfig(),
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        const io = memory.storage.io!
        const read = io.readFile!.bind(io)
        let stateReads = 0
        io.readFile = async (...args: Parameters<NonNullable<StorageIo["readFile"]>>) => {
            if (args[0] === stateFile) {
                stateReads += 1
                // The pre-lock plan reads the baseline once, the post-lock
                // plan reads it again, and the write-capable load reads it a
                // third time. Only that last read must fail closed: staging an
                // empty projection would let the pending reset/migration save
                // replace the committed prune state.
                if (stateReads >= 3) {
                    throw new Error("EIO: transient read failure")
                }
            }
            return read(...args)
        }
        h.ctx.session.wait = async () => {}

        const writesBefore = memory.writes.length
        const output = (await h.handlers.compress!(
            { sessionID },
            rpcCallContext(),
        )) as CompressResult

        assert.equal(failureType(output), "runFailed", JSON.stringify(output))
        assert.equal(stateReads, 3, "the write load, not a plan, must hit the failing read")
        assert.equal(h.created.length, 0, "a failed load must not start a worker")
        assert.equal(memory.writes.length, writesBefore, "a failed load must not write")
        assert.equal(
            memory.files.get(stateFile),
            persistedState,
            "the committed prune state must survive the unreadable read",
        )
    } finally {
        await cleanup!()
    }
})

test("a staged load persists its fork migration once before publishing", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_staged_migration"
    const parentID = "ses_rpc_staged_migration_parent"
    const stateFile = join("/mem/dcp", `${sessionID}.json`)
    const memory = atomicMemoryStorage()
    const persisted = (
        totalPruneTokens: number,
        tools: Record<string, number>,
        byMessageId: Record<
            string,
            { tokenCount: number; allBlockIds: number[]; activeBlockIds: number[] }
        > = {},
    ) =>
        JSON.stringify({
            manualMode: false,
            prune: {
                tools,
                messages: {
                    byMessageId,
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
            stats: { pruneTokenCounter: 0, totalPruneTokens },
            lastUpdated: "2026-01-01T00:00:00.000Z",
        })
    // The fork's own file is empty, so the staged load migrates the parent's
    // committed prune state and must persist that migration itself.
    memory.files.set(stateFile, persisted(0, {}))
    memory.files.set(
        join("/mem/dcp", `${parentID}.json`),
        persisted(
            5,
            { "parent-tool": 1 },
            {
                "u-1": { tokenCount: 1, allBlockIds: [], activeBlockIds: [] },
            },
        ),
    )
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [{ action: "compress", resource: "*", effect: "allow" }],
                    fork: { sessionID: parentID },
                } as FakeSessionInfo,
            ],
            [
                parentID,
                {
                    id: parentID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [{ action: "compress", resource: "*", effect: "allow" }],
                },
            ],
        ]),
        entries: (id) =>
            id === sessionID || id === parentID
                ? [
                      { id: "u-1", type: "user", text: "hello", time: { created: 1 } },
                      {
                          id: "a-1",
                          type: "assistant",
                          agent: "build",
                          time: { created: 2 },
                          content: [{ type: "text", text: "done" }],
                      },
                  ]
                : [],
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        storage: memory.storage,
        config: memoryConfig(),
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        // Count the workers that exist when the staged load publishes its
        // migration: the atomic rename must belong to the load, before any run
        // starts.
        const renameWorkers: number[] = []
        const io = memory.storage.io!
        const rename = io.renameSync!
        io.renameSync = (from, to) => {
            if (to === stateFile) {
                renameWorkers.push(h.created.length)
            }
            rename(from, to)
        }
        h.ctx.session.wait = async () => {}
        const output = (await h.handlers.compress!(
            { sessionID },
            rpcCallContext(),
        )) as CompressResult

        assert.equal(failureType(output), undefined, JSON.stringify(output))
        assert.equal(output.stopped, "completed")
        assert.ok(
            renameWorkers.length >= 1,
            "the staged load must publish the migrated baseline it persisted",
        )
        assert.equal(renameWorkers[0], 0, "the migration must be written before the run starts")
        assert.equal(
            memory.renames.some((rename) => rename.to === stateFile),
            true,
            "the migrated record must land through an atomic rename",
        )
        assert.equal(memory.guardHolder(), null, "the successful save must release the guard")
        assert.equal(
            [...memory.files.keys()].some((path) => path.includes(".tmp-")),
            false,
            "a committed publication must not leave a staged temp behind",
        )
        const stored = JSON.parse(memory.files.get(stateFile)!) as {
            stats: { totalPruneTokens: number }
        }
        assert.equal(stored.stats.totalPruneTokens, 5, "the migrated parent baseline must be kept")
    } finally {
        await cleanup!()
    }
})

test("a fork migration from a missing baseline saves under a null token", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_missing_migration"
    const parentID = "ses_rpc_missing_migration_parent"
    const stateFile = join("/mem/dcp", `${sessionID}.json`)
    const memory = memoryStorage()
    const persisted = JSON.stringify({
        manualMode: false,
        prune: {
            tools: { "parent-tool": 1 },
            messages: {
                byMessageId: {
                    "u-1": { tokenCount: 1, allBlockIds: [], activeBlockIds: [] },
                },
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
        stats: { pruneTokenCounter: 0, totalPruneTokens: 5 },
        lastUpdated: "2026-01-01T00:00:00.000Z",
    })
    memory.files.set(join("/mem/dcp", `${parentID}.json`), persisted)
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [{ action: "compress", resource: "*", effect: "allow" }],
                    fork: { sessionID: parentID },
                } as FakeSessionInfo,
            ],
            [
                parentID,
                {
                    id: parentID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [{ action: "compress", resource: "*", effect: "allow" }],
                },
            ],
        ]),
        entries: (id) =>
            id === sessionID || id === parentID
                ? [
                      { id: "u-1", type: "user", text: "hello", time: { created: 1 } },
                      {
                          id: "a-1",
                          type: "assistant",
                          agent: "build",
                          time: { created: 2 },
                          content: [{ type: "text", text: "done" }],
                      },
                  ]
                : [],
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        storage: memory.storage,
        config: memoryConfig(),
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        h.ctx.session.wait = async () => {}

        const output = (await h.handlers.compress!(
            { sessionID },
            rpcCallContext(),
        )) as CompressResult
        assert.equal(failureType(output), undefined, JSON.stringify(output))
        assert.equal(output.stopped, "completed")
        // No baseline existed, so the migration compared against a null token
        // and created the target state file itself.
        const stored = JSON.parse(memory.files.get(stateFile)!) as {
            stats: { totalPruneTokens: number }
        }
        assert.equal(stored.stats.totalPruneTokens, 5)
    } finally {
        await cleanup!()
    }
})

test("an unreadable staging read after the baseline read fails closed before any write", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_staging_read_failure"
    const stateFile = join("/mem/dcp", `${sessionID}.json`)
    const memory = memoryStorage()
    const persistedState = JSON.stringify({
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
        stats: { pruneTokenCounter: 0, totalPruneTokens: 3 },
        lastUpdated: "2026-01-01T00:00:00.000Z",
    })
    memory.files.set(stateFile, persistedState)
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [],
                },
            ],
        ]),
        entries: (id) =>
            id === sessionID
                ? [
                      { id: "u1", type: "user", text: "hello", time: { created: 1 } },
                      {
                          id: "a1",
                          type: "assistant",
                          agent: "build",
                          time: { created: 2 },
                          content: [{ type: "text", text: "done" }],
                      },
                  ]
                : [],
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        storage: memory.storage,
        config: memoryConfig(),
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        const io = memory.storage.io!
        const read = io.readFile!.bind(io)
        let stateReads = 0
        io.readFile = async (...args: Parameters<NonNullable<StorageIo["readFile"]>>) => {
            if (args[0] === stateFile) {
                stateReads += 1
                // The two plan reads and the handler's staged read succeed; the
                // runner's staged read must fail closed instead of staging an
                // empty projection over the committed prune state.
                if (stateReads === 4) {
                    throw new Error("EIO: staged read failure")
                }
            }
            return read(...args)
        }
        h.ctx.session.wait = async () => {}

        const writesBefore = memory.writes.length
        const output = (await h.handlers.compress!(
            { sessionID },
            rpcCallContext(),
        )) as CompressResult
        assert.equal(failureType(output), "runFailed", JSON.stringify(output))
        assert.equal(
            stateReads,
            5,
            "the runner's staged read must fail before cleanup's validation read",
        )
        assert.equal(h.created.length, 0, "a failed staged read must not start a worker")
        assert.equal(memory.writes.length, writesBefore)
        assert.equal(memory.files.get(stateFile), persistedState)
    } finally {
        await cleanup!()
    }
})

test("a failed migration save surfaces as a typed failure without starting a worker", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_migration_write_failure"
    const parentID = "ses_rpc_migration_write_failure_parent"
    const stateFile = join("/mem/dcp", `${sessionID}.json`)
    const memory = memoryStorage()
    const persisted = JSON.stringify({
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
        stats: { pruneTokenCounter: 0, totalPruneTokens: 5 },
        lastUpdated: "2026-01-01T00:00:00.000Z",
    })
    const empty = JSON.stringify({
        ...JSON.parse(persisted),
        stats: { pruneTokenCounter: 0, totalPruneTokens: 0 },
    })
    // The fork's own file is empty, so the staged load migrates the parent and
    // must persist that migration; that write is the one failing here.
    memory.files.set(stateFile, empty)
    memory.files.set(
        join("/mem/dcp", `${parentID}.json`),
        JSON.stringify({
            ...JSON.parse(persisted),
            prune: {
                ...JSON.parse(persisted).prune,
                tools: { "parent-tool": 1 },
                messages: {
                    ...JSON.parse(persisted).prune.messages,
                    byMessageId: {
                        "u-1": { tokenCount: 1, allBlockIds: [], activeBlockIds: [] },
                    },
                },
            },
        }),
    )
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [],
                    fork: { sessionID: parentID },
                } as FakeSessionInfo,
            ],
            [
                parentID,
                {
                    id: parentID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [],
                },
            ],
        ]),
        entries: (id) =>
            id === sessionID || id === parentID
                ? [
                      { id: "u-1", type: "user", text: "hello", time: { created: 1 } },
                      {
                          id: "a-1",
                          type: "assistant",
                          agent: "build",
                          time: { created: 2 },
                          content: [{ type: "text", text: "done" }],
                      },
                  ]
                : [],
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        storage: memory.storage,
        config: memoryConfig(),
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        const io = memory.storage.io!
        const writeAttempts: number[] = []
        io.writeFile = async (...args: Parameters<NonNullable<StorageIo["writeFile"]>>) => {
            if (args[0] === stateFile) {
                writeAttempts.push(h.created.length)
                throw new Error("EIO: migration write failure")
            }
        }
        h.ctx.session.wait = async () => {}

        const writesBefore = memory.writes.length
        const output = (await h.handlers.compress!(
            { sessionID },
            rpcCallContext(),
        )) as CompressResult
        assert.equal(failureType(output), "runFailed", JSON.stringify(output))
        assert.equal(
            h.created.length,
            0,
            `a failed migration save must not start a worker; writes=${JSON.stringify(writeAttempts)}`,
        )
        assert.equal(memory.writes.length, writesBefore)
        assert.equal(memory.files.get(stateFile), empty)
    } finally {
        await cleanup!()
    }
})

test("a worker write persistence failure is a typed RPC failure", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_registered_write_failure"
    const memory = memoryStorage()
    const failingWrite: StorageOptions = {
        baseDir: memory.storage.baseDir,
        io: {
            ...memory.storage.io,
            writeFile: async () => {
                throw new Error("disk full token=super-secret")
            },
        },
    }
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [],
                },
            ],
        ]),
        entries: (id) =>
            id === sessionID
                ? [
                      { id: "m1", type: "user", text: "hello", time: { created: 1 } },
                      {
                          id: "m2",
                          type: "assistant",
                          agent: "build",
                          time: { created: 2 },
                          content: [{ type: "text", text: "done" }],
                          tokens: {
                              input: 0,
                              output: 0,
                              reasoning: 0,
                              cache: { read: 0, write: 0 },
                          },
                      },
                  ]
                : [],
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        config: memoryConfig(),
        storage: failingWrite,
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: failingWrite,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        h.ctx.session.wait = async () => {
            const child = h.created.at(-1)!
            const read = h.tools.get("dcp_oob_read")!
            const compress = h.tools.get("dcp_oob_compress")!
            await read.execute(
                { startRef: "@1@", endRef: "@2@" },
                { sessionID: child, messageID: "m2", id: "call-1", progress: () => {} },
            )
            await compress.execute(
                {
                    topic: "registered write",
                    startId: "@1@",
                    endId: "@2@",
                    summary: "Trimmed the opening exchange.",
                },
                { sessionID: child, messageID: "m2", id: "call-1", progress: () => {} },
            )
        }

        const output = await h.handlers.compress!({ sessionID }, rpcCallContext())

        assert.equal(output.type, "runFailed")
        assert.equal(output.message, COMPRESS_PUBLIC_ERRORS.persistFailed)
        assert.equal(h.events.at(-1)?.name, "compressError")
        assert.ok(!JSON.stringify(h.events).includes("disk full"))
        assert.ok(!JSON.stringify(h.events).includes("super-secret"))
        assert.equal(h.lockCalls.acquire, 1)
        assert.equal(h.lockCalls.release, 1)
        assert.deepEqual(memory.writes, [])
    } finally {
        await cleanup?.()
    }
})

test("the compression loader reloads persisted state under the acquired lock", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_reload_under_lock"
    const memory = memoryStorage()
    const stateFile = join("/mem/dcp", `${sessionID}.json`)
    const persisted = (manualMode: boolean) =>
        JSON.stringify({
            manualMode,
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
        })
    memory.files.set(stateFile, persisted(false))
    let lockHeld = false
    let readsAfterLock = 0
    const reads = memory.reads
    const baseIo = memory.storage.io!
    const storage: StorageOptions = {
        baseDir: memory.storage.baseDir,
        io: {
            ...baseIo,
            readFile: async (path, encoding) => {
                const content = await baseIo.readFile!(path, encoding)
                if (lockHeld) readsAfterLock += 1
                return content
            },
        },
    }
    const lock: OobSessionLock = {
        directory: "/mem/locks",
        tryAcquire: async (id) => {
            lockHeld = true
            return {
                sessionID: id,
                lockPath: `/mem/locks/${id}.lock`,
                metadata: {
                    sessionID: id,
                    runId: "run",
                    pid: 1,
                    hostname: "host",
                    startedAt: 1,
                    heartbeatAt: 1,
                },
                isHeld: () => true,
                freshFor: () => true,
                leaseRemainingMs: () => OOB_LOCK_LEASE_MS,
                heartbeat: async () => true,
                renew: async () => true,
                release: async () => {
                    lockHeld = false
                },
            }
        },
    }
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [],
                },
            ],
        ]),
        entries: () => [],
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        config: memoryConfig(),
        storage,
        lock,
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage,
        lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        // Prime the shared cache with manual mode off.
        const before = await h.handlers.snapshot!({ sessionID }, rpcCallContext())
        assert.equal(before.manualMode, false)

        // A previous lock holder persists manual mode on before this request
        // acquires the lock. The handler must reload that state under the lock.
        memory.files.set(stateFile, persisted(true))
        const output = await h.handlers.compress!({ sessionID }, rpcCallContext())

        assert.equal(output.stopped, "completed")
        assert.ok(reads.length > 0)
        assert.ok(readsAfterLock > 0, "the handler must read persisted state under the lock")
        const stored = JSON.parse(memory.files.get(stateFile)!) as { manualMode: boolean }
        assert.equal(stored.manualMode, true)
    } finally {
        await cleanup?.()
    }
})

test("a target that moves before the runner reload fails without saving either state", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_runner_reload_move"
    const record: FakeSessionInfo = {
        id: sessionID,
        agent: "build",
        model: { providerID: "provider", id: "model" },
        location: { directory, workspaceID: "ws-1" },
        permissions: [],
    }
    const attempts: number[] = []
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([[sessionID, record]]),
        entries: () => [],
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        // verifyTarget (0), the read-only plan (1), the post-lock plan (2),
        // the write-capable loader (3), the handler's session refresh (4), and
        // the runner's initial load (5) see the original record; the runner's
        // first reload (6) sees the session after it moved to another directory.
        getSession: (id, attempt) => {
            if (id !== sessionID) return undefined
            attempts.push(attempt)
            return attempt >= 6
                ? {
                      ...record,
                      location: { directory: join(directory, "moved"), workspaceID: "ws-1" },
                  }
                : record
        },
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        const writesBefore = h.memory.writes.length
        const output = await h.handlers.compress!({ sessionID }, rpcCallContext())

        assert.ok(attempts.includes(6), "the runner reload must be the lookup that moved")
        assert.ok(!attempts.includes(7), "the move must be observed on the first reload")
        assert.ok(h.agentGets() > 0, "the handler's write-capable load must have succeeded")
        assert.equal(output.type, "runFailed")
        assert.equal(output.message, COMPRESS_PUBLIC_ERRORS.loadFailed)
        assert.equal(h.created.length, 0)
        assert.deepEqual(h.prompts, [])
        assert.ok(!h.events.some((event) => event.name === "compressRound"))
        assert.equal(h.events.at(-1)?.data.code, "run-failed")
        assert.equal(h.lockCalls.acquire, 1)
        assert.equal(h.lockCalls.release, 1)
        assert.equal(h.memory.writes.length, writesBefore)
        assert.equal(h.memory.files.has(join("/mem/dcp", `${sessionID}.json`)), false)
    } finally {
        await cleanup?.()
    }
})

test("a stalled runner target load returns a timeout partial and releases the lock", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_stalled_runner_load"
    const record = {
        id: sessionID,
        agent: "build",
        model: { providerID: "provider", id: "model" },
        location: { directory, workspaceID: "ws-1" },
        permissions: [],
    }
    let stalled = false
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([[sessionID, record]]),
        entries: () => [],
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        getSession: (id, attempt) => {
            if (id !== sessionID) return record
            // 0-2 are handler plans, 3-4 the handler's write load, 5 the
            // runner's initial target load, and 6 the first pre-round reload.
            if (attempt === 6) {
                stalled = true
                return new Promise(() => {}) as any
            }
            return record
        },
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        const output = (await h.handlers.compress!(
            { sessionID, timeoutMinutes: 0.001 },
            rpcCallContext(),
        )) as CompressResult

        assert.equal(stalled, true, "the runner's pre-round reload must be the stalled read")
        assert.equal(failureType(output), undefined, JSON.stringify(output))
        assert.equal(output.stopped, "timeout", "the partial result must survive the stall")
        assert.equal(h.created.length, 0, "no worker may start before the target loads")
        assert.equal(h.lockCalls.acquire, 1)
        assert.equal(h.lockCalls.release, 1)
    } finally {
        await cleanup?.()
    }
})

/**
 * Runs the registered handler against a real in-memory target whose lookup
 * changes after a fixed number of reads: `movedAt` relocates it out of the
 * workspace and `failedAt` makes the lookup transiently fail.
 */
function lateTargetHarness(options: {
    sessionID: string
    movedAt?: number
    failedAt?: number
    stallAt?: number
    denyAt?: number
    /** Denies only at this exact read so a later read can return allow. */
    denyOnlyAt?: number
    /** Returns a record with a different id from this read on. */
    mismatchAt?: number
    /** Returns a record with a parentID from this read on. */
    subagentAt?: number
    /** Reports a parentID only at this exact read so a later read can clear it. */
    subagentOnlyAt?: number
}): ReturnType<typeof pluginHarness> & {
    attempts: number[]
    lookups: Array<{ attempt: number; lockReleased: boolean }>
} {
    const directory = FIXED_RPC_PROJECT
    const record: FakeSessionInfo = {
        id: options.sessionID,
        agent: "build",
        model: { providerID: "provider", id: "model" },
        location: { directory, workspaceID: "ws-1" },
        permissions: [],
    }
    const attempts: number[] = []
    // Record the lock state observed at every target lookup, not just an
    // ordinal, so an early release cannot be hidden by later identical reads.
    const lookups: Array<{ attempt: number; lockReleased: boolean }> = []
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([[options.sessionID, record]]),
        entries: () => [],
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        getSession: (id, attempt) => {
            if (id !== options.sessionID) {
                return {
                    id,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [],
                    outcome: "succeeded",
                }
            }
            attempts.push(attempt)
            lookups.push({ attempt, lockReleased: h.lockCalls.release > 0 })
            if (options.stallAt !== undefined && attempt === options.stallAt) {
                return new Promise<never>(() => {}) as unknown as FakeSessionInfo
            }
            if (options.failedAt !== undefined && attempt >= options.failedAt) {
                throw new Error("transient target read failure")
            }
            if (options.denyAt !== undefined && attempt >= options.denyAt) {
                return {
                    ...record,
                    permissions: [{ action: "compress", resource: "*", effect: "deny" }],
                }
            }
            if (options.denyOnlyAt !== undefined && attempt === options.denyOnlyAt) {
                return {
                    ...record,
                    permissions: [{ action: "compress", resource: "*", effect: "deny" }],
                }
            }
            if (options.mismatchAt !== undefined && attempt >= options.mismatchAt) {
                return { ...record, id: `${options.sessionID}-moved` }
            }
            if (options.subagentAt !== undefined && attempt >= options.subagentAt) {
                return { ...record, parentID: "ses_parent" }
            }
            if (options.subagentOnlyAt !== undefined && attempt === options.subagentOnlyAt) {
                return { ...record, parentID: "ses_parent" }
            }
            if (options.movedAt !== undefined && attempt >= options.movedAt) {
                return {
                    ...record,
                    location: { directory: join(directory, "moved"), workspaceID: "ws-1" },
                }
            }
            return record
        },
    })
    return Object.assign(h, { attempts, lookups })
}

test("a target that moves after a worker round fails without saving either state", async () => {
    const sessionID = "ses_rpc_after_round_move"
    const h = lateTargetHarness({ sessionID, movedAt: 7 })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        const writesBefore = h.memory.writes.length
        const output = await h.handlers.compress!({ sessionID }, rpcCallContext())

        assert.ok(h.attempts.includes(7), "the post-round reload must be the lookup that moved")
        assert.ok(!h.attempts.includes(8), "the runner must not keep loading after the move")
        assert.equal(h.created.length, 1)
        assert.deepEqual(h.removed, h.created)
        assert.equal(h.prompts.length, 1)
        assert.equal(h.events.filter((event) => event.name === "compressRound").length, 1)
        assert.equal(output.type, "runFailed")
        assert.equal(output.message, COMPRESS_PUBLIC_ERRORS.loadFailed)
        assert.equal(h.lockCalls.acquire, 1)
        assert.equal(h.lockCalls.release, 1)
        // Neither the runner cleanup save nor the handler persist may run.
        assert.equal(h.memory.writes.length, writesBefore)
        assert.equal(h.memory.files.has(join("/mem/dcp", `${sessionID}.json`)), false)
    } finally {
        await cleanup?.()
    }
})

test("a target that moves during cleanup validation fails without saving", async () => {
    const sessionID = "ses_rpc_cleanup_move"
    const h = lateTargetHarness({ sessionID, movedAt: 8 })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        const writesBefore = h.memory.writes.length
        const output = await h.handlers.compress!({ sessionID }, rpcCallContext())

        assert.ok(h.attempts.includes(8), "the cleanup validation must observe the move")
        assert.ok(!h.attempts.includes(9), "cleanup must stop before the final projection")
        assert.equal(h.created.length, 1)
        assert.deepEqual(h.removed, h.created)
        assert.equal(output.type, "runFailed")
        assert.equal(output.message, COMPRESS_PUBLIC_ERRORS.loadFailed)
        assert.equal(h.lockCalls.acquire, 1)
        assert.equal(h.lockCalls.release, 1)
        assert.equal(
            h.memory.writes.length,
            writesBefore,
            JSON.stringify({ attempts: h.attempts, output, writes: h.memory.writes.length }),
        )
        assert.equal(h.memory.files.has(join("/mem/dcp", `${sessionID}.json`)), false)
    } finally {
        await cleanup?.()
    }
})

test("a successful run does not reload the target after the lock is released", async () => {
    const sessionID = "ses_rpc_no_post_release_projection"
    const h = lateTargetHarness({ sessionID })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        const writesBefore = h.memory.writes.length
        const output = (await h.handlers.compress!(
            { sessionID },
            rpcCallContext(),
        )) as CompressResult

        assert.equal(failureType(output), undefined)
        assert.equal(output.stopped, "completed")
        assert.equal(h.created.length, 1)
        assert.deepEqual(h.removed, h.created)
        assert.equal(h.lockCalls.acquire, 1)
        assert.equal(h.lockCalls.release, 1)
        // The runner performs the single cleanup save after validating the
        // target (attempt 8); there is no handler save and no post-release
        // projection load. Assert the lock state observed at every lookup, not
        // just an ordinal, so an early release cannot hide behind later reads.
        assert.ok(h.attempts.includes(8))
        assert.ok(
            h.lookups.some((entry) => entry.attempt === 8 && !entry.lockReleased),
            "the cleanup validation must run under the lock",
        )
        assert.equal(
            h.lookups.filter((entry) => entry.lockReleased).length,
            0,
            "no target lookup may run while or after the lock is released",
        )
        assert.equal(h.memory.writes.length, writesBefore + 1)
        assert.ok(h.memory.files.has(join("/mem/dcp", `${sessionID}.json`)))
    } finally {
        await cleanup?.()
    }
})

test("cleanup verification failures fail closed without persisting", async () => {
    const sessionID = "ses_rpc_cleanup_transient_failure"
    const h = lateTargetHarness({ sessionID, failedAt: 8 })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        const writesBefore = h.memory.writes.length
        const output = await h.handlers.compress!({ sessionID }, rpcCallContext())

        assert.ok(h.attempts.includes(8), "the cleanup validation must be attempted")
        assert.ok(!h.attempts.includes(9), "fail-closed cleanup must stop before the projection")
        assert.equal(h.created.length, 1)
        assert.deepEqual(h.removed, h.created)
        assert.equal(output.type, "runFailed")
        assert.equal(output.message, COMPRESS_PUBLIC_ERRORS.loadFailed)
        assert.equal(h.lockCalls.acquire, 1)
        assert.equal(h.lockCalls.release, 1)
        // A target that cannot be validated during cleanup must never be
        // persisted by this process, and the handler must not save either.
        assert.equal(h.memory.writes.length, writesBefore)
        assert.equal(h.memory.files.has(join("/mem/dcp", `${sessionID}.json`)), false)
    } finally {
        await cleanup?.()
    }
})

test("a registered cleanup validation timeout performs zero writes", async () => {
    const sessionID = "ses_rpc_cleanup_timeout"
    // Attempt 8 is the runner's post-run cleanup validation.
    const h = lateTargetHarness({ sessionID, stallAt: 8 })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        const writesBefore = h.memory.writes.length
        const output = await h.handlers.compress!({ sessionID }, rpcCallContext())

        assert.equal(output.type, "runFailed")
        assert.equal(output.message, COMPRESS_PUBLIC_ERRORS.loadFailed)
        assert.equal(h.lockCalls.acquire, 1)
        assert.equal(h.lockCalls.release, 1)
        assert.equal(h.memory.writes.length, writesBefore, "no layer may save")
        assert.equal(h.memory.files.has(join("/mem/dcp", `${sessionID}.json`)), false)
    } finally {
        await cleanup?.()
    }
})

test("a permission revocation on a runner reload performs zero writes", async () => {
    const sessionID = "ses_rpc_runner_permission_revoked"
    const h = lateTargetHarness({ sessionID, denyAt: 7 })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        const writesBefore = h.memory.writes.length
        const output = await h.handlers.compress!({ sessionID }, rpcCallContext())

        assert.ok(h.attempts.includes(7), "a runner reload must observe the revocation")
        assert.equal(output.type, "permissionDenied")
        assert.equal(h.lockCalls.acquire, 1)
        assert.equal(h.lockCalls.release, 1)
        assert.equal(h.memory.writes.length, writesBefore, "no layer may save")
        assert.equal(h.memory.files.has(join("/mem/dcp", `${sessionID}.json`)), false)
    } finally {
        await cleanup?.()
    }
})

test("a denial on a runner reload stays terminal even when cleanup allows", async () => {
    const sessionID = "ses_rpc_deny_then_allow"
    // Attempt 7 is the post-round reload; attempt 8 is the cleanup validation.
    // Only attempt 7 denies, so cleanup reads an `allow` record and must still
    // never publish.
    const h = lateTargetHarness({ sessionID, denyOnlyAt: 7 })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        const writesBefore = h.memory.writes.length
        const output = await h.handlers.compress!({ sessionID }, rpcCallContext())

        assert.ok(h.attempts.includes(7), "the work reload must observe the denial")
        assert.ok(h.attempts.includes(8), "cleanup must run against the later allow")
        assert.equal(output.type, "permissionDenied")
        assert.equal(h.lockCalls.acquire, 1)
        assert.equal(h.lockCalls.release, 1)
        assert.equal(
            h.memory.writes.length,
            writesBefore,
            "a denial is terminal even if a later read allows",
        )
        assert.equal(h.memory.files.has(join("/mem/dcp", `${sessionID}.json`)), false)
    } finally {
        await cleanup?.()
    }
})

test("a transient parentID on a runner reload denies the registered run", async () => {
    const sessionID = "ses_rpc_subagent_then_allow"
    // Attempt 7 is the post-round reload; attempt 8 is the cleanup validation.
    // The record carries a parentID only at attempt 7, so cleanup later reads
    // an eligible record and the denial must still be terminal.
    const h = lateTargetHarness({ sessionID, subagentOnlyAt: 7 })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        const writesBefore = h.memory.writes.length
        const output = await h.handlers.compress!({ sessionID }, rpcCallContext())

        assert.ok(h.attempts.includes(7), "the work reload must observe the parentID")
        assert.ok(h.attempts.includes(8), "cleanup must run against the later eligible record")
        assert.equal(output.type, "permissionDenied")
        assert.equal(output.message, COMPRESS_PUBLIC_ERRORS.subagentDenied)
        assert.equal(h.lockCalls.acquire, 1)
        assert.equal(h.lockCalls.release, 1)
        assert.equal(
            h.memory.writes.length,
            writesBefore,
            "a transient subagent denial must block every later save",
        )
        assert.equal(h.memory.files.has(join("/mem/dcp", `${sessionID}.json`)), false)
    } finally {
        await cleanup?.()
    }
})

test("cleanup rejects a record whose id no longer matches the target", async () => {
    const sessionID = "ses_rpc_cleanup_id_mismatch"
    // Attempt 8 is the cleanup validation. The fetched record now has a
    // different id, which the runner must detect instead of assigning the
    // requested sessionID.
    const h = lateTargetHarness({ sessionID, mismatchAt: 8 })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        const writesBefore = h.memory.writes.length
        const output = await h.handlers.compress!({ sessionID }, rpcCallContext())

        assert.ok(h.attempts.includes(8), "cleanup must fetch the exact record")
        assert.equal(output.type, "runFailed")
        assert.equal(output.message, COMPRESS_PUBLIC_ERRORS.loadFailed)
        assert.equal(h.lockCalls.acquire, 1)
        assert.equal(h.lockCalls.release, 1)
        assert.equal(h.memory.writes.length, writesBefore, "a mismatched record must not save")
        assert.equal(h.memory.files.has(join("/mem/dcp", `${sessionID}.json`)), false)
    } finally {
        await cleanup?.()
    }
})

test("cleanup rejects a record that now carries a parentID", async () => {
    const sessionID = "ses_rpc_cleanup_became_subagent"
    const h = lateTargetHarness({ sessionID, subagentAt: 8 })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        const writesBefore = h.memory.writes.length
        const output = await h.handlers.compress!({ sessionID }, rpcCallContext())

        assert.ok(h.attempts.includes(8), "cleanup must fetch the exact record")
        assert.equal(output.type, "permissionDenied")
        assert.equal(output.message, COMPRESS_PUBLIC_ERRORS.subagentDenied)
        assert.equal(h.lockCalls.acquire, 1)
        assert.equal(h.lockCalls.release, 1)
        assert.equal(h.memory.writes.length, writesBefore, "a subagent record must not save")
        assert.equal(h.memory.files.has(join("/mem/dcp", `${sessionID}.json`)), false)
    } finally {
        await cleanup?.()
    }
})

test("cleanup rejects a record that revokes permission", async () => {
    const sessionID = "ses_rpc_cleanup_permission_revoked"
    // Attempt 8 is the cleanup validation. The exact record it would publish
    // now denies compression, so nothing may be saved.
    const h = lateTargetHarness({ sessionID, denyAt: 8 })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        const writesBefore = h.memory.writes.length
        const output = await h.handlers.compress!({ sessionID }, rpcCallContext())

        assert.ok(h.attempts.includes(8), "cleanup must fetch the exact record")
        assert.equal(output.type, "permissionDenied")
        assert.equal(h.lockCalls.acquire, 1)
        assert.equal(h.lockCalls.release, 1)
        assert.equal(h.memory.writes.length, writesBefore, "a revoked record must not save")
        assert.equal(h.memory.files.has(join("/mem/dcp", `${sessionID}.json`)), false)
    } finally {
        await cleanup?.()
    }
})

test("one monotonic deadline is computed once and handed to the runner", async () => {
    let clock = 1_000
    let captured: CompressRunInput | undefined
    const h = harness({
        now: () => clock,
        run: async (runInput) => {
            captured = runInput
            clock += 5_000
            return result()
        },
    })

    const output = (await h.handler(input({ timeoutMinutes: 2 }), failWith)) as CompressResult

    assert.equal(output.stopped, "completed")
    assert.equal(captured?.deadlineAt, 121_000)
    assert.equal(captured?.timeoutMs, 120_000)
    assert.equal(captured?.now?.(), 6_000, "the runner keeps the handler's clock")
})

test("a real run falls back to the assistant agent when the session has none", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_real_agent_fallback"
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [],
                },
            ],
        ]),
        entries: (id) =>
            id === sessionID
                ? [
                      {
                          id: "asst-fallback",
                          type: "assistant",
                          agent: "fallback",
                          time: { created: 1 },
                          content: [],
                      },
                  ]
                : [],
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        const output = await h.handlers.compress!({ sessionID }, rpcCallContext())

        assert.equal(output.stopped, "completed")
        assert.equal(h.created.length, 1)
        assert.equal(h.lockCalls.acquire, 1)
        assert.equal(h.lockCalls.release, 1)
    } finally {
        await cleanup?.()
    }
})

test("a target workspace ID is accepted when the plugin has none", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_ctx_ws_missing"
    const h = pluginHarness({
        directory,
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    location: { directory, workspaceID: "ws-target" },
                    permissions: [],
                },
            ],
        ]),
        entries: () => [],
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
        lock: h.lock,
    })
    try {
        const output = await h.handlers.compress!({ sessionID, dryRun: true }, rpcCallContext())
        assert.equal(output.dryRun, true)
        assert.equal(output.plan.sessionID, sessionID)
        assert.equal(h.created.length, 0)
        assert.deepEqual(h.memory.writes, [])
    } finally {
        await cleanup?.()
    }
})

test("both missing workspace IDs are accepted for a local dry run", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_no_workspace_pair"
    const h = pluginHarness({
        directory,
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    location: { directory },
                    permissions: [],
                },
            ],
        ]),
        entries: () => [],
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
        lock: h.lock,
    })
    try {
        const output = await h.handlers.compress!({ sessionID, dryRun: true }, rpcCallContext())
        assert.equal(output.dryRun, true)
        assert.equal(output.plan.sessionID, sessionID)
        assert.deepEqual(
            h.events.map((event) => event.name),
            ["compressProgress", "compressResult"],
        )
        assert.deepEqual(h.memory.writes, [])
        assert.equal(h.lockCalls.acquire, 0)
    } finally {
        await cleanup?.()
    }
})

test("a local live run succeeds when no workspace ID is present", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_local_live_no_workspace"
    const h = pluginHarness({
        directory,
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory },
                    permissions: [],
                },
            ],
        ]),
        entries: (id) =>
            id === sessionID
                ? [{ id: "user-limit", type: "user", text: "hello", time: { created: 1 } }]
                : [],
        models: [{ providerID: "provider", id: "model", limit: { context: 54_321 } }],
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        const output = await h.handlers.compress!({ sessionID }, rpcCallContext())

        assert.equal(output.dryRun, false)
        assert.equal(output.stopped, "completed")
        assert.equal(h.created.length, 1)
        assert.deepEqual(h.removed, h.created)
        assert.equal(h.lockCalls.acquire, 1)
        assert.equal(h.lockCalls.release, 1)
    } finally {
        await cleanup?.()
    }
})

test("a genuine workspace mismatch is rejected before planning with zero writes", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_workspace_mismatch"
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    location: { directory, workspaceID: "ws-2" },
                    permissions: [],
                },
            ],
        ]),
        entries: () => [],
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        const output = await h.handlers.compress!({ sessionID, dryRun: true }, rpcCallContext())
        assert.equal(output.type, "runFailed")
        assert.equal(output.message, COMPRESS_PUBLIC_ERRORS.loadFailed)
        assert.deepEqual(h.memory.writes, [])
        assert.equal(h.agentGets(), 0)
        assert.equal(h.lockCalls.acquire, 0)
        assert.equal(h.created.length, 0)
        assert.deepEqual(
            h.events.map((event) => event.name),
            ["compressError"],
        )
    } finally {
        await cleanup?.()
    }
})

test("a directory mismatch is rejected before planning with zero writes", async () => {
    const directory = FIXED_RPC_PROJECT
    for (const [sessionID, workspaceID] of [
        ["ses_rpc_dir_mismatch_absent", undefined],
        ["ses_rpc_dir_mismatch_present", "ws-1"],
    ] as const) {
        const h = pluginHarness({
            directory,
            workspaceID,
            sessions: new Map([
                [
                    sessionID,
                    {
                        id: sessionID,
                        agent: "build",
                        location: { directory: join(directory, "other"), workspaceID },
                        permissions: [],
                    },
                ],
            ]),
            entries: () => [],
        })
        const cleanup = await setup(h.ctx as any, {
            runRegistry: h.runRegistry,
            storage: h.storage,
            lock: h.lock,
            config: h.config.options,
            prompts: h.promptStore,
            logger: h.logger,
        })
        try {
            const output = await h.handlers.compress!({ sessionID, dryRun: true }, rpcCallContext())
            assert.equal(output.type, "runFailed")
            assert.equal(output.message, COMPRESS_PUBLIC_ERRORS.loadFailed)
            assert.deepEqual(h.memory.writes, [])
            assert.equal(h.agentGets(), 0)
            assert.equal(h.lockCalls.acquire, 0)
            assert.equal(h.created.length, 0)
        } finally {
            await cleanup?.()
        }
    }
})

test("the /dcp-compress out-of-band path runs for a local session without workspace IDs", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_oob_no_workspace"
    const h = pluginHarness({
        directory,
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory },
                    permissions: [],
                },
            ],
        ]),
        entries: (id) =>
            id === sessionID
                ? [{ id: "user-limit", type: "user", text: "hello", time: { created: 1 } }]
                : [],
        models: [{ providerID: "provider", id: "model", limit: { context: 54_321 } }],
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        const host = getV2CommandHost(directory)
        assert.ok(host?.runOutOfBand, "the V2 command host must be registered")

        const output = await host.runOutOfBand!({ sessionID, instruction: "focus on logs" })

        assert.equal(output?.stopped, "completed")
        assert.equal(h.created.length, 1)
        assert.deepEqual(h.removed, h.created)
        assert.equal(h.lockCalls.acquire, 1)
        assert.equal(h.lockCalls.release, 1)
    } finally {
        await cleanup?.()
    }
})

test("a second command OOB request fails closed before it can queue behind an active run", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_oob_fail_fast"
    let releaseWait: () => void = () => {}
    const waitGate = new Promise<void>((resolve) => {
        releaseWait = resolve
    })
    const h = pluginHarness({
        directory,
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory },
                    permissions: [],
                },
            ],
        ]),
        entries: () => [],
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
    })
    // Keep the first run active inside its worker round so it still owns the
    // shared lock when the second request arrives.
    h.ctx.session.wait = (async () => {
        await waitGate
    }) as any
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        const host = getV2CommandHost(directory)
        assert.ok(host?.runOutOfBand, "the V2 command host must be registered")

        const runA = host.runOutOfBand!({ sessionID, instruction: "first instruction" })
        for (let attempt = 0; attempt < 20 && h.created.length === 0; attempt++) {
            await new Promise((resolve) => setImmediate(resolve))
        }
        assert.equal(h.created.length, 1, "run A must be in flight")
        assert.equal(h.lockCalls.acquire, 1)
        assert.equal(h.lockCalls.release, 0, "run A still owns the lock")
        const writesBefore = h.memory.writes.length
        const syntheticsBefore = h.synthetics.length

        const runBOutcome = await immediateOutcome(
            host.runOutOfBand!({ sessionID, instruction: "different instruction" }),
        )

        assert.equal(runBOutcome.kind, "error", "the second request must fail closed, not queue")
        assert.ok(
            runBOutcome.kind === "error" && runBOutcome.error instanceof CompressionInProgressError,
        )
        assert.equal(
            runBOutcome.kind === "error"
                ? (runBOutcome.error as CompressionInProgressError).sessionID
                : "",
            sessionID,
        )
        assert.equal(h.created.length, 1, "the second request must not start a run")
        assert.equal(h.memory.writes.length, writesBefore, "the second request must not write")
        assert.equal(
            h.synthetics.length,
            syntheticsBefore,
            "the discard must not write a synthetic notice",
        )
        assert.equal(h.lockCalls.acquire, 1, "the second request must not acquire the lock")
        assert.equal(h.lockCalls.release, 0, "run A still owns the lock after B rejects")

        releaseWait()
        const aResult = await runA
        assert.equal(aResult?.stopped, "completed")
        assert.equal(h.lockCalls.release, 1)
    } finally {
        releaseWait()
        await cleanup?.()
    }
})

test("a command OOB request whose shared lock is held is ignored without a run", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_cmd_lock_held"
    const h = pluginHarness({
        directory,
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory },
                    permissions: [],
                },
            ],
        ]),
        entries: () => [],
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
    })
    const lock: OobSessionLock = {
        directory: "/locks",
        async tryAcquire() {
            throw new OobLockedError("held", sessionID, `/locks/${sessionID}.lock`)
        },
    }
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        const host = getV2CommandHost(directory)
        assert.ok(host?.runOutOfBand)
        const output = await host.runOutOfBand!({ sessionID, instruction: "compress" })

        assert.equal(output, undefined)
        assert.equal(h.created.length, 0, "a held lock must not start a run")
        assert.equal(h.memory.writes.length, 0, "a held lock must not write")
        assert.ok(
            h.synthetics.some((notice) => notice.includes("already running")),
            "the caller must see the already-running notice",
        )
    } finally {
        await cleanup?.()
    }
})

test("an unexpected shared-lock failure propagates and starts no run", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_cmd_lock_error"
    const h = pluginHarness({
        directory,
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory },
                    permissions: [],
                },
            ],
        ]),
        entries: () => [],
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
    })
    const lock: OobSessionLock = {
        directory: "/locks",
        async tryAcquire() {
            throw new Error("lock backend exploded")
        },
    }
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        const host = getV2CommandHost(directory)
        assert.ok(host?.runOutOfBand)
        await assert.rejects(
            host.runOutOfBand!({ sessionID, instruction: "compress" }),
            /lock backend exploded/,
        )

        assert.equal(h.created.length, 0, "a lock failure must not start a run")
        assert.equal(h.memory.writes.length, 0, "a lock failure must not write")
        assert.ok(!h.synthetics.some((notice) => notice.includes("already running")))
    } finally {
        await cleanup?.()
    }
})

test("snapshot and manual keep working for a target outside this workspace", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_cross_location_snapshot"
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    location: { directory: join(directory, "other"), workspaceID: "ws-2" },
                    permissions: [],
                },
            ],
        ]),
        entries: () => [],
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        config: h.config.options,
        lock: h.lock,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        const before = await h.handlers.snapshot!({ sessionID }, rpcCallContext())
        assert.equal(before.manualMode, false)
        assert.equal(before.canCompress, true)

        const manual = await h.handlers.manual!({ sessionID, enabled: true }, rpcCallContext())
        assert.deepEqual(manual, {})

        const after = await h.handlers.snapshot!({ sessionID }, rpcCallContext())
        assert.equal(after.manualMode, true)

        const disabled = await h.handlers.manual!({ sessionID, enabled: false }, rpcCallContext())
        assert.deepEqual(disabled, {})
        const cleared = await h.handlers.snapshot!({ sessionID }, rpcCallContext())
        assert.equal(cleared.manualMode, false)
    } finally {
        await cleanup?.()
    }
})

test("a subagent target is denied before any worker starts", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_subagent_denied"
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    parentID: "ses_rpc_parent",
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [],
                },
            ],
        ]),
        entries: () => [],
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        config: h.config.options,
        lock: h.lock,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        const output = await h.handlers.compress!({ sessionID }, rpcCallContext())

        assert.equal(output.type, "permissionDenied")
        assert.equal(output.message, COMPRESS_PUBLIC_ERRORS.subagentDenied)
        assert.equal(h.created.length, 0)
        assert.deepEqual(h.prompts, [])
        assert.equal(h.events.at(-1)?.name, "compressError")
        assert.equal(h.events.at(-1)?.data.code, "permission-denied")
        assert.ok(!h.events.some((event) => event.name === "compressRound"))
        assert.equal(h.lockCalls.acquire, 0)
    } finally {
        await cleanup?.()
    }
})

test("a subagent is denied from the validated record without a second lookup", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_subagent_lookup_failure"
    const record: FakeSessionInfo = {
        id: sessionID,
        parentID: "ses_rpc_parent",
        agent: "build",
        model: { providerID: "provider", id: "model" },
        location: { directory, workspaceID: "ws-1" },
        permissions: [],
    }
    let secondaryFailed = false
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([[sessionID, record]]),
        entries: () => [],
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        getSession: (_id, attempt) => {
            // The location-validated record carries the parentID; any later
            // lookup that fails open must not be able to admit it.
            if (attempt >= 2) {
                secondaryFailed = true
                throw new Error("transient session lookup failure")
            }
            return record
        },
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        config: h.config.options,
        lock: h.lock,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        const output = await h.handlers.compress!({ sessionID }, rpcCallContext())

        assert.equal(secondaryFailed, false)
        assert.equal(output.type, "permissionDenied")
        assert.equal(output.message, COMPRESS_PUBLIC_ERRORS.subagentDenied)
        assert.equal(h.created.length, 0)
        assert.deepEqual(h.prompts, [])
        assert.equal(h.lockCalls.acquire, 0)
        assert.equal(h.events.at(-1)?.data.code, "permission-denied")
    } finally {
        await cleanup?.()
    }
})

test("a failed production save reports the typed persistence failure", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_persist_failure"
    // Complete in-memory adapter: only the writer is overridden to fail, so
    // the storage directory probe and mkdir never reach the real filesystem.
    const fs = memoryStorage()
    const storage: StorageOptions = {
        baseDir: fs.storage.baseDir,
        io: {
            ...fs.storage.io,
            writeFile: async () => {
                throw new Error("disk full at /private/state token=super-secret")
            },
        },
    }
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [],
                },
            ],
        ]),
        entries: () => [],
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        storage,
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        const output = await h.handlers.compress!({ sessionID }, rpcCallContext())

        assert.equal(output.type, "runFailed")
        assert.equal(output.message, COMPRESS_PUBLIC_ERRORS.persistFailed)
        assert.equal(h.events.at(-1)?.name, "compressError")
        assert.equal(h.events.at(-1)?.data.code, "run-failed")
        assert.equal(h.events.at(-1)?.data.message, COMPRESS_PUBLIC_ERRORS.persistFailed)
        assert.ok(!JSON.stringify(h.events).includes("disk full"))
        assert.ok(!JSON.stringify(h.events).includes("super-secret"))
        assert.equal(h.created.length, 1)
        assert.deepEqual(h.removed, h.created)
        assert.equal(h.lockCalls.acquire, 1)
        assert.equal(h.lockCalls.release, 1)
        // Both the runner cleanup save and the handler persist go through the
        // injected adapter; only the in-memory directory probe is touched.
        assert.equal(fs.files.size, 0)
        assert.deepEqual(fs.writes, [])
    } finally {
        await cleanup?.()
    }
})

test("the dry-run planner covers agent and permission fallbacks", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_agent_fallback"
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                // No session agent and no session permissions.
                { id: sessionID, location: { directory, workspaceID: "ws-1" } },
            ],
        ]),
        entries: () => [
            {
                id: "asst-1",
                type: "assistant",
                agent: "fallback",
                time: { created: 1 },
                content: [],
            },
        ],
        // The agent has no permissions list either.
        agentWithoutPermissions: true,
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        config: h.config.options,
        lock: h.lock,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        const output = await h.handlers.compress!({ sessionID, dryRun: true }, rpcCallContext())
        assert.equal(output.dryRun, true)
        assert.equal(output.plan.permission, "allow")
    } finally {
        await cleanup?.()
    }
})

test("a target without a selected agent is rejected before planning", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_no_agent"
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [sessionID, { id: sessionID, location: { directory, workspaceID: "ws-1" } }],
        ]),
        entries: () => [],
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        config: h.config.options,
        lock: h.lock,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        const output = await h.handlers.compress!({ sessionID, dryRun: true }, rpcCallContext())
        assert.equal(output.type, "runFailed")
        assert.equal(output.message, COMPRESS_PUBLIC_ERRORS.loadFailed)
    } finally {
        await cleanup?.()
    }
})

test("a target without a location is rejected before planning", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_no_location"
    const h = pluginHarness({
        directory,
        sessions: new Map([[sessionID, { id: sessionID, agent: "build" }]]),
        entries: () => [],
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        const output = await h.handlers.compress!({ sessionID, dryRun: true }, rpcCallContext())
        assert.equal(output.type, "runFailed")
        assert.equal(output.message, COMPRESS_PUBLIC_ERRORS.loadFailed)
        assert.deepEqual(h.memory.writes, [], "a missing location must not write")
        assert.equal(h.lockCalls.acquire, 0)
    } finally {
        await cleanup?.()
    }
})

test("the registered handler applies deny and ask compress rules to a dry-run plan", async () => {
    for (const effect of ["deny", "ask"] as const) {
        const directory = FIXED_RPC_PROJECT
        const sessionID = `ses_rpc_permission_${effect}`
        const h = pluginHarness({
            directory,
            workspaceID: "ws-1",
            sessions: new Map([
                [
                    sessionID,
                    {
                        id: sessionID,
                        agent: "build",
                        location: { directory, workspaceID: "ws-1" },
                        permissions: [],
                    },
                ],
            ]),
            entries: () => [],
            permissionEffect: effect,
        })
        const cleanup = await setup(h.ctx as any, {
            runRegistry: h.runRegistry,
            storage: h.storage,
            config: h.config.options,
            lock: h.lock,
            prompts: h.promptStore,
            logger: h.logger,
        })
        try {
            const output = await h.handlers.compress!({ sessionID, dryRun: true }, rpcCallContext())
            assert.equal(output.plan.permission, effect)
        } finally {
            await cleanup?.()
        }
    }
})

test("a config-level deny is reflected in a dry-run plan", async () => {
    const configIo = memoryConfig()
    configIo.files.set(configIo.configPath, JSON.stringify({ compress: { permission: "deny" } }))
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_config_deny"
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [],
                },
            ],
        ]),
        entries: () => [],
        config: configIo,
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        config: h.config.options,
        lock: h.lock,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        const output = await h.handlers.compress!({ sessionID, dryRun: true }, rpcCallContext())
        assert.equal(output.plan.permission, "deny")
    } finally {
        await cleanup?.()
    }
})

test("a native command initializes its session through the injected storage adapter", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_command_storage"
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [{ action: "compress", resource: "*", effect: "allow" }],
                },
            ],
        ]),
        entries: () => [],
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        config: memoryConfig(),
    })
    // Record the session read before the underlying in-memory adapter throws
    // for the missing file, so the exact forwarded path is visible.
    const forwardedReads: string[] = []
    const forwardedStorage: StorageOptions = {
        ...h.storage,
        io: {
            ...h.storage.io!,
            readFile: async (path) => {
                forwardedReads.push(path)
                return h.storage.io!.readFile!(path, "utf-8")
            },
        },
    }
    const fallbackReads: string[] = []
    const fallbackWrites: string[] = []
    const fallbackFiles = new Map<string, string>()
    const fallback: StorageOptions = {
        baseDir: "/mem/fallback",
        now: () => 1,
        defaultIo: {
            existsSync: (path) => fallbackFiles.has(path),
            mkdir: async () => {},
            readFile: async (path) => {
                fallbackReads.push(path)
                const content = fallbackFiles.get(path)
                if (content === undefined) {
                    const error = new Error(`ENOENT: ${path}`) as NodeJS.ErrnoException
                    error.code = "ENOENT"
                    throw error
                }
                return content
            },
            writeFile: async (path, content) => {
                fallbackWrites.push(path)
                fallbackFiles.set(path, content)
            },
            readdir: async () => [...fallbackFiles.keys()],
        },
    }
    setCommandStorageDefault(fallback)
    let cleanup: Awaited<ReturnType<typeof setup>> | undefined
    try {
        cleanup = await setup(h.ctx as any, {
            runRegistry: h.runRegistry,
            storage: forwardedStorage,
            lock: h.lock,
            config: h.config.options,
            prompts: h.promptStore,
            logger: h.logger,
        })
        const command = h.commands.get("dcp")
        assert.ok(command, "the command must be registered")
        await command.execute({
            sessionID,
            prompt: { text: "context" },
            delivery: "prompt",
        })

        // Session initialization reads the exact session file through the
        // forwarded adapter and writes nothing for a missing session. The
        // installed fallback must never see the read.
        assert.deepEqual(forwardedReads, [`/mem/dcp/${sessionID}.json`])
        assert.equal(h.memory.writes.length, 0)
        assert.deepEqual(fallbackReads, [])
        assert.deepEqual(fallbackWrites, [])
        assert.equal(fallbackFiles.size, 0)
        assert.ok(
            !h.synthetics.some((notice) => notice.includes("DCP command failed")),
            "the command must not fail",
        )
    } finally {
        await cleanup?.()
        setCommandStorageDefault(undefined)
    }
})

test("a native command reads handler-time stats through the forwarded storage adapter", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_command_stats_storage"
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [{ action: "compress", resource: "*", effect: "allow" }],
                },
            ],
        ]),
        entries: () => [],
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        config: memoryConfig(),
    })
    const stateFile = join("/mem/dcp", `${sessionID}.json`)
    const baseIo = h.storage.io!
    // Seed one persisted session file so the stats handler's storage scan has a
    // real session to read through commandCtx.storage, and create the directory
    // so the scan enumerates it instead of short-circuiting on existsSync.
    await baseIo.mkdir!("/mem/dcp", { recursive: true })
    h.memory.files.set(
        stateFile,
        JSON.stringify({
            manualMode: false,
            prune: {
                tools: { "session-tool": 1 },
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
            stats: { pruneTokenCounter: 0, totalPruneTokens: 11 },
            lastUpdated: "2026-01-01T00:00:00.000Z",
        }),
    )
    // Count every surface either adapter could touch, so a dropped forwarding
    // argument surfaces as a non-empty fallback list rather than a silent
    // real-filesystem probe.
    const forwarded = {
        existsSync: [] as string[],
        readdir: [] as string[],
        readFile: [] as string[],
        writeFile: [] as string[],
    }
    const forwardedStorage: StorageOptions = {
        ...h.storage,
        io: {
            ...baseIo,
            existsSync: (path) => {
                forwarded.existsSync.push(path)
                return baseIo.existsSync!(path)
            },
            readdir: async (path) => {
                forwarded.readdir.push(path)
                return baseIo.readdir!(path)
            },
            readFile: async (path) => {
                forwarded.readFile.push(path)
                return baseIo.readFile!(path, "utf-8")
            },
            writeFile: async (path, content, encoding, options) => {
                forwarded.writeFile.push(path)
                return baseIo.writeFile!(path, content, encoding, options)
            },
        },
    }
    const fallback = {
        existsSync: [] as string[],
        readdir: [] as string[],
        readFile: [] as string[],
        writeFile: [] as string[],
    }
    const fallbackFiles = new Map<string, string>()
    setCommandStorageDefault({
        baseDir: "/mem/fallback",
        now: () => 1,
        defaultIo: {
            existsSync: (path) => {
                fallback.existsSync.push(path)
                return fallbackFiles.has(path)
            },
            mkdir: async () => {},
            readdir: async (path) => {
                fallback.readdir.push(path)
                return [...fallbackFiles.keys()]
            },
            readFile: async (path) => {
                fallback.readFile.push(path)
                const content = fallbackFiles.get(path)
                if (content === undefined) {
                    const error = new Error(`ENOENT: ${path}`) as NodeJS.ErrnoException
                    error.code = "ENOENT"
                    throw error
                }
                return content
            },
            writeFile: async (path, content) => {
                fallback.writeFile.push(path)
                fallbackFiles.set(path, content)
            },
        },
    })
    let cleanup: Awaited<ReturnType<typeof setup>> | undefined
    try {
        cleanup = await setup(h.ctx as any, {
            runRegistry: h.runRegistry,
            storage: forwardedStorage,
            lock: h.lock,
            config: h.config.options,
            prompts: h.promptStore,
            logger: h.logger,
        })
        const command = h.commands.get("dcp")
        assert.ok(command, "the command must be registered")
        // Warm the session cache. The next execute's pre-handler load finds an
        // already-initialized state and early-returns, so the only read of the
        // exact session file left is the stats handler's commandCtx.storage.
        await command.execute({ sessionID, prompt: { text: "stats" }, delivery: "prompt" })
        forwarded.existsSync.length = 0
        forwarded.readdir.length = 0
        forwarded.readFile.length = 0
        forwarded.writeFile.length = 0
        assert.deepEqual(fallback.existsSync, [])
        assert.deepEqual(fallback.readFile, [])

        await command.execute({ sessionID, prompt: { text: "stats" }, delivery: "prompt" })

        // The handler itself - not the pre-handler load - enumerates the
        // forwarded directory and reads the exact session path through
        // commandCtx.storage.
        assert.ok(
            forwarded.existsSync.includes("/mem/dcp"),
            "the stats handler must scan the forwarded storage directory",
        )
        // Exactly one read proves the pre-handler load early-returned on the
        // warmed session: the only session-file access is the handler's.
        assert.deepEqual(
            forwarded.readFile,
            [stateFile],
            "the stats handler must read the exact session path through the forwarded adapter",
        )
        // Every fallback surface stays untouched: deleting the 8th argument to
        // createCommandExecuteHandler routes the same scan here and fails one
        // of these assertions.
        assert.deepEqual(fallback.existsSync, [])
        assert.deepEqual(fallback.readdir, [])
        assert.deepEqual(fallback.readFile, [])
        assert.deepEqual(fallback.writeFile, [])
        assert.deepEqual(forwarded.writeFile, [], "the stats command must not write")
        assert.equal(h.memory.writes.length, 0, "the stats command must not write")
        assert.ok(
            !h.synthetics.some((notice) => notice.includes("DCP command failed")),
            "the command must not fail",
        )
    } finally {
        await cleanup?.()
        setCommandStorageDefault(undefined)
    }
})

test("the registered command dispatch runs OOB through the same session adapter", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_command_oob"
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [{ action: "compress", resource: "*", effect: "allow" }],
                },
            ],
        ]),
        entries: (id) =>
            id === sessionID
                ? [
                      { id: "u1", type: "user", text: "hello", time: { created: 1 } },
                      {
                          id: "a1",
                          type: "assistant",
                          agent: "build",
                          time: { created: 2 },
                          content: [{ type: "text", text: "done" }],
                      },
                  ]
                : [],
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        config: memoryConfig(),
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        const command = h.commands.get("dcp")
        assert.ok(command, "the command must be registered")
        await command.execute({
            sessionID,
            prompt: { text: "compress --oob" },
            delivery: "prompt",
        })

        assert.ok(
            !h.synthetics.some((notice) => notice.includes("DCP command failed")),
            "the command must not fail",
        )
        assert.equal(h.created.length, 1, "the command must start exactly one worker")

        // The same instruction immediately after a completed run is in the
        // command gate's cooldown, so the delegated entry point must announce
        // and return without queuing another run.
        await command.execute({
            sessionID,
            prompt: { text: "compress --oob" },
            delivery: "prompt",
        })
        assert.equal(h.created.length, 1, "a cooldown request must not start a run")
        assert.ok(
            h.synthetics.some((notice) => notice.includes("completed recently")),
            "the cooldown notice must be announced",
        )

        const output = await h.handlers.compress!({ sessionID }, rpcCallContext())
        assert.equal(output.stopped, "completed")
        assert.equal(h.created.length, 2)
        assert.deepEqual(h.removed, h.created)
        assert.equal(h.lockCalls.acquire, 2, "each entry point takes exactly one lock")
        assert.equal(h.lockCalls.release, 2)
    } finally {
        await cleanup?.()
    }
})

test("a native command request fails closed while the shared lock is held", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_command_lock_held"
    const calls = { acquire: 0, release: 0 }
    let held = true
    const lock: OobSessionLock = {
        directory: "/mem/locks",
        tryAcquire: async (id) => {
            calls.acquire += 1
            if (held) {
                throw new OobLockedError("held by another process", id, `/mem/locks/${id}.lock`)
            }
            const acquiredAt = Date.now()
            return {
                sessionID: id,
                lockPath: `/mem/locks/${id}.lock`,
                metadata: {
                    sessionID: id,
                    runId: "run-native",
                    pid: 1,
                    hostname: "host",
                    startedAt: acquiredAt,
                    heartbeatAt: acquiredAt,
                },
                isHeld: () => true,
                freshFor: () => true,
                leaseRemainingMs: () => OOB_LOCK_LEASE_MS,
                heartbeat: async () => true,
                renew: async () => true,
                release: async () => {
                    calls.release += 1
                    held = false
                },
            }
        },
    }
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [{ action: "compress", resource: "*", effect: "allow" }],
                },
            ],
        ]),
        entries: (id) =>
            id === sessionID
                ? [
                      { id: "u1", type: "user", text: "hello", time: { created: 1 } },
                      {
                          id: "a1",
                          type: "assistant",
                          agent: "build",
                          time: { created: 2 },
                          content: [{ type: "text", text: "done" }],
                      },
                  ]
                : [],
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        lock,
        config: memoryConfig(),
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        const command = h.commands.get("dcp")
        assert.ok(command, "the command must be registered")
        await command.execute({
            sessionID,
            prompt: { text: "compress --oob" },
            delivery: "prompt",
        })
        assert.equal(held, true, "another holder must keep the shared lock")
        assert.equal(h.created.length, 0, "the rejected request must not start a run")
        assert.equal(h.sessionGets(), 0, "the rejected request must not load the target")
        assert.equal(h.memory.writes.length, 0, "the rejected request must not write")
        assert.ok(
            h.synthetics.some((notice) => notice.includes("already running")),
            "the already-running notice must be sent",
        )

        // The gate was released, so a retry once the holder is gone starts
        // exactly one run and releases the shared lock exactly once.
        held = false
        await command.execute({
            sessionID,
            prompt: { text: "compress --oob" },
            delivery: "prompt",
        })
        assert.equal(h.created.length, 1)
        assert.equal(calls.acquire, 2)
        assert.equal(calls.release, 1)
    } finally {
        await cleanup?.()
    }
})

test("a native compression command reports an unexpected lock failure", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_command_lock_error"
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [{ action: "compress", resource: "*", effect: "allow" }],
                },
            ],
        ]),
        entries: () => [],
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        lock: {
            directory: "/mem/locks",
            tryAcquire: async () => {
                throw new Error("lock backend exploded")
            },
        },
        config: memoryConfig(),
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        const command = h.commands.get("dcp")
        assert.ok(command, "the command must be registered")
        await command.execute({
            sessionID,
            prompt: { text: "compress --oob" },
            delivery: "prompt",
        })
        assert.equal(h.created.length, 0, "an unexpected lock failure must not start a run")
        assert.equal(h.sessionGets(), 0, "the failure must surface before any load")
        assert.ok(
            h.synthetics.some((notice) =>
                notice.includes("DCP command failed: lock backend exploded"),
            ),
            "the unexpected lock failure must be reported",
        )
    } finally {
        await cleanup?.()
    }
})

test("two rapid native command requests cannot both queue a run", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_command_rapid"
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [{ action: "compress", resource: "*", effect: "allow" }],
                },
            ],
        ]),
        entries: (id) =>
            id === sessionID
                ? [
                      { id: "u1", type: "user", text: "hello", time: { created: 1 } },
                      {
                          id: "a1",
                          type: "assistant",
                          agent: "build",
                          time: { created: 2 },
                          content: [{ type: "text", text: "done" }],
                      },
                  ]
                : [],
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        config: memoryConfig(),
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        const command = h.commands.get("dcp")
        assert.ok(command, "the command must be registered")
        // Stall the first request in its load, before it can reach any run, so
        // the second request would queue behind it if admission happened late.
        const originalAgentGet = h.ctx.agent.get
        let releaseLoad!: () => void
        const loadGate = new Promise<void>((resolve) => {
            releaseLoad = resolve
        })
        let loadStalled = false
        h.ctx.agent.get = async (input: { agentID: string }) => {
            loadStalled = true
            await loadGate
            return originalAgentGet(input)
        }
        const first = command.execute({
            sessionID,
            prompt: { text: "compress --oob" },
            delivery: "prompt",
        })
        while (!loadStalled) await nextTick()
        const syntheticsBefore = h.synthetics.length
        const second = command.execute({
            sessionID,
            prompt: { text: "compress --oob focus B" },
            delivery: "prompt",
        })
        const secondOutcome = await immediateOutcome(second)
        assert.equal(
            secondOutcome.kind,
            "error",
            "the second request must fail closed without queueing",
        )
        assert.ok(
            secondOutcome.kind === "error" &&
                secondOutcome.error instanceof CompressionInProgressError,
            "the second request must surface the busy error directly",
        )
        assert.equal(
            h.synthetics.length,
            syntheticsBefore,
            "the busy command must not write a synthetic error",
        )
        releaseLoad()
        await first
        assert.equal(h.created.length, 1, "only the first request may run")
        assert.equal(h.lockCalls.acquire, 1, "the admitted run acquires the lock once")
        assert.equal(h.lockCalls.release, 1, "the admitted run releases the lock once")
    } finally {
        await cleanup?.()
    }
})

test("a non-compression native command does not take the shared OOB lock", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_command_help"
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [{ action: "compress", resource: "*", effect: "allow" }],
                },
            ],
        ]),
        entries: (id) =>
            id === sessionID
                ? [{ id: "u1", type: "user", text: "hello", time: { created: 1 } }]
                : [],
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        config: memoryConfig(),
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        const command = h.commands.get("dcp")
        assert.ok(command, "the command must be registered")
        await command.execute({
            sessionID,
            prompt: { text: "help" },
            delivery: "prompt",
        })
        assert.equal(h.lockCalls.acquire, 0, "a non-compression command takes no OOB lock")
        assert.equal(h.lockCalls.release, 0)
        assert.ok(
            !h.synthetics.some((notice) => notice.includes("DCP command failed")),
            "the help command must not fail",
        )
    } finally {
        await cleanup?.()
    }
})

test("a native command releases its lock once when the queued body throws", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_command_body_throw"
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [{ action: "compress", resource: "*", effect: "allow" }],
                },
            ],
        ]),
        entries: () => [],
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        config: memoryConfig(),
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        h.ctx.session.get = async () => {
            throw new Error("session lookup exploded")
        }
        const command = h.commands.get("dcp")
        assert.ok(command, "the command must be registered")
        await command.execute({
            sessionID,
            prompt: { text: "compress --oob" },
            delivery: "prompt",
        })
        assert.equal(h.created.length, 0, "a failing load must not start a run")
        assert.equal(h.lockCalls.acquire, 1, "the request acquires the lock before queueing")
        assert.equal(h.lockCalls.release, 1, "the throwing body releases the lock exactly once")
        assert.ok(
            h.synthetics.some((notice) => notice.includes("DCP command failed")),
            "the load failure must be reported",
        )
    } finally {
        await cleanup?.()
    }
})

test("a normal compression command sends its manual trigger prompt", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_command_manual_prompt"
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [{ action: "compress", resource: "*", effect: "allow" }],
                },
            ],
        ]),
        entries: (id) =>
            id === sessionID
                ? [
                      { id: "u1", type: "user", text: "hello", time: { created: 1 } },
                      {
                          id: "a1",
                          type: "assistant",
                          agent: "build",
                          time: { created: 2 },
                          content: [{ type: "text", text: "done" }],
                      },
                  ]
                : [],
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        models: [{ providerID: "provider", id: "model", limit: { context: 200_000 } }],
        config: memoryConfig(),
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        const command = h.commands.get("dcp")
        assert.ok(command, "the command must be registered")
        await command.execute({
            sessionID,
            prompt: { text: "compress" },
            delivery: "prompt",
        })
        assert.equal(h.prompts.length, 1, "the manual trigger prompt must be sent")
        assert.equal(h.lockCalls.acquire, 1)
        assert.equal(h.lockCalls.release, 1)
    } finally {
        await cleanup?.()
    }
})

test("a native command waits for the deferred reset before starting its runner", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_command_reset_gate"
    const baseEntries = [
        { id: "m1", type: "user", text: "Investigate the cache", time: { created: 1 } },
        {
            id: "m2",
            type: "assistant",
            agent: "build",
            time: { created: 2 },
            content: [{ type: "text", text: "The cache is keyed by session id." }],
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        },
    ]
    let currentEntries: unknown[] = baseEntries
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [{ action: "compress", resource: "*", effect: "allow" }],
                },
            ],
        ]),
        entries: (id) => (id === sessionID ? currentEntries : []),
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        models: [{ providerID: "provider", id: "model", limit: { context: 200_000 } }],
        config: memoryConfig(),
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        await h.handlers.snapshot!({ sessionID }, rpcCallContext())
        currentEntries = [
            ...baseEntries,
            {
                id: "cmp-1",
                type: "compaction",
                status: "completed",
                content: [{ type: "text", text: "Compacted history." }],
                time: { created: 1 },
            },
        ]
        const statePath = join("/mem/dcp", `${sessionID}.json`)
        const io = h.memory.storage.io!
        const write = io.writeFile!.bind(io)
        let releaseReset!: () => void
        const resetGate = new Promise<void>((resolve) => {
            releaseReset = resolve
        })
        let resetStarted = false
        io.writeFile = async (...args: Parameters<NonNullable<StorageIo["writeFile"]>>) => {
            if (args[0] === statePath) {
                const payload = JSON.parse(String(args[1])) as {
                    prune?: { messages?: { blocksById?: Record<string, unknown> } }
                    stats?: { totalPruneTokens?: number }
                }
                const blocks = Object.keys(payload.prune?.messages?.blocksById ?? {}).length
                if (!resetStarted && blocks === 0 && (payload.stats?.totalPruneTokens ?? 0) === 0) {
                    resetStarted = true
                    await resetGate
                }
            }
            return write(...args)
        }

        // Drive the real registered worker write tools once the runner's wait
        // runs, so the compressed block proves the run reached publication.
        h.ctx.session.wait = async () => {
            const child = h.created.at(-1)!
            const read = h.tools.get("dcp_oob_read")!
            const compress = h.tools.get("dcp_oob_compress")!
            assert.ok(read && compress, "both worker write tools must be registered")
            await read.execute(
                { startRef: "@1@", endRef: "@2@" },
                { sessionID: child, messageID: "m2", id: "call-1", progress: () => {} },
            )
            await compress.execute(
                {
                    topic: "Cache decision",
                    startId: "@1@",
                    endId: "@2@",
                    summary: "Captured the cache investigation.",
                },
                { sessionID: child, messageID: "m2", id: "call-1", progress: () => {} },
            )
        }

        const command = h.commands.get("dcp")
        assert.ok(command, "the command must be registered")
        const pending = command.execute({
            sessionID,
            prompt: { text: "compress --oob" },
            delivery: "prompt",
        })
        while (!resetStarted) await nextTick()
        // The deferred reset is still blocked, so the runner must not have
        // started: no child, no worker teardown, no released lock.
        for (let tick = 0; tick < 8; tick += 1) await nextTick()
        assert.equal(h.created.length, 0, "the worker must not start before the reset settles")
        assert.equal(h.removed.length, 0, "no worker may be torn down before the reset settles")
        assert.equal(h.lockCalls.release, 0, "the lock must stay held until the reset settles")

        let snapshotResolved = false
        const snapshot = h.handlers.snapshot!({ sessionID }, rpcCallContext()).then(() => {
            snapshotResolved = true
        })
        for (let tick = 0; tick < 8; tick += 1) await nextTick()
        assert.equal(
            snapshotResolved,
            false,
            "the serial section must stay held until the reset settles",
        )
        releaseReset()
        await pending
        await snapshot
        assert.equal(h.created.length, 1, "the runner starts after the reset settles")
        assert.deepEqual(h.removed, h.created, "the worker is torn down")
        assert.equal(h.lockCalls.release, 1, "the lock is released once after the reset settles")
        const persisted = JSON.parse(h.memory.files.get(statePath)!) as {
            prune: { messages: { blocksById: Record<string, unknown> } }
        }
        assert.equal(
            Object.keys(persisted.prune.messages.blocksById).length,
            1,
            "the worker's compression block must be persisted",
        )
    } finally {
        await cleanup?.()
    }
})

test("a native command drops its admission when the queue outlives the lock lease", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_command_lease_expired"
    let clock = 1_000
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [{ action: "compress", resource: "*", effect: "allow" }],
                },
            ],
        ]),
        entries: (id) =>
            id === sessionID
                ? [{ id: "u1", type: "user", text: "hello", time: { created: 1 } }]
                : [],
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        config: memoryConfig(),
        now: () => clock,
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
        now: () => clock,
    })
    try {
        const statePath = join("/mem/dcp", `${sessionID}.json`)
        const io = h.memory.storage.io!
        const write = io.writeFile!.bind(io)
        let releaseManual!: () => void
        const manualGate = new Promise<void>((resolve) => {
            releaseManual = resolve
        })
        let manualStarted = false
        io.writeFile = async (...args: Parameters<NonNullable<StorageIo["writeFile"]>>) => {
            if (args[0] === statePath && !manualStarted) {
                manualStarted = true
                await manualGate
            }
            return write(...args)
        }

        // A predecessor holds the per-session serial queue across the lease.
        const manual = h.handlers.manual!({ sessionID, enabled: true }, rpcCallContext())
        while (!manualStarted) await nextTick()
        const loadsBefore = h.sessionGets()

        const command = h.commands.get("dcp")
        assert.ok(command, "the command must be registered")
        const pending = command.execute({
            sessionID,
            prompt: { text: "compress --oob" },
            delivery: "prompt",
        })
        for (let tick = 0; tick < 8 && h.lockCalls.acquire === 0; tick += 1) await nextTick()
        assert.equal(h.lockCalls.acquire, 1, "the command claims the lock before queueing")
        // Let the async acquisition settle and the callback queue behind the
        // predecessor before the lease clock advances.
        for (let tick = 0; tick < 4; tick += 1) await nextTick()
        clock += OOB_LOCK_LEASE_MS + 1
        releaseManual()
        await manual
        await pending

        assert.equal(h.created.length, 0, "a stale queue callback must not start a run")
        assert.equal(h.sessionGets(), loadsBefore, "the expired callback must not load the target")
        assert.equal(
            h.memory.writes.filter((path) => path === statePath).length,
            1,
            "only the predecessor's save may write",
        )
        assert.equal(h.lockCalls.release, 1, "the stale handle is released exactly once")
        assert.ok(
            h.synthetics.some((notice) => notice.includes("already running")),
            "the expired admission must announce the already-running outcome",
        )
    } finally {
        await cleanup?.()
    }
})

test("a delegated command drops its admission when the queue outlives the lock lease", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_host_lease_expired"
    let clock = 1_000
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [{ action: "compress", resource: "*", effect: "allow" }],
                },
            ],
        ]),
        entries: (id) =>
            id === sessionID
                ? [{ id: "u1", type: "user", text: "hello", time: { created: 1 } }]
                : [],
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        config: memoryConfig(),
        now: () => clock,
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
        now: () => clock,
    })
    try {
        const statePath = join("/mem/dcp", `${sessionID}.json`)
        const io = h.memory.storage.io!
        const write = io.writeFile!.bind(io)
        let releaseManual!: () => void
        const manualGate = new Promise<void>((resolve) => {
            releaseManual = resolve
        })
        let manualStarted = false
        io.writeFile = async (...args: Parameters<NonNullable<StorageIo["writeFile"]>>) => {
            if (args[0] === statePath && !manualStarted) {
                manualStarted = true
                await manualGate
            }
            return write(...args)
        }

        const manual = h.handlers.manual!({ sessionID, enabled: true }, rpcCallContext())
        while (!manualStarted) await nextTick()
        const loadsBefore = h.sessionGets()

        const host = getV2CommandHost(directory)
        assert.ok(host?.runOutOfBand, "the V2 command host must be registered")
        const pending = host.runOutOfBand({
            sessionID,
            instruction: "focus",
            messages: [],
        })
        for (let tick = 0; tick < 8 && h.lockCalls.acquire === 0; tick += 1) await nextTick()
        assert.equal(
            h.lockCalls.acquire,
            1,
            "the delegated request claims the lock before queueing",
        )
        // Let the async acquisition settle and the callback queue behind the
        // predecessor before the lease clock advances.
        for (let tick = 0; tick < 4; tick += 1) await nextTick()
        clock += OOB_LOCK_LEASE_MS + 1
        releaseManual()
        await manual
        await pending

        assert.equal(h.created.length, 0, "a stale delegated callback must not start a run")
        assert.equal(h.sessionGets(), loadsBefore, "the expired callback must not load the target")
        assert.equal(
            h.memory.writes.filter((path) => path === statePath).length,
            1,
            "only the predecessor's save may write",
        )
        assert.equal(h.lockCalls.release, 1, "the stale handle is released exactly once")
        assert.ok(
            h.synthetics.some((notice) => notice.includes("already running")),
            "the expired admission must announce the already-running outcome",
        )
    } finally {
        await cleanup?.()
    }
})

test("a native command re-probes the mutex inside the serial queue before loading", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_command_queued_mutex"
    let clock = 1_000
    let mutexBusy = false
    const counters = { acquire: 0, release: 0, renew: 0 }
    const queuedLock: OobSessionLock = {
        directory: "/mem/locks",
        tryAcquire: async (id) => {
            counters.acquire += 1
            const lockMetadata: OobLockHandle["metadata"] = {
                sessionID: id,
                runId: "run-queued",
                pid: 1,
                hostname: "host",
                startedAt: clock,
                heartbeatAt: clock,
            }
            return {
                sessionID: id,
                lockPath: `/mem/locks/${id}.lock`,
                metadata: lockMetadata,
                isHeld: () => true,
                freshFor: (minRemainingMs) =>
                    OOB_LOCK_LEASE_MS - (clock - lockMetadata.heartbeatAt) >= minRemainingMs,
                leaseRemainingMs: () =>
                    Math.max(0, OOB_LOCK_LEASE_MS - (clock - lockMetadata.heartbeatAt)),
                heartbeat: async () => {
                    lockMetadata.heartbeatAt = clock
                    return true
                },
                renew: async (minRemainingMs) => {
                    counters.renew += 1
                    if (mutexBusy) return false
                    lockMetadata.heartbeatAt = clock
                    return OOB_LOCK_LEASE_MS >= minRemainingMs
                },
                release: async () => {
                    counters.release += 1
                },
            }
        },
    }
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [{ action: "compress", resource: "*", effect: "allow" }],
                },
            ],
        ]),
        entries: (id) =>
            id === sessionID
                ? [{ id: "u1", type: "user", text: "hello", time: { created: 1 } }]
                : [],
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        config: memoryConfig(),
        lock: queuedLock,
        now: () => clock,
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: queuedLock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
        now: () => clock,
    })
    try {
        const statePath = join("/mem/dcp", `${sessionID}.json`)
        const io = h.memory.storage.io!
        const write = io.writeFile!.bind(io)
        let releaseManual!: () => void
        const manualGate = new Promise<void>((resolve) => {
            releaseManual = resolve
        })
        let manualStarted = false
        io.writeFile = async (...args: Parameters<NonNullable<StorageIo["writeFile"]>>) => {
            if (args[0] === statePath && !manualStarted) {
                manualStarted = true
                await manualGate
            }
            return write(...args)
        }

        const manual = h.handlers.manual!({ sessionID, enabled: true }, rpcCallContext())
        while (!manualStarted) await nextTick()
        const loadsBefore = h.sessionGets()

        const command = h.commands.get("dcp")
        assert.ok(command, "the command must be registered")
        const pending = command.execute({
            sessionID,
            prompt: { text: "compress --oob" },
            delivery: "prompt",
        })
        for (let tick = 0; tick < 8 && counters.acquire === 0; tick += 1) await nextTick()
        assert.equal(counters.acquire, 1, "the command claims the lock before queueing")
        // The early pre-queue probe runs before the callback queues behind the
        // predecessor's serial section.
        for (let tick = 0; tick < 8 && counters.renew < 1; tick += 1) await nextTick()
        assert.equal(counters.renew, 1)
        for (let tick = 0; tick < 4; tick += 1) await nextTick()
        mutexBusy = true
        releaseManual()
        await manual
        await pending

        assert.equal(
            h.sessionGets(),
            loadsBefore,
            "the re-probe must reject before any target load",
        )
        assert.equal(h.created.length, 0, "no runner may start")
        assert.equal(
            h.memory.writes.filter((path) => path === statePath).length,
            1,
            "only the predecessor's save may write",
        )
        assert.equal(counters.release, 1, "the handle is released exactly once")
        assert.equal(counters.renew, 2, "the early probe plus the in-queue re-probe")
        assert.ok(
            h.synthetics.some((notice) => notice.includes("already running")),
            "the busy mutex must announce the already-running outcome",
        )
    } finally {
        await cleanup?.()
    }
})

test("a delegated command re-probes the mutex inside the serial queue before loading", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_host_queued_mutex"
    let clock = 1_000
    let mutexBusy = false
    const counters = { acquire: 0, release: 0, renew: 0 }
    const queuedLock: OobSessionLock = {
        directory: "/mem/locks",
        tryAcquire: async (id) => {
            counters.acquire += 1
            const lockMetadata: OobLockHandle["metadata"] = {
                sessionID: id,
                runId: "run-queued",
                pid: 1,
                hostname: "host",
                startedAt: clock,
                heartbeatAt: clock,
            }
            return {
                sessionID: id,
                lockPath: `/mem/locks/${id}.lock`,
                metadata: lockMetadata,
                isHeld: () => true,
                freshFor: (minRemainingMs) =>
                    OOB_LOCK_LEASE_MS - (clock - lockMetadata.heartbeatAt) >= minRemainingMs,
                leaseRemainingMs: () =>
                    Math.max(0, OOB_LOCK_LEASE_MS - (clock - lockMetadata.heartbeatAt)),
                heartbeat: async () => {
                    lockMetadata.heartbeatAt = clock
                    return true
                },
                renew: async (minRemainingMs) => {
                    counters.renew += 1
                    if (mutexBusy) return false
                    lockMetadata.heartbeatAt = clock
                    return OOB_LOCK_LEASE_MS >= minRemainingMs
                },
                release: async () => {
                    counters.release += 1
                },
            }
        },
    }
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [{ action: "compress", resource: "*", effect: "allow" }],
                },
            ],
        ]),
        entries: (id) =>
            id === sessionID
                ? [{ id: "u1", type: "user", text: "hello", time: { created: 1 } }]
                : [],
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        config: memoryConfig(),
        lock: queuedLock,
        now: () => clock,
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: queuedLock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
        now: () => clock,
    })
    try {
        const statePath = join("/mem/dcp", `${sessionID}.json`)
        const io = h.memory.storage.io!
        const write = io.writeFile!.bind(io)
        let releaseManual!: () => void
        const manualGate = new Promise<void>((resolve) => {
            releaseManual = resolve
        })
        let manualStarted = false
        io.writeFile = async (...args: Parameters<NonNullable<StorageIo["writeFile"]>>) => {
            if (args[0] === statePath && !manualStarted) {
                manualStarted = true
                await manualGate
            }
            return write(...args)
        }

        const manual = h.handlers.manual!({ sessionID, enabled: true }, rpcCallContext())
        while (!manualStarted) await nextTick()
        const loadsBefore = h.sessionGets()

        const host = getV2CommandHost(directory)
        assert.ok(host?.runOutOfBand, "the V2 command host must be registered")
        const pending = host.runOutOfBand({
            sessionID,
            instruction: "focus",
            messages: [],
        })
        for (let tick = 0; tick < 8 && counters.acquire === 0; tick += 1) await nextTick()
        assert.equal(counters.acquire, 1, "the delegated request claims the lock before queueing")
        for (let tick = 0; tick < 8 && counters.renew < 1; tick += 1) await nextTick()
        assert.equal(counters.renew, 1)
        for (let tick = 0; tick < 4; tick += 1) await nextTick()
        mutexBusy = true
        releaseManual()
        await manual
        await pending

        assert.equal(
            h.sessionGets(),
            loadsBefore,
            "the re-probe must reject before the delegated target load",
        )
        assert.equal(h.created.length, 0, "no runner may start")
        assert.equal(
            h.memory.writes.filter((path) => path === statePath).length,
            1,
            "only the predecessor's save may write",
        )
        assert.equal(counters.release, 1, "the handle is released exactly once")
        assert.equal(counters.renew, 2, "the early probe plus the in-queue re-probe")
        assert.ok(
            h.synthetics.some((notice) => notice.includes("already running")),
            "the busy mutex must announce the already-running outcome",
        )
    } finally {
        await cleanup?.()
    }
})

test("a native command fails closed when admission renewal cannot prove the lease", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_renew_mutex_busy"
    let clock = 1_000
    let mutexBusy = false
    let renewThrows = false
    let releases = 0
    let renewals = 0
    const lock: OobSessionLock = {
        directory: "/mem/locks",
        tryAcquire: async (id) => {
            const metadata: OobLockHandle["metadata"] = {
                sessionID: id,
                runId: "run-mutex-busy",
                pid: 1,
                hostname: "host",
                startedAt: clock,
                heartbeatAt: clock,
            }
            return {
                sessionID: id,
                lockPath: `/mem/locks/${id}.lock`,
                metadata,
                isHeld: () => true,
                freshFor: (minRemainingMs) =>
                    OOB_LOCK_LEASE_MS - (clock - metadata.heartbeatAt) >= minRemainingMs,
                leaseRemainingMs: () =>
                    Math.max(0, OOB_LOCK_LEASE_MS - (clock - metadata.heartbeatAt)),
                // The cached-flag path keeps reporting success while the
                // reclaim mutex is busy, which is exactly the admission bug.
                heartbeat: async () => true,
                renew: async () => {
                    renewals += 1
                    if (renewThrows) {
                        throw new Error("lease unreadable")
                    }
                    return !mutexBusy
                },
                release: async () => {
                    releases += 1
                },
            }
        },
    }
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [{ action: "compress", resource: "*", effect: "allow" }],
                },
            ],
        ]),
        entries: (id) =>
            id === sessionID
                ? [{ id: "u1", type: "user", text: "hello", time: { created: 1 } }]
                : [],
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        lock,
        config: memoryConfig(),
        now: () => clock,
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
        now: () => clock,
    })
    try {
        const originalGet = h.ctx.session.get.bind(h.ctx.session)
        let releaseLoad!: () => void
        const loadGate = new Promise<void>((resolve) => {
            releaseLoad = resolve
        })
        let loadStarted = false
        h.ctx.session.get = async (input: { sessionID: string }) => {
            if (input.sessionID === sessionID && !loadStarted) {
                loadStarted = true
                await loadGate
            }
            return originalGet(input)
        }

        const command = h.commands.get("dcp")
        assert.ok(command, "the command must be registered")
        const pending = command.execute({
            sessionID,
            prompt: { text: "compress --oob" },
            delivery: "prompt",
        })
        while (!loadStarted) await nextTick()
        mutexBusy = true
        // Advance to just inside the lease while the load is blocked: the
        // cached flag would still admit, but a strict renewal cannot.
        clock += OOB_LOCK_LEASE_MS - 1
        releaseLoad()
        await pending

        assert.equal(h.created.length, 0, "a lease that cannot be renewed must not start a run")
        assert.equal(h.memory.writes.length, 0, "no state may be written after the failed renewal")
        assert.equal(
            renewals,
            3,
            "admission probes the lease before the queue, before the load, and after the load",
        )
        assert.equal(releases, 1, "the handle is released exactly once")
        assert.ok(
            h.synthetics.some((notice) => notice.includes("already running")),
            "the failed renewal must announce the already-running outcome",
        )

        // A renewal that throws is not an admission either: the command must
        // fail closed instead of trusting the acquisition snapshot.
        renewThrows = true
        await command.execute({
            sessionID,
            prompt: { text: "compress --oob" },
            delivery: "prompt",
        })
        assert.equal(h.created.length, 0, "a throwing renewal must not start a run")
        assert.equal(renewals, 4, "the second admission rejects at its pre-queue lease probe")
        assert.equal(releases, 2, "the second handle is released exactly once")
    } finally {
        await cleanup?.()
    }
})

test("a native command admits a lease exactly at the boundary", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_lease_exact_boundary"
    let clock = 1_000
    let releases = 0
    let renewals = 0
    const lock: OobSessionLock = {
        directory: "/mem/locks",
        tryAcquire: async (id) => {
            const metadata: OobLockHandle["metadata"] = {
                sessionID: id,
                runId: "run-exact-boundary",
                pid: 1,
                hostname: "host",
                startedAt: clock,
                heartbeatAt: clock,
            }
            // The queue waits exactly one full lease after acquisition. The
            // stale test is strict (`>`), so this handle still owns the lock.
            clock += OOB_LOCK_LEASE_MS
            return {
                sessionID: id,
                lockPath: `/mem/locks/${id}.lock`,
                metadata,
                isHeld: () => true,
                freshFor: (minRemainingMs) =>
                    OOB_LOCK_LEASE_MS - (clock - metadata.heartbeatAt) >= minRemainingMs,
                leaseRemainingMs: () =>
                    Math.max(0, OOB_LOCK_LEASE_MS - (clock - metadata.heartbeatAt)),
                heartbeat: async () => true,
                renew: async () => {
                    renewals += 1
                    metadata.heartbeatAt = clock
                    return true
                },
                release: async () => {
                    releases += 1
                },
            }
        },
    }
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [{ action: "compress", resource: "*", effect: "allow" }],
                },
            ],
        ]),
        entries: (id) =>
            id === sessionID
                ? [
                      { id: "u1", type: "user", text: "hello", time: { created: 1 } },
                      {
                          id: "a1",
                          type: "assistant",
                          agent: "build",
                          time: { created: 2 },
                          content: [{ type: "text", text: "done" }],
                      },
                  ]
                : [],
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        lock,
        config: memoryConfig(),
        now: () => clock,
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
        now: () => clock,
    })
    try {
        const command = h.commands.get("dcp")
        assert.ok(command, "the command must be registered")
        await command.execute({
            sessionID,
            prompt: { text: "compress --oob" },
            delivery: "prompt",
        })

        assert.equal(h.created.length, 1, "exactly-at-lease admission must still start a run")
        // The pre-queue probe, the in-queue pre-load check, the
        // post-preparation check, and the final pre-runner check each prove
        // the refreshed lease.
        assert.equal(renewals, 4, "admission proves the refreshed lease")
        assert.equal(releases, 1, "the handle is released exactly once")
        assert.ok(
            !h.synthetics.some((notice) => notice.includes("already running")),
            "the boundary admission must not be treated as stale",
        )
    } finally {
        await cleanup?.()
    }
})

test("a native command rejects a busy reclaim mutex before any load or write", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_busy_before_prepare"
    let renewals = 0
    let releases = 0
    const lock: OobSessionLock = {
        directory: "/mem/locks",
        tryAcquire: async (id) => {
            const metadata: OobLockHandle["metadata"] = {
                sessionID: id,
                runId: "run-busy",
                pid: 1,
                hostname: "host",
                startedAt: 1_000,
                heartbeatAt: 1_000,
            }
            return {
                sessionID: id,
                lockPath: `/mem/locks/${id}.lock`,
                metadata,
                isHeld: () => true,
                freshFor: () => true,
                leaseRemainingMs: () => OOB_LOCK_LEASE_MS,
                heartbeat: async () => true,
                renew: async () => {
                    renewals += 1
                    return false
                },
                release: async () => {
                    releases += 1
                },
            }
        },
    }
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [{ action: "compress", resource: "*", effect: "allow" }],
                },
            ],
        ]),
        entries: (id) =>
            id === sessionID
                ? [{ id: "u1", type: "user", text: "hello", time: { created: 1 } }]
                : [],
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        lock,
        config: memoryConfig(),
        now: () => 1_000,
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
        now: () => 1_000,
    })
    try {
        const loadsBefore = h.sessionGets()
        const command = h.commands.get("dcp")
        assert.ok(command, "the command must be registered")
        await command.execute({
            sessionID,
            prompt: { text: "compress --oob" },
            delivery: "prompt",
        })

        assert.equal(
            h.sessionGets(),
            loadsBefore,
            "a busy reclaim mutex must reject before the write-capable load",
        )
        assert.equal(h.memory.writes.length, 0, "no reset or state write may run")
        assert.equal(h.created.length, 0, "no runner may start")
        assert.equal(renewals, 1, "the pre-preparation probe is the only renewal")
        assert.equal(releases, 1, "the handle is released exactly once")
        assert.ok(
            h.synthetics.some((notice) => notice.includes("already running")),
            "the pre-preparation rejection must announce the already-running outcome",
        )
    } finally {
        await cleanup?.()
    }
})

test("a delegated command rejects a busy reclaim mutex before any load or write", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_host_busy_before_prepare"
    let renewals = 0
    let releases = 0
    const lock: OobSessionLock = {
        directory: "/mem/locks",
        tryAcquire: async (id) => {
            const metadata: OobLockHandle["metadata"] = {
                sessionID: id,
                runId: "run-host-busy",
                pid: 1,
                hostname: "host",
                startedAt: 1_000,
                heartbeatAt: 1_000,
            }
            return {
                sessionID: id,
                lockPath: `/mem/locks/${id}.lock`,
                metadata,
                isHeld: () => true,
                freshFor: () => true,
                leaseRemainingMs: () => OOB_LOCK_LEASE_MS,
                heartbeat: async () => true,
                renew: async () => {
                    renewals += 1
                    return false
                },
                release: async () => {
                    releases += 1
                },
            }
        },
    }
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [{ action: "compress", resource: "*", effect: "allow" }],
                },
            ],
        ]),
        entries: (id) =>
            id === sessionID
                ? [{ id: "u1", type: "user", text: "hello", time: { created: 1 } }]
                : [],
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        lock,
        config: memoryConfig(),
        now: () => 1_000,
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
        now: () => 1_000,
    })
    try {
        const host = getV2CommandHost(directory)
        assert.ok(host?.runOutOfBand, "the V2 command host must be registered")
        const loadsBefore = h.sessionGets()
        await host.runOutOfBand({ sessionID, instruction: "focus", messages: [] })

        assert.equal(
            h.sessionGets(),
            loadsBefore,
            "a busy reclaim mutex must reject before the write-capable load",
        )
        assert.equal(h.memory.writes.length, 0, "no reset or state write may run")
        assert.equal(h.created.length, 0, "no runner may start")
        assert.equal(renewals, 1, "the pre-preparation probe is the only renewal")
        assert.equal(releases, 1, "the handle is released exactly once")
        assert.ok(
            h.synthetics.some((notice) => notice.includes("already running")),
            "the pre-preparation rejection must announce the already-running outcome",
        )
    } finally {
        await cleanup?.()
    }
})

test("a takeover during a blocked target load starts no runner and releases the lease once", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_takeover_load"
    const lockCalls = { acquire: 0, release: 0, heartbeat: 0 }
    let takenOver = false
    const lock: OobSessionLock = {
        directory: "/mem/locks",
        tryAcquire: async (id) => {
            lockCalls.acquire += 1
            const acquiredAt = Date.now()
            const metadata: OobLockHandle["metadata"] = {
                sessionID: id,
                runId: "run-takeover-load",
                pid: 1,
                hostname: "host",
                startedAt: acquiredAt,
                heartbeatAt: acquiredAt,
            }
            return {
                sessionID: id,
                lockPath: `/mem/locks/${id}.lock`,
                metadata,
                isHeld: () => !takenOver,
                freshFor: () => !takenOver,
                leaseRemainingMs: () => OOB_LOCK_LEASE_MS,
                heartbeat: async () => {
                    lockCalls.heartbeat += 1
                    if (takenOver) {
                        throw new Error("the lock was reclaimed by another process")
                    }
                    metadata.heartbeatAt = Date.now()
                    return true
                },
                renew: async (minRemainingMs) => {
                    lockCalls.heartbeat += 1
                    if (takenOver) {
                        return false
                    }
                    metadata.heartbeatAt = Date.now()
                    return OOB_LOCK_LEASE_MS >= minRemainingMs
                },
                release: async () => {
                    lockCalls.release += 1
                },
            }
        },
    }
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [{ action: "compress", resource: "*", effect: "allow" }],
                },
            ],
        ]),
        entries: (id) =>
            id === sessionID
                ? [{ id: "u1", type: "user", text: "hello", time: { created: 1 } }]
                : [],
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        lock,
        config: memoryConfig(),
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        const originalGet = h.ctx.session.get.bind(h.ctx.session)
        let releaseLoad!: () => void
        const loadGate = new Promise<void>((resolve) => {
            releaseLoad = resolve
        })
        let loadStarted = false
        h.ctx.session.get = async (input: { sessionID: string }) => {
            if (input.sessionID === sessionID && !loadStarted) {
                loadStarted = true
                await loadGate
            }
            return originalGet(input)
        }
        const writesBefore = h.memory.writes.length
        const command = h.commands.get("dcp")
        assert.ok(command, "the command must be registered")
        const pending = command.execute({
            sessionID,
            prompt: { text: "compress --oob" },
            delivery: "prompt",
        })
        while (!loadStarted) await nextTick()
        takenOver = true
        releaseLoad()
        await pending

        assert.equal(h.created.length, 0, "a reclaimed lease must not start a runner")
        assert.equal(
            h.memory.writes.length,
            writesBefore,
            "nothing may be written after the takeover check fails",
        )
        assert.equal(lockCalls.acquire, 1)
        assert.equal(lockCalls.release, 1, "the reclaimed handle is released exactly once")
        assert.ok(
            h.synthetics.some((notice) => notice.includes("already running")),
            "the takeover must announce the already-running outcome",
        )
    } finally {
        await cleanup?.()
    }
})

test("a takeover during a blocked deferred reset starts no runner and releases the lease once", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_takeover_reset"
    const baseEntries = [
        { id: "m1", type: "user", text: "Investigate the cache", time: { created: 1 } },
        {
            id: "m2",
            type: "assistant",
            agent: "build",
            time: { created: 2 },
            content: [{ type: "text", text: "The cache is keyed by session id." }],
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        },
    ]
    let currentEntries: unknown[] = baseEntries
    const lockCalls = { acquire: 0, release: 0, heartbeat: 0 }
    let takenOver = false
    const lock: OobSessionLock = {
        directory: "/mem/locks",
        tryAcquire: async (id) => {
            lockCalls.acquire += 1
            const acquiredAt = Date.now()
            const metadata: OobLockHandle["metadata"] = {
                sessionID: id,
                runId: "run-takeover-reset",
                pid: 1,
                hostname: "host",
                startedAt: acquiredAt,
                heartbeatAt: acquiredAt,
            }
            return {
                sessionID: id,
                lockPath: `/mem/locks/${id}.lock`,
                metadata,
                isHeld: () => !takenOver,
                freshFor: () => !takenOver,
                leaseRemainingMs: () => OOB_LOCK_LEASE_MS,
                heartbeat: async () => {
                    lockCalls.heartbeat += 1
                    if (takenOver) {
                        return false
                    }
                    metadata.heartbeatAt = Date.now()
                    return true
                },
                renew: async (minRemainingMs) => {
                    lockCalls.heartbeat += 1
                    if (takenOver) {
                        return false
                    }
                    metadata.heartbeatAt = Date.now()
                    return OOB_LOCK_LEASE_MS >= minRemainingMs
                },
                release: async () => {
                    lockCalls.release += 1
                },
            }
        },
    }
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [{ action: "compress", resource: "*", effect: "allow" }],
                },
            ],
        ]),
        entries: (id) => (id === sessionID ? currentEntries : []),
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        lock,
        config: memoryConfig(),
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        await h.handlers.snapshot!({ sessionID }, rpcCallContext())
        currentEntries = [
            ...baseEntries,
            {
                id: "cmp-1",
                type: "compaction",
                status: "completed",
                content: [{ type: "text", text: "Compacted history." }],
                time: { created: 1 },
            },
        ]
        const statePath = join("/mem/dcp", `${sessionID}.json`)
        const io = h.memory.storage.io!
        const write = io.writeFile!.bind(io)
        let releaseReset!: () => void
        const resetGate = new Promise<void>((resolve) => {
            releaseReset = resolve
        })
        let resetStarted = false
        io.writeFile = async (...args: Parameters<NonNullable<StorageIo["writeFile"]>>) => {
            if (args[0] === statePath) {
                const payload = JSON.parse(String(args[1])) as {
                    prune?: { messages?: { blocksById?: Record<string, unknown> } }
                    stats?: { totalPruneTokens?: number }
                }
                const blocks = Object.keys(payload.prune?.messages?.blocksById ?? {}).length
                if (!resetStarted && blocks === 0 && (payload.stats?.totalPruneTokens ?? 0) === 0) {
                    resetStarted = true
                    await resetGate
                }
            }
            return write(...args)
        }

        const host = getV2CommandHost(directory)
        assert.ok(host?.runOutOfBand, "the V2 command host must be registered")
        const pending = host.runOutOfBand({ sessionID, instruction: "focus", messages: [] })
        while (!resetStarted) await nextTick()
        takenOver = true
        releaseReset()
        await pending

        assert.equal(h.created.length, 0, "a reclaimed lease must not start a runner")
        assert.equal(
            h.memory.writes.filter((path) => path === statePath).length,
            1,
            "only the in-flight reset write may land; nothing is published after the check",
        )
        assert.equal(lockCalls.acquire, 1)
        assert.equal(lockCalls.release, 1, "the reclaimed handle is released exactly once")
        assert.ok(
            h.synthetics.some((notice) => notice.includes("already running")),
            "the takeover must announce the already-running outcome",
        )
    } finally {
        await cleanup?.()
    }
})

test("an entry check measures the lease from the handle acquisition, not a post-acquire clock", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_slow_acquire"
    let current = 1_000
    const lockCalls = { acquire: 0, release: 0 }
    const lock: OobSessionLock = {
        directory: "/mem/locks",
        tryAcquire: async (id) => {
            lockCalls.acquire += 1
            // A slow acquisition: the caller's clock advances past the lease
            // after the handle baseline was taken. The baseline itself is old.
            current += OOB_LOCK_LEASE_MS + 1
            const acquiredAt = 1_000
            const metadata: OobLockHandle["metadata"] = {
                sessionID: id,
                runId: "run-slow-acquire",
                pid: 1,
                hostname: "host",
                startedAt: acquiredAt,
                heartbeatAt: acquiredAt,
            }
            return {
                sessionID: id,
                lockPath: `/mem/locks/${id}.lock`,
                metadata,
                isHeld: () => true,
                freshFor: (minRemainingMs) =>
                    metadata.heartbeatAt + OOB_LOCK_LEASE_MS - current >= minRemainingMs,
                leaseRemainingMs: () =>
                    Math.max(0, metadata.heartbeatAt + OOB_LOCK_LEASE_MS - current),
                heartbeat: async () => {
                    metadata.heartbeatAt = current
                    return true
                },
                renew: async (minRemainingMs) => {
                    metadata.heartbeatAt = current
                    return OOB_LOCK_LEASE_MS >= minRemainingMs
                },
                release: async () => {
                    lockCalls.release += 1
                },
            }
        },
    }
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [{ action: "compress", resource: "*", effect: "allow" }],
                },
            ],
        ]),
        entries: (id) =>
            id === sessionID
                ? [{ id: "u1", type: "user", text: "hello", time: { created: 1 } }]
                : [],
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        lock,
        now: () => current,
        config: memoryConfig(),
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
        now: () => current,
    })
    try {
        const command = h.commands.get("dcp")
        assert.ok(command, "the command must be registered")
        await command.execute({
            sessionID,
            prompt: { text: "compress --oob" },
            delivery: "prompt",
        })

        assert.equal(lockCalls.acquire, 1)
        assert.equal(h.sessionGets(), 0, "a stale handle must not load the target")
        assert.equal(h.created.length, 0, "a stale handle must not start a runner")
        assert.equal(h.memory.writes.length, 0, "a stale handle must not write")
        assert.equal(lockCalls.release, 1, "the stale handle is released exactly once")
        assert.ok(
            h.synthetics.some((notice) => notice.includes("already running")),
            "the stale admission must announce the already-running outcome",
        )
    } finally {
        await cleanup?.()
    }
})

test("a throwing admission clock cannot strand the newly acquired lock", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_clock_throw"
    const lockCalls = { acquire: 0, release: 0, heartbeat: 0 }
    const lock: OobSessionLock = {
        directory: "/mem/locks",
        tryAcquire: async (id) => {
            lockCalls.acquire += 1
            const acquiredAt = Date.now()
            const metadata: OobLockHandle["metadata"] = {
                sessionID: id,
                runId: "run-clock-throw",
                pid: 1,
                hostname: "host",
                startedAt: acquiredAt,
                heartbeatAt: acquiredAt,
            }
            return {
                sessionID: id,
                lockPath: `/mem/locks/${id}.lock`,
                metadata,
                isHeld: () => true,
                freshFor: () => true,
                leaseRemainingMs: () => OOB_LOCK_LEASE_MS,
                heartbeat: async () => {
                    lockCalls.heartbeat += 1
                    metadata.heartbeatAt = Date.now()
                    return true
                },
                renew: async () => true,
                release: async () => {
                    lockCalls.release += 1
                },
            }
        },
    }
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [{ action: "compress", resource: "*", effect: "allow" }],
                },
            ],
        ]),
        entries: (id) =>
            id === sessionID
                ? [{ id: "u1", type: "user", text: "hello", time: { created: 1 } }]
                : [],
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        lock,
        config: memoryConfig(),
    })
    let clockReads = 0
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
        now: () => {
            clockReads += 1
            throw new Error("the admission clock exploded")
        },
    })
    try {
        const command = h.commands.get("dcp")
        assert.ok(command, "the command must be registered")
        // The command reports the failure through its synthetic notice; the
        // acquired handle must still be released by the finally.
        await command.execute({
            sessionID,
            prompt: { text: "compress --oob" },
            delivery: "prompt",
        })

        assert.equal(clockReads, 1, "the clock throws on its first read")
        assert.equal(lockCalls.acquire, 1)
        assert.equal(h.created.length, 0)
        assert.equal(h.sessionGets(), 0, "nothing may load after the clock throws")
        assert.equal(lockCalls.release, 1, "the acquired handle is released exactly once")
    } finally {
        await cleanup?.()
    }
})

test("a takeover during the native executor read blocks the runner at the final check", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_takeover_executor_read"
    const lockCalls = { acquire: 0, release: 0, heartbeat: 0 }
    let takenOver = false
    const lock: OobSessionLock = {
        directory: "/mem/locks",
        tryAcquire: async (id) => {
            lockCalls.acquire += 1
            const acquiredAt = Date.now()
            const metadata: OobLockHandle["metadata"] = {
                sessionID: id,
                runId: "run-takeover-executor",
                pid: 1,
                hostname: "host",
                startedAt: acquiredAt,
                heartbeatAt: acquiredAt,
            }
            return {
                sessionID: id,
                lockPath: `/mem/locks/${id}.lock`,
                metadata,
                isHeld: () => !takenOver,
                freshFor: () => !takenOver,
                leaseRemainingMs: () => OOB_LOCK_LEASE_MS,
                heartbeat: async () => {
                    lockCalls.heartbeat += 1
                    if (takenOver) {
                        return false
                    }
                    metadata.heartbeatAt = Date.now()
                    return true
                },
                renew: async (minRemainingMs) => {
                    lockCalls.heartbeat += 1
                    if (takenOver) {
                        return false
                    }
                    metadata.heartbeatAt = Date.now()
                    return OOB_LOCK_LEASE_MS >= minRemainingMs
                },
                release: async () => {
                    lockCalls.release += 1
                },
            }
        },
    }
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [{ action: "compress", resource: "*", effect: "allow" }],
                },
            ],
        ]),
        entries: (id) =>
            id === sessionID
                ? [{ id: "u1", type: "user", text: "hello", time: { created: 1 } }]
                : [],
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        lock,
        config: memoryConfig(),
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        const originalContext = h.ctx.session.context.bind(h.ctx.session)
        let releaseExecutor!: () => void
        const executorGate = new Promise<void>((resolve) => {
            releaseExecutor = resolve
        })
        let contextCalls = 0
        let executorBlocked = false
        h.ctx.session.context = async (input: { sessionID: string }) => {
            contextCalls += 1
            // The command's preparation load is read 1; the executor reloads
            // the target through the same adapter immediately before the runner.
            if (contextCalls === 2 && !executorBlocked) {
                executorBlocked = true
                await executorGate
            }
            return originalContext(input)
        }

        const command = h.commands.get("dcp")
        assert.ok(command, "the command must be registered")
        const pending = command.execute({
            sessionID,
            prompt: { text: "compress --oob" },
            delivery: "prompt",
        })
        while (!executorBlocked) await nextTick()
        takenOver = true
        releaseExecutor()
        await pending

        assert.equal(h.created.length, 0, "the final lease check must block the runner")
        assert.equal(lockCalls.release, 1, "the reclaimed handle is released exactly once")
        assert.ok(
            h.synthetics.some((notice) => notice.includes("already running")),
            "the takeover must announce the already-running outcome",
        )
    } finally {
        await cleanup?.()
    }
})

test("a subagent discovered on the write-capable record is denied without writes", async () => {
    const h = harness({
        load: async () => {
            throw new OobPermissionDeniedError("subagent")
        },
    })
    const output = await h.handler(input(), failWith)

    assert.equal(failureType(output), "permissionDenied")
    assert.equal((output as { message: string }).message, COMPRESS_PUBLIC_ERRORS.subagentDenied)
    assert.equal(h.calls.run, 0)
    assert.equal(h.lockCalls.release, 1)
})

test("a run that reports failed is not persisted and surfaces runFailed", async () => {
    const h = harness({ run: async () => result({ stopped: "failed" }) })
    const output = await h.handler(input(), failWith)

    assert.equal(failureType(output), "runFailed")
    assert.equal(h.lockCalls.release, 1)
})

test("a revoked run is reported as a failure instead of success", async () => {
    const h = harness({
        run: async () => {
            throw new OobWriteRevokedError()
        },
    })
    const output = await h.handler(input(), failWith)

    assert.equal(failureType(output), "runFailed")
    assert.equal((output as { message: string }).message, COMPRESS_PUBLIC_ERRORS.runFailed)
    assert.equal(h.lockCalls.release, 1)
})

test("a runner subagent denial is reported as permission denied", async () => {
    const h = harness({
        run: async () => {
            throw new OobPermissionDeniedError("subagent")
        },
    })
    const output = await h.handler(input(), failWith)

    assert.equal(failureType(output), "permissionDenied")
    assert.equal((output as { message: string }).message, COMPRESS_PUBLIC_ERRORS.subagentDenied)
    assert.equal(h.lockCalls.release, 1)
})

test("a lost lock at the write-capable load fails without running or saving", async () => {
    const h = harness({
        load: async (_sessionID, options) => {
            // The lease was proven at acquisition; it is lost during the
            // write-capable load, so the load's fence must fail.
            h.lockCalls.held = false
            ;(options as { assertOwnership?: () => void }).assertOwnership?.()
            return { state: h.state, messages: [] }
        },
    })
    const output = await h.handler(input(), failWith)

    assert.equal(failureType(output), "runFailed")
    assert.equal((output as { message: string }).message, COMPRESS_PUBLIC_ERRORS.loadFailed)
    assert.equal(h.calls.run, 0)
    assert.equal(h.lockCalls.release, 1)
})

test("an already-stale acquired handle is closed without a write-capable load or runner", async () => {
    let releases = 0
    const h = harness({
        tryAcquire: async (sessionID) => ({
            sessionID,
            lockPath: `/locks/${sessionID}.lock`,
            metadata: {
                sessionID,
                runId: "run-stale",
                pid: 1,
                hostname: "host",
                startedAt: 1,
                heartbeatAt: 1,
            },
            isHeld: () => true,
            freshFor: () => false,
            leaseRemainingMs: () => 0,
            heartbeat: async () => true,
            renew: async () => true,
            release: async () => {
                releases += 1
            },
        }),
    })
    const output = await h.handler(input(), failWith)

    assert.equal(failureType(output), "alreadyRunning")
    assert.equal(h.calls.load, 0, "a stale handle must not run the write-capable load")
    assert.equal(h.calls.run, 0)
    assert.equal(releases, 1, "the stale handle is released exactly once")
})

test("the caller timeout is capped by the acquired lease", async () => {
    let leaseRemaining = 5_000
    let seenTimeoutMs: number | undefined
    const h = harness({
        now: () => 0,
        tryAcquire: async (sessionID) => ({
            sessionID,
            lockPath: `/locks/${sessionID}.lock`,
            metadata: {
                sessionID,
                runId: "run-lease-cap",
                pid: 1,
                hostname: "host",
                startedAt: 1,
                heartbeatAt: 1,
            },
            isHeld: () => true,
            freshFor: () => true,
            leaseRemainingMs: () => leaseRemaining,
            heartbeat: async () => true,
            renew: async () => true,
            release: async () => {},
        }),
        run: async (runInput) => {
            seenTimeoutMs = runInput.timeoutMs
            return result()
        },
    })
    const output = (await h.handler(input({ timeoutMinutes: 30 }), failWith)) as CompressResult

    assert.equal(output.stopped, "completed")
    assert.ok(seenTimeoutMs !== undefined && seenTimeoutMs <= leaseRemaining)
})

test("a takeover during the write-capable load fails at the pre-run renewal", async () => {
    let takenOver = false
    let renewals = 0
    let releases = 0
    let releaseLoad: () => void = () => {}
    const loadGate = new Promise<void>((resolve) => {
        releaseLoad = resolve
    })
    let loadStarted = false
    const h = harness({
        tryAcquire: async (sessionID) => ({
            sessionID,
            lockPath: `/locks/${sessionID}.lock`,
            metadata: {
                sessionID,
                runId: "run-takeover",
                pid: 1,
                hostname: "host",
                startedAt: 1,
                heartbeatAt: 1,
            },
            isHeld: () => !takenOver,
            freshFor: () => !takenOver,
            leaseRemainingMs: () => OOB_LOCK_LEASE_MS,
            heartbeat: async () => !takenOver,
            renew: async () => {
                renewals += 1
                return !takenOver
            },
            release: async () => {
                releases += 1
            },
        }),
        load: async () => {
            loadStarted = true
            await loadGate
            return { state: h.state, messages: [] }
        },
    })
    const pending = h.handler(input(), failWith)
    while (!loadStarted) await nextTick()
    takenOver = true
    releaseLoad()
    const output = await pending

    assert.equal(failureType(output), "alreadyRunning")
    assert.equal(h.calls.run, 0, "no runner may start after the lease is lost")
    assert.equal(h.calls.load, 1, "the handler must not reload after the failed renewal")
    assert.equal(releases, 1)
    assert.equal(renewals, 1, "the pre-run renewal runs exactly once")
})

test("a throwing pre-run renewal fails closed before the runner", async () => {
    let releases = 0
    const h = harness({
        tryAcquire: async (sessionID) => ({
            sessionID,
            lockPath: `/locks/${sessionID}.lock`,
            metadata: {
                sessionID,
                runId: "run-throw",
                pid: 1,
                hostname: "host",
                startedAt: 1,
                heartbeatAt: 1,
            },
            isHeld: () => true,
            freshFor: () => true,
            leaseRemainingMs: () => OOB_LOCK_LEASE_MS,
            heartbeat: async () => true,
            renew: async () => {
                throw new Error("lease lost")
            },
            release: async () => {
                releases += 1
            },
        }),
    })
    const output = await h.handler(input(), failWith)

    assert.equal(failureType(output), "alreadyRunning")
    assert.equal(h.calls.run, 0)
    assert.equal(releases, 1)
})

test("a renewal that consumes the deadline returns a timeout partial without a runner", async () => {
    let current = 0
    let releases = 0
    const h = harness({
        now: () => current,
        tryAcquire: async (sessionID) => ({
            sessionID,
            lockPath: `/locks/${sessionID}.lock`,
            metadata: {
                sessionID,
                runId: "run-deadline",
                pid: 1,
                hostname: "host",
                startedAt: 1,
                heartbeatAt: 1,
            },
            isHeld: () => true,
            freshFor: () => true,
            leaseRemainingMs: () => OOB_LOCK_LEASE_MS,
            heartbeat: async () => true,
            renew: async () => {
                current = 30 * 60 * 1000
                return true
            },
            release: async () => {
                releases += 1
            },
        }),
    })
    const output = (await h.handler(input(), failWith)) as CompressResult

    assert.equal(failureType(output), undefined)
    assert.equal(output.stopped, "timeout")
    assert.equal(h.calls.run, 0, "a consumed deadline must not start the runner")
    assert.equal(releases, 1)
})

test("a lease that expires during the renewal write starts no runner", async () => {
    let clock = 1_000
    const fileSystem = new MemoryLockFileSystem()
    fileSystem.now = () => clock
    const lock = createOobSessionLock({
        directory: "/mem/locks",
        fileSystem,
        now: () => clock,
        pid: () => 1,
        hostname: () => "host",
        leaseMs: OOB_LOCK_HEARTBEAT_MS,
        mutexLeaseMs: OOB_LOCK_HEARTBEAT_MS * 2,
        isProcessAlive: () => true,
        sleep: async () => {},
    })
    const acquired = await lock.tryAcquire(SESSION_ID, "run-renew-window")
    let releases = 0
    const realRelease = acquired.release.bind(acquired)
    acquired.release = async () => {
        releases += 1
        await realRelease()
    }
    fileSystem.afterFutimes = (path) => {
        if (path === acquired.lockPath) {
            // The process resumes one millisecond after the write, leaving the
            // written lease one millisecond short of the runner's window.
            clock += 1
        }
    }
    const h = harness({ tryAcquire: async () => acquired })
    const output = (await h.handler(input(), failWith)) as CompressResult

    assert.equal(failureType(output), "alreadyRunning")
    assert.equal(h.calls.run, 0, "the measured lease expiry must not start a runner")
    assert.equal(releases, 1, "the handle is released exactly once")
})

test("a stale lock file fails closed for a live or a dead recorded owner", async () => {
    const CLOCK = 20_000
    const lockPath = "/mem/locks/ses_rpc_compress.lock"
    const stale = {
        sessionID: SESSION_ID,
        runId: "run-stale",
        pid: 42,
        hostname: "host",
        startedAt: 1,
        heartbeatAt: 1,
    }

    const fileSystem = new MemoryLockFileSystem()
    // Seed an owner one millisecond past the full lease. The owner-only
    // protocol never reclaims, so the age and the liveness of the recorded pid
    // must not matter.
    fileSystem.now = () => CLOCK - OOB_LOCK_LEASE_MS - 1
    const stored = await fileSystem.open(lockPath)
    await stored.write(JSON.stringify(stale))
    await stored.close()
    fileSystem.now = () => CLOCK
    const lock = createOobSessionLock({
        directory: "/mem/locks",
        fileSystem,
        now: () => CLOCK,
        pid: () => 1,
        hostname: () => "host",
        leaseMs: OOB_LOCK_LEASE_MS,
    })

    for (const attempt of [1, 2]) {
        const h = harness({
            tryAcquire: async (sessionID) => lock.tryAcquire(sessionID, `run-${attempt}`),
        })
        const output = (await h.handler(input(), failWith)) as CompressResult
        assert.equal(failureType(output), "alreadyRunning")
        assert.equal(h.calls.run, 0, "a stale lock must never start a runner")
        assert.equal(fileSystem.paths.has(lockPath), true, "the stale lock file is preserved")
        assert.equal(
            (
                JSON.parse(fileSystem.inodes.get(fileSystem.paths.get(lockPath)!)!.data) as {
                    runId: string
                }
            ).runId,
            "run-stale",
            "the recorded owner is never replaced",
        )
    }
})
test("a stalled renewal returns the verified timeout partial within the bound", async () => {
    let releases = 0
    let renewals = 0
    let captured: AbortSignal | undefined
    const stallingHandle = (sessionID: string): OobLockHandle => {
        const metadata: OobLockHandle["metadata"] = {
            sessionID,
            runId: "run-stalled-renewal",
            pid: 1,
            hostname: "host",
            startedAt: 1,
            heartbeatAt: 1,
        }
        return {
            sessionID,
            lockPath: `/locks/${sessionID}.lock`,
            metadata,
            isHeld: () => true,
            freshFor: () => true,
            leaseRemainingMs: () => OOB_LOCK_LEASE_MS,
            heartbeat: async () => true,
            renew: (_minRemainingMs, signal) => {
                renewals += 1
                captured = signal
                return new Promise<boolean>((resolve) => {
                    signal?.addEventListener("abort", () => resolve(false), { once: true })
                })
            },
            release: async () => {
                releases += 1
            },
        }
    }
    const h = harness({ tryAcquire: async (sessionID) => stallingHandle(sessionID) })
    const started = Date.now()
    const output = (await h.handler(input({ timeoutMinutes: 0.005 }), failWith)) as CompressResult
    const elapsed = Date.now() - started

    assert.equal(failureType(output), undefined)
    assert.equal(output.stopped, "timeout", "expiry is the verified timeout partial")
    assert.equal(h.calls.run, 0, "a stalled renewal must not start a runner")
    assert.equal(releases, 1, "the lock is released exactly once")
    assert.equal(renewals, 1, "the renewal runs exactly once")
    assert.ok(captured?.aborted, "the expired renewal is aborted so it cannot refresh later")
    assert.ok(elapsed < 5_000, `the response must not await a stalled renewal (${elapsed}ms)`)
})

test("a runner timeout partial is returned without a handler-side save", async () => {
    const h = harness({
        run: async () => result({ stopped: "timeout", after: 55 }),
    })
    const output = (await h.handler(input({ timeoutMinutes: 0.001 }), failWith)) as CompressResult

    assert.equal(failureType(output), undefined)
    assert.equal(output.stopped, "timeout")
    assert.equal(output.after, 55)
    assert.equal(h.lockCalls.release, 1)
    assert.equal(h.events.at(-1)?.name, "compressResult")
})

test("permission revoked on the write-capable record performs zero writes", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_permission_changed"
    const allow: any = {
        id: sessionID,
        agent: "build",
        model: { providerID: "provider", id: "model" },
        location: { directory, workspaceID: "ws-1" },
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
    }
    const deny = {
        ...allow,
        permissions: [{ action: "compress", resource: "*", effect: "deny" }],
    }
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([[sessionID, allow]]) as Map<string, any>,
        entries: () => [],
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        config: memoryConfig(),
        // Attempt 0-2 are the preflight/locked plans; attempt 3 is the exact
        // record the write-capable loader will initialize from.
        getSession: (id, attempt) => (id === sessionID && attempt >= 3 ? deny : allow),
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        const output = await h.handlers.compress!({ sessionID }, rpcCallContext())

        assert.equal(output.type, "permissionDenied")
        assert.equal(h.created.length, 0, "no worker may start")
        assert.deepEqual(
            h.memory.writes,
            [],
            "the exact record's permission must be resolved before any state write",
        )
        assert.equal(h.lockCalls.acquire, 1)
        assert.equal(h.lockCalls.release, 1)
    } finally {
        await cleanup?.()
    }
})

test("a target that becomes a subagent on the write-capable record is denied before writes", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_subagent_changed"
    const allow: any = {
        id: sessionID,
        agent: "build",
        model: { providerID: "provider", id: "model" },
        location: { directory, workspaceID: "ws-1" },
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
    }
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([[sessionID, allow]]) as Map<string, any>,
        entries: () => [],
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        config: memoryConfig(),
        getSession: (id, attempt) =>
            id === sessionID && attempt >= 3 ? { ...allow, parentID: "ses_parent" } : allow,
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        const output = await h.handlers.compress!({ sessionID }, rpcCallContext())

        assert.equal(output.type, "permissionDenied")
        assert.equal(output.message, COMPRESS_PUBLIC_ERRORS.subagentDenied)
        assert.equal(h.created.length, 0)
        assert.deepEqual(h.memory.writes, [], "eligibility must be resolved before any write")
        assert.equal(h.lockCalls.acquire, 1)
        assert.equal(h.lockCalls.release, 1)
    } finally {
        await cleanup?.()
    }
})

test("snapshot during a live RPC run reports the user's manual mode, not the bypass", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_snapshot_live"
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [{ action: "compress", resource: "*", effect: "allow" }],
                },
            ],
        ]),
        entries: () => [],
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        config: memoryConfig(),
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        let duringRun: { manualMode: boolean } | undefined
        h.ctx.session.wait = async () => {
            duringRun = await h.handlers.snapshot!({ sessionID }, rpcCallContext())
        }
        const output = await h.handlers.compress!({ sessionID }, rpcCallContext())

        assert.equal(output.stopped, "completed")
        assert.equal(duringRun?.manualMode, false, "the OOB bypass must not look like manual mode")
        const persisted = JSON.parse(
            h.memory.files.get(join("/mem/dcp", `${sessionID}.json`))!,
        ) as { manualMode: boolean }
        assert.equal(persisted.manualMode, false)
    } finally {
        await cleanup?.()
    }
})

test("persistence during a run keeps a configured manual default of on", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_manual_default_on"
    const configIo = memoryConfig()
    configIo.files.set(
        configIo.configPath,
        JSON.stringify({ manualMode: { enabled: true, automaticStrategies: true } }),
    )
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [{ action: "compress", resource: "*", effect: "allow" }],
                },
            ],
        ]),
        entries: () => [],
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        config: configIo,
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        const output = await h.handlers.compress!({ sessionID }, rpcCallContext())

        assert.equal(output.stopped, "completed")
        const persisted = JSON.parse(
            h.memory.files.get(join("/mem/dcp", `${sessionID}.json`))!,
        ) as { manualMode: boolean }
        assert.equal(
            persisted.manualMode,
            true,
            "the configured default must not be persisted as off",
        )
    } finally {
        await cleanup?.()
    }
})

test("the context hook settles an automatic save inside its serial section", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = `ses_rpc_hook_serial_${Date.now()}`
    const statePath = join("/mem/dcp", `${sessionID}.json`)
    const memory = memoryStorage()
    // Seed a stale iteration anchor. Clearing it is an automatic save inside
    // the context hook's serial section, not an explicit publication.
    memory.files.set(
        statePath,
        JSON.stringify({
            prune: { tools: {}, messages: { byMessageId: {}, blocksById: {} } },
            stats: { pruneTokenCounter: 0, totalPruneTokens: 0 },
            nudges: {
                contextLimitAnchors: [],
                turnNudgeAnchors: [],
                iterationNudgeAnchors: ["m2"],
            },
        }),
    )
    const io = memory.storage.io!
    const write = io.writeFile!.bind(io)
    let releaseWrite: () => void = () => {}
    let enteredWrite: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
        releaseWrite = resolve
    })
    const entered = new Promise<void>((resolve) => {
        enteredWrite = resolve
    })
    let gated = false
    io.writeFile = async (...args: Parameters<NonNullable<StorageIo["writeFile"]>>) => {
        if (args[0] === statePath && !gated) {
            gated = true
            enteredWrite()
            await gate
        }
        return write(...args)
    }

    const hooks = new Map<string, (event: any) => Promise<unknown>>()
    const entries = [
        { id: "m1", type: "user", text: "hello", time: { created: 1 } },
        {
            id: "cmp-1",
            type: "compaction",
            status: "completed",
            content: [{ type: "text", text: "Compacted history." }],
            time: { created: 9_999_999 },
        },
    ]
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [{ action: "compress", resource: "*", effect: "allow" }],
                },
            ],
        ]),
        entries: (id) => (id === sessionID ? entries : []),
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        storage: memory.storage,
        hooks,
        models: [{ providerID: "provider", id: "model", limit: { context: 200_000 } }],
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: memory.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })

    try {
        const hook = hooks.get("context")
        assert.ok(hook, "the context hook must be registered")
        const event = {
            sessionID,
            agent: "build",
            tools: {} as Record<string, unknown>,
            model: { providerID: "provider", id: "model" },
            system: [{ type: "text", text: "system" }],
            messages: [{ id: "m1", role: "user", content: [{ type: "text", text: "hello" }] }],
        }
        const hookPromise = hook(event)
        await entered

        const compressPromise = h.handlers.compress!(
            { sessionID, instruction: "compress", timeoutMinutes: 5 },
            rpcCallContext(),
        )
        // The write-capable RPC load joins the same serial section, so it (and
        // therefore the worker) waits behind the gated automatic save.
        await new Promise((resolve) => setTimeout(resolve, 20))
        assert.equal(h.removed.length, 0, "the RPC load queues behind the gated serial section")
        // While the automatic write is still gated, the cleanup publication
        // must not have written its pre-save snapshot.
        assert.equal(
            memory.writes.filter((path) => path === statePath).length,
            0,
            "cleanup must wait for the automatic save inside the section",
        )

        releaseWrite()
        const [, output] = await Promise.all([hookPromise, compressPromise])

        assert.equal(output.stopped, "completed")
        const stateWrites = memory.writes.filter((path) => path === statePath)
        assert.equal(stateWrites.length, 2, "exactly one automatic and one cleanup write")
        const persisted = JSON.parse(memory.files.get(statePath)!) as {
            nudges: { iterationNudgeAnchors: string[] }
        }
        assert.deepEqual(
            persisted.nudges.iterationNudgeAnchors,
            [],
            "the cleanup save must include the automatic update, never overwrite it",
        )
    } finally {
        await cleanup?.()
    }
})

test("an RPC load joins the serial section before its automatic save can overwrite an in-band publish", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = `ses_rpc_load_serial_${Date.now()}`
    const statePath = join("/mem/dcp", `${sessionID}.json`)
    const memory = memoryStorage()
    memory.files.set(
        statePath,
        JSON.stringify({
            prune: { tools: {}, messages: { byMessageId: {}, blocksById: {} } },
            stats: { pruneTokenCounter: 0, totalPruneTokens: 0 },
            nudges: {
                contextLimitAnchors: [],
                turnNudgeAnchors: [],
                iterationNudgeAnchors: [],
            },
        }),
    )
    const io = memory.storage.io!
    const read = io.readFile!.bind(io)
    let armed = false
    let releaseRead: () => void = () => {}
    let enteredRead: () => void = () => {}
    const readGate = new Promise<void>((resolve) => {
        releaseRead = resolve
    })
    const entered = new Promise<void>((resolve) => {
        enteredRead = resolve
    })
    let gatedRead = false
    let postLockReads = 0
    io.readFile = async (path: string) => {
        if (armed && path === statePath) postLockReads += 1
        // One read is the locked read-only plan; the second belongs to the
        // write-capable load that must join the serial section.
        if (armed && path === statePath && postLockReads === 2 && !gatedRead) {
            gatedRead = true
            // Capture the state the load will apply, then suspend it so an
            // in-band publish can land between that read and the load's write.
            const content = await read(path, "utf-8")
            enteredRead()
            await readGate
            return content
        }
        return read(path, "utf-8")
    }

    const hooks = new Map<string, (event: any) => Promise<unknown>>()
    const entries = [{ id: "m1", type: "user", text: "hello", time: { created: 1 } }]
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [{ action: "compress", resource: "*", effect: "allow" }],
                },
            ],
        ]),
        entries: (id) => (id === sessionID ? entries : []),
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        storage: memory.storage,
        hooks,
        models: [{ providerID: "provider", id: "model", limit: { context: 200_000 } }],
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: memory.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })

    const acquire = h.lock.tryAcquire.bind(h.lock)
    h.lock.tryAcquire = async (id: string) => {
        const handle = await acquire(id)
        // The read-only preflight runs before the lock; the next state read is
        // the write-capable load that must join the serial section.
        armed = true
        return handle
    }

    try {
        const compressPromise = h.handlers.compress!(
            { sessionID, instruction: "compress", timeoutMinutes: 5 },
            rpcCallContext(),
        )
        await entered

        // The in-band publish requests the same serial section while the
        // load is suspended after its read. It must queue, not land between
        // that read and the load's automatic save.
        const manualPromise = h.handlers.manual!({ sessionID, enabled: true }, rpcCallContext())
        await new Promise((resolve) => setTimeout(resolve, 200))
        assert.equal(
            memory.writes.filter((path) => path === statePath).length,
            0,
            "the in-band publish must wait for the load's automatic save",
        )

        releaseRead()
        const [output] = await Promise.all([compressPromise, manualPromise])
        assert.equal(output.stopped, "completed")
        const persisted = JSON.parse(memory.files.get(statePath)!) as {
            manualMode: boolean
        }
        assert.equal(
            persisted.manualMode,
            true,
            "the load's automatic save must not overwrite the in-band publish",
        )
    } finally {
        releaseRead()
        await cleanup?.()
    }
})

test("an RPC load aborted while queued behind an in-band section never starts", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = `ses_rpc_load_abort_${Date.now()}`
    const statePath = join("/mem/dcp", `${sessionID}.json`)
    const memory = memoryStorage()
    memory.files.set(
        statePath,
        JSON.stringify({
            prune: { tools: {}, messages: { byMessageId: {}, blocksById: {} } },
            stats: { pruneTokenCounter: 0, totalPruneTokens: 0 },
            nudges: {
                contextLimitAnchors: [],
                turnNudgeAnchors: [],
                iterationNudgeAnchors: ["m2"],
            },
        }),
    )
    const io = memory.storage.io!
    const write = io.writeFile!.bind(io)
    let releaseWrite: () => void = () => {}
    let enteredWrite: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
        releaseWrite = resolve
    })
    const entered = new Promise<void>((resolve) => {
        enteredWrite = resolve
    })
    let gated = false
    io.writeFile = async (...args: Parameters<NonNullable<StorageIo["writeFile"]>>) => {
        if (args[0] === statePath && !gated) {
            gated = true
            enteredWrite()
            await gate
        }
        return write(...args)
    }

    const hooks = new Map<string, (event: any) => Promise<unknown>>()
    const entries = [{ id: "m1", type: "user", text: "hello", time: { created: 1 } }]
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [{ action: "compress", resource: "*", effect: "allow" }],
                },
            ],
        ]),
        entries: (id) => (id === sessionID ? entries : []),
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        storage: memory.storage,
        hooks,
        models: [{ providerID: "provider", id: "model", limit: { context: 200_000 } }],
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: memory.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })

    try {
        const hook = hooks.get("context")
        assert.ok(hook, "the context hook must be registered")
        const event = {
            sessionID,
            agent: "build",
            tools: {} as Record<string, unknown>,
            model: { providerID: "provider", id: "model" },
            system: [{ type: "text", text: "system" }],
            messages: [{ id: "m1", role: "user", content: [{ type: "text", text: "hello" }] }],
        }
        const hookPromise = hook(event)
        await entered

        // 20 ms of budget: the load queues behind the in-band section and the
        // deadline aborts the cancellation signal before it can start.
        const output = (await h.handlers.compress!(
            { sessionID, instruction: "compress", timeoutMinutes: 0.02 },
            rpcCallContext(),
        )) as CompressResult
        assert.equal(output.stopped, "timeout")
        assert.equal(h.created.length, 0, "no worker starts for an aborted load")

        releaseWrite()
        await hookPromise
        // Let the queued (now aborted) load enter the section and fail closed.
        await nextTick()
        await nextTick()
        assert.equal(
            memory.writes.filter((path) => path === statePath).length,
            1,
            "only the in-band automatic save runs",
        )
    } finally {
        releaseWrite()
        await cleanup?.()
    }
})

test("a failed final validation read is a typed failure with zero writes", async () => {
    const sessionID = "ses_rpc_final_read_failure"
    const statePath = join("/mem/dcp", `${sessionID}.json`)
    const seed = JSON.stringify({
        prune: { tools: {}, messages: { byMessageId: {}, blocksById: {} } },
        stats: { pruneTokenCounter: 0, totalPruneTokens: 0 },
        nudges: { contextLimitAnchors: [], turnNudgeAnchors: [], iterationNudgeAnchors: [] },
    })

    for (const failure of ["throw", "malformed"] as const) {
        const h = lateTargetHarness({ sessionID })
        h.memory.files.set(statePath, seed)
        const io = h.memory.storage.io!
        const read = io.readFile!.bind(io)
        io.readFile = async (...args: Parameters<NonNullable<StorageIo["readFile"]>>) => {
            // Only the cleanup validation read happens after the child is
            // disposed; earlier reads must keep succeeding so the run reaches
            // the final publication attempt.
            if (args[0] === statePath && h.removed.length > 0) {
                if (failure === "throw") throw new Error("simulated read failure")
                return "{ this is not json"
            }
            return read(...args)
        }
        const cleanup = await setup(h.ctx as any, {
            runRegistry: h.runRegistry,
            storage: h.storage,
            lock: h.lock,
            config: h.config.options,
            prompts: h.promptStore,
            logger: h.logger,
        })
        try {
            const writesBefore = h.memory.writes.filter((path) => path === statePath).length
            const output = await h.handlers.compress!({ sessionID }, rpcCallContext())

            assert.equal(h.created.length, 1, `${failure}: the worker must have run`)
            assert.deepEqual(h.removed, h.created)
            assert.equal(
                output.type,
                "runFailed",
                `${failure}: failed read must not report success`,
            )
            assert.equal(output.message, COMPRESS_PUBLIC_ERRORS.loadFailed)
            assert.equal(h.lockCalls.acquire, 1)
            assert.equal(h.lockCalls.release, 1)
            assert.equal(
                h.memory.writes.filter((path) => path === statePath).length,
                writesBefore,
                `${failure}: a failed read must never be published`,
            )
            assert.equal(
                h.memory.files.get(statePath),
                seed,
                `${failure}: the file must be unchanged`,
            )
        } finally {
            await cleanup?.()
        }
    }

    // A genuinely missing file is still a legitimate empty state.
    const h = lateTargetHarness({ sessionID: "ses_rpc_missing_final_state" })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        const output = await h.handlers.compress!(
            { sessionID: "ses_rpc_missing_final_state" },
            rpcCallContext(),
        )
        assert.equal(output.stopped, "completed")
        assert.ok(
            h.memory.files.has(join("/mem/dcp", "ses_rpc_missing_final_state.json")),
            "a missing state is saved as the run's result",
        )
    } finally {
        await cleanup?.()
    }
})

test("checkSession defers the compaction save to its serial section", async () => {
    const sessionID = "ses_state_deferred_compaction"
    const statePath = join("/mem/dcp", `${sessionID}.json`)
    const messages = [
        {
            info: {
                id: "msg-assistant-summary",
                role: "assistant",
                sessionID,
                agent: "assistant",
                summary: true,
                finish: "stop",
                time: { created: 2 },
            },
            parts: [
                {
                    id: "msg-assistant-summary-part",
                    messageID: "msg-assistant-summary",
                    sessionID,
                    type: "text",
                    text: "Compaction summary",
                },
            ],
        },
        {
            info: {
                id: "msg-user-follow-up",
                role: "user",
                sessionID,
                agent: "assistant",
                model: { providerID: "anthropic", modelID: "claude-test" },
                time: { created: 3 },
            },
            parts: [
                {
                    id: "msg-user-follow-up-part",
                    messageID: "msg-user-follow-up",
                    sessionID,
                    type: "text",
                    text: "go",
                },
            ],
        },
    ] as unknown as WithParts[]
    const state = createSessionState()
    state.sessionId = sessionID
    state.lastCompaction = 0
    const memory = memoryStorage()
    const tasks: Array<() => Promise<void>> = []

    await checkSession(
        {} as any,
        state,
        new Logger(false, memoryLogger()),
        messages,
        false,
        memory.storage,
        (task) => tasks.push(task),
    )

    assert.equal(tasks.length, 1, "the compaction save must be deferred")
    assert.equal(memory.writes.length, 0, "nothing may be written before the task runs")
    assert.equal(state.lastCompaction, 2)

    await tasks[0]!()
    assert.deepEqual(memory.writes, [statePath])
})

test("a failed automatic save does not reject the context hook", async () => {
    const directory = FIXED_RPC_PROJECT

    // Both an Error and a non-Error rejection must be logged without escaping
    // the hook: the automatic save's failure is never an unhandled rejection.
    for (const failure of [new Error("simulated storage failure"), "simulated storage failure"]) {
        const sessionID = `ses_rpc_hook_save_failure_${typeof failure === "string" ? "raw" : "error"}`
        const statePath = join("/mem/dcp", `${sessionID}.json`)
        const seed = JSON.stringify({
            prune: { tools: {}, messages: { byMessageId: {}, blocksById: {} } },
            stats: { pruneTokenCounter: 0, totalPruneTokens: 0 },
            nudges: {
                contextLimitAnchors: [],
                turnNudgeAnchors: [],
                iterationNudgeAnchors: ["m2"],
            },
        })
        const memory = memoryStorage()
        memory.files.set(statePath, seed)
        const storage: StorageOptions = { ...memory.storage, throwOnError: true }
        const io = memory.storage.io!
        const write = io.writeFile!.bind(io)
        let attempts = 0
        io.writeFile = async (...args: Parameters<NonNullable<StorageIo["writeFile"]>>) => {
            if (args[0] === statePath) {
                attempts += 1
                throw failure
            }
            return write(...args)
        }

        const hooks = new Map<string, (event: any) => Promise<unknown>>()
        const h = pluginHarness({
            directory,
            workspaceID: "ws-1",
            sessions: new Map([
                [
                    sessionID,
                    {
                        id: sessionID,
                        agent: "build",
                        model: { providerID: "provider", id: "model" },
                        location: { directory, workspaceID: "ws-1" },
                        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
                    },
                ],
            ]),
            entries: () => [],
            permissions: [{ action: "compress", resource: "*", effect: "allow" }],
            storage,
            hooks,
            models: [{ providerID: "provider", id: "model", limit: { context: 200_000 } }],
        })
        const cleanup = await setup(h.ctx as any, {
            runRegistry: h.runRegistry,
            storage,
            lock: h.lock,
            config: h.config.options,
            prompts: h.promptStore,
            logger: h.logger,
        })

        try {
            const hook = hooks.get("context")
            assert.ok(hook, "the context hook must be registered")
            await hook({
                sessionID,
                agent: "build",
                tools: {} as Record<string, unknown>,
                model: { providerID: "provider", id: "model" },
                system: [{ type: "text", text: "system" }],
                messages: [{ id: "m1", role: "user", content: [{ type: "text", text: "hello" }] }],
            })

            assert.equal(attempts, 1, "the automatic save must be attempted once")
            assert.equal(
                memory.files.get(statePath),
                seed,
                "the failed write leaves the file intact",
            )
        } finally {
            await cleanup?.()
        }
    }
})

test("the in-band compress tool publishes only after its automatic saves settle", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_tool_compress"
    const baseEntries = [
        { id: "u-1", type: "user", text: "Investigate the cache", time: { created: 1 } },
        {
            id: "a-1",
            type: "assistant",
            content: [{ type: "text", text: "The cache is keyed by session id." }],
            time: { created: 2 },
        },
    ]
    let currentEntries: unknown[] = baseEntries
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [{ action: "compress", resource: "*", effect: "allow" }],
                },
            ],
        ]),
        entries: (id) => (id === sessionID ? currentEntries : []),
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        models: [{ providerID: "provider", id: "model", limit: { context: 200_000 } }],
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })

    try {
        // Prime the cached session state with no compaction, then expose a
        // newer completed compaction entry. The reset it triggers defers an
        // automatic save into the tool's serial section, so it can be gated.
        await h.handlers.snapshot!({ sessionID }, rpcCallContext())
        currentEntries = [
            ...baseEntries,
            {
                id: "cmp-1",
                type: "compaction",
                status: "completed",
                content: [{ type: "text", text: "Compacted history." }],
                time: { created: 50 },
            },
        ]
        const statePath = join("/mem/dcp", `${sessionID}.json`)
        const io = h.memory.storage.io!
        const write = io.writeFile!.bind(io)
        let releaseAutomatic!: () => void
        const automaticGate = new Promise<void>((resolve) => {
            releaseAutomatic = resolve
        })
        let automaticStarted = false
        let stateWrites = 0
        io.writeFile = async (...args: Parameters<NonNullable<StorageIo["writeFile"]>>) => {
            if (args[0] === statePath) {
                stateWrites += 1
                // Identify the compaction-reset snapshot by its payload: the
                // reset clears the blocks and stats before the range tool has
                // committed anything. Gating by write order would gate the
                // range finalize instead and make the assertion vacuous.
                const payload = JSON.parse(String(args[1])) as {
                    prune?: { messages?: { blocksById?: Record<string, unknown> } }
                    stats?: { totalPruneTokens?: number }
                }
                const blocks = Object.keys(payload.prune?.messages?.blocksById ?? {}).length
                if (
                    !automaticStarted &&
                    blocks === 0 &&
                    (payload.stats?.totalPruneTokens ?? 0) === 0
                ) {
                    automaticStarted = true
                    await automaticGate
                }
            }
            return write(...args)
        }

        const tool = h.tools.get("compress")
        assert.ok(tool, "the in-band compress tool must be registered")
        const pending = tool.execute(
            {
                topic: "Cache decision",
                content: [
                    {
                        startId: "@1@",
                        endId: "@2@",
                        summary: "Captured the cache investigation.",
                    },
                ],
            },
            {
                sessionID,
                agent: "build",
                messageID: "msg-tool-compress",
                id: "call-tool-compress",
                progress: async () => {},
            },
        )
        while (!automaticStarted) {
            await new Promise((resolve) => setImmediate(resolve))
        }
        // The range finalize is the second state write and does not depend on
        // the deferred reset. Wait for it, then prove the final tool save has
        // not even attempted a third write while the reset is still pending.
        while (stateWrites < 2) {
            await new Promise((resolve) => setImmediate(resolve))
        }
        for (let tick = 0; tick < 5; tick += 1) {
            await new Promise((resolve) => setImmediate(resolve))
        }
        assert.equal(
            stateWrites,
            2,
            "the tool save must wait for the compaction-reset save to settle",
        )
        releaseAutomatic()
        const output = await pending

        assert.match((output as any).content, /^Compressed 2 messages/)
        assert.deepEqual(
            h.memory.writes,
            [statePath, statePath, statePath],
            "the tool save must publish after the automatic save",
        )
        const persisted = JSON.parse(h.memory.files.get(statePath)!) as {
            prune: { messages: { blocksById: Record<string, unknown> } }
        }
        assert.equal(Object.keys(persisted.prune.messages.blocksById).length, 1)
    } finally {
        await cleanup?.()
    }
})

test("an in-band compress tool call during an RPC run is discarded immediately and never runs later", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = `ses_rpc_inband_oob_${Date.now()}`
    const statePath = join("/mem/dcp", `${sessionID}.json`)
    // Two independent exchanges: the worker compresses the second and the
    // in-band tool compresses the first, so neither publication is redundant.
    const entries = [
        { id: "u-1", type: "user", text: "First question", time: { created: 1 } },
        {
            id: "a-1",
            type: "assistant",
            content: [{ type: "text", text: "First answer" }],
            time: { created: 2 },
        },
        { id: "u-2", type: "user", text: "Second question", time: { created: 3 } },
        {
            id: "a-2",
            type: "assistant",
            content: [{ type: "text", text: "Second answer" }],
            time: { created: 4 },
        },
    ]
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [{ action: "compress", resource: "*", effect: "allow" }],
                },
            ],
        ]),
        entries: (id) => (id === sessionID ? entries : []),
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        models: [{ providerID: "provider", id: "model", limit: { context: 200_000 } }],
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })

    // Hold the RPC run inside its child prompt. The runner is already
    // registered and holding the OOB lock, but it does not hold serial.
    const prompt = h.ctx.session.prompt.bind(h.ctx.session)
    let releasePrompt!: () => void
    const promptGate = new Promise<void>((resolve) => {
        releasePrompt = resolve
    })
    let promptEntered!: () => void
    const entered = new Promise<void>((resolve) => {
        promptEntered = resolve
    })
    h.ctx.session.prompt = async (input: any) => {
        promptEntered()
        await promptGate
        return prompt(input)
    }

    // Gate the worker's state save while it holds the per-session section.
    const io = h.memory.storage.io!
    const writeFile = io.writeFile!.bind(io)
    let releaseWorkerGate!: () => void
    const workerGate = new Promise<void>((resolve) => {
        releaseWorkerGate = resolve
    })
    let workerReleased = false
    /** Resolving twice is a no-op; the flag keeps the cleanup path idempotent. */
    const releaseWorker = () => {
        if (workerReleased) return
        workerReleased = true
        releaseWorkerGate()
    }
    let workerSaveStarted = false
    let armed = false
    const stateWrites: string[] = []
    // Record that the in-band load ran. The worker's own post-commit reload
    // also reads the context, so only a reading observed before the release
    // below is attributable to the in-band tool.
    const readContext = h.ctx.session.context.bind(h.ctx.session)
    let observeInBand = false
    let inBandLoaded = false
    h.ctx.session.context = async (input: any) => {
        if (observeInBand && input?.sessionID === sessionID) inBandLoaded = true
        return readContext(input)
    }
    io.writeFile = async (...args: Parameters<NonNullable<StorageIo["writeFile"]>>) => {
        if (args[0] === statePath) {
            stateWrites.push(String(args[1]))
            if (armed && !workerSaveStarted) {
                workerSaveStarted = true
                await workerGate
            }
        }
        return writeFile(...args)
    }

    let compressRun: Promise<CompressResult | undefined> | undefined
    let workerWrite: Promise<{ content: string }> | undefined
    let inBand: Promise<{ content: string }> | undefined

    try {
        compressRun = h.handlers.compress!(
            { sessionID, instruction: "compress", timeoutMinutes: 5 },
            rpcCallContext(),
        )
        // A run that fails before its child prompt must reject here instead of
        // leaving the test parked on `entered` forever.
        await Promise.race([
            entered,
            compressRun.then(
                () => {
                    throw new Error("the RPC run finished before entering its worker prompt")
                },
                (error: unknown) => {
                    throw error
                },
            ),
        ])
        const childSessionID = h.created[0]
        assert.ok(childSessionID, "the RPC run must create its worker child")
        armed = true
        const toolCtx = {
            sessionID: childSessionID,
            agent: "build",
            messageID: "a-2",
            id: "call-worker-range",
            progress: async () => {},
            ask: async () => {},
        }
        await h.tools.get("dcp_oob_read")!.execute({ startRef: "@3@", endRef: "@4@" }, toolCtx)
        workerWrite = h.tools.get("dcp_oob_compress")!.execute(
            {
                topic: "worker range",
                startId: "@3@",
                endId: "@4@",
                summary: "Compressed the second exchange.",
            },
            toolCtx,
        )
        // The save is gated, so this only has to cover the run's own pre-write
        // loads. `npm test` runs without `--test-timeout`, so a worker that
        // never saves must fail the assertion, not spin the whole suite.
        for (let tick = 0; tick < 10_000 && !workerSaveStarted; tick += 1) {
            await new Promise((resolve) => setImmediate(resolve))
        }
        assert.equal(workerSaveStarted, true, "the worker must reach its state save")

        // The main-agent tool is dispatched while the worker's save holds the
        // session section. The active run admitted this session, so the second
        // compression request must be discarded immediately instead of
        // queueing behind the held section and running back-to-back after it.
        observeInBand = true
        const writesBeforeDiscard = stateWrites.length
        inBand = h.tools.get("compress")!.execute(
            {
                topic: "in-band range",
                content: [
                    {
                        startId: "@1@",
                        endId: "@2@",
                        summary: "Compressed the first exchange.",
                    },
                ],
            },
            {
                sessionID,
                agent: "build",
                messageID: "a-1",
                id: "call-in-band-range",
                progress: async () => {},
                ask: async () => {},
            },
        )
        const inBandOutcome = await immediateOutcome(inBand!)
        assert.equal(
            inBandOutcome.kind,
            "error",
            "the in-band request must reject without waiting for the active run",
        )
        assert.match(
            inBandOutcome.kind === "error" ? (inBandOutcome.error as Error).message : "",
            /already active for this session/,
        )
        assert.equal(inBandLoaded, false, "the discarded tool must not read the target")
        assert.equal(stateWrites.length, writesBeforeDiscard, "the discarded tool must not write")
        assert.equal(h.lockCalls.acquire, 1, "the discarded tool must not touch the lock")
        assert.equal(h.lockCalls.release, 0, "the active run still owns the lock")

        releaseWorker()
        await workerWrite

        releasePrompt()
        const result = (await compressRun) as CompressResult
        assert.equal(result.stopped, "completed")
        // Let any wrongly queued request run after the active run finishes.
        for (let tick = 0; tick < 5; tick += 1) {
            await new Promise((resolve) => setImmediate(resolve))
        }
        const persisted = JSON.parse(h.memory.files.get(statePath)!) as {
            prune: { messages: { blocksById: Record<string, { startId: string }> } }
        }
        const blocks = Object.values(persisted.prune.messages.blocksById)
        assert.equal(blocks.length, 1, "only the active run's block may be published")
        assert.equal(blocks[0]?.startId, "@3@")
        assert.ok(
            stateWrites.every((payload) => !payload.includes('"startId": "@1@"')),
            "the discarded request must never execute after the active run finishes",
        )
        assert.equal(h.lockCalls.release, 1, "the active run releases its lock once")
    } finally {
        // Every exit path releases the gate and drains the worker write, the
        // discarded in-band tool, and the run, so a failed assertion cannot
        // leave a serial section held or an unhandled rejection behind.
        releaseWorker()
        await workerWrite?.catch(() => {})
        await inBand?.catch(() => {})
        releasePrompt?.()
        await compressRun?.catch(() => {})
        await cleanup?.()
    }
})

test("the snapshot report reads all-time stats through the injected storage", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_snapshot_stats"
    const storage = memoryStorage()
    storage.storage.baseDir = "/mem/stats-home"
    await storage.storage.io!.mkdir!("/mem/stats-home", { recursive: true })
    storage.files.set(
        join("/mem/stats-home", "all-time.json"),
        JSON.stringify({
            prune: { tools: {}, messages: { byMessageId: {}, blocksById: {} } },
            stats: { pruneTokenCounter: 0, totalPruneTokens: 777_777 },
        }),
    )
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [{ action: "compress", resource: "*", effect: "allow" }],
                },
            ],
        ]),
        entries: (id) =>
            id === sessionID
                ? [{ id: "u1", type: "user", text: "hello", time: { created: 1 } }]
                : [],
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        storage: storage.storage,
        config: memoryConfig(),
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        const output = await h.handlers.snapshot!({ sessionID }, rpcCallContext())
        assert.equal(
            output.stats.allTime.totalTokens,
            777_777,
            "the report must aggregate the injected storage, not the real home",
        )
    } finally {
        await cleanup?.()
    }
})

test("snapshot defers the all-time scan outside serial while a queued operation mutates live state", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_snapshot_deferred_stats"
    const storage = memoryStorage()
    const baseDir = "/mem/dcp"
    await storage.storage.io!.mkdir!(baseDir, { recursive: true })
    const stateFile = join(baseDir, `${sessionID}.json`)
    storage.files.set(
        stateFile,
        JSON.stringify({
            manualMode: false,
            prune: {
                tools: { t1: 1 },
                messages: {
                    byMessageId: {
                        "m-1": { tokenCount: 3, allBlockIds: [], activeBlockIds: [1] },
                    },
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
            stats: { pruneTokenCounter: 0, totalPruneTokens: 30 },
            lastUpdated: "2026-01-01T00:00:00.000Z",
        }),
    )
    storage.files.set(
        join(baseDir, "other.json"),
        JSON.stringify({
            stats: { totalPruneTokens: 9, pruneTokenCounter: 0 },
            prune: {
                tools: { p1: 1, p2: 2 },
                messages: {
                    byMessageId: {
                        m1: { tokenCount: 1, allBlockIds: [1], activeBlockIds: [1] },
                    },
                },
            },
        }),
    )
    const baseEntries = [
        { id: "u-1", type: "user", text: "Investigate the cache", time: { created: 1 } },
        {
            id: "a-1",
            type: "assistant",
            content: [{ type: "text", text: "The cache is keyed by session id." }],
            time: { created: 2 },
        },
    ]
    let currentEntries: unknown[] = baseEntries
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [{ action: "compress", resource: "*", effect: "allow" }],
                },
            ],
        ]),
        entries: (id) => (id === sessionID ? currentEntries : []),
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        storage: storage.storage,
        config: memoryConfig(),
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    const io = storage.storage.io!
    const readFile = io.readFile!.bind(io)
    const readdir = io.readdir!.bind(io)
    let loadStarted = false
    let releaseLoad!: () => void
    const loadGate = new Promise<void>((resolve) => {
        releaseLoad = resolve
    })
    io.readFile = async (...args: Parameters<NonNullable<StorageIo["readFile"]>>) => {
        if (args[0] === stateFile && !loadStarted) {
            loadStarted = true
            await loadGate
        }
        return readFile(...args)
    }
    let scanStarted = false
    let scanReleased = false
    let releaseScan!: () => void
    const scanGate = new Promise<void>((resolve) => {
        releaseScan = resolve
    })
    io.readdir = async (...args: Parameters<NonNullable<StorageIo["readdir"]>>) => {
        scanStarted = true
        await scanGate
        scanReleased = true
        return readdir(...args)
    }
    let snapshotPromise: Promise<any> | undefined
    let manualPromise: Promise<any> | undefined
    try {
        snapshotPromise = h.handlers.snapshot!({ sessionID }, rpcCallContext())
        for (let tick = 0; tick < 50 && !loadStarted; tick += 1) {
            await nextTick()
        }
        assert.equal(loadStarted, true, "the snapshot load must start")
        for (let tick = 0; tick < 5; tick += 1) {
            await nextTick()
        }
        assert.equal(
            scanStarted,
            false,
            "the all-time scan must not start before the serialized load completes",
        )

        releaseLoad()
        for (let tick = 0; tick < 50 && !scanStarted; tick += 1) {
            await nextTick()
        }
        assert.equal(scanStarted, true, "the post-serial scan must start once serial work settles")

        currentEntries = [
            ...baseEntries,
            {
                id: "cmp-1",
                type: "compaction",
                status: "completed",
                content: [{ type: "text", text: "Compacted history." }],
                time: { created: 50 },
            },
        ]
        let manualDone = false
        manualPromise = Promise.resolve(
            h.handlers.manual!({ sessionID, enabled: true }, rpcCallContext()),
        ).finally(() => {
            manualDone = true
        })
        for (let tick = 0; tick < 50 && !manualDone; tick += 1) {
            await nextTick()
        }
        assert.equal(
            manualDone,
            true,
            "a queued serial operation must run while the post-serial scan is pending",
        )
        assert.equal(scanReleased, false, "the scan gate must still hold the snapshot report")
        const resetPersisted = JSON.parse(storage.files.get(stateFile)!) as {
            prune: {
                tools: Record<string, unknown>
                messages: { byMessageId: Record<string, unknown> }
            }
            stats: { totalPruneTokens: number }
        }
        assert.equal(resetPersisted.stats.totalPruneTokens, 30)
        assert.deepEqual(resetPersisted.prune.tools, {})
        assert.deepEqual(resetPersisted.prune.messages.byMessageId, {})

        releaseScan()
        const output = await snapshotPromise
        assert.deepEqual(Object.keys(output), ["manualMode", "canCompress", "context", "stats"])
        assert.equal(output.manualMode, false, "snapshot values must come from inside serial")
        assert.deepEqual(Object.keys(output.stats), [
            "sessionTokens",
            "sessionSummaryTokens",
            "sessionTools",
            "sessionMessages",
            "sessionDurationMs",
            "allTime",
        ])
        assert.equal(output.stats.sessionTokens, 30)
        assert.equal(output.stats.sessionSummaryTokens, 0)
        assert.equal(output.stats.sessionTools, 1)
        assert.equal(output.stats.sessionMessages, 1)
        assert.equal(output.stats.sessionDurationMs, 0)
        assert.deepEqual(output.stats.allTime, {
            totalTokens: 39,
            totalTools: 2,
            totalMessages: 1,
            sessionCount: 2,
        })
    } finally {
        releaseLoad()
        releaseScan()
        await snapshotPromise?.catch(() => {})
        await manualPromise?.catch(() => {})
        await cleanup?.()
    }
})

test("cold-fork snapshot scans after the migration save persists inherited totals", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_cold_fork_stats"
    const parentID = "ses_rpc_cold_fork_stats_parent"
    const stateFile = join("/mem/dcp", `${sessionID}.json`)
    const storage = memoryStorage()
    await storage.storage.io!.mkdir!("/mem/dcp", { recursive: true })
    storage.files.set(
        join("/mem/dcp", `${parentID}.json`),
        JSON.stringify({
            manualMode: false,
            prune: {
                tools: { "parent-tool": 1 },
                messages: {
                    byMessageId: {
                        "u-1": { tokenCount: 1, allBlockIds: [], activeBlockIds: [] },
                    },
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
            stats: { pruneTokenCounter: 0, totalPruneTokens: 5 },
            lastUpdated: "2026-01-01T00:00:00.000Z",
        }),
    )
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [{ action: "compress", resource: "*", effect: "allow" }],
                    fork: { sessionID: parentID },
                } as FakeSessionInfo,
            ],
            [
                parentID,
                {
                    id: parentID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [{ action: "compress", resource: "*", effect: "allow" }],
                },
            ],
        ]),
        entries: (id) =>
            id === sessionID || id === parentID
                ? [
                      { id: "u-1", type: "user", text: "hello", time: { created: 1 } },
                      {
                          id: "a-1",
                          type: "assistant",
                          agent: "build",
                          time: { created: 2 },
                          content: [{ type: "text", text: "done" }],
                      },
                  ]
                : [],
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        storage: storage.storage,
        config: memoryConfig(),
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    const io = storage.storage.io!
    const statsLogger = new Logger(false, memoryLogger())
    let snapshotPromise: Promise<any> | undefined
    let releaseWrite: (() => void) | undefined
    try {
        const earlyScan = await loadAllSessionStats(statsLogger, h.storage)
        assert.deepEqual(earlyScan, {
            totalTokens: 5,
            totalTools: 1,
            totalMessages: 1,
            sessionCount: 1,
        })
        assert.equal(storage.files.has(stateFile), false)

        const writeFile = io.writeFile!.bind(io)
        let writeStarted = false
        const writeGate = new Promise<void>((resolve) => {
            releaseWrite = resolve
        })
        io.writeFile = async (...args: Parameters<NonNullable<StorageIo["writeFile"]>>) => {
            if (args[0] === stateFile && !writeStarted) {
                writeStarted = true
                await writeGate
            }
            return writeFile(...args)
        }
        const readdir = io.readdir!.bind(io)
        let scanStarted = false
        io.readdir = async (...args: Parameters<NonNullable<StorageIo["readdir"]>>) => {
            scanStarted = true
            return readdir(...args)
        }
        let snapshotDone = false
        snapshotPromise = h.handlers.snapshot!({ sessionID }, rpcCallContext()).finally(() => {
            snapshotDone = true
        })
        for (let tick = 0; tick < 50 && !writeStarted; tick += 1) {
            await nextTick()
        }
        assert.equal(writeStarted, true, "fork migration must attempt its persistence write")
        for (let tick = 0; tick < 5; tick += 1) {
            await nextTick()
        }
        assert.equal(scanStarted, false, "the scan must wait for the migration save to settle")
        assert.equal(snapshotDone, false)
        assert.equal(storage.files.has(stateFile), false)

        releaseWrite!()
        const output = await snapshotPromise
        assert.equal(scanStarted, true)
        assert.equal(output.stats.sessionTokens, 5)
        assert.deepEqual(output.stats.allTime, {
            totalTokens: 10,
            totalTools: 1,
            totalMessages: 1,
            sessionCount: 2,
        })
        assert.notDeepEqual(output.stats.allTime, earlyScan)
        const correctedScan = await loadAllSessionStats(statsLogger, h.storage)
        assert.deepEqual(output.stats.allTime, correctedScan)
        const stored = JSON.parse(storage.files.get(stateFile)!) as {
            stats: { totalPruneTokens: number }
        }
        assert.equal(stored.stats.totalPruneTokens, 5)
    } finally {
        releaseWrite?.()
        await snapshotPromise?.catch(() => {})
        await cleanup?.()
    }
})

test("setup registers only the status method when config is disabled", async () => {
    const directory = FIXED_RPC_PROJECT
    const config = memoryConfig()
    config.files.set(config.configPath, JSON.stringify({ enabled: false }))
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map(),
        entries: () => [],
        config,
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    assert.equal(cleanup, undefined)
    const status = await h.handlers.status!({}, rpcCallContext())
    assert.equal(status.enabled, false)
})

test("config warnings reach the toast adapter through the scheduled callback", async () => {
    const directory = FIXED_RPC_PROJECT
    const config = memoryConfig()
    config.options.schedule = (callback) => callback()
    config.files.set(config.configPath, JSON.stringify({ unknownDcpKey: true }))
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map(),
        entries: () => [],
        config,
    })
    const warnings: string[] = []
    const originalWarn = console.warn
    console.warn = (...args: unknown[]) => {
        warnings.push(args.map(String).join(" "))
    }
    let cleanup: (() => Promise<void>) | undefined
    try {
        cleanup = (await setup(h.ctx as any, {
            runRegistry: h.runRegistry,
            storage: h.storage,
            lock: h.lock,
            config: h.config.options,
            prompts: h.promptStore,
            logger: h.logger,
        })) as any
        assert.ok(warnings.some((warning) => warning.includes("DCP:")))
    } finally {
        console.warn = originalWarn
        await cleanup?.()
    }
})

test("wire cleaning hooks pass through empty, foreign, and response bodies", async () => {
    const directory = FIXED_RPC_PROJECT
    const hooks = new Map<string, (event: any) => Promise<unknown>>()
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map(),
        entries: () => [],
        hooks,
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        const http = hooks.get("http.response")!
        assert.ok(http)

        const empty = {
            request: { url: "https://api.example/v1/responses" },
            response: new Response(null),
        }
        await http(empty)
        assert.equal(empty.response.body, null)

        const foreign = {
            request: { url: "https://api.example/v1/chat" },
            response: new Response("untouched"),
        }
        await http(foreign)
        assert.equal(await foreign.response.text(), "untouched")

        const responses = {
            request: { url: "https://api.example/v1/responses" },
            response: new Response('data: {"type":"text-delta"}\n\n', {
                headers: { "content-type": "text/event-stream" },
            }),
        }
        await http(responses)
        assert.ok(responses.response instanceof Response)
        assert.match(await responses.response.text(), /data:/)

        const ws = hooks.get("experimental.ws.receive")!
        assert.ok(ws)
        const frame = { frame: "plain-frame" }
        await ws(frame)
        assert.equal(frame.frame, "plain-frame")
    } finally {
        await cleanup!()
    }
})

test("out-of-band hooks isolate worker tools and cache the session classification", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_oob_hook_classification"
    const hooks = new Map<string, (event: any) => Promise<unknown>>()
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [],
                    metadata: { dcpOob: true },
                },
            ],
        ]),
        entries: () => [],
        hooks,
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        const contextHook = hooks.get("context")!
        assert.ok(contextHook)
        const event = {
            sessionID,
            agent: "build",
            model: { providerID: "provider", id: "model" },
            system: [],
            messages: [],
            tools: { compress: {}, dcp_oob_read: {} },
        }
        const lookupsBefore = h.sessionGets()
        const first = { ...event, tools: { ...event.tools } }
        await contextHook(first)
        assert.deepEqual(Object.keys(first.tools), ["dcp_oob_read"])
        assert.equal(h.sessionGets(), lookupsBefore + 1)
        const second = { ...event, tools: { ...event.tools } }
        await contextHook(second)
        assert.deepEqual(Object.keys(second.tools), ["dcp_oob_read"])
        assert.equal(h.sessionGets(), lookupsBefore + 1, "the classification is cached")
    } finally {
        await cleanup!()
    }
})

test("an unknown session falls through out-of-band classification and fails the hook", async () => {
    const directory = FIXED_RPC_PROJECT
    const hooks = new Map<string, (event: any) => Promise<unknown>>()
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map(),
        entries: () => [],
        hooks,
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        await assert.rejects(
            hooks.get("context")!({
                sessionID: "ses_missing_cached",
                agent: "build",
                model: { providerID: "provider", id: "model" },
                system: [],
                messages: [],
                tools: {},
            }),
        )
    } finally {
        await cleanup!()
    }
})

test("the context hook caches native tail messages for later projections", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_v2_native_tail"
    const entries = [{ id: "u-1", type: "user", text: "hello", time: { created: 1 } }]
    const native = [
        { id: "u-1", role: "user", content: [{ type: "text", text: "hello" }] },
        { id: "local-1", role: "assistant", content: [{ type: "text", text: "native tail" }] },
    ]
    const hooks = new Map<string, (event: any) => Promise<unknown>>()
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [],
                },
            ],
        ]),
        entries: (id) => (id === sessionID ? entries : []),
        hooks,
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        await hooks.get("context")!({
            sessionID,
            agent: "build",
            model: { providerID: "provider", id: "model" },
            system: [],
            messages: native,
            tools: {},
        })
        const snapshot = await h.handlers.snapshot!({ sessionID }, rpcCallContext())
        assert.equal(snapshot.canCompress, true)
    } finally {
        await cleanup!()
    }
})

test("the context hook drops the compress tool for a disallowed subagent", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_v2_subagent_hook"
    const hooks = new Map<string, (event: any) => Promise<unknown>>()
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    parentID: "ses_parent",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [],
                },
            ],
        ]),
        entries: () => [],
        hooks,
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        const event = {
            sessionID,
            agent: "build",
            model: { providerID: "provider", id: "model" },
            system: [],
            messages: [],
            tools: { compress: {}, other: {} },
        }
        await hooks.get("context")!(event)
        assert.equal("compress" in event.tools, false)
        assert.ok("other" in event.tools)

        const toolsless = {
            sessionID,
            agent: "build",
            model: { providerID: "provider", id: "model" },
            system: [],
            messages: [],
            tools: undefined,
        }
        await hooks.get("context")!(toolsless)
        assert.equal(toolsless.tools, undefined)

        const snapshot = await h.handlers.snapshot!({ sessionID }, rpcCallContext())
        assert.equal(snapshot.canCompress, false)
    } finally {
        await cleanup!()
    }
})

function askHarness(assertPermission?: (input: any) => Promise<void>) {
    const directory = FIXED_RPC_PROJECT
    const sessionID = `ses_rpc_ask_${Date.now()}`
    const config = memoryConfig()
    config.files.set(config.configPath, JSON.stringify({ compress: { permission: "ask" } }))
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [{ action: "compress", resource: "*", effect: "allow" }],
                },
            ],
        ]),
        entries: (id) =>
            id === sessionID
                ? [
                      { id: "m1", type: "user", text: "hello", time: { created: 1 } },
                      {
                          id: "m2",
                          type: "assistant",
                          time: { created: 2 },
                          content: [{ type: "text", text: "done" }],
                      },
                  ]
                : [],
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        config,
        assertPermission,
    })
    return { h, sessionID }
}

async function withAskHarness(
    assertPermission: ((input: any) => Promise<void>) | undefined,
    run: (harness: ReturnType<typeof askHarness>) => Promise<void>,
) {
    const harness = askHarness(assertPermission)
    const cleanup = await setup(harness.h.ctx as any, {
        runRegistry: harness.h.runRegistry,
        storage: harness.h.storage,
        lock: harness.h.lock,
        config: harness.h.config.options,
        prompts: harness.h.promptStore,
        logger: harness.h.logger,
    })
    try {
        await run(harness)
    } finally {
        await cleanup!()
    }
}

const askInput = {
    topic: "Ask mode",
    content: [{ startId: "@1@", endId: "@2@", summary: "short summary" }],
}

const askContext = (sessionID: string) => ({
    sessionID,
    agent: "build",
    messageID: "msg-ask",
    id: "call-ask" as any,
    progress: async () => {},
})

test("ask mode fails closed when the runtime cannot raise the permission prompt", async () => {
    await withAskHarness(undefined, async ({ h, sessionID }) => {
        const tool = h.tools.get("compress")
        assert.ok(tool)
        await assert.rejects(
            tool.execute(askInput, askContext(sessionID)),
            /requires OpenCode 2.0\.29 or newer/,
        )
    })
})

test("ask mode raises the permission prompt with V2 tool fields", async () => {
    const prompts: any[] = []
    await withAskHarness(
        async (input) => {
            prompts.push(input)
        },
        async ({ h, sessionID }) => {
            const tool = h.tools.get("compress")
            assert.ok(tool)
            const result = await tool.execute(askInput, askContext(sessionID))
            assert.match(result.content, /Compressed 2 messages/)
            assert.equal(prompts.length, 1)
            assert.equal(prompts[0].sessionID, sessionID)
            assert.equal(prompts[0].action, "compress")
            assert.equal(prompts[0].source.messageID, "msg-ask")
            assert.equal(prompts[0].source.id, "call-ask")
        },
    )
})

test("an over-limit compress command announces the out-of-band limits", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_command_over_limit"
    const config = memoryConfig()
    config.files.set(config.configPath, JSON.stringify({ compress: { outOfBand: "ask" } }))
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [{ action: "compress", resource: "*", effect: "allow" }],
                },
            ],
        ]),
        entries: (id) =>
            id === sessionID
                ? [{ id: "m1", type: "user", text: "word ".repeat(200), time: { created: 1 } }]
                : [],
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        models: [{ providerID: "provider", id: "model", limit: { context: 10 } }],
        config,
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        const command = h.commands.get("dcp")
        assert.ok(command)
        await command.execute({
            sessionID,
            prompt: { text: "compress" },
            delivery: "prompt",
        })
        assert.ok(
            h.synthetics.some((text) =>
                text.includes("Normal compression would send an oversized request"),
            ),
        )
    } finally {
        await cleanup!()
    }
})

test("a failing command still reports when the synthetic channel fails", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_command_failure"
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map(),
        entries: () => [],
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        const command = h.commands.get("dcp")
        assert.ok(command)
        h.ctx.session.get = async () => {
            throw "session lookup failed"
        }
        h.ctx.session.synthetic = async () => {
            throw "synthetic failed"
        }
        await command.execute({
            sessionID,
            prompt: { text: "compress" },
            delivery: "prompt",
        })
    } finally {
        await cleanup!()
    }
})

test("a toast notification reaches the V2 client shim", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_rpc_toast_notification"
    const config = memoryConfig()
    config.files.set(
        config.configPath,
        JSON.stringify({ pruneNotification: "minimal", pruneNotificationType: "toast" }),
    )
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [{ action: "compress", resource: "*", effect: "allow" }],
                },
            ],
        ]),
        entries: (id) =>
            id === sessionID
                ? [
                      { id: "m1", type: "user", text: "hello", time: { created: 1 } },
                      {
                          id: "m2",
                          type: "assistant",
                          time: { created: 2 },
                          content: [{ type: "text", text: "done" }],
                      },
                  ]
                : [],
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        config,
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        const tool = h.tools.get("compress")
        assert.ok(tool)
        const result = await tool.execute(askInput, askContext(sessionID))
        assert.match(result.content, /Compressed 2 messages/)
    } finally {
        await cleanup!()
    }
})

test("the context hook removes compress when the session denies it", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_v2_deny_hook"
    const hooks = new Map<string, (event: any) => Promise<unknown>>()
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [{ action: "compress", resource: "*", effect: "deny" }],
                },
            ],
        ]),
        entries: () => [],
        permissions: [{ action: "compress", resource: "*", effect: "deny" }],
        hooks,
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        const event = {
            sessionID,
            agent: "build",
            model: { providerID: "provider", id: "model" },
            system: [],
            messages: [],
            tools: { compress: {}, other: {} },
        }
        await hooks.get("context")!(event)
        assert.equal("compress" in event.tools, false)
        assert.ok("other" in event.tools)
    } finally {
        await cleanup!()
    }
})

function guardHarness(parentID: string | undefined, effect: "allow" | "deny") {
    const directory = FIXED_RPC_PROJECT
    const sessionID = `ses_rpc_guard_${Date.now()}_${effect}`
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    ...(parentID ? { parentID } : {}),
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [{ action: "compress", resource: "*", effect }],
                },
            ],
        ]),
        entries: () => [],
        permissions: [{ action: "compress", resource: "*", effect }],
    })
    return { h, sessionID }
}

async function withGuardHarness(
    parentID: string | undefined,
    effect: "allow" | "deny",
    run: (harness: ReturnType<typeof guardHarness>) => Promise<void>,
) {
    const harness = guardHarness(parentID, effect)
    const cleanup = await setup(harness.h.ctx as any, {
        runRegistry: harness.h.runRegistry,
        storage: harness.h.storage,
        lock: harness.h.lock,
        config: harness.h.config.options,
        prompts: harness.h.promptStore,
        logger: harness.h.logger,
    })
    try {
        await run(harness)
    } finally {
        await cleanup!()
    }
}

test("an in-band compress call is rejected for a disallowed subagent", async () => {
    await withGuardHarness("ses_parent", "allow", async ({ h, sessionID }) => {
        const tool = h.tools.get("compress")
        assert.ok(tool)
        await assert.rejects(
            tool.execute(
                { topic: "Subagent", content: [] },
                {
                    sessionID,
                    agent: "build",
                    messageID: "msg",
                    id: "call" as any,
                    progress: async () => {},
                },
            ),
            /disabled in subagents/,
        )
    })
})

test("an in-band compress call is rejected when the session denies it", async () => {
    await withGuardHarness(undefined, "deny", async ({ h, sessionID }) => {
        const tool = h.tools.get("compress")
        assert.ok(tool)
        await assert.rejects(
            tool.execute(
                { topic: "Denied", content: [] },
                {
                    sessionID,
                    agent: "build",
                    messageID: "msg",
                    id: "call" as any,
                    progress: async () => {},
                },
            ),
            /compression is denied/,
        )
    })
})

test("the agent OOB tool is absent unless explicitly enabled and permitted", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_agent_oob_registration"
    const sessions = new Map([
        [
            sessionID,
            {
                id: sessionID,
                agent: "build",
                model: { providerID: "provider", id: "model" },
                location: { directory, workspaceID: "ws-1" },
                permissions: [],
            },
        ],
    ])
    async function boot(configIo: MemoryConfig) {
        const h = pluginHarness({
            directory,
            workspaceID: "ws-1",
            sessions,
            entries: () => [],
            config: configIo,
        })
        const cleanup = await setup(h.ctx as any, {
            runRegistry: h.runRegistry,
            storage: h.storage,
            lock: h.lock,
            config: h.config.options,
            prompts: h.promptStore,
            logger: h.logger,
        })
        return { h, cleanup }
    }

    const disabled = await boot(memoryConfig())
    try {
        assert.equal(disabled.h.tools.has("compress_oob"), false)
    } finally {
        await disabled.cleanup!()
    }

    const deniedConfig = memoryConfig()
    deniedConfig.files.set(
        deniedConfig.configPath,
        JSON.stringify({ compress: { outOfBandTool: true, permission: "deny" } }),
    )
    const denied = await boot(deniedConfig)
    try {
        assert.equal(
            denied.h.tools.has("compress_oob"),
            false,
            "a config-level deny must not publish the tool",
        )
    } finally {
        await denied.cleanup!()
    }
})

test("the enabled agent OOB tool registers in V2 and explains approval in ask mode", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = "ses_agent_oob_ask"
    const configIo = memoryConfig()
    configIo.files.set(
        configIo.configPath,
        JSON.stringify({ compress: { outOfBandTool: true, outOfBand: "ask" } }),
    )
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [],
                },
            ],
        ]),
        entries: () => [],
        config: configIo,
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        const tool = h.tools.get("compress_oob")
        assert.ok(tool, "the opt-in tool must be registered")
        assert.equal(tool.input.type, "object")
        assert.equal(tool.input.additionalProperties, false)
        assert.equal(tool.input.properties.instruction.type, "string")
        assert.equal(tool.output.type, "string")
        assert.equal(typeof tool.execute, "function")

        const result = await tool.execute(
            { instruction: "focus on tests" },
            {
                sessionID,
                agent: "build",
                messageID: "msg-1",
                id: "call-agent-oob",
                progress: async () => {},
            },
        )
        assert.match(result.output, /requires user approval/)
        assert.match(result.output, /\/dcp-compress --oob/)
        assert.equal(h.lockCalls.acquire, 0, "ask mode must not acquire the OOB lock")
        assert.equal(h.created.length, 0, "ask mode must not create a worker")
    } finally {
        await cleanup!()
    }
})

test("a second dcp.compress RPC request rejects immediately while the first is active", async () => {
    let releaseRun!: () => void
    const runGate = new Promise<void>((resolve) => {
        releaseRun = resolve
    })
    let runStarted!: () => void
    const started = new Promise<void>((resolve) => {
        runStarted = resolve
    })
    let activeRuns = 0
    const h = harness({
        run: async () => {
            activeRuns += 1
            runStarted()
            await runGate
            activeRuns -= 1
            return result()
        },
    })
    let first: Promise<CompressResult | undefined> | undefined
    try {
        first = h.handler(input({ instruction: "first" }), failWith) as Promise<
            CompressResult | undefined
        >
        await started
        const callsBefore = {
            verifyTarget: h.calls.verifyTarget,
            loadPlan: h.calls.loadPlan,
            load: h.calls.load,
            run: h.calls.run,
        }
        const acquiresBefore = h.lockCalls.acquire
        const eventsBefore = h.events.length

        for (const secondInput of [
            input({ instruction: "second" }),
            input({ dryRun: true, instruction: "second dry" }),
        ]) {
            const outcome = await immediateOutcome(
                h.handler(secondInput, failWith) as Promise<Record<string, any>>,
            )
            assert.equal(outcome.kind, "value")
            const rejected = outcome.kind === "value" ? outcome.value : undefined
            assert.equal(failureType(rejected), "alreadyRunning")
            assert.match(rejected!.message, /already running for session/)
            assert.equal(rejected!.data.sessionID, SESSION_ID)
            assert.equal(h.calls.verifyTarget, callsBefore.verifyTarget)
            assert.equal(h.calls.loadPlan, callsBefore.loadPlan)
            assert.equal(h.calls.load, callsBefore.load)
            assert.equal(h.calls.run, callsBefore.run)
            assert.equal(h.lockCalls.acquire, acquiresBefore)
            assert.equal(h.lockCalls.release, 0)
        }
        assert.equal(
            h.events.slice(eventsBefore).some((event) => event.name === "compressError"),
            false,
            "a discarded RPC request must not broadcast compressError",
        )
        assert.equal(activeRuns, 1)

        releaseRun()
        const firstResult = (await first) as CompressResult
        assert.equal(firstResult.stopped, "completed")
        assert.equal(activeRuns, 0)
        assert.equal(h.lockCalls.release, 1)

        const retry = (await h.handler(input({ instruction: "retry" }), failWith)) as CompressResult
        assert.equal(retry.stopped, "completed")
        assert.equal(h.calls.run, callsBefore.run + 1)
    } finally {
        releaseRun()
        await first?.catch(() => {})
    }
})

test("dcp.compress releases its admission after an early preflight failure", async () => {
    let failVerify = true
    const h = harness({
        verifyTarget: async () => {
            if (failVerify) {
                throw new Error("verify exploded")
            }
        },
    })
    const failed = await h.handler(input(), failWith)
    assert.equal(failureType(failed), "runFailed")
    failVerify = false
    const output = (await h.handler(input(), failWith)) as CompressResult
    assert.equal(output.stopped, "completed")
    assert.equal(h.calls.run, 1)
})

test("an in-band compression discards concurrent command, RPC, and compress_oob requests immediately", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = `ses_inband_active_${Date.now()}`
    const otherSessionID = `ses_inband_other_${Date.now()}`
    const entries = [
        { id: "u-1", type: "user", text: "First question", time: { created: 1 } },
        {
            id: "a-1",
            type: "assistant",
            content: [{ type: "text", text: "First answer" }],
            time: { created: 2 },
        },
        { id: "u-2", type: "user", text: "Second question", time: { created: 3 } },
        {
            id: "a-2",
            type: "assistant",
            content: [{ type: "text", text: "Second answer" }],
            time: { created: 4 },
        },
    ]
    const configIo = memoryConfig()
    configIo.files.set(
        configIo.configPath,
        JSON.stringify({ compress: { outOfBandTool: true, outOfBand: "always" } }),
    )
    const sessionRecord = (id: string) => ({
        id,
        agent: "build",
        model: { providerID: "provider", id: "model" },
        location: { directory, workspaceID: "ws-1" },
        permissions: [{ action: "compress", resource: "*", effect: "allow" as const }],
    })
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [sessionID, sessionRecord(sessionID)],
            [otherSessionID, sessionRecord(otherSessionID)],
        ]),
        entries: (id) => (id === sessionID || id === otherSessionID ? entries : []),
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        models: [{ providerID: "provider", id: "model", limit: { context: 200_000 } }],
        config: configIo,
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    const tool = h.tools.get("compress")
    const oobTool = h.tools.get("compress_oob")
    const command = h.commands.get("dcp-compress")
    const host = getV2CommandHost(directory)
    assert.ok(tool, "the in-band compress tool must be registered")
    assert.ok(oobTool, "the opt-in agent OOB tool must be registered")
    assert.ok(command, "the dcp-compress command must be registered")
    assert.ok(host?.runOutOfBand, "the V2 command host must be registered")

    let releaseLoad!: () => void
    const loadGate = new Promise<void>((resolve) => {
        releaseLoad = resolve
    })
    let loadEntered!: () => void
    const loadStarted = new Promise<void>((resolve) => {
        loadEntered = resolve
    })
    const originalGet = h.ctx.session.get
    let gated = false
    h.ctx.session.get = async (input: any) => {
        if (!gated && input.sessionID === sessionID) {
            gated = true
            loadEntered()
            await loadGate
        }
        return originalGet(input)
    }

    const toolCtx = (messageID: string, id: string) => ({
        sessionID,
        agent: "build",
        messageID,
        id,
        progress: async () => {},
        ask: async () => {},
    })
    let first: Promise<any> | undefined
    let snapshot: Promise<any> | undefined
    try {
        first = tool.execute(
            {
                topic: "first exchange",
                content: [
                    {
                        startId: "@1@",
                        endId: "@2@",
                        summary: "Compressed the first exchange.",
                    },
                ],
            },
            toolCtx("a-1", "call-first"),
        )
        await loadStarted
        const sessionGetsBefore = h.sessionGets()
        const agentGetsBefore = h.agentGets()
        const writesBefore = h.memory.writes.length
        const lockAcquireBefore = h.lockCalls.acquire
        const createdBefore = h.created.length

        const secondInBand = await immediateOutcome(
            tool.execute(
                {
                    topic: "second exchange",
                    content: [
                        {
                            startId: "@3@",
                            endId: "@4@",
                            summary: "Compressed the second exchange.",
                        },
                    ],
                },
                toolCtx("a-2", "call-second"),
            ),
        )
        assert.equal(secondInBand.kind, "error")
        assert.match(
            secondInBand.kind === "error" ? String((secondInBand.error as Error).message) : "",
            /already active for this session/,
        )

        const oobAttempt = await immediateOutcome(
            oobTool.execute({ instruction: "oob" }, { ...toolCtx("msg", "call-oob"), sessionID }),
        )
        assert.equal(oobAttempt.kind, "error")
        assert.match(
            oobAttempt.kind === "error" ? String((oobAttempt.error as Error).message) : "",
            /already active for this session/,
        )

        const syntheticsBeforeDiscard = h.synthetics.length
        const eventsBeforeDiscard = h.events.length
        let stalledSyntheticCalls = 0
        h.ctx.session.synthetic = async () => {
            stalledSyntheticCalls += 1
            await new Promise<void>(() => {})
        }
        const rpcAttempt = await immediateOutcome(
            h.handlers.compress!({ sessionID, instruction: "rpc" }, rpcCallContext()) as Promise<
                Record<string, any>
            >,
        )
        assert.equal(rpcAttempt.kind, "value")
        assert.equal(
            rpcAttempt.kind === "value" ? failureType(rpcAttempt.value) : undefined,
            "alreadyRunning",
        )

        const commandAttempt = await immediateOutcome(
            command.execute({
                sessionID,
                prompt: { text: "compress" },
                delivery: "prompt",
            }),
        )
        assert.equal(commandAttempt.kind, "error")
        assert.ok(
            commandAttempt.kind === "error" &&
                commandAttempt.error instanceof CompressionInProgressError,
            "the native command must surface the busy error directly",
        )

        const hostAttempt = await immediateOutcome(
            host.runOutOfBand!({ sessionID, instruction: "host" }),
        )
        assert.equal(hostAttempt.kind, "error")
        assert.ok(
            hostAttempt.kind === "error" && hostAttempt.error instanceof CompressionInProgressError,
            "the delegated command host must surface the busy error directly",
        )
        assert.equal(
            stalledSyntheticCalls,
            0,
            "busy discards must not call or wait for a stalled synthetic channel",
        )
        assert.equal(
            h.synthetics.length,
            syntheticsBeforeDiscard,
            "discarded requests must not write synthetic messages",
        )
        assert.equal(
            h.events.slice(eventsBeforeDiscard).some((event) => event.name === "compressError"),
            false,
            "the discarded RPC request must not broadcast compressError",
        )

        assert.equal(h.sessionGets(), sessionGetsBefore, "discarded requests must not load")
        assert.equal(h.agentGets(), agentGetsBefore, "discarded requests must not resolve agents")
        assert.equal(h.memory.writes.length, writesBefore, "discarded requests must not write")
        assert.equal(h.lockCalls.acquire, lockAcquireBefore, "discarded requests must not lock")
        assert.equal(h.created.length, createdBefore, "discarded requests must not run")
        assert.equal(
            h.synthetics.length,
            syntheticsBeforeDiscard,
            "a discard must not report a command failure or write a notice",
        )

        let snapshotSettled = false
        snapshot = h.handlers.snapshot!({ sessionID }, rpcCallContext()).then((value) => {
            snapshotSettled = true
            return value
        })
        await nextTick()
        assert.equal(
            snapshotSettled,
            false,
            "non-compression serial work must keep waiting behind the active section",
        )

        const otherSessionResult = await tool.execute(
            {
                topic: "other session",
                content: [
                    {
                        startId: "@1@",
                        endId: "@2@",
                        summary: "Compressed the other session.",
                    },
                ],
            },
            {
                ...toolCtx("a-1", "call-other"),
                sessionID: otherSessionID,
            },
        )
        assert.match((otherSessionResult as any).content, /^Compressed/)

        releaseLoad()
        const firstResult = await first
        assert.match((firstResult as any).content, /^Compressed/)
        const snapshotResult = await snapshot
        assert.ok(typeof snapshotResult === "object" && snapshotResult !== null)
        assert.equal(snapshotSettled, true)

        const retry = await tool.execute(
            {
                topic: "second exchange",
                content: [
                    {
                        startId: "@3@",
                        endId: "@4@",
                        summary: "Compressed the second exchange.",
                    },
                ],
            },
            toolCtx("a-2", "call-retry"),
        )
        assert.match((retry as any).content, /^Compressed/)
        assert.equal(h.created.length, 0, "discarded requests never create a compression worker")
        assert.equal(h.lockCalls.acquire, 0, "discarded requests never acquire the OOB lock")
    } finally {
        releaseLoad()
        await first?.catch(() => {})
        await snapshot?.catch(() => {})
        await cleanup?.()
    }
})

test("an active compress_oob discards concurrent compression entry points immediately", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = `ses_oob_active_${Date.now()}`
    const entries = [
        { id: "u1", type: "user", text: "hello", time: { created: 1 } },
        {
            id: "a1",
            type: "assistant",
            agent: "build",
            time: { created: 2 },
            content: [{ type: "text", text: "done" }],
        },
    ]
    const configIo = memoryConfig()
    configIo.files.set(
        configIo.configPath,
        JSON.stringify({ compress: { outOfBandTool: true, outOfBand: "always" } }),
    )
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [{ action: "compress", resource: "*", effect: "allow" }],
                },
            ],
        ]),
        entries: (id) => (id === sessionID ? entries : []),
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        models: [{ providerID: "provider", id: "model", limit: { context: 200_000 } }],
        config: configIo,
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    const oobTool = h.tools.get("compress_oob")
    const inBandTool = h.tools.get("compress")
    const command = h.commands.get("dcp-compress")
    const host = getV2CommandHost(directory)
    assert.ok(oobTool, "the opt-in agent OOB tool must be registered")
    assert.ok(inBandTool, "the in-band compress tool must be registered")
    assert.ok(command, "the dcp-compress command must be registered")
    assert.ok(host?.runOutOfBand, "the V2 command host must be registered")

    let releaseWait!: () => void
    const waitGate = new Promise<void>((resolve) => {
        releaseWait = resolve
    })
    let waitEntered!: () => void
    const waitStarted = new Promise<void>((resolve) => {
        waitEntered = resolve
    })
    h.ctx.session.wait = async () => {
        waitEntered()
        await waitGate
    }
    const toolCtx = {
        sessionID,
        agent: "build",
        messageID: "msg-oob-active",
        id: "call-oob-active",
        progress: async () => {},
        ask: async () => {},
    }
    let active: Promise<any> | undefined
    try {
        active = oobTool.execute({ instruction: "active" }, toolCtx)
        await waitStarted
        assert.equal(h.created.length, 1, "the active OOB run must have created its child")
        const sessionGetsBefore = h.sessionGets()
        const agentGetsBefore = h.agentGets()
        const writesBefore = h.memory.writes.length
        const lockAcquireBefore = h.lockCalls.acquire
        assert.equal(lockAcquireBefore, 1)
        assert.equal(h.lockCalls.release, 0, "the active run still owns the lock")

        const secondOob = await immediateOutcome(
            oobTool.execute({ instruction: "second" }, toolCtx),
        )
        assert.equal(secondOob.kind, "error")
        assert.match(
            secondOob.kind === "error" ? String((secondOob.error as Error).message) : "",
            /already active for this session/,
        )

        const inBandAttempt = await immediateOutcome(
            inBandTool.execute(
                {
                    topic: "in-band",
                    content: [
                        {
                            startId: "@1@",
                            endId: "@2@",
                            summary: "Discarded in-band compression.",
                        },
                    ],
                },
                toolCtx,
            ),
        )
        assert.equal(inBandAttempt.kind, "error")
        assert.match(
            inBandAttempt.kind === "error" ? String((inBandAttempt.error as Error).message) : "",
            /already active for this session/,
        )

        const syntheticsBeforeDiscard = h.synthetics.length
        const eventsBeforeDiscard = h.events.length
        const rpcAttempt = await immediateOutcome(
            h.handlers.compress!({ sessionID, instruction: "rpc" }, rpcCallContext()) as Promise<
                Record<string, any>
            >,
        )
        assert.equal(rpcAttempt.kind, "value")
        assert.equal(
            rpcAttempt.kind === "value" ? failureType(rpcAttempt.value) : undefined,
            "alreadyRunning",
        )

        const commandAttempt = await immediateOutcome(
            command.execute({
                sessionID,
                prompt: { text: "compress" },
                delivery: "prompt",
            }),
        )
        assert.equal(commandAttempt.kind, "error")
        assert.ok(
            commandAttempt.kind === "error" &&
                commandAttempt.error instanceof CompressionInProgressError,
            "the automatic command trigger must surface the busy error directly",
        )

        const hostAttempt = await immediateOutcome(
            host.runOutOfBand!({ sessionID, instruction: "host" }),
        )
        assert.equal(hostAttempt.kind, "error")
        assert.ok(
            hostAttempt.kind === "error" && hostAttempt.error instanceof CompressionInProgressError,
            "the delegated host must surface the busy error directly",
        )
        assert.equal(
            h.synthetics.length,
            syntheticsBeforeDiscard,
            "discarded requests must not write synthetic messages",
        )
        assert.equal(
            h.events.slice(eventsBeforeDiscard).some((event) => event.name === "compressError"),
            false,
            "the discarded RPC request must not broadcast compressError",
        )

        assert.equal(h.sessionGets(), sessionGetsBefore, "discarded requests must not load")
        assert.equal(h.agentGets(), agentGetsBefore, "discarded requests must not resolve agents")
        assert.equal(h.memory.writes.length, writesBefore, "discarded requests must not write")
        assert.equal(h.lockCalls.acquire, lockAcquireBefore, "discarded requests must not lock")
        assert.equal(h.lockCalls.release, 0, "discarded requests must not release the active lock")
        assert.equal(h.created.length, 1, "discarded requests must not start a run")
        assert.equal(
            h.synthetics.length,
            syntheticsBeforeDiscard,
            "a discard must not report a command failure or write a notice",
        )

        releaseWait()
        const output = (await active) as { output: string }
        assert.match(output.output, /Out-of-band compression finished/)
        assert.match(output.output, /stopped:/)
        assert.equal(h.lockCalls.release, 1)
        assert.deepEqual(h.removed, h.created)
        for (let tick = 0; tick < 5; tick += 1) {
            await new Promise((resolve) => setImmediate(resolve))
        }
        assert.equal(h.created.length, 1, "no discarded request may run after completion")
        assert.equal(h.lockCalls.acquire, 1)
    } finally {
        releaseWait()
        await active?.catch(() => {})
        await cleanup?.()
    }
})

test("a replacement plugin setup rejects compress_oob immediately and never spawns a second child", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = `ses_oob_replacement_${Date.now()}`
    const entries = [
        { id: "u1", type: "user", text: "hello", time: { created: 1 } },
        {
            id: "a1",
            type: "assistant",
            agent: "build",
            time: { created: 2 },
            content: [{ type: "text", text: "done" }],
        },
    ]
    const sessions: Map<string, FakeSessionInfo> = new Map([
        [
            sessionID,
            {
                id: sessionID,
                agent: "build",
                model: { providerID: "provider", id: "model" },
                location: { directory, workspaceID: "ws-1" },
                permissions: [{ action: "compress", resource: "*", effect: "allow" }],
            },
        ],
    ])
    const boot = async () => {
        const config = memoryConfig()
        config.files.set(
            config.configPath,
            JSON.stringify({ compress: { outOfBandTool: true, outOfBand: "always" } }),
        )
        const h = pluginHarness({
            directory,
            workspaceID: "ws-1",
            sessions,
            entries: (id) => (id === sessionID ? entries : []),
            permissions: [{ action: "compress", resource: "*", effect: "allow" }],
            models: [{ providerID: "provider", id: "model", limit: { context: 200_000 } }],
            config,
        })
        const dispose = await setup(h.ctx as any, {
            runRegistry: h.runRegistry,
            storage: h.storage,
            lock: h.lock,
            config: h.config.options,
            prompts: h.promptStore,
            logger: h.logger,
        })
        let cleaned = false
        return {
            h,
            cleanup: async () => {
                if (cleaned) return
                cleaned = true
                await dispose?.()
            },
        }
    }
    const first = await boot()
    let releaseWait: () => void = () => {}
    const waitGate = new Promise<void>((resolve) => {
        releaseWait = resolve
    })
    let waitEntered: () => void = () => {}
    const waitStarted = new Promise<void>((resolve) => {
        waitEntered = resolve
    })
    first.h.ctx.session.wait = async () => {
        waitEntered()
        await waitGate
    }
    const toolCtx = {
        sessionID,
        agent: "build",
        messageID: "msg-oob-replacement",
        id: "call-oob-replacement",
        progress: async () => {},
        ask: async () => {},
    }
    let active: Promise<any> | undefined
    let second: Awaited<ReturnType<typeof boot>> | undefined
    try {
        const firstTool = first.h.tools.get("compress_oob")
        assert.ok(firstTool, "the opt-in agent OOB tool must be registered")
        active = firstTool.execute({ instruction: "first" }, toolCtx)
        await waitStarted
        assert.equal(first.h.created.length, 1, "the first setup must own the active child")
        assert.equal(first.h.lockCalls.acquire, 1)
        assert.equal(first.h.lockCalls.release, 0)

        second = await boot()
        const secondTool = second.h.tools.get("compress_oob")
        assert.ok(secondTool, "the replacement setup must register its own compress_oob tool")
        const secondCtx = { ...toolCtx, id: "call-oob-replacement-second" }
        const rejected = await immediateOutcome(
            secondTool.execute({ instruction: "second" }, secondCtx),
        )
        assert.equal(rejected.kind, "error")
        assert.ok(
            rejected.kind === "error" && rejected.error instanceof CompressionInProgressError,
            "a replacement setup must see the older setup's active OOB admission",
        )
        assert.equal(second.h.sessionGets(), 0, "discarded requests must not load the target")
        assert.equal(second.h.agentGets(), 0, "discarded requests must not resolve an agent")
        assert.equal(second.h.lockCalls.acquire, 0, "discarded requests must not acquire the lock")
        assert.equal(second.h.created.length, 0, "discarded requests must not create a child")
        assert.equal(second.h.memory.writes.length, 0, "discarded requests must not write")

        await first.cleanup()
        const afterCleanup = await immediateOutcome(
            secondTool.execute(
                { instruction: "after-cleanup" },
                { ...secondCtx, id: "call-oob-replacement-after-cleanup" },
            ),
        )
        assert.equal(afterCleanup.kind, "error")
        assert.ok(
            afterCleanup.kind === "error" &&
                afterCleanup.error instanceof CompressionInProgressError,
            "cleanup of the older setup must not retire its live OOB admission",
        )
        assert.equal(second.h.created.length, 0)

        releaseWait()
        const result = (await active) as { output: string }
        assert.match(result.output, /Out-of-band compression finished/)
        assert.equal(first.h.created.length, 1)
        assert.equal(first.h.lockCalls.release, 1)
        for (let tick = 0; tick < 5; tick += 1) {
            await nextTick()
        }
        assert.equal(second.h.created.length, 0, "the rejected request must never run later")
        assert.equal(second.h.lockCalls.acquire, 0)

        const retry = (await secondTool.execute(
            { instruction: "retry" },
            { ...secondCtx, id: "call-oob-replacement-retry" },
        )) as { output: string }
        assert.match(retry.output, /Out-of-band compression finished/)
        assert.equal(second.h.created.length, 1)
        assert.equal(second.h.lockCalls.acquire, 1)
        assert.equal(second.h.lockCalls.release, 1)
    } finally {
        releaseWait()
        await active?.catch(() => {})
        await first.cleanup()
        if (second) await second.cleanup()
    }
})

test("a server-restart orphan blocks every compress_oob entry point before lock, load, or child creation", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = `ses_oob_restart_orphan_${Date.now()}`
    const orphanChildID = `child-orphan-${Date.now()}`
    const entries = [
        { id: "u1", type: "user", text: "hello", time: { created: 1 } },
        {
            id: "a1",
            type: "assistant",
            agent: "build",
            time: { created: 2 },
            content: [{ type: "text", text: "done" }],
        },
    ]
    const sessions: Map<string, FakeSessionInfo> = new Map([
        [
            sessionID,
            {
                id: sessionID,
                agent: "build",
                model: { providerID: "provider", id: "model" },
                location: { directory, workspaceID: "ws-1" },
                permissions: [{ action: "compress", resource: "*", effect: "allow" }],
            },
        ],
        [
            orphanChildID,
            {
                id: orphanChildID,
                parentID: sessionID,
                agent: "build",
                model: { providerID: "provider", id: "model" },
                location: { directory, workspaceID: "ws-1" },
                metadata: {
                    dcpOob: true,
                    dcpOobTarget: sessionID,
                    dcpOobRunId: "orphan-run",
                },
            },
        ],
    ])
    const shared = memoryRunRegistry()
    const recordPath = `/mem/runs/${encodeURIComponent(sessionID)}.active.json`
    shared.files.set(
        recordPath,
        JSON.stringify({
            sessionID,
            runId: "orphan-run",
            childSessionID: orphanChildID,
        }),
    )
    const config = memoryConfig()
    config.files.set(
        config.configPath,
        JSON.stringify({ compress: { outOfBandTool: true, outOfBand: "always" } }),
    )
    // A fresh plugin setup after a server restart: the in-process runtime and
    // admission are empty, while the persisted registry and host session
    // record still describe the resumed dcpOob child.
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions,
        entries: (id) => (id === sessionID ? entries : []),
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        models: [{ providerID: "provider", id: "model", limit: { context: 200_000 } }],
        config,
        runRegistry: shared.registry,
    })
    assert.equal(sessions.get(orphanChildID)?.metadata?.dcpOob, true)
    const cleanup = await setup(h.ctx as any, {
        runRegistry: shared.registry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        const tool = h.tools.get("compress_oob")
        assert.ok(tool, "the replacement setup must register compress_oob")
        const toolCtx = {
            sessionID,
            agent: "build",
            messageID: "msg-oob-restart",
            id: "call-oob-restart",
            progress: async () => {},
            ask: async () => {},
        }

        const toolRejected = await immediateOutcome(
            tool.execute({ instruction: "after restart" }, toolCtx),
        )
        assert.equal(toolRejected.kind, "error")
        assert.ok(
            toolRejected.kind === "error" &&
                toolRejected.error instanceof CompressionInProgressError,
            "compress_oob must reject the persisted orphan before admission",
        )
        assert.equal(
            toolRejected.kind === "error" &&
                toolRejected.error instanceof CompressionInProgressError
                ? toolRejected.error.activeRunPath
                : undefined,
            recordPath,
            "the rejection must name the persisted active-run record path",
        )
        assert.ok(
            toolRejected.kind === "error" &&
                toolRejected.error instanceof Error &&
                toolRejected.error.message.includes(recordPath),
        )

        const rpcRejected = await immediateOutcome(
            h.handlers.compress!(
                { sessionID, instruction: "after restart rpc" },
                rpcCallContext(),
            ) as Promise<Record<string, any>>,
        )
        assert.equal(rpcRejected.kind, "value")
        assert.equal(
            rpcRejected.kind === "value" ? failureType(rpcRejected.value) : undefined,
            "alreadyRunning",
        )
        assert.ok(
            rpcRejected.kind === "value" && String(rpcRejected.value!.message).includes(recordPath),
            "the RPC rejection must name the persisted active-run record path",
        )

        const host = getV2CommandHost(directory)
        assert.ok(host?.runOutOfBand)
        await assert.rejects(
            host.runOutOfBand({ sessionID, instruction: "after restart host" }),
            (error: unknown) =>
                error instanceof CompressionInProgressError && error.activeRunPath === recordPath,
        )

        const command = h.commands.get("dcp-compress")
        assert.ok(command, "the replacement setup must register the compression command")
        await assert.rejects(
            command.execute({
                sessionID,
                prompt: { text: "compress --oob" },
                delivery: "prompt",
            }),
            (error: unknown) =>
                error instanceof CompressionInProgressError && error.activeRunPath === recordPath,
        )

        assert.equal(h.sessionGets(), 0, "no entry point may load the target or orphan")
        assert.equal(h.agentGets(), 0, "no entry point may resolve an agent")
        assert.equal(h.lockCalls.acquire, 0, "no entry point may acquire the lock")
        assert.equal(h.lockCalls.release, 0, "no entry point may release a lock")
        assert.equal(h.created.length, 0, "no entry point may spawn another child")
        assert.equal(h.removed.length, 0, "the resumed orphan must not be disturbed")
        assert.equal(h.memory.writes.length, 0, "no entry point may write state")
        assert.equal(h.synthetics.length, 0, "rejections must not emit notices")
        assert.equal(
            h.events.some((event) => event.name === "compressError"),
            false,
            "rejected RPC requests must not broadcast compressError",
        )
        assert.equal(
            shared.files.get(recordPath),
            JSON.stringify({
                sessionID,
                runId: "orphan-run",
                childSessionID: orphanChildID,
            }),
        )
        assert.ok(sessions.has(orphanChildID), "the orphan session record must remain")
    } finally {
        await cleanup?.()
    }
})

test("a command host cooldown rejection releases its compression admission", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = `ses_cmd_host_cooldown_${Date.now()}`
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [{ action: "compress", resource: "*", effect: "allow" }],
                },
            ],
        ]),
        entries: (id) =>
            id === sessionID
                ? [
                      { id: "u1", type: "user", text: "hello", time: { created: 1 } },
                      {
                          id: "a1",
                          type: "assistant",
                          agent: "build",
                          time: { created: 2 },
                          content: [{ type: "text", text: "done" }],
                      },
                  ]
                : [],
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        config: memoryConfig(),
    })
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock: h.lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    try {
        const host = getV2CommandHost(directory)
        assert.ok(host?.runOutOfBand, "the V2 command host must be registered")
        const first = await host.runOutOfBand({ sessionID, instruction: "first" })
        assert.equal(first?.stopped, "completed")
        const second = await host.runOutOfBand({ sessionID, instruction: "first" })
        assert.equal(second, undefined, "the cooldown request must not start a run")
        assert.ok(
            h.synthetics.some((notice) => notice.includes("completed recently")),
            "the cooldown notice must be announced",
        )
        const third = await host.runOutOfBand({ sessionID, instruction: "second" })
        assert.equal(third?.stopped, "completed", "the cooldown must not leak admission")
        assert.equal(h.created.length, 2)
        assert.equal(h.lockCalls.acquire, 2)
        assert.equal(h.lockCalls.release, 2)
    } finally {
        await cleanup?.()
    }
})

test("both manual compression command spellings hold admission across the prompt gap until the tool handoff", async () => {
    const directory = FIXED_RPC_PROJECT
    const entries = [
        { id: "u-1", type: "user", text: "First question", time: { created: 1 } },
        {
            id: "a-1",
            type: "assistant",
            content: [{ type: "text", text: "First answer" }],
            time: { created: 2 },
        },
        { id: "u-2", type: "user", text: "Second question", time: { created: 3 } },
        {
            id: "a-2",
            type: "assistant",
            content: [{ type: "text", text: "Second answer" }],
            time: { created: 4 },
        },
    ]
    const payloads = [
        {
            topic: "first exchange",
            content: [
                {
                    startId: "@1@",
                    endId: "@2@",
                    summary: "Compressed the first exchange.",
                },
            ],
        },
        {
            topic: "second exchange",
            content: [
                {
                    startId: "@3@",
                    endId: "@4@",
                    summary: "Compressed the second exchange.",
                },
            ],
        },
    ]
    const spellings = [
        { name: "dcp", promptText: "compress" },
        { name: "dcp-compress", promptText: "" },
    ] as const
    for (const spelling of spellings) {
        const sessionID = `ses_prompt_gap_${spelling.name}_${Date.now()}`
        const h = pluginHarness({
            directory,
            workspaceID: "ws-1",
            sessions: new Map([
                [
                    sessionID,
                    {
                        id: sessionID,
                        agent: "build",
                        model: { providerID: "provider", id: "model" },
                        location: { directory, workspaceID: "ws-1" },
                        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
                    },
                ],
            ]),
            entries: (id) => (id === sessionID ? entries : []),
            permissions: [{ action: "compress", resource: "*", effect: "allow" }],
            models: [{ providerID: "provider", id: "model", limit: { context: 200_000 } }],
            config: memoryConfig(),
        })
        let releaseWait: () => void = () => {}
        const waitGate = new Promise<void>((resolve) => {
            releaseWait = resolve
        })
        let waitCalls = 0
        h.ctx.session.wait = async () => {
            waitCalls += 1
            await waitGate
        }
        const cleanup = await setup(h.ctx as any, {
            runRegistry: h.runRegistry,
            storage: h.storage,
            lock: h.lock,
            config: h.config.options,
            prompts: h.promptStore,
            logger: h.logger,
        })
        const command = h.commands.get(spelling.name)
        const tool = h.tools.get("compress")
        assert.ok(command, `the ${spelling.name} command must be registered`)
        assert.ok(tool, "the in-band compress tool must be registered")
        const toolCtx = (messageID: string, id: string) => ({
            sessionID,
            agent: "build",
            messageID,
            id,
            progress: async () => {},
            ask: async () => {},
        })
        try {
            await command.execute({
                sessionID,
                prompt: { text: spelling.promptText },
                delivery: "prompt",
            })
            for (let tick = 0; tick < 20 && waitCalls === 0; tick += 1) {
                await new Promise((resolve) => setImmediate(resolve))
            }
            assert.equal(waitCalls, 1, "the accepted prompt must start its turn watcher")
            assert.equal(h.prompts.length, 1, "the manual trigger prompt must be sent")
            assert.equal(h.lockCalls.acquire, 1)
            assert.equal(h.lockCalls.release, 1)

            const sessionGetsBefore = h.sessionGets()
            const agentGetsBefore = h.agentGets()
            const writesBefore = h.memory.writes.length
            const lockAcquireBefore = h.lockCalls.acquire
            const syntheticsBefore = h.synthetics.length
            const eventsBefore = h.events.length

            const secondCommand = await immediateOutcome(
                command.execute({
                    sessionID,
                    prompt: { text: spelling.promptText },
                    delivery: "prompt",
                }),
            )
            assert.equal(secondCommand.kind, "error")
            assert.ok(
                secondCommand.kind === "error" &&
                    secondCommand.error instanceof CompressionInProgressError,
                "a second command during the prompt gap must be discarded immediately",
            )

            const rpcAttempt = await immediateOutcome(
                h.handlers.compress!(
                    { sessionID, dryRun: true, instruction: "gap rpc" },
                    rpcCallContext(),
                ) as Promise<Record<string, any>>,
            )
            assert.equal(rpcAttempt.kind, "value")
            assert.equal(
                rpcAttempt.kind === "value" ? failureType(rpcAttempt.value) : undefined,
                "alreadyRunning",
            )

            const host = getV2CommandHost(directory)
            assert.ok(host?.runOutOfBand, "the V2 command host must be registered")
            const hostAttempt = await immediateOutcome(
                host.runOutOfBand!({ sessionID, instruction: "gap host" }),
            )
            assert.equal(hostAttempt.kind, "error")
            assert.ok(
                hostAttempt.kind === "error" &&
                    hostAttempt.error instanceof CompressionInProgressError,
                "the command host during the prompt gap must be discarded immediately",
            )

            assert.equal(h.synthetics.length, syntheticsBefore)
            assert.equal(
                h.events.slice(eventsBefore).some((event) => event.name === "compressError"),
                false,
                "a discarded RPC request must not broadcast compressError",
            )
            assert.equal(h.sessionGets(), sessionGetsBefore, "discarded requests must not load")
            assert.equal(
                h.agentGets(),
                agentGetsBefore,
                "discarded requests must not resolve agents",
            )
            assert.equal(h.memory.writes.length, writesBefore, "discarded requests must not write")
            assert.equal(
                h.lockCalls.acquire,
                lockAcquireBefore,
                "discarded requests must not acquire the lock",
            )

            const handoff = await tool.execute(payloads[0], toolCtx("a-1", "call-handoff"))
            assert.match((handoff as any).content, /^Compressed/)
            const afterHandoff = await tool.execute(payloads[1], toolCtx("a-2", "call-after-gap"))
            assert.match((afterHandoff as any).content, /^Compressed/)
            assert.equal(
                h.lockCalls.acquire,
                lockAcquireBefore,
                "the in-band handoff and its successor must not acquire the OOB lock",
            )
        } finally {
            releaseWait()
            await cleanup?.()
        }
    }
})

test("a manual command reservation is released on prompt failure, cancellation, or a turn finishing without the tool", async () => {
    const directory = FIXED_RPC_PROJECT
    const entries = [
        { id: "u-1", type: "user", text: "First question", time: { created: 1 } },
        {
            id: "a-1",
            type: "assistant",
            content: [{ type: "text", text: "First answer" }],
            time: { created: 2 },
        },
        { id: "u-2", type: "user", text: "Second question", time: { created: 3 } },
        {
            id: "a-2",
            type: "assistant",
            content: [{ type: "text", text: "Second answer" }],
            time: { created: 4 },
        },
    ]
    const payload = {
        topic: "first exchange",
        content: [
            {
                startId: "@1@",
                endId: "@2@",
                summary: "Compressed the first exchange.",
            },
        ],
    }
    const scenarios = ["prompt-failure", "cancelled", "finished-without-tool"] as const
    for (const scenario of scenarios) {
        const sessionID = `ses_prompt_release_${scenario}_${Date.now()}`
        const h = pluginHarness({
            directory,
            workspaceID: "ws-1",
            sessions: new Map([
                [
                    sessionID,
                    {
                        id: sessionID,
                        agent: "build",
                        model: { providerID: "provider", id: "model" },
                        location: { directory, workspaceID: "ws-1" },
                        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
                    },
                ],
            ]),
            entries: (id) => (id === sessionID ? entries : []),
            permissions: [{ action: "compress", resource: "*", effect: "allow" }],
            models: [{ providerID: "provider", id: "model", limit: { context: 200_000 } }],
            config: memoryConfig(),
        })
        let waitCalls = 0
        let resolveWait: () => void = () => {}
        let rejectWait: (error: Error) => void = () => {}
        const waitGate = new Promise<void>((resolve, reject) => {
            resolveWait = resolve
            rejectWait = reject
        })
        if (scenario === "prompt-failure") {
            h.ctx.session.prompt = async () => {
                throw new Error("prompt rejected")
            }
        } else {
            h.ctx.session.wait = async () => {
                waitCalls += 1
                await waitGate
            }
        }
        const cleanup = await setup(h.ctx as any, {
            runRegistry: h.runRegistry,
            storage: h.storage,
            lock: h.lock,
            config: h.config.options,
            prompts: h.promptStore,
            logger: h.logger,
        })
        const command = h.commands.get("dcp-compress")
        const tool = h.tools.get("compress")
        assert.ok(command)
        assert.ok(tool)
        try {
            await command.execute({
                sessionID,
                prompt: { text: "" },
                delivery: "prompt",
            })
            if (scenario === "prompt-failure") {
                assert.equal(waitCalls, 0, "a rejected prompt must not start a turn watcher")
                assert.ok(
                    h.synthetics.some((notice) => notice.includes("DCP command failed")),
                    "the prompt failure must still use the command failure report",
                )
            } else {
                for (let tick = 0; tick < 20 && waitCalls === 0; tick += 1) {
                    await new Promise((resolve) => setImmediate(resolve))
                }
                assert.equal(waitCalls, 1, "the accepted prompt must start its turn watcher")
                const gapOutcome = await immediateOutcome(
                    h.handlers.compress!(
                        { sessionID, dryRun: true, instruction: "still reserved" },
                        rpcCallContext(),
                    ) as Promise<Record<string, any>>,
                )
                assert.equal(gapOutcome.kind, "value")
                assert.equal(
                    gapOutcome.kind === "value" ? failureType(gapOutcome.value) : undefined,
                    "alreadyRunning",
                    "the reservation must remain until the turn settles",
                )
                if (scenario === "cancelled") {
                    rejectWait(new Error("prompt cancelled"))
                } else {
                    resolveWait()
                }
                await nextTick()
                await nextTick()
            }
            const retry = await tool.execute(payload, {
                sessionID,
                agent: "build",
                messageID: "a-1",
                id: "call-release-retry",
                progress: async () => {},
                ask: async () => {},
            })
            assert.match((retry as any).content, /^Compressed/)
        } finally {
            resolveWait()
            await cleanup?.()
        }
    }
})

test("a failed prompt keeps its slot until lock cleanup settles and cannot hand off to the tool", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = `ses_prompt_failure_lock_cleanup_${Date.now()}`
    const entries = [
        { id: "u-1", type: "user", text: "First question", time: { created: 1 } },
        {
            id: "a-1",
            type: "assistant",
            content: [{ type: "text", text: "First answer" }],
            time: { created: 2 },
        },
        { id: "u-2", type: "user", text: "Second question", time: { created: 3 } },
        {
            id: "a-2",
            type: "assistant",
            content: [{ type: "text", text: "Second answer" }],
            time: { created: 4 },
        },
    ]
    const calls = { acquire: 0, release: 0 }
    let held = false
    let releaseEntered: () => void = () => {}
    const releaseStarted = new Promise<void>((resolve) => {
        releaseEntered = resolve
    })
    let releaseGateResolve: () => void = () => {}
    const releaseGate = new Promise<void>((resolve) => {
        releaseGateResolve = resolve
    })
    const lock: OobSessionLock = {
        directory: "/mem/locks",
        async tryAcquire(id) {
            calls.acquire += 1
            held = true
            const acquiredAt = Date.now()
            return {
                sessionID: id,
                lockPath: `/mem/locks/${id}.lock`,
                metadata: {
                    sessionID: id,
                    runId: "run-prompt-failure",
                    pid: 1,
                    hostname: "host",
                    startedAt: acquiredAt,
                    heartbeatAt: acquiredAt,
                },
                isHeld: () => held,
                freshFor: () => true,
                leaseRemainingMs: () => OOB_LOCK_LEASE_MS,
                heartbeat: async () => true,
                renew: async () => true,
                release: async () => {
                    calls.release += 1
                    releaseEntered()
                    await releaseGate
                    held = false
                },
            }
        },
    }
    const h = pluginHarness({
        directory,
        workspaceID: "ws-1",
        sessions: new Map([
            [
                sessionID,
                {
                    id: sessionID,
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    location: { directory, workspaceID: "ws-1" },
                    permissions: [{ action: "compress", resource: "*", effect: "allow" }],
                },
            ],
        ]),
        entries: (id) => (id === sessionID ? entries : []),
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        models: [{ providerID: "provider", id: "model", limit: { context: 200_000 } }],
        config: memoryConfig(),
        lock,
    })
    h.ctx.session.prompt = async () => {
        throw new Error("prompt rejected")
    }
    const cleanup = await setup(h.ctx as any, {
        runRegistry: h.runRegistry,
        storage: h.storage,
        lock,
        config: h.config.options,
        prompts: h.promptStore,
        logger: h.logger,
    })
    const command = h.commands.get("dcp-compress")
    const tool = h.tools.get("compress")
    assert.ok(command)
    assert.ok(tool)
    let active: Promise<any> | undefined
    try {
        active = command.execute({ sessionID, prompt: { text: "" }, delivery: "prompt" })
        await releaseStarted
        assert.equal(calls.acquire, 1)
        assert.equal(calls.release, 1)

        const sessionGetsBefore = h.sessionGets()
        const writesBefore = h.memory.writes.length
        const syntheticsBefore = h.synthetics.length
        const eventsBefore = h.events.length
        const toolAttempt = await immediateOutcome(
            tool.execute(
                {
                    topic: "first exchange",
                    content: [
                        {
                            startId: "@1@",
                            endId: "@2@",
                            summary: "A failed prompt must not hand off to the tool.",
                        },
                    ],
                },
                {
                    sessionID,
                    agent: "build",
                    messageID: "a-1",
                    id: "call-during-prompt-failure-cleanup",
                    progress: async () => {},
                    ask: async () => {},
                },
            ),
        )
        assert.equal(toolAttempt.kind, "error")
        assert.ok(
            toolAttempt.kind === "error" && toolAttempt.error instanceof CompressionInProgressError,
            "a failed prompt must not leave a tool handoff available during cleanup",
        )
        const rpcAttempt = await immediateOutcome(
            h.handlers.compress!(
                { sessionID, dryRun: true, instruction: "prompt failure cleanup" },
                rpcCallContext(),
            ) as Promise<Record<string, any>>,
        )
        assert.equal(rpcAttempt.kind, "value")
        assert.equal(
            rpcAttempt.kind === "value" ? failureType(rpcAttempt.value) : undefined,
            "alreadyRunning",
        )
        assert.equal(calls.acquire, 1)
        assert.equal(h.sessionGets(), sessionGetsBefore)
        assert.equal(h.memory.writes.length, writesBefore)
        assert.equal(h.synthetics.length, syntheticsBefore)
        assert.equal(
            h.events.slice(eventsBefore).some((event) => event.name === "compressError"),
            false,
        )

        releaseGateResolve()
        await active
        assert.ok(
            h.synthetics.some((notice) => notice.includes("DCP command failed")),
            "the failed prompt is reported after cleanup",
        )
        const retry = await tool.execute(
            {
                topic: "first exchange",
                content: [
                    {
                        startId: "@1@",
                        endId: "@2@",
                        summary: "Compressed after the failed prompt cleanup.",
                    },
                ],
            },
            {
                sessionID,
                agent: "build",
                messageID: "a-1",
                id: "call-after-prompt-failure",
                progress: async () => {},
                ask: async () => {},
            },
        )
        assert.match((retry as any).content, /^Compressed/)
    } finally {
        releaseGateResolve()
        await active?.catch(() => {})
        await cleanup?.()
    }
})

test("a replacement plugin setup shares compression admission with an older in-flight executable", async () => {
    const directory = FIXED_RPC_PROJECT
    const sessionID = `ses_cross_setup_admission_${Date.now()}`
    const entries = [
        { id: "u-1", type: "user", text: "First question", time: { created: 1 } },
        {
            id: "a-1",
            type: "assistant",
            content: [{ type: "text", text: "First answer" }],
            time: { created: 2 },
        },
        { id: "u-2", type: "user", text: "Second question", time: { created: 3 } },
        {
            id: "a-2",
            type: "assistant",
            content: [{ type: "text", text: "Second answer" }],
            time: { created: 4 },
        },
    ]
    const sessions: Map<string, FakeSessionInfo> = new Map([
        [
            sessionID,
            {
                id: sessionID,
                agent: "build",
                model: { providerID: "provider", id: "model" },
                location: { directory, workspaceID: "ws-1" },
                permissions: [{ action: "compress", resource: "*", effect: "allow" }],
            },
        ],
    ])
    const boot = async () => {
        const h = pluginHarness({
            directory,
            workspaceID: "ws-1",
            sessions,
            entries: (id) => (id === sessionID ? entries : []),
            permissions: [{ action: "compress", resource: "*", effect: "allow" }],
            models: [{ providerID: "provider", id: "model", limit: { context: 200_000 } }],
            config: memoryConfig(),
        })
        const cleanup = await setup(h.ctx as any, {
            runRegistry: h.runRegistry,
            storage: h.storage,
            lock: h.lock,
            config: h.config.options,
            prompts: h.promptStore,
            logger: h.logger,
        })
        return {
            h,
            cleanup: async () => {
                await cleanup?.()
            },
        }
    }
    const first = await boot()
    let releaseLoad: () => void = () => {}
    const loadGate = new Promise<void>((resolve) => {
        releaseLoad = resolve
    })
    let loadEntered: () => void = () => {}
    const loadStarted = new Promise<void>((resolve) => {
        loadEntered = resolve
    })
    const originalGet = first.h.ctx.session.get
    let gated = false
    first.h.ctx.session.get = async (input: any) => {
        if (!gated && input.sessionID === sessionID) {
            gated = true
            loadEntered()
            await loadGate
        }
        return originalGet(input)
    }
    const toolCtx = {
        sessionID,
        agent: "build",
        messageID: "a-1",
        id: "call-first-setup",
        progress: async () => {},
        ask: async () => {},
    }
    const payload = {
        topic: "first exchange",
        content: [
            {
                startId: "@1@",
                endId: "@2@",
                summary: "Compressed the first exchange.",
            },
        ],
    }
    let running: Promise<any> | undefined
    let second: Awaited<ReturnType<typeof boot>> | undefined
    try {
        const firstTool = first.h.tools.get("compress")
        assert.ok(firstTool)
        running = firstTool.execute(payload, toolCtx)
        await loadStarted

        second = await boot()
        const secondTool = second.h.tools.get("compress")
        assert.ok(secondTool)
        const secondToolCtx = { ...toolCtx, id: "call-second-setup" }
        const firstDiscard = await immediateOutcome(secondTool.execute(payload, secondToolCtx))
        assert.equal(firstDiscard.kind, "error")
        assert.ok(
            firstDiscard.kind === "error" &&
                firstDiscard.error instanceof CompressionInProgressError,
            "a replacement setup must see the older setup's active admission",
        )
        const rpcDiscard = await immediateOutcome(
            second.h.handlers.compress!(
                { sessionID, dryRun: true, instruction: "replacement" },
                rpcCallContext(),
            ) as Promise<Record<string, any>>,
        )
        assert.equal(rpcDiscard.kind, "value")
        assert.equal(
            rpcDiscard.kind === "value" ? failureType(rpcDiscard.value) : undefined,
            "alreadyRunning",
        )
        assert.equal(second.h.memory.writes.length, 0)
        assert.equal(second.h.lockCalls.acquire, 0)
        assert.equal(
            second.h.events.some((event) => event.name === "compressError"),
            false,
        )

        await first.cleanup()
        const afterCleanup = await immediateOutcome(secondTool.execute(payload, secondToolCtx))
        assert.equal(afterCleanup.kind, "error")
        assert.ok(
            afterCleanup.kind === "error" &&
                afterCleanup.error instanceof CompressionInProgressError,
            "cleanup of the older setup must not retire its live admission",
        )
        assert.equal(second.h.sessionGets?.() ?? 0, 0)

        releaseLoad()
        const result = await running
        assert.match((result as any).content, /^Compressed/)
        const retry = await secondTool.execute(payload, {
            ...secondToolCtx,
            id: "call-retry-setup",
        })
        assert.match((retry as any).content, /^Compressed/)
    } finally {
        releaseLoad()
        await running?.catch(() => {})
        if (second) await second.cleanup()
    }
})

test("command and command host retain admission through deferred lock cleanup and release it when cleanup throws", async () => {
    const directory = FIXED_RPC_PROJECT
    const cases = [
        { entry: "host", failRelease: false },
        { entry: "command", failRelease: false },
        { entry: "host", failRelease: true },
        { entry: "command", failRelease: true },
    ] as const
    for (const testCase of cases) {
        const sessionID = `ses_lock_cleanup_${testCase.entry}_${testCase.failRelease}_${Date.now()}`
        const calls = { acquire: 0, release: 0, acquireWhileHeld: 0 }
        let held = false
        let releaseEntered: () => void = () => {}
        const releaseStarted = new Promise<void>((resolve) => {
            releaseEntered = resolve
        })
        let releaseGateResolve: () => void = () => {}
        const releaseGate = new Promise<void>((resolve) => {
            releaseGateResolve = resolve
        })
        const lock: OobSessionLock = {
            directory: "/mem/locks",
            async tryAcquire(id) {
                calls.acquire += 1
                if (held) {
                    calls.acquireWhileHeld += 1
                    throw new OobLockedError("held", id, `/mem/locks/${id}.lock`)
                }
                held = true
                const acquiredAt = Date.now()
                return {
                    sessionID: id,
                    lockPath: `/mem/locks/${id}.lock`,
                    metadata: {
                        sessionID: id,
                        runId: "run-cleanup",
                        pid: 1,
                        hostname: "host",
                        startedAt: acquiredAt,
                        heartbeatAt: acquiredAt,
                    },
                    isHeld: () => held,
                    freshFor: () => true,
                    leaseRemainingMs: () => OOB_LOCK_LEASE_MS,
                    heartbeat: async () => true,
                    renew: async () => true,
                    release: async () => {
                        calls.release += 1
                        releaseEntered()
                        if (!testCase.failRelease) await releaseGate
                        held = false
                        if (testCase.failRelease && calls.release === 1) {
                            throw new Error("lock release failed")
                        }
                    },
                }
            },
        }
        const h = pluginHarness({
            directory,
            workspaceID: "ws-1",
            sessions: new Map([
                [
                    sessionID,
                    {
                        id: sessionID,
                        agent: "build",
                        model: { providerID: "provider", id: "model" },
                        location: { directory, workspaceID: "ws-1" },
                        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
                    },
                ],
            ]),
            entries: (id) =>
                id === sessionID
                    ? [
                          { id: "u1", type: "user", text: "hello", time: { created: 1 } },
                          {
                              id: "a1",
                              type: "assistant",
                              agent: "build",
                              time: { created: 2 },
                              content: [{ type: "text", text: "done" }],
                          },
                      ]
                    : [],
            permissions: [{ action: "compress", resource: "*", effect: "allow" }],
            config: memoryConfig(),
            lock,
        })
        const cleanup = await setup(h.ctx as any, {
            runRegistry: h.runRegistry,
            storage: h.storage,
            lock,
            config: h.config.options,
            prompts: h.promptStore,
            logger: h.logger,
        })
        const tool = h.tools.get("compress")
        const command = h.commands.get("dcp")
        assert.ok(tool)
        assert.ok(command)
        let active: Promise<any> | undefined
        try {
            const activeRequest =
                testCase.entry === "host"
                    ? (() => {
                          const host = getV2CommandHost(directory)
                          assert.ok(host?.runOutOfBand)
                          return host.runOutOfBand({ sessionID, instruction: "first" })
                      })()
                    : command.execute({
                          sessionID,
                          prompt: { text: "compress --oob" },
                          delivery: "prompt",
                      })
            active = activeRequest
            await releaseStarted
            assert.equal(calls.acquire, 1)
            assert.equal(calls.release, 1, "the real lock release must have been entered")
            if (!testCase.failRelease) {
                const sessionGetsBefore = h.sessionGets()
                const writesBefore = h.memory.writes.length
                const syntheticsBefore = h.synthetics.length
                const eventsBefore = h.events.length

                const inBandAttempt = await immediateOutcome(
                    tool.execute(
                        {
                            topic: "blocked",
                            content: [
                                {
                                    startId: "@1@",
                                    endId: "@2@",
                                    summary: "Must not run while lock cleanup is pending.",
                                },
                            ],
                        },
                        {
                            sessionID,
                            agent: "build",
                            messageID: "a-1",
                            id: "call-during-lock-release",
                            progress: async () => {},
                            ask: async () => {},
                        },
                    ),
                )
                assert.equal(inBandAttempt.kind, "error")
                assert.ok(
                    inBandAttempt.kind === "error" &&
                        inBandAttempt.error instanceof CompressionInProgressError,
                    "in-band admission must stay occupied until lock cleanup settles",
                )
                const rpcAttempt = await immediateOutcome(
                    h.handlers.compress!(
                        { sessionID, dryRun: true, instruction: "pending clean" },
                        rpcCallContext(),
                    ) as Promise<Record<string, any>>,
                )
                assert.equal(rpcAttempt.kind, "value")
                assert.equal(
                    rpcAttempt.kind === "value" ? failureType(rpcAttempt.value) : undefined,
                    "alreadyRunning",
                )
                const commandAttempt = await immediateOutcome(
                    command.execute({
                        sessionID,
                        prompt: { text: "compress" },
                        delivery: "prompt",
                    }),
                )
                assert.equal(commandAttempt.kind, "error")
                assert.ok(
                    commandAttempt.kind === "error" &&
                        commandAttempt.error instanceof CompressionInProgressError,
                )
                assert.equal(calls.acquire, 1, "discarded requests must not probe the lock")
                assert.equal(calls.acquireWhileHeld, 0)
                assert.equal(h.sessionGets(), sessionGetsBefore)
                assert.equal(h.memory.writes.length, writesBefore)
                assert.equal(h.synthetics.length, syntheticsBefore)
                assert.equal(
                    h.events.slice(eventsBefore).some((event) => event.name === "compressError"),
                    false,
                )
                releaseGateResolve()
            }
            if (testCase.failRelease && testCase.entry === "host") {
                await assert.rejects(activeRequest, /lock release failed/)
            } else {
                await activeRequest
            }
            assert.equal(calls.release, 1)
            if (testCase.failRelease) {
                if (testCase.entry === "command") {
                    assert.ok(
                        h.synthetics.some((notice) => notice.includes("DCP command failed")),
                        "a lock cleanup failure is still reported to the command caller",
                    )
                } else {
                    assert.equal(
                        h.synthetics.some((notice) => notice.includes("DCP command failed")),
                        false,
                        "a host cleanup failure propagates without a synthetic report",
                    )
                }
            }
            const retryHost = getV2CommandHost(directory)
            assert.ok(retryHost?.runOutOfBand)
            const retry =
                testCase.entry === "host"
                    ? await retryHost.runOutOfBand({ sessionID, instruction: "retry" })
                    : await (async () => {
                          await command.execute({
                              sessionID,
                              prompt: { text: "compress --oob retry" },
                              delivery: "prompt",
                          })
                          return true
                      })()
            assert.ok(retry, "admission must be released after lock cleanup settles or throws")
            assert.equal(calls.acquire, 2)
            assert.equal(calls.release, 2)
        } finally {
            releaseGateResolve()
            await active?.catch(() => {})
            await cleanup?.()
        }
    }
})
