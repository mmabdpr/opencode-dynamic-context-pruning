import test from "node:test"
import assert from "node:assert/strict"
import { createController } from "../gui/controller.ts"
import type { Activation } from "../gui/controller.ts"
import { buildManualModel, buildPanelViewModel, VERIFY_FAILED_TEXT } from "../gui/model.ts"
import type {
    DcpSnapshot,
    DcpStatus,
    GuiTarget,
    RpcServerLike,
    ServerResponseLike,
} from "../gui/rpc.ts"
import { RPC_MESSAGES } from "../gui/rpc.ts"

type Deferred<T> = {
    promise: Promise<T>
    resolve: (value: T) => void
}

function deferred<T>(): Deferred<T> {
    let resolve!: (value: T) => void
    const promise = new Promise<T>((res) => {
        resolve = res
    })
    return { promise, resolve }
}

type Response = ServerResponseLike<unknown>

function statusJson(enabled = true): DcpStatus {
    return { enabled, version: "4.0.0", commit: "4f87ac8" }
}

function snapshotJson(overrides: Partial<DcpSnapshot> = {}): DcpSnapshot {
    return {
        manualMode: false,
        canCompress: true,
        context: {
            system: 100,
            user: 200,
            assistant: 300,
            tools: 400,
            summaries: 500,
            toolCount: 6,
            toolsInContextCount: 4,
            prunedTokens: 700,
            prunedToolCount: 2,
            prunedMessageCount: 1,
            total: 999,
            reportedTotal: 1200,
            liveTotal: 1500,
            systemKnown: true,
            reportedFresh: true,
        },
        stats: {
            sessionTokens: 700,
            sessionSummaryTokens: 500,
            sessionDurationMs: 2500,
            sessionTools: 2,
            sessionMessages: 1,
            allTime: {
                totalTokens: 9000,
                totalTools: 18,
                totalMessages: 7,
                sessionCount: 3,
            },
        },
        ...overrides,
    }
}

function okStatus(enabled = true): Response {
    return { ok: true, status: 200, json: statusJson(enabled) }
}

function okSnapshot(overrides: Partial<DcpSnapshot> = {}): Response {
    return { ok: true, status: 200, json: snapshotJson(overrides) }
}

function failure(status: number, raw = "raw secret body"): Response {
    return { ok: false, status, text: raw, error: raw }
}

function createFakeServer(initialLive = true): {
    server: RpcServerLike
    calls: Array<{
        rpcId: string
        method: string
        input: unknown
        options: unknown
    }>
    setLive(value: boolean): void
    queue(method: string, response: Response): void
    defer(method: string): Deferred<Response>
} {
    let live = initialLive
    const calls: Array<{
        rpcId: string
        method: string
        input: unknown
        options: unknown
    }> = []
    const queues = new Map<string, Array<Promise<Response>>>()
    const rpcAsync = async <T, TInput>(
        rpcId: string,
        method: string,
        input?: TInput,
        options?: unknown,
    ): Promise<ServerResponseLike<T>> => {
        calls.push({ rpcId, method, input, options })
        const entry = queues.get(method)?.shift()
        if (!entry) {
            throw new Error(`unexpected rpc ${method}`)
        }
        return (await entry) as ServerResponseLike<T>
    }
    const server: RpcServerLike = {
        IsLive: () => live,
        RpcAsync: rpcAsync,
    }
    return {
        server,
        calls,
        setLive: (value) => {
            live = value
        },
        queue: (method, response) => {
            const list = queues.get(method) ?? []
            list.push(Promise.resolve(response))
            queues.set(method, list)
        },
        defer: (method) => {
            const pending = deferred<Response>()
            const list = queues.get(method) ?? []
            list.push(pending.promise)
            queues.set(method, list)
            return pending
        },
    }
}

async function flush(): Promise<void> {
    for (let index = 0; index < 25; index++) {
        await Promise.resolve()
    }
}

const target: GuiTarget = {
    server: "srv-a",
    directory: "/work/project",
    sessionId: "ses_abc",
}

