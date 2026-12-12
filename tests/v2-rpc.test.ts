// Must stay first: points persistence at a throwaway XDG data directory.
import "./helpers/isolate-data-home"
import assert from "node:assert/strict"
import test from "node:test"
import type { PluginConfig } from "../lib/config"
import type {
    OutOfBandAgentInput,
    OutOfBandResult,
    OutOfBandRuntime,
    OutOfBandSessionApi,
    OutOfBandToolHost,
    OobRun,
} from "../lib/compress/oob"
import { OobLockedError, type OobLockHandle, type OobSessionLock } from "../lib/compress/oob-lock"
import { createSessionState, type SessionState, type WithParts } from "../lib/state"
import {
    MAX_TIMEOUT_MINUTES,
    createCompressRpcHandler,
    createHeldLock,
    createOutOfBandRunAdapter,
    createRoundObservingRuntime,
    normalizeTimeoutMinutes,
    safeErrorMessage,
    type CompressEmit,
    type CompressFailureType,
    type CompressRpcDeps,
    type CompressRunInput,
} from "../lib/v2/compress-rpc"
import { rpc, type CompressInput, type CompressResult } from "../lib/v2/rpc"

const SESSION_ID = "ses_rpc_compress"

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
        heartbeat: async () => {
            calls.heartbeat += 1
            return true
        },
        release: async () => {
            calls.release += 1
        },
    }
}

interface HarnessOptions {
    permission?: "ask" | "allow" | "deny"
    configPermission?: "ask" | "allow" | "deny"
    tryAcquire?: (sessionID: string) => Promise<OobLockHandle>
    load?: (sessionID: string) => Promise<{ state: SessionState; messages: WithParts[] }>
    run?: (input: CompressRunInput) => Promise<OutOfBandResult>
    persist?: (state: SessionState) => Promise<void>
    emit?: CompressEmit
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

