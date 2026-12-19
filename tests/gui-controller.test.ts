import test from "node:test"
import assert from "node:assert/strict"
import { createController, runFailure } from "../gui/controller.ts"
import type { Activation } from "../gui/controller.ts"
import {
    AGENT_WARNING_TEXT,
    buildManualModel,
    buildPanelViewModel,
    DISABLED_TEXT,
    VERIFY_FAILED_TEXT,
} from "../gui/model.ts"
import type {
    CompressFailure,
    CompressPlanPayload,
    CompressResultPayload,
    DcpSnapshot,
    DcpStatus,
    GuiTarget,
    RpcServerLike,
    ServerResponseLike,
} from "../gui/rpc.ts"
import { COMPRESS_PLAN_TIMEOUT_MESSAGE, RPC_MESSAGES } from "../gui/rpc.ts"
import {
    MAX_OOB_TIMEOUT_SECONDS,
    MIN_OOB_TIMEOUT_SECONDS,
    OOB_TIMEOUT_RANGE_MESSAGE,
} from "../gui/oob.ts"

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
    return { ok: true, status: 200, json: { output: statusJson(enabled) } }
}

function okSnapshot(overrides: Partial<DcpSnapshot> = {}): Response {
    return { ok: true, status: 200, json: { output: snapshotJson(overrides) } }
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

test("agentless sessions load stats through their session id and stay read-only", async () => {
    const { controller, fake, activation } = makeHarness()
    fake.queue("status", okStatus())
    fake.queue("snapshot", okSnapshot())
    await controller.activate(activation({ agentMissing: true }))

    const state = controller.getState()
    assert.equal(state.phase, "ready")
    assert.equal(state.agentMissing, true)
    assert.equal(state.target?.sessionId, "ses_abc")
    assert.equal(state.generation, 1)
    assert.equal(state.snapshot?.context.liveTotal, 1500)
    assert.deepEqual(fake.calls, [
        {
            rpcId: "dcp",
            method: "status",
            input: {},
            options: { server: "srv-a", directory: "/work/project" },
        },
        {
            rpcId: "dcp",
            method: "snapshot",
            input: { sessionID: "ses_abc" },
            options: { server: "srv-a", directory: "/work/project" },
        },
    ])

    const view = buildPanelViewModel(state)
    assert.equal(view.body.kind, "data")
    assert.equal(view.agentWarning, AGENT_WARNING_TEXT)
    assert.equal(view.canRefresh, true)
    if (view.body.kind === "data") {
        assert.equal(view.body.manual.disabled, true)
        assert.equal(view.body.oob.canPreview, false)
        assert.equal(view.body.oob.blockedText, "Select an agent to compress out of band.")
    }

    fake.queue("status", okStatus())
    fake.queue("snapshot", okSnapshot({ manualMode: true }))
    await controller.refresh()
    assert.equal(fake.calls.length, 4)
    assert.equal(controller.getState().snapshot?.manualMode, true)

    fake.queue("status", okStatus())
    fake.queue("snapshot", okSnapshot())
    await controller.connectionChanged(true)
    assert.equal(fake.calls.length, 6)
    await controller.connectionChanged(false)
    assert.equal(controller.getState().phase, "offline")
    assert.equal(controller.getState().agentMissing, true)
    assert.equal(buildPanelViewModel(controller.getState()).canRefresh, true)
})

test("same-target activation after a session gains an agent reloads stats without a reset", async () => {
    const { controller, fake, activation } = makeHarness()
    fake.queue("status", okStatus())
    fake.queue("snapshot", okSnapshot())
    await controller.activate(activation({ agentMissing: true }))
    const generation = controller.getState().generation
    assert.equal(controller.getState().agentMissing, true)

    fake.queue("status", okStatus())
    fake.queue("snapshot", okSnapshot({ manualMode: true }))
    const loading = controller.activate(activation())
    assert.equal(controller.getState().phase, "ready")
    assert.equal(controller.getState().refreshing, true)
    assert.equal(controller.getState().generation, generation)

    await loading
    assert.equal(controller.getState().phase, "ready")
    assert.equal(controller.getState().agentMissing, false)
    assert.equal(controller.getState().snapshot?.context.liveTotal, 1500)
    assert.equal(controller.getState().snapshot?.manualMode, true)
    assert.equal(fake.calls.length, 4)
    assert.deepEqual(fake.calls[2], {
        rpcId: "dcp",
        method: "status",
        input: {},
        options: { server: "srv-a", directory: "/work/project" },
    })
    assert.deepEqual(fake.calls[3], {
        rpcId: "dcp",
        method: "snapshot",
        input: { sessionID: "ses_abc" },
        options: { server: "srv-a", directory: "/work/project" },
    })
})

test("agentless activation recovers on refocus and does not leak another session's data", async () => {
    const { controller, fake } = makeHarness()
    const sessionA: Activation = {
        target: { server: "srv-a", directory: "/work/a", sessionId: "ses_a" },
        server: fake.server,
        agentMissing: false,
    }
    const sessionB: Activation = {
        target: { server: "srv-b", directory: "/work/b", sessionId: "ses_b" },
        server: fake.server,
        agentMissing: true,
    }
    const sessionBWithAgent: Activation = {
        ...sessionB,
        agentMissing: false,
    }

    fake.queue("status", okStatus())
    fake.queue("snapshot", okSnapshot({ context: { ...snapshotJson().context, liveTotal: 1111 } }))
    await controller.activate(sessionA)
    assert.equal(controller.getState().snapshot?.context.liveTotal, 1111)

    fake.queue("status", okStatus())
    fake.queue("snapshot", okSnapshot({ context: { ...snapshotJson().context, liveTotal: 2222 } }))
    await controller.activate(sessionB)
    let state = controller.getState()
    assert.equal(state.phase, "ready")
    assert.equal(state.agentMissing, true)
    assert.equal(state.snapshot?.context.liveTotal, 2222)
    assert.equal(state.target?.sessionId, "ses_b")
    assert.equal(
        (fake.calls.at(-1)?.input as { sessionID: string } | undefined)?.sessionID,
        "ses_b",
    )

    fake.queue("status", okStatus())
    fake.queue("snapshot", okSnapshot({ context: { ...snapshotJson().context, liveTotal: 3333 } }))
    await controller.activate(sessionB)
    assert.equal(controller.getState().snapshot?.context.liveTotal, 3333)
    assert.equal(controller.getState().agentMissing, true)
    assert.equal(fake.calls.length, 6)

    fake.queue("status", okStatus())
    fake.queue("snapshot", okSnapshot({ context: { ...snapshotJson().context, liveTotal: 4444 } }))
    await controller.activate(sessionBWithAgent)
    state = controller.getState()
    assert.equal(state.agentMissing, false)
    assert.equal(state.snapshot?.context.liveTotal, 4444)
    assert.equal(buildPanelViewModel(state).agentWarning, null)

    fake.queue("status", okStatus())
    fake.queue("snapshot", okSnapshot({ context: { ...snapshotJson().context, liveTotal: 5555 } }))
    await controller.activate(sessionA)
    state = controller.getState()
    assert.equal(state.target?.sessionId, "ses_a")
    assert.equal(state.agentMissing, false)
    assert.equal(state.snapshot?.context.liveTotal, 5555)
    assert.equal(fake.calls.length, 10)
    assert.equal(
        (fake.calls.at(-1)?.input as { sessionID: string } | undefined)?.sessionID,
        "ses_a",
    )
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

test("the host output envelope drives a ready panel with the version and commit header", async () => {
    const { controller, fake, activation } = makeHarness()
    fake.queue("status", {
        ok: true,
        status: 200,
        json: { output: { enabled: true, version: "4.0.0", commit: "82a1555" } },
    })
    fake.queue("snapshot", { ok: true, status: 200, json: { output: snapshotJson() } })

    await controller.activate(activation())

    const state = controller.getState()
    assert.equal(state.phase, "ready")
    assert.equal(state.status?.enabled, true)
    const view = buildPanelViewModel(state)
    assert.equal(view.header.secondary, "v4.0.0 · 82a1555")
    assert.deepEqual(view.header.badge, { text: "DCP available", tone: "success" })
    assert.equal(view.body.kind, "data")
})

test("the host output envelope keeps an enabled=false status on the disabled panel", async () => {
    const { controller, fake, activation } = makeHarness()
    fake.queue("status", {
        ok: true,
        status: 200,
        json: { output: { enabled: false, version: "4.0.0", commit: "82a1555" } },
    })

    await controller.activate(activation())

    const state = controller.getState()
    assert.equal(state.phase, "disabled")
    assert.equal(state.snapshot, null)
    const view = buildPanelViewModel(state)
    assert.equal(view.header.secondary, "v4.0.0 · 82a1555")
    assert.deepEqual(view.header.badge, { text: "Controls disabled", tone: "warning" })
    assert.equal(view.body.kind, "message")
    if (view.body.kind === "message") {
        assert.equal(view.body.text, DISABLED_TEXT)
        assert.equal(view.body.tone, "warning")
    }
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
    offline.fake.queue("status", { ok: true, status: 0, json: { output: statusJson() } })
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
        json: { output: { enabled: true, version: "5.0.0", commit: "5555555" } },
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
    fake.queue("snapshot", { ok: true, status: 0, json: { output: snapshotJson() } })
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
    write.resolve({ ok: true, status: 200, json: { output: {} } })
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
    fake.queue("manual", { ok: true, status: 200, json: { output: {} } })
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

    fake.queue("manual", { ok: true, status: 200, json: { output: {} } })
    fake.queue("snapshot", failure(404))
    await controller.setManualMode(true)
    let state = controller.getState()
    assert.equal(state.manualPending, false)
    assert.equal(state.manualFailure?.kind, "unverified")
    assert.equal(state.manualFailure?.message, VERIFY_FAILED_TEXT)
    assert.equal(state.snapshot?.manualMode, false)
    assert.equal(state.phase, "ready")

    fake.queue("manual", { ok: true, status: 200, json: { output: {} } })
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

    write.resolve({ ok: true, status: 200, json: { output: {} } })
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

    fake.queue("manual", { ok: true, status: 200, json: { output: {} } })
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

function planJson(overrides: Partial<CompressPlanPayload> = {}): CompressPlanPayload {
    return {
        sessionID: target.sessionId,
        instruction: "Keep the API notes",
        timeoutMinutes: 2,
        permission: "allow",
        before: 12000,
        ...overrides,
    }
}

function dryRunResponse(overrides: Partial<CompressPlanPayload> = {}): Response {
    return {
        ok: true,
        status: 200,
        json: { output: { sessionID: target.sessionId, dryRun: true, plan: planJson(overrides) } },
    }
}

function liveResponse(overrides: Partial<CompressResultPayload> = {}): Response {
    return {
        ok: true,
        status: 200,
        json: {
            output: {
                sessionID: target.sessionId,
                dryRun: false,
                stopped: "completed",
                chunks: 2,
                rounds: 1,
                before: 12000,
                after: 8000,
                ...overrides,
            },
        },
    }
}

function typedError(type: string): Response {
    return {
        ok: false,
        status: 409,
        json: { type, message: "raw server text", data: { sessionID: target.sessionId } },
        text: "raw secret body",
    }
}

async function readyHarness(
    snapshotOverrides: Partial<DcpSnapshot> = {},
): Promise<ReturnType<typeof makeHarness>> {
    const harness = makeHarness()
    harness.fake.queue("status", okStatus())
    harness.fake.queue("snapshot", okSnapshot(snapshotOverrides))
    await harness.controller.activate(harness.activation())
    return harness
}

async function previewedHarness(
    instruction = "  keep notes  ",
    timeout = "120",
    planOverrides: Partial<CompressPlanPayload> = {},
): Promise<ReturnType<typeof makeHarness>> {
    const harness = await readyHarness()
    harness.controller.setOobInputs(instruction, timeout)
    harness.fake.queue("compress", dryRunResponse(planOverrides))
    await harness.controller.previewOob()
    return harness
}

test("OOB preview sends the dry-run payload and resolves the plan for display", async () => {
    const harness = await readyHarness()
    const { controller, fake } = harness
    controller.setOobInputs("  keep notes  ", "120")
    fake.queue("compress", dryRunResponse())

    const pending = controller.previewOob()
    assert.equal(controller.getState().oob.previewPending, true)
    await pending

    const state = controller.getState()
    assert.equal(state.oob.previewPending, false)
    assert.equal(state.oob.inputError, null)
    assert.deepEqual(state.oob.preview, {
        instruction: "Keep the API notes",
        timeoutMinutes: 2,
        permission: "allow",
        before: 12000,
    })
    assert.deepEqual(fake.calls.at(-1), {
        rpcId: "dcp",
        method: "compress",
        input: {
            sessionID: "ses_abc",
            instruction: "keep notes",
            timeoutMinutes: 2,
            dryRun: true,
        },
        options: { server: "srv-a", directory: "/work/project", timeout: 300 },
    })
})

test("OOB preview discards a superseded response so Run stays disabled", async () => {
    const harness = await readyHarness()
    const { controller, fake } = harness
    const pending = fake.defer("compress")
    const preview = controller.previewOob()

    controller.setOobInputs("different instruction", "30")
    pending.resolve(dryRunResponse())
    await preview

    const state = controller.getState()
    assert.equal(state.oob.preview, null)
    assert.equal(state.oob.previewPending, false)
    assert.equal(state.oob.confirmPending, false)
    const body = buildPanelViewModel(state).body
    assert.ok(body.kind === "data")
    assert.equal(body.oob.canRequestRun, false)
    assert.equal(body.oob.canRun, false)

    controller.requestOobRun()
    await controller.runOob()
    const compressCalls = fake.calls.filter((call) => call.method === "compress")
    assert.equal(compressCalls.length, 1)
    assert.equal((compressCalls[0]?.input as { dryRun?: boolean } | undefined)?.dryRun, true)
})

test("OOB preview rejects a plan timeout above the GUI cap without a live run", async () => {
    const harness = await readyHarness()
    const { controller, fake } = harness
    fake.queue("compress", dryRunResponse({ timeoutMinutes: 5 }))

    await controller.previewOob()

    const state = controller.getState()
    assert.equal(state.oob.preview, null)
    assert.deepEqual(state.oob.previewFailure, {
        kind: "preview-failed",
        message: COMPRESS_PLAN_TIMEOUT_MESSAGE,
    })

    controller.requestOobRun()
    await controller.runOob()
    const compressCalls = fake.calls.filter((call) => call.method === "compress")
    assert.equal(compressCalls.length, 1)
    assert.equal((compressCalls[0]?.input as { dryRun?: boolean } | undefined)?.dryRun, true)
})

test("OOB confirmation is an explicit step after a preview", async () => {
    const harness = await previewedHarness()
    const beforeConfirm = harness.notifications()

    harness.controller.requestOobRun()

    assert.equal(harness.controller.getState().oob.confirmPending, true)
    assert.ok(harness.notifications() > beforeConfirm)
})

test("OOB dismisses a pending confirmation without running", async () => {
    const harness = await previewedHarness()
    harness.controller.requestOobRun()

    harness.controller.cancelOobConfirm()

    const state = harness.controller.getState()
    assert.equal(state.oob.confirmPending, false)
    assert.equal(state.oob.preview !== null, true)
    assert.equal(harness.fake.calls.filter((call) => call.method === "compress").length, 1)
})

test("OOB identical input edits keep the preview and confirmation", async () => {
    const harness = await previewedHarness()
    harness.controller.requestOobRun()
    const confirmed = harness.notifications()

    harness.controller.setOobInputs("  keep notes  ", "120")

    const state = harness.controller.getState()
    assert.equal(harness.notifications(), confirmed)
    assert.equal(state.oob.preview !== null, true)
    assert.equal(state.oob.confirmPending, true)
})

test("OOB input changes invalidate a pending confirmation", async () => {
    const harness = await previewedHarness()
    harness.controller.requestOobRun()
    assert.equal(harness.controller.getState().oob.confirmPending, true)

    harness.controller.setOobInputs("changed", "120")

    const state = harness.controller.getState()
    assert.equal(state.oob.preview, null)
    assert.equal(state.oob.confirmPending, false)
})

test("OOB preview rejects an out-of-range timeout without an RPC", async () => {
    const harness = await readyHarness()
    const callsBefore = harness.fake.calls.length
    harness.controller.setOobInputs("", "0")

    await harness.controller.previewOob()

    const state = harness.controller.getState()
    assert.equal(state.oob.inputError, OOB_TIMEOUT_RANGE_MESSAGE)
    assert.equal(
        state.oob.inputError,
        `Enter a whole number of seconds from ${MIN_OOB_TIMEOUT_SECONDS} to ${MAX_OOB_TIMEOUT_SECONDS}.`,
    )
    assert.equal(state.oob.preview, null)
    assert.equal(harness.fake.calls.length, callsBefore)
})

test("OOB preview is a no-op before a ready session or while compression is blocked", async () => {
    const idle = makeHarness()
    await idle.controller.previewOob()
    assert.deepEqual(idle.fake.calls, [])

    const blocked = await readyHarness({ canCompress: false, blockedReason: "waiting" })
    const callsBefore = blocked.fake.calls.length
    await blocked.controller.previewOob()
    assert.equal(blocked.fake.calls.length, callsBefore)
    assert.equal(blocked.controller.getState().oob.preview, null)
})

test("OOB preview maps typed and transport failures to distinct preview state", async () => {
    const expected = [
        ["permissionDenied", "permission-denied"],
        ["alreadyRunning", "already-running"],
        ["runFailed", "run-failed"],
    ] as const
    for (const [type, kind] of expected) {
        const harness = await readyHarness()
        harness.fake.queue("compress", typedError(type))
        await harness.controller.previewOob()
        assert.equal(harness.controller.getState().oob.previewFailure?.kind, kind)
    }

    const generic = await readyHarness()
    generic.fake.queue("compress", failure(500))
    await generic.controller.previewOob()
    assert.deepEqual(generic.controller.getState().oob.previewFailure, {
        kind: "preview-failed",
        message: "DCP request failed (HTTP 500).",
    })

    const offline = await readyHarness()
    offline.fake.setLive(false)
    await offline.controller.previewOob()
    assert.deepEqual(offline.controller.getState().oob.previewFailure, {
        kind: "preview-failed",
        message: RPC_MESSAGES.offline,
    })
})

test("OOB preview responses from a replaced session are discarded", async () => {
    const harness = await readyHarness()
    const pending = harness.fake.defer("compress")
    const preview = harness.controller.previewOob()

    await harness.controller.activate(null)
    pending.resolve(dryRunResponse())
    await preview

    const state = harness.controller.getState()
    assert.equal(state.phase, "no-session")
    assert.equal(state.oob.preview, null)
    assert.equal(state.oob.previewPending, false)
})

test("OOB run requires a preview, permission allow and explicit confirmation", async () => {
    const harness = await readyHarness()
    const { controller, fake } = harness
    const compressCalls = () => fake.calls.filter((call) => call.method === "compress")

    await controller.runOob()
    assert.equal(compressCalls().length, 0)

    controller.setOobInputs("", "120")
    fake.queue("compress", dryRunResponse({ permission: "ask" }))
    await controller.previewOob()
    controller.requestOobRun()
    assert.equal(controller.getState().oob.confirmPending, false)
    await controller.runOob()
    assert.equal(compressCalls().length, 1)

    const allow = await previewedHarness()
    const beforeCancel = allow.notifications()
    allow.controller.cancelOobConfirm()
    assert.equal(allow.notifications(), beforeCancel)
    await allow.controller.runOob()
    assert.equal(allow.fake.calls.filter((call) => call.method === "compress").length, 1)
})

test("OOB run reports before/after/delta and refreshes the snapshot separately", async () => {
    const harness = await previewedHarness()
    const { controller, fake } = harness
    controller.requestOobRun()
    fake.queue("compress", liveResponse())
    fake.queue("status", okStatus())
    fake.queue("snapshot", okSnapshot({ context: { ...snapshotJson().context, liveTotal: 7000 } }))

    await controller.runOob()

    const state = controller.getState()
    assert.deepEqual(state.oob.result, {
        stopped: "completed",
        before: 12000,
        after: 8000,
        chunks: 2,
        rounds: 1,
    })
    assert.equal(state.oob.runPending, false)
    assert.equal(state.oob.preview, null)
    assert.equal(state.oob.failure, null)
    assert.equal(state.snapshot?.context.liveTotal, 7000)
    const methods = fake.calls.map((call) => call.method)
    assert.deepEqual(methods.slice(-3), ["compress", "status", "snapshot"])
    assert.deepEqual(fake.calls.at(-3)?.input, {
        sessionID: "ses_abc",
        instruction: "Keep the API notes",
        timeoutMinutes: 2,
        dryRun: false,
    })

    const optional = await previewedHarness()
    optional.controller.requestOobRun()
    optional.fake.queue(
        "compress",
        liveResponse({ chunks: undefined, rounds: undefined, stopped: "timeout" }),
    )
    optional.fake.queue("status", okStatus())
    optional.fake.queue("snapshot", okSnapshot())
    await optional.controller.runOob()
    assert.deepEqual(optional.controller.getState().oob.result, {
        stopped: "timeout",
        before: 12000,
        after: 8000,
        chunks: null,
        rounds: null,
    })
})

test("OOB typed run failures are distinct and never retried or queued", async () => {
    const expected = [
        ["permissionDenied", "permission-denied"],
        ["alreadyRunning", "already-running"],
        ["runFailed", "run-failed"],
    ] as const
    for (const [type, kind] of expected) {
        const harness = await previewedHarness()
        harness.controller.requestOobRun()
        harness.fake.queue("compress", typedError(type))
        harness.fake.queue("status", okStatus())
        harness.fake.queue("snapshot", okSnapshot())

        await harness.controller.runOob()

        const state = harness.controller.getState()
        assert.equal(state.oob.failure?.kind, kind)
        assert.equal(state.oob.runPending, false)
        assert.equal(state.oob.preview, null)
        assert.equal(harness.fake.calls.filter((call) => call.method === "compress").length, 2)
    }
})

test("OOB run failures before sending report not started; lost responses are unknown", async () => {
    const offline = await previewedHarness()
    offline.fake.setLive(false)
    offline.controller.requestOobRun()
    await offline.controller.runOob()
    assert.deepEqual(offline.controller.getState().oob.failure, {
        kind: "not-started",
        message: "OpenCode server is offline. Compression did not start.",
    })

    const unavailable = await previewedHarness()
    unavailable.controller.requestOobRun()
    unavailable.fake.queue("compress", { ok: false, status: 404, text: "not found" })
    unavailable.fake.queue("status", okStatus())
    unavailable.fake.queue("snapshot", okSnapshot())
    await unavailable.controller.runOob()
    assert.deepEqual(unavailable.controller.getState().oob.failure, {
        kind: "not-started",
        message: "Compression did not start: DCP server plugin not loaded",
    })

    const lostStatus = await previewedHarness()
    lostStatus.controller.requestOobRun()
    lostStatus.fake.queue("compress", { ok: true, status: 0, json: { output: {} } })
    lostStatus.fake.queue("status", okStatus())
    lostStatus.fake.queue("snapshot", okSnapshot())
    await lostStatus.controller.runOob()
    assert.equal(lostStatus.controller.getState().oob.failure?.kind, "unknown-outcome")

    const thrown = await previewedHarness()
    thrown.controller.requestOobRun()
    await thrown.controller.runOob()
    assert.equal(thrown.controller.getState().oob.failure?.kind, "unknown-outcome")

    const untyped = await previewedHarness()
    untyped.controller.requestOobRun()
    untyped.fake.queue("compress", { ok: false, status: 500, text: "secret" })
    untyped.fake.queue("status", okStatus())
    untyped.fake.queue("snapshot", okSnapshot())
    await untyped.controller.runOob()
    assert.equal(untyped.controller.getState().oob.failure?.kind, "unknown-outcome")

    const invalid = await previewedHarness()
    invalid.controller.requestOobRun()
    invalid.fake.queue("compress", { ok: true, status: 200, json: { output: { dryRun: false } } })
    invalid.fake.queue("status", okStatus())
    invalid.fake.queue("snapshot", okSnapshot())
    await invalid.controller.runOob()
    assert.equal(invalid.controller.getState().oob.failure?.kind, "unknown-outcome")
    assert.match(
        invalid.controller.getState().oob.failure?.message ?? "",
        /will not retry or resubmit/,
    )
})

test("an unsent invalid run failure maps to not-started instead of unknown outcome", () => {
    const failure: CompressFailure = {
        ok: false,
        kind: "invalid",
        message: COMPRESS_PLAN_TIMEOUT_MESSAGE,
        sent: false,
    }

    const mapped = runFailure(failure)

    assert.deepEqual(mapped, {
        kind: "not-started",
        message: `${COMPRESS_PLAN_TIMEOUT_MESSAGE} Compression did not start.`,
    })
})

test("a preview receiving a live result clears pending state without reading a plan", async () => {
    const harness = await readyHarness()
    const { controller, fake } = harness
    fake.queue("compress", liveResponse())

    await controller.previewOob()

    const state = controller.getState()
    assert.equal(state.oob.previewPending, false)
    assert.equal(state.oob.preview, null)
    assert.deepEqual(state.oob.previewFailure, {
        kind: "preview-failed",
        message: RPC_MESSAGES.invalid,
    })
    const body = buildPanelViewModel(state).body
    assert.ok(body.kind === "data")
    assert.equal(body.oob.canRequestRun, false)
    assert.equal(body.oob.canRun, false)
})

test("a live run receiving a dry result shows an invalid response and never fabricates numbers", async () => {
    const harness = await previewedHarness()
    const { controller, fake } = harness
    controller.requestOobRun()
    fake.queue("compress", dryRunResponse())
    fake.queue("status", okStatus())
    fake.queue("snapshot", okSnapshot())

    await controller.runOob()

    const state = controller.getState()
    assert.equal(state.oob.runPending, false)
    assert.equal(state.oob.result, null)
    assert.deepEqual(state.oob.failure, {
        kind: "unknown-outcome",
        message:
            "Outcome unknown: the response was lost before it arrived. The run may still be active; check the session before trying again. The panel will not retry or resubmit.",
    })
})

test("OOB run responses from a replaced session are discarded", async () => {
    const harness = await previewedHarness()
    const { controller, fake } = harness
    controller.requestOobRun()
    const pending = fake.defer("compress")
    const run = controller.runOob()
    assert.equal(controller.getState().oob.runPending, true)

    const otherStatus = fake.defer("status")
    const other = controller.activate(activationFor(fake, { sessionId: "ses_other" }))
    assert.equal(controller.getState().target?.sessionId, "ses_other")
    assert.equal(controller.getState().oob.runPending, false)

    pending.resolve(liveResponse())
    await run

    const state = controller.getState()
    assert.equal(state.target?.sessionId, "ses_other")
    assert.equal(state.oob.result, null)
    assert.equal(state.oob.failure, null)
    assert.equal(state.oob.runPending, false)
    assert.equal(state.phase, "loading")

    otherStatus.resolve(okStatus())
    fake.queue("snapshot", okSnapshot())
    await other
    assert.equal(controller.getState().phase, "ready")
})

test("an OOB run survives a same-target reconnect and shows the late result", async () => {
    const harness = await previewedHarness()
    const { controller, fake } = harness
    controller.requestOobRun()
    const reply = fake.defer("compress")
    const run = controller.runOob()
    assert.equal(controller.getState().oob.runPending, true)

    await controller.connectionChanged(false)
    assert.equal(controller.getState().phase, "offline")
    assert.equal(controller.getState().oob.runPending, true)

    fake.queue("status", okStatus())
    fake.queue("snapshot", okSnapshot())
    await controller.connectionChanged(true)
    assert.equal(controller.getState().phase, "ready")
    assert.equal(controller.getState().oob.runPending, true)

    fake.queue("status", okStatus())
    fake.queue("snapshot", okSnapshot({ context: { ...snapshotJson().context, liveTotal: 7000 } }))
    reply.resolve(liveResponse())
    await run

    const state = controller.getState()
    assert.deepEqual(state.oob.result, {
        stopped: "completed",
        before: 12000,
        after: 8000,
        chunks: 2,
        rounds: 1,
    })
    assert.equal(state.oob.failure, null)
    assert.equal(state.oob.runPending, false)
    assert.equal(state.snapshot?.context.liveTotal, 7000)
    assert.equal(fake.calls.filter((call) => call.method === "compress").length, 2)
})

test("an unrecoverable disconnect after sending reports unknown outcome without a retry", async () => {
    const harness = await previewedHarness()
    const { controller, fake } = harness
    controller.requestOobRun()
    const reply = fake.defer("compress")
    const run = controller.runOob()

    await controller.connectionChanged(false)
    fake.queue("status", okStatus())
    fake.queue("snapshot", okSnapshot())
    reply.resolve({ ok: false, status: 0, text: "connection reset" })
    await run

    const state = controller.getState()
    assert.equal(state.oob.runPending, false)
    assert.equal(state.oob.result, null)
    assert.equal(state.oob.failure?.kind, "unknown-outcome")
    assert.match(state.oob.failure?.message ?? "", /will not retry or resubmit/)
    const liveCalls = fake.calls.filter(
        (call) =>
            call.method === "compress" &&
            (call.input as { dryRun?: boolean } | undefined)?.dryRun === false,
    )
    assert.equal(liveCalls.length, 1)
})