function makeHarness(startNow = 1000): {
    controller: ReturnType<typeof createController>
    fake: ReturnType<typeof createFakeServer>
    notifications: () => number
    advance: (amount: number) => void
    activation: (overrides?: Partial<Activation>) => Activation
} {
    let now = startNow
    let count = 0
    const controller = createController({
        now: () => now,
        onChange: () => {
            count++
        },
    })
    const fake = createFakeServer()
    const activation = (overrides: Partial<Activation> = {}): Activation => ({
        target,
        server: fake.server,
        agentMissing: false,
        ...overrides,
    })
    return {
        controller,
        fake,
        notifications: () => count,
        advance: (amount) => {
            now += amount
        },
        activation,
    }
}

function activationFor(
    fake: ReturnType<typeof createFakeServer>,
    overrides: Partial<GuiTarget> = {},
): Activation {
    return {
        target: { ...target, ...overrides },
        server: fake.server,
        agentMissing: false,
    }
}

test("refresh, reconnect and manual guards are no-ops before a session target", async () => {
    const { controller, fake } = makeHarness()
    assert.equal(controller.getState().phase, "idle")

    await controller.refresh()
    await controller.connectionChanged(true)
    await controller.connectionChanged(false)
    await controller.setManualMode(true)
    assert.deepEqual(fake.calls, [])

    await controller.activate(null)
    const state = controller.getState()
    assert.equal(state.phase, "no-session")
    assert.equal(state.generation, 1)
    assert.equal(state.target, null)
    assert.equal(state.agentMissing, false)
})

test("agentMissing sessions activate without RPC and show the agent guidance", async () => {
    const { controller, fake, activation } = makeHarness()
    await controller.activate(activation({ agentMissing: true }))

    const state = controller.getState()
    assert.equal(state.phase, "idle")
    assert.equal(state.agentMissing, true)
    assert.equal(state.target?.sessionId, "ses_abc")
    assert.equal(state.generation, 1)
    assert.deepEqual(fake.calls, [])
    assert.deepEqual(buildPanelViewModel(state).body, {
        kind: "message",
        tone: "neutral",
        text: "Select an agent to see DCP stats",
    })
    assert.equal(buildPanelViewModel(state).canRefresh, false)

    await controller.refresh()
    await controller.connectionChanged(true)
    await controller.connectionChanged(false)
    assert.deepEqual(fake.calls, [])
    assert.equal(controller.getState().phase, "idle")
})

test("same-target activation after a session gains an agent loads stats", async () => {
    const { controller, fake, activation } = makeHarness()
    await controller.activate(activation({ agentMissing: true }))
    const generation = controller.getState().generation

    fake.queue("status", okStatus())
    fake.queue("snapshot", okSnapshot())
    const loading = controller.activate(activation())
    assert.equal(controller.getState().phase, "loading")
    assert.equal(controller.getState().refreshing, true)
    assert.equal(controller.getState().generation, generation)

    await loading
    assert.equal(controller.getState().phase, "ready")
    assert.equal(controller.getState().snapshot?.context.liveTotal, 1500)
    assert.equal(fake.calls.length, 2)
    assert.deepEqual(fake.calls[0], {
        rpcId: "dcp",
        method: "status",
        input: {},
        options: { server: "srv-a", directory: "/work/project" },
    })
    assert.deepEqual(fake.calls[1], {
        rpcId: "dcp",
        method: "snapshot",
        input: { sessionID: "ses_abc" },
        options: { server: "srv-a", directory: "/work/project" },
    })
})

test("successful activation loads status then snapshot and updates timestamps", async () => {
    const { controller, fake, activation, advance } = makeHarness(5000)
    fake.queue("status", okStatus())
    fake.queue("snapshot", okSnapshot())
    advance(250)

    await controller.activate(activation())
    const state = controller.getState()
    assert.equal(state.phase, "ready")
    assert.equal(state.status?.enabled, true)
    assert.equal(state.snapshot?.manualMode, false)
    assert.equal(state.updatedAt, 5250)
    assert.equal(state.stale, false)
    assert.equal(state.error, null)
    assert.equal(state.refreshing, false)
    assert.equal(state.pendingTrailing, false)
    assert.equal(state.manualPending, false)
    assert.equal(state.manualFailure, null)
})

