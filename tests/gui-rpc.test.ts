import test from "node:test"
import assert from "node:assert/strict"
import { rpc } from "../lib/v2/rpc.ts"
import {
    fetchSnapshot,
    fetchStatus,
    httpFailureMessage,
    RPC_MESSAGES,
    setManualMode,
} from "../gui/rpc.ts"
import type {
    DcpSnapshot,
    DcpStatus,
    GuiTarget,
    RpcServerLike,
    ServerResponseLike,
} from "../gui/rpc.ts"

const target: GuiTarget = {
    server: "srv-a",
    directory: "/work/project",
    sessionId: "ses_abc",
}

function statusFixture(enabled = true): DcpStatus {
    return { enabled, version: "4.0.0", commit: "4f87ac8" }
}

function snapshotFixture(overrides: Partial<DcpSnapshot> = {}): DcpSnapshot {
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

function checkSchemaObject(
    schema: {
        properties?: Record<string, unknown>
        required?: readonly string[]
    },
    value: Record<string, unknown>,
): void {
    for (const key of Object.keys(value)) {
        assert.ok(key in (schema.properties ?? {}), `unexpected field ${key}`)
    }
    for (const key of schema.required ?? []) {
        assert.ok(key in value, `missing required field ${key}`)
    }
}

function fakeServer(
    result: ServerResponseLike<unknown> | (() => Promise<ServerResponseLike<unknown>>),
    options: { live?: boolean } = {},
): RpcServerLike & { calls: unknown[][] } {
    const calls: unknown[][] = []
    return {
        calls,
        IsLive: () => options.live ?? true,
        RpcAsync: async (...args) => {
            calls.push(args)
            if (typeof result === "function") {
                return result() as Promise<ServerResponseLike<never>>
            }
            return result as ServerResponseLike<never>
        },
    }
}

test("fixtures match the dcp RPC schema shapes", () => {
    const status = statusFixture()
    checkSchemaObject(rpc.methods.status.output, status as unknown as Record<string, unknown>)

    const snapshot = snapshotFixture()
    checkSchemaObject(rpc.methods.snapshot.output, snapshot as unknown as Record<string, unknown>)
    const withReason = snapshotFixture({ blockedReason: "awaiting user decision" })
    checkSchemaObject(rpc.methods.snapshot.output, withReason as unknown as Record<string, unknown>)

    const manualInput = { sessionID: target.sessionId, enabled: true }
    checkSchemaObject(rpc.methods.manual.input, manualInput as unknown as Record<string, unknown>)
    checkSchemaObject(rpc.methods.manual.output, {})
    checkSchemaObject(rpc.methods.status.input, {})
})

test("fetchStatus calls dcp status with target location options", async () => {
    const server = fakeServer({ ok: true, status: 200, json: statusFixture() })
    const result = await fetchStatus(server, target)

    assert.deepEqual(result, { ok: true, data: statusFixture() })
    assert.deepEqual(server.calls, [
        ["dcp", "status", {}, { server: "srv-a", directory: "/work/project" }],
    ])
})

test("fetchSnapshot sends sessionID and location options", async () => {
    const fixture = snapshotFixture()
    const server = fakeServer({ ok: true, status: 200, json: fixture })
    const result = await fetchSnapshot(server, target)

    assert.deepEqual(result, { ok: true, data: fixture })
    assert.deepEqual(server.calls, [
        [
            "dcp",
            "snapshot",
            { sessionID: "ses_abc" },
            { server: "srv-a", directory: "/work/project" },
        ],
    ])
})

test("setManualMode sends the explicit desired value and reports success", async () => {
    const server = fakeServer({ ok: true, status: 200, json: {} })

    assert.deepEqual(await setManualMode(server, target, true), { ok: true, data: {} })
    assert.deepEqual(await setManualMode(server, target, false), { ok: true, data: {} })

    assert.deepEqual(server.calls, [
        [
            "dcp",
            "manual",
            { sessionID: "ses_abc", enabled: true },
            { server: "srv-a", directory: "/work/project" },
        ],
        [
            "dcp",
            "manual",
            { sessionID: "ses_abc", enabled: false },
            { server: "srv-a", directory: "/work/project" },
        ],
    ])
})

test("offline server skips RpcAsync and returns the offline failure", async () => {
    const server = fakeServer({ ok: true, status: 200, json: statusFixture() }, { live: false })
    const result = await fetchStatus(server, target)

    assert.deepEqual(result, { ok: false, kind: "offline", message: RPC_MESSAGES.offline })
    assert.deepEqual(server.calls, [])
})

test("HTTP status zero is reported as offline without reading json", async () => {
    const server = fakeServer({
        ok: true,
        status: 0,
        json: statusFixture(),
        text: "raw transport body",
    })
    const result = await fetchStatus(server, target)

    assert.deepEqual(result, { ok: false, kind: "offline", message: RPC_MESSAGES.offline })
})

test("HTTP 404 maps to the server plugin not loaded message", async () => {
    const server = fakeServer({
        ok: false,
        status: 404,
        text: "secret HTML error page",
        error: "raw socket error",
    })
    const result = await fetchSnapshot(server, target)

    assert.deepEqual(result, {
        ok: false,
        kind: "unavailable",
        message: RPC_MESSAGES.unavailable,
    })
})

test("other non-ok responses map to a fixed HTTP status message", async () => {
    const server = fakeServer({
        ok: false,
        status: 500,
        text: "secret stack trace",
        error: "raw failure text",
    })
    const result = await fetchStatus(server, target)

    assert.deepEqual(result, {
        ok: false,
        kind: "response",
        message: "DCP request failed (HTTP 500).",
    })
    assert.equal(httpFailureMessage(503), "DCP request failed (HTTP 503).")
})

test("rejected RpcAsync maps to the fetch failure without leaking the exception", async () => {
    const server = fakeServer(async () => {
        throw new Error("network secret")
    }, {})
    const result = await fetchStatus(server, target)

    assert.deepEqual(result, { ok: false, kind: "fetch", message: RPC_MESSAGES.fetch })
})

test("an ok response without json maps to the invalid failure", async () => {
    const undefinedServer = fakeServer({ ok: true, status: 200 })
    const nullServer = fakeServer({ ok: true, status: 200, json: null })

    assert.deepEqual(await fetchStatus(undefinedServer, target), {
        ok: false,
        kind: "invalid",
        message: RPC_MESSAGES.invalid,
    })
    assert.deepEqual(await fetchStatus(nullServer, target), {
        ok: false,
        kind: "invalid",
        message: RPC_MESSAGES.invalid,
    })
})