    const lockCalls: LockCalls = { acquire: 0, release: 0, heartbeat: 0, held: true }
    const held = lockHandle(lockCalls)
    const events: Array<{ name: string; data: unknown }> = []
    const calls = {
        load: 0,
        run: 0,
        persist: 0,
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
        } as PluginConfig,
        load: async (sessionID) => {
            calls.load += 1
            if (options.load) {
                return options.load(sessionID)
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
        persist: async (value) => {
            calls.persist += 1
            if (options.persist) {
                await options.persist(value)
            }
        },
        emit,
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

test("normalizes timeout minutes to a Node-safe positive deadline", () => {
    assert.equal(normalizeTimeoutMinutes(undefined), 30)
    assert.equal(normalizeTimeoutMinutes(Number.NaN), 30)
    assert.equal(normalizeTimeoutMinutes(Number.POSITIVE_INFINITY), 30)
    assert.equal(normalizeTimeoutMinutes(0), 30)
    assert.equal(normalizeTimeoutMinutes(-5), 30)
    assert.equal(normalizeTimeoutMinutes(5), 5)
    assert.equal(normalizeTimeoutMinutes(MAX_TIMEOUT_MINUTES + 10), MAX_TIMEOUT_MINUTES)
})

test("redacts credentials, userinfo, and long errors before streaming them", () => {
    const error = new Error(
        "request to https://user:pass@example.com/v1 failed with token=abc123 and password: hunter2",
    )
    const message = safeErrorMessage(error)
    assert.ok(!message.includes("user:pass"))
    assert.ok(message.includes("https://***@example.com/v1"))
    assert.ok(!message.includes("abc123"))
    assert.ok(!message.includes("hunter2"))
    assert.ok(message.includes("token=***"))
    assert.ok(message.includes("password: ***"))

    assert.equal(safeErrorMessage("plain failure"), "plain failure")
    assert.equal(safeErrorMessage(new Error("x".repeat(1200))).length, 1000)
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
    const observed = createRoundObservingRuntime(runtime, (round) => rounds.push(round))
    assert.equal(observed.runs, runtime.runs)

    const run = {
        targetSessionID: "target",
        childSessionID: "child-1",
        runId: "run-1",
        status: "running",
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
    } as OutOfBandToolHost
    let captured: OutOfBandAgentInput | undefined
    const adapter = createOutOfBandRunAdapter({
        run: async (agentInput) => {
            captured = agentInput
            return result()
        },
        session: {} as OutOfBandSessionApi,
        host,
        runtime,
        directory: "/project",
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
        onRound: (round) => rounds.push(round),
    }

    const output = await adapter(runInput)

    assert.equal(output.stopped, "completed")
    assert.equal(captured?.sessionID, SESSION_ID)
    assert.equal(captured?.directory, "/project")
    assert.equal(captured?.instruction, "go")
    assert.equal(captured?.timeoutMs, 1234)
    assert.equal(captured?.lock, runInput.lock)
    assert.equal(captured?.host.runtime.runs, runtime.runs)

    captured?.host.runtime.register({
        targetSessionID: "target",
        childSessionID: "child-1",
        runId: "run-1",
        status: "running",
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
            assert.equal(runInput.timeoutMs, 30 * 60_000)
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
    assert.equal(h.calls.persist, 1)
    assert.deepEqual(h.calls.created, ["child-1"])
    assert.deepEqual(h.calls.removed, ["child-1"])
    assert.deepEqual(eventNames(h.events), [
        "compressProgress",
        "compressProgress",
        "compressRound",
        "compressRound",
        "compressProgress",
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
    assert.equal((h.events[5]?.data as CompressResult).stopped, "completed")
})

test("dry run returns the plan without a lock, run, or persistence", async () => {
    const h = harness({ permission: "deny" })
    const output = (await h.handler(
        input({ dryRun: true, instruction: "   ", timeoutMinutes: 0 }),
        failWith,
    )) as CompressResult

    assert.equal(output.dryRun, true)
    assert.equal(output.plan?.instruction.includes("Reduce the context"), true)
    assert.equal(output.plan?.timeoutMinutes, 30)
    assert.equal(output.plan?.permission, "deny")
    assert.equal(output.plan?.before, 0)
    assert.equal(h.lockCalls.acquire, 0)
    assert.equal(h.calls.run, 0)
    assert.equal(h.calls.persist, 0)
    assert.deepEqual(eventNames(h.events), ["compressProgress", "compressResult"])
})

test("permission deny and ask fail before the lock is touched", async () => {
    for (const permission of ["deny", "ask"] as const) {
        const h = harness({ permission })
        const output = await h.handler(input(), failWith)

        assert.equal(failureType(output), "permissionDenied")
        assert.equal(h.lockCalls.acquire, 0)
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
    assert.equal(h.calls.run, 0)
    assert.equal(h.calls.persist, 0)
    assert.equal((h.events.at(-1)?.data as { code: string }).code, "already-running")
})

test("a target load failure fails the request before locking", async () => {
    const h = harness({
        load: async () => {
            throw new Error("session lookup failed")
        },
    })
    const output = await h.handler(input(), failWith)

    assert.equal(failureType(output), "runFailed")
    assert.equal(h.calls.load, 1)
    assert.equal(h.lockCalls.acquire, 0)
    assert.equal(h.events.at(-1)?.name, "compressError")
    assert.match((h.events.at(-1)?.data as { message: string }).message, /session lookup/)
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
    assert.match((h.events.at(-1)?.data as { message: string }).message, /lock directory/)
})

test("timeout and budget return partial results instead of errors", async () => {
    for (const stopped of ["timeout", "budget"] as const) {
        const h = harness({
            run: async () => result({ stopped, after: 90 }),
        })
        const output = (await h.handler(input(), failWith)) as CompressResult

        assert.equal(output.stopped, stopped)
        assert.equal(output.after, 90)
        assert.equal(h.calls.persist, 1)
        assert.equal(h.lockCalls.release, 1)
        assert.equal(h.events.at(-1)?.name, "compressResult")
    }
})

test("run failures emit an error and release the lock", async () => {
    const h = harness({
        run: async () => {
            throw new Error("worker exploded")
        },
    })
    const output = await h.handler(input(), failWith)

    assert.equal(failureType(output), "runFailed")
    assert.equal(h.calls.persist, 0)
    assert.equal(h.lockCalls.release, 1)
    assert.equal(h.events.at(-1)?.name, "compressError")
    assert.match((h.events.at(-1)?.data as { message: string }).message, /worker exploded/)
})

test("a lost run lock is reported as already running and the lock is released", async () => {
    const h = harness({
        run: async () => {
            throw new OobLockedError("busy", SESSION_ID, `/locks/${SESSION_ID}.lock`)
        },
    })
    const output = await h.handler(input(), failWith)

    assert.equal(failureType(output), "alreadyRunning")
    assert.equal(h.calls.persist, 0)
    assert.equal(h.lockCalls.release, 1)
    assert.equal((h.events.at(-1)?.data as { code: string }).code, "already-running")
})

test("persistence failures fail the request and release the lock", async () => {
    const h = harness({
        persist: async () => {
            throw new Error("state write failed")
        },
    })
    const output = await h.handler(input({ instruction: "compress it" }), failWith)

    assert.equal(failureType(output), "runFailed")
    assert.equal(h.calls.run, 1)
    assert.equal(h.calls.persist, 1)
    assert.equal(h.lockCalls.release, 1)
    assert.equal(h.events.at(-1)?.name, "compressError")
    assert.match((h.events.at(-1)?.data as { message: string }).message, /state write failed/)
})

test("a failed progress stream never fails the compression", async () => {
    const emitted: string[] = []
    const h = harness({
        emit: async (name) => {
            emitted.push(name)
            if (name === "compressRound") {
                throw new Error("stream dropped")
            }
        },
        run: async (runInput) => {
            await runInput.onRound({ runId: "round-1", childSessionID: "child-1" })
            return result()
        },
    })
    const output = (await h.handler(input(), failWith)) as CompressResult

    assert.equal(output.stopped, "completed")
    assert.deepEqual(emitted, [
        "compressProgress",
        "compressProgress",
        "compressRound",
        "compressProgress",
        "compressResult",
    ])
    assert.equal(h.lockCalls.release, 1)
})