test("status enabled=false skips snapshot and reports disabled controls", async () => {
    const { controller, fake, activation } = makeHarness(2000)
    fake.queue("status", okStatus(false))

    await controller.activate(activation())
    const state = controller.getState()
    assert.equal(state.phase, "disabled")
    assert.equal(state.status?.enabled, false)
    assert.equal(state.snapshot, null)
    assert.equal(state.updatedAt, 2000)
    assert.equal(state.error, null)
    assert.deepEqual(
        fake.calls.map((call) => call.method),
        ["status"],
    )
    assert.equal(buildPanelViewModel(state).body.kind, "message")
})

test("status failures map errors and keep no snapshot on first load", async () => {
    const { controller, fake, activation } = makeHarness()
    fake.queue("status", failure(404))
    await controller.activate(activation())

    const unavailable = controller.getState()
    assert.equal(unavailable.phase, "error")
    assert.equal(unavailable.error?.kind, "unavailable")
    assert.equal(unavailable.error?.message, RPC_MESSAGES.unavailable)
    assert.equal(unavailable.snapshot, null)
    assert.equal(unavailable.stale, false)
    assert.equal(unavailable.updatedAt, null)

    const other = makeHarness()
    other.fake.queue("status", failure(500))
    await other.controller.activate(other.activation())
    const http = other.controller.getState()
    assert.equal(http.phase, "error")
    assert.equal(http.error?.message, "DCP request failed (HTTP 500).")

    const offline = makeHarness()
    offline.fake.queue("status", { ok: true, status: 0, json: statusJson() })
    await offline.controller.activate(offline.activation())
    const offlineState = offline.controller.getState()
    assert.equal(offlineState.phase, "offline")
    assert.equal(offlineState.error?.kind, "offline")
    assert.equal(offlineState.error?.message, RPC_MESSAGES.offline)
})

test("snapshot failures preserve previous same-target data as stale and disable manual mode", async () => {
    const { controller, fake, activation, advance } = makeHarness(1000)
    fake.queue("status", okStatus())
    fake.queue("snapshot", okSnapshot())
    await controller.activate(activation())
    const readyUpdatedAt = controller.getState().updatedAt
    advance(500)

    fake.queue("status", {
        ok: true,
        status: 200,
        json: { enabled: true, version: "5.0.0", commit: "5555555" },
    })
    fake.queue("snapshot", failure(500))
    await controller.refresh()
    let state = controller.getState()
    assert.equal(state.phase, "error")
    assert.equal(state.error?.kind, "response")
    assert.equal(state.error?.message, "DCP request failed (HTTP 500).")
    assert.equal(state.status?.version, "5.0.0")
    assert.equal(state.snapshot?.context.liveTotal, 1500)
    assert.equal(state.stale, true)
    assert.equal(state.updatedAt, readyUpdatedAt)
    assert.equal(state.manualFailure, null)
    const view = buildPanelViewModel(state)
    assert.equal(view.notice?.text, "DCP request failed (HTTP 500).")
    assert.equal(view.staleLabel?.includes("stale"), true)
    assert.equal(buildManualModel(state, state.snapshot!).disabled, true)

    fake.queue("status", failure(404))
    await controller.refresh()
    state = controller.getState()
    assert.equal(state.phase, "error")
    assert.equal(state.error?.message, RPC_MESSAGES.unavailable)
    assert.equal(state.status?.version, "5.0.0")
    assert.equal(state.snapshot?.context.liveTotal, 1500)
    assert.equal(state.stale, true)

    fake.queue("status", okStatus())
    fake.queue("snapshot", { ok: true, status: 0, json: snapshotJson() })
    await controller.refresh()
    state = controller.getState()
    assert.equal(state.phase, "offline")
    assert.equal(state.error?.message, RPC_MESSAGES.offline)
    assert.equal(state.snapshot?.context.liveTotal, 1500)
    assert.equal(state.stale, true)
})

test("refreshing from an error without a snapshot resets to loading", async () => {
    const { controller, fake, activation } = makeHarness()
    fake.queue("status", failure(404))
    await controller.activate(activation())
    assert.equal(controller.getState().phase, "error")

    const pending = fake.defer("status")
    const refreshing = controller.refresh()
    assert.equal(controller.getState().phase, "loading")
    assert.equal(controller.getState().error, null)
    assert.equal(controller.getState().refreshing, true)
    pending.resolve(okStatus())
    fake.queue("snapshot", okSnapshot())
    await refreshing
    assert.equal(controller.getState().phase, "ready")
    assert.equal(controller.getState().error, null)
})

test("snapshot failure while recovering clears the visible notice on a later success", async () => {
    const { controller, fake, activation } = makeHarness(1000)
    fake.queue("status", okStatus())
    fake.queue("snapshot", okSnapshot())
    await controller.activate(activation())
    fake.queue("status", okStatus())
    fake.queue("snapshot", failure(500))
    await controller.refresh()
    assert.equal(controller.getState().error?.kind, "response")

    const status = fake.defer("status")
    const snapshot = fake.defer("snapshot")
    const pending = controller.refresh()
    assert.equal(controller.getState().phase, "error")
    assert.equal(controller.getState().error?.kind, "response")
    assert.equal(controller.getState().stale, true)
    status.resolve(okStatus())
    await flush()
    assert.equal(controller.getState().phase, "error")
    assert.equal(controller.getState().error?.kind, "response")
    snapshot.resolve(okSnapshot())
    await pending
    assert.equal(controller.getState().phase, "ready")
    assert.equal(controller.getState().error, null)
    assert.equal(controller.getState().stale, false)
})

test("single-flight refresh collapses repeated clicks into one trailing refresh", async () => {
    const { controller, fake, activation, notifications } = makeHarness(1000)
    const firstStatus = fake.defer("status")
    const initial = controller.activate(activation())
    assert.equal(controller.getState().pendingTrailing, false)

    const second = controller.refresh()
    assert.strictEqual(second, initial)
    assert.equal(controller.getState().pendingTrailing, true)
    const notificationsAfterFirstTrailing = notifications()
    const third = controller.refresh()
    assert.strictEqual(third, initial)
    assert.equal(notifications(), notificationsAfterFirstTrailing)

    const firstSnapshot = fake.defer("snapshot")
    firstStatus.resolve(okStatus())
    await flush()
    assert.equal(fake.calls.filter((call) => call.method === "snapshot").length, 1)
    const secondStatus = fake.defer("status")
    const secondSnapshot = fake.defer("snapshot")
    firstSnapshot.resolve(
        okSnapshot({
            stats: {
                sessionTokens: 111,
                sessionSummaryTokens: 10,
                sessionDurationMs: 1000,
                sessionTools: 1,
                sessionMessages: 1,
                allTime: {
                    totalTokens: 111,
                    totalTools: 1,
                    totalMessages: 1,
                    sessionCount: 1,
                },
            },
        }),
    )
    await flush()

    assert.equal(controller.getState().phase, "ready")
    assert.equal(controller.getState().refreshing, true)
    assert.equal(controller.getState().pendingTrailing, false)

    assert.equal(fake.calls.filter((call) => call.method === "status").length, 2)
    secondStatus.resolve(okStatus())
    await flush()
    assert.equal(fake.calls.filter((call) => call.method === "snapshot").length, 2)
    secondSnapshot.resolve(
        okSnapshot({
            stats: {
                sessionTokens: 222,
                sessionSummaryTokens: 20,
                sessionDurationMs: 2000,
                sessionTools: 2,
                sessionMessages: 2,
                allTime: {
                    totalTokens: 222,
                    totalTools: 2,
                    totalMessages: 2,
                    sessionCount: 2,
                },
            },
        }),
    )
    await second
    assert.equal(controller.getState().phase, "ready")
    assert.equal(controller.getState().refreshing, false)
    assert.equal(controller.getState().snapshot?.stats.sessionTokens, 222)
    assert.equal(fake.calls.filter((call) => call.method === "status").length, 2)
    assert.equal(fake.calls.filter((call) => call.method === "snapshot").length, 2)
})

test("switching sessions while status is in flight drops the old response", async () => {
    const { controller, fake, activation } = makeHarness()
    const firstTarget = activationFor(fake, { sessionId: "ses_first" })
    const secondTarget = activationFor(fake, { sessionId: "ses_second", directory: "/work/two" })
    const firstStatus = fake.defer("status")
    const first = controller.activate(firstTarget)
    assert.equal(controller.getState().target?.sessionId, "ses_first")

    const secondStatus = fake.defer("status")
    const second = controller.activate(secondTarget)
    assert.equal(controller.getState().target?.sessionId, "ses_second")
    assert.equal(controller.getState().phase, "loading")
    const secondSnapshot = fake.defer("snapshot")

    firstStatus.resolve(okStatus())
    await flush()
    assert.equal(controller.getState().target?.sessionId, "ses_second")
    assert.equal(controller.getState().phase, "loading")
    assert.equal(controller.getState().snapshot, null)

    secondStatus.resolve(okStatus())
    await flush()
    secondSnapshot.resolve(okSnapshot())
    await second
    assert.equal(controller.getState().phase, "ready")
    assert.equal(controller.getState().target?.sessionId, "ses_second")
    await first
    assert.equal(controller.getState().target?.sessionId, "ses_second")
    assert.equal(fake.calls.filter((call) => call.method === "snapshot").length, 1)
})

test("reversed response order keeps the newer session result and drops the older one", async () => {
    const { controller, fake } = makeHarness()
    const firstTarget = activationFor(fake, { sessionId: "ses_first" })
    const secondTarget = activationFor(fake, { sessionId: "ses_second" })
    const firstStatus = fake.defer("status")
    const first = controller.activate(firstTarget)
    const secondStatus = fake.defer("status")
    const secondSnapshot = fake.defer("snapshot")
    const second = controller.activate(secondTarget)
    assert.equal(fake.calls.filter((call) => call.method === "status").length, 2)

    secondStatus.resolve(okStatus())
    await flush()
    secondSnapshot.resolve(
        okSnapshot({
            stats: {
                sessionTokens: 999,
                sessionSummaryTokens: 0,
                sessionDurationMs: 1,
                sessionTools: 0,
                sessionMessages: 0,
                allTime: { totalTokens: 0, totalTools: 0, totalMessages: 0, sessionCount: 0 },
            },
        }),
    )
    await second
    assert.equal(controller.getState().target?.sessionId, "ses_second")
    assert.equal(controller.getState().snapshot?.stats.sessionTokens, 999)

    firstStatus.resolve(okStatus())
    await first
    assert.equal(controller.getState().target?.sessionId, "ses_second")
    assert.equal(controller.getState().snapshot?.stats.sessionTokens, 999)
    assert.equal(controller.getState().phase, "ready")
    assert.equal(fake.calls.filter((call) => call.method === "snapshot").length, 1)
})

test("switching sessions while snapshot is in flight drops the old snapshot", async () => {
    const { controller, fake, activation } = makeHarness()
    fake.queue("status", okStatus())
    fake.queue("snapshot", okSnapshot())
    await controller.activate(activation())

    const status = fake.defer("status")
    const oldSnapshot = fake.defer("snapshot")
    const refresh = controller.refresh()
    status.resolve(okStatus())
    await flush()
    assert.equal(fake.calls.filter((call) => call.method === "snapshot").length, 2)

    const otherTarget = activationFor(fake, { sessionId: "ses_other" })
    const otherStatus = fake.defer("status")
    const other = controller.activate(otherTarget)
    oldSnapshot.resolve(
        okSnapshot({
            stats: {
                sessionTokens: 777,
                sessionSummaryTokens: 0,
                sessionDurationMs: 1,
                sessionTools: 0,
                sessionMessages: 0,
                allTime: { totalTokens: 0, totalTools: 0, totalMessages: 0, sessionCount: 0 },
            },
        }),
    )
    await refresh
    assert.equal(controller.getState().target?.sessionId, "ses_other")
    assert.equal(controller.getState().phase, "loading")
    assert.equal(controller.getState().snapshot, null)

    const otherSnapshot = fake.defer("snapshot")
    otherStatus.resolve(okStatus())
    await flush()
    otherSnapshot.resolve(okSnapshot())
    await other
    assert.equal(controller.getState().phase, "ready")
    assert.equal(controller.getState().target?.sessionId, "ses_other")
    assert.equal(controller.getState().snapshot?.stats.sessionTokens, 700)
})

test("manual mode awaits explicit write, re-reads snapshot, and updates only after confirmation", async () => {
    const { controller, fake, activation, advance } = makeHarness(1000)
    fake.queue("status", okStatus())
    fake.queue(
        "snapshot",
        okSnapshot({
            manualMode: false,
            canCompress: false,
            blockedReason: "waiting",
        }),
    )
    await controller.activate(activation())
    assert.equal(controller.getState().phase, "ready")

    const write = fake.defer("manual")
    advance(100)
    const pending = controller.setManualMode(true)
    assert.equal(controller.getState().manualPending, true)
    assert.equal(controller.getState().manualFailure, null)
    assert.equal(controller.getState().snapshot?.manualMode, false)
    const pendingView = buildManualModel(controller.getState(), controller.getState().snapshot!)
    assert.equal(pendingView.checked, false)
    assert.equal(pendingView.disabled, true)
    assert.equal(pendingView.pending, true)

    await controller.refresh()
    assert.equal(fake.calls.filter((call) => call.method === "status").length, 1)

    const verify = fake.defer("snapshot")
    write.resolve({ ok: true, status: 200, json: {} })
    await flush()
    advance(100)
    verify.resolve(okSnapshot({ manualMode: true, canCompress: false }))
    await pending
    const state = controller.getState()
    assert.equal(state.phase, "ready")
    assert.equal(state.snapshot?.manualMode, true)
    assert.equal(state.snapshot?.canCompress, false)
    assert.equal(state.manualPending, false)
    assert.equal(state.manualFailure, null)
    assert.equal(state.updatedAt, 1200)
    assert.equal(state.stale, false)
    assert.equal(state.error, null)
    assert.equal(fake.calls.filter((call) => call.method === "manual").length, 1)
    assert.deepEqual(fake.calls[2], {
        rpcId: "dcp",
        method: "manual",
        input: { sessionID: "ses_abc", enabled: true },
        options: { server: "srv-a", directory: "/work/project" },
    })
    assert.equal(fake.calls[3]?.method, "snapshot")
})

test("manual mode can explicitly turn off", async () => {
    const { controller, fake, activation } = makeHarness()
    fake.queue("status", okStatus())
    fake.queue("snapshot", okSnapshot({ manualMode: true }))
    await controller.activate(activation())
    fake.queue("manual", { ok: true, status: 200, json: {} })
    fake.queue("snapshot", okSnapshot({ manualMode: false }))
    await controller.setManualMode(false)
    assert.equal(controller.getState().snapshot?.manualMode, false)
    assert.deepEqual(fake.calls[2]?.input, { sessionID: "ses_abc", enabled: false })
})

test("manual write failure reverts pending switch and reports an inline error", async () => {
    const { controller, fake, activation } = makeHarness()
    fake.queue("status", okStatus())
    fake.queue("snapshot", okSnapshot({ manualMode: false }))
    await controller.activate(activation())

    fake.queue("manual", failure(500))
    const pending = controller.setManualMode(true)
    await pending
    const state = controller.getState()
    assert.equal(state.manualPending, false)
    assert.equal(state.manualFailure?.kind, "rpc")
    assert.equal(
        state.manualFailure?.message,
        "Couldn't update manual mode: DCP request failed (HTTP 500).",
    )
    assert.equal(state.snapshot?.manualMode, false)
    assert.equal(state.phase, "ready")
    assert.equal(fake.calls.filter((call) => call.method === "snapshot").length, 1)

    const view = buildManualModel(state, state.snapshot!)
    assert.equal(view.checked, false)
    assert.equal(view.failure?.tone, "danger")
})

test("manual write success with failed verification keeps the old value and asks to refresh", async () => {
    const { controller, fake, activation } = makeHarness()
    fake.queue("status", okStatus())
    fake.queue("snapshot", okSnapshot({ manualMode: false }))
    await controller.activate(activation())

    fake.queue("manual", { ok: true, status: 200, json: {} })
    fake.queue("snapshot", failure(404))
    await controller.setManualMode(true)
    let state = controller.getState()
    assert.equal(state.manualPending, false)
    assert.equal(state.manualFailure?.kind, "unverified")
    assert.equal(state.manualFailure?.message, VERIFY_FAILED_TEXT)
    assert.equal(state.snapshot?.manualMode, false)
    assert.equal(state.phase, "ready")

    fake.queue("manual", { ok: true, status: 200, json: {} })
    fake.queue("snapshot", okSnapshot({ manualMode: false }))
    await controller.setManualMode(true)
    state = controller.getState()
    assert.equal(state.manualFailure?.kind, "unverified")
    assert.equal(state.manualFailure?.message, VERIFY_FAILED_TEXT)
    assert.equal(state.snapshot?.manualMode, false)
    const view = buildManualModel(state, state.snapshot!)
    assert.equal(view.failure?.tone, "warning")
    assert.equal(view.disabled, false)
})

test("manual mode ignores a write response after the session target changed", async () => {
    const { controller, fake, activation } = makeHarness()
    fake.queue("status", okStatus())
    fake.queue("snapshot", okSnapshot({ manualMode: false }))
    await controller.activate(activation())

    const write = fake.defer("manual")
    const pending = controller.setManualMode(true)
    await controller.connectionChanged(false)
    assert.equal(controller.getState().phase, "offline")
    assert.equal(controller.getState().manualPending, false)
    assert.equal(controller.getState().stale, true)

    write.resolve({ ok: true, status: 200, json: {} })
    await pending
    const state = controller.getState()
    assert.equal(state.phase, "offline")
    assert.equal(state.stale, true)
    assert.equal(state.manualFailure, null)
    assert.equal(state.manualPending, false)
    assert.equal(fake.calls.filter((call) => call.method === "snapshot").length, 1)
})

test("manual mode ignores a verification snapshot after the session target changed", async () => {
    const { controller, fake, activation } = makeHarness()
    fake.queue("status", okStatus())
    fake.queue("snapshot", okSnapshot({ manualMode: false }))
    await controller.activate(activation())

    fake.queue("manual", { ok: true, status: 200, json: {} })
    const verify = fake.defer("snapshot")
    const pending = controller.setManualMode(true)
    await flush()
    const otherStatus = fake.defer("status")
    const other = controller.activate(activationFor(fake, { sessionId: "ses_other" }))
    assert.equal(controller.getState().target?.sessionId, "ses_other")
    verify.resolve(okSnapshot({ manualMode: true }))
    await pending
    const state = controller.getState()
    assert.equal(state.target?.sessionId, "ses_other")
    assert.equal(state.phase, "loading")
    assert.equal(state.snapshot, null)
    assert.equal(state.manualFailure, null)
    otherStatus.resolve(failure(404))
    await other
})

test("connection loss invalidates in-flight work, keeps stale data and reconnect refresh clears it", async () => {
    const { controller, fake, activation, advance } = makeHarness(2000)
    fake.queue("status", okStatus())
    fake.queue("snapshot", okSnapshot())
    await controller.activate(activation())
    controller.setAllTimeOpen(true)
    assert.equal(controller.getState().allTimeOpen, true)
    controller.setAllTimeOpen(false)
    assert.equal(controller.getState().allTimeOpen, false)
    const updatedAt = controller.getState().updatedAt

    const inFlightStatus = fake.defer("status")
    const refresh = controller.refresh()
    advance(100)
    await controller.connectionChanged(false)
    let state = controller.getState()
    assert.equal(state.phase, "offline")
    assert.equal(state.error?.message, RPC_MESSAGES.offline)
    assert.equal(state.stale, true)
    assert.equal(state.snapshot?.context.liveTotal, 1500)
    assert.equal(state.updatedAt, updatedAt)
    assert.equal(state.refreshing, false)
    assert.equal(state.pendingTrailing, false)
    assert.equal(state.manualPending, false)
    assert.equal(state.manualFailure, null)

    inFlightStatus.resolve(okStatus())
    await refresh
    assert.equal(controller.getState().phase, "offline")

    fake.queue("status", okStatus())
    fake.queue("snapshot", okSnapshot())
    advance(100)
    await controller.connectionChanged(true)
    state = controller.getState()
    assert.equal(state.phase, "ready")
    assert.equal(state.stale, false)
    assert.equal(state.error, null)
    assert.equal(state.updatedAt, 2200)
})

test("connection loss without a snapshot reports offline with no stale flag", async () => {
    const { controller, fake, activation } = makeHarness()
    fake.queue("status", okStatus(false))
    await controller.activate(activation())
    assert.equal(controller.getState().phase, "disabled")
    await controller.connectionChanged(false)
    const state = controller.getState()
    assert.equal(state.phase, "offline")
    assert.equal(state.stale, false)
    assert.equal(state.snapshot, null)
    assert.equal(state.updatedAt, null)
    assert.deepEqual(buildPanelViewModel(state).body, {
        kind: "message",
        tone: "danger",
        text: RPC_MESSAGES.offline,
    })
})

test("connection loss while initial status is pending drops the late response", async () => {
    const { controller, fake, activation } = makeHarness()
    const status = fake.defer("status")
    const loading = controller.activate(activation())
    await controller.connectionChanged(false)
    assert.equal(controller.getState().phase, "offline")
    assert.equal(controller.getState().stale, false)

    status.resolve(okStatus())
    await loading
    assert.equal(controller.getState().phase, "offline")
    assert.equal(controller.getState().snapshot, null)
    assert.equal(fake.calls.filter((call) => call.method === "snapshot").length, 0)
})

test("activating another target resets state and calls status for the new target", async () => {
    const { controller, fake, activation } = makeHarness()
    fake.queue("status", okStatus())
    fake.queue("snapshot", okSnapshot())
    await controller.activate(activation())
    controller.setAllTimeOpen(true)

    const other = activationFor(fake, {
        server: "srv-b",
        directory: "/work/other",
        sessionId: "ses_other",
    })
    const otherStatus = fake.defer("status")
    const pending = controller.activate(other)
    const loadingState = controller.getState()
    assert.equal(loadingState.phase, "loading")
    assert.equal(loadingState.snapshot, null)
    assert.equal(loadingState.status, null)
    assert.equal(loadingState.allTimeOpen, false)
    assert.equal(loadingState.generation, 2)

    otherStatus.resolve(okStatus())
    fake.queue("snapshot", okSnapshot())
    await pending
    assert.equal(controller.getState().phase, "ready")
    assert.equal(controller.getState().target?.server, "srv-b")
    assert.deepEqual(fake.calls.at(-2)?.options, {
        server: "srv-b",
        directory: "/work/other",
    })
})

test("onChange fires for loading, data, failure, manual and collapse changes", async () => {
    const { controller, fake, activation, notifications } = makeHarness()
    assert.equal(notifications(), 0)
    fake.queue("status", okStatus())
    fake.queue("snapshot", okSnapshot())
    await controller.activate(activation())
    const afterLoad = notifications()
    assert.ok(afterLoad >= 3)

    controller.setAllTimeOpen(true)
    assert.equal(notifications(), afterLoad + 1)
    fake.queue("status", okStatus())
    fake.queue("snapshot", failure(404))
    await controller.refresh()
    assert.ok(notifications() > afterLoad + 1)
})
