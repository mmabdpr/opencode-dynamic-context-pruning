import test from "node:test"
import assert from "node:assert/strict"
import { rpc } from "../lib/v2/rpc.ts"
import { statusSecondary } from "../gui/model.ts"
import {
    compressRequest,
    COMPRESS_ERROR_MESSAGES,
    COMPRESS_PLAN_TIMEOUT_MESSAGE,
    fetchSnapshot,
    fetchStatus,
    httpFailureMessage,
    isCompressPlan,
    isCompressResult,
    isCompressTimeoutInRange,
    isDcpSnapshot,
    isDcpStatus,
    requestCompressDryRun,
    requestCompressRun,
    RPC_MAX_TIMEOUT_SECONDS,
    RPC_MESSAGES,
    setManualMode,
} from "../gui/rpc.ts"
import type {
    CompressPlanPayload,
    CompressResultPayload,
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
    const server = fakeServer({ ok: true, status: 200, json: { output: statusFixture() } })
    const result = await fetchStatus(server, target)

    assert.deepEqual(result, { ok: true, data: statusFixture() })
    assert.deepEqual(server.calls, [
        ["dcp", "status", {}, { server: "srv-a", directory: "/work/project" }],
    ])
})

test("fetchSnapshot sends sessionID and location options", async () => {
    const fixture = snapshotFixture()
    const server = fakeServer({ ok: true, status: 200, json: { output: fixture } })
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
    const server = fakeServer({ ok: true, status: 200, json: { output: {} } })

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
    const server = fakeServer(
        { ok: true, status: 200, json: { output: statusFixture() } },
        { live: false },
    )
    const result = await fetchStatus(server, target)

    assert.deepEqual(result, { ok: false, kind: "offline", message: RPC_MESSAGES.offline })
    assert.deepEqual(server.calls, [])
})

test("HTTP status zero is reported as offline without reading json", async () => {
    const server = fakeServer({
        ok: true,
        status: 0,
        json: { output: statusFixture() },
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

test("an ok response without a valid output envelope maps to the invalid failure", async () => {
    const expected = { ok: false, kind: "invalid", message: RPC_MESSAGES.invalid }
    const undefinedServer = fakeServer({ ok: true, status: 200 })
    const nullServer = fakeServer({ ok: true, status: 200, json: null })
    const directPayload = fakeServer({ ok: true, status: 200, json: statusFixture() })
    const nullOutput = fakeServer({ ok: true, status: 200, json: { output: null } })
    const scalarOutput = fakeServer({ ok: true, status: 200, json: { output: "4.0.0" } })
    const arrayOutput = fakeServer({ ok: true, status: 200, json: { output: [] } })

    for (const server of [
        undefinedServer,
        nullServer,
        directPayload,
        nullOutput,
        scalarOutput,
        arrayOutput,
    ]) {
        assert.deepEqual(await fetchStatus(server, target), expected)
    }
})

test("status and snapshot payloads must type every field the model reads", async () => {
    const invalid = { ok: false, kind: "invalid", message: RPC_MESSAGES.invalid }

    const wrongEnabled = fakeServer({
        ok: true,
        status: 200,
        json: { output: { ...statusFixture(), enabled: "yes" } },
    })
    assert.deepEqual(await fetchStatus(wrongEnabled, target), invalid)

    const statusWithExtras = { ...statusFixture(), extra: { nested: true } }
    const extraStatus = fakeServer({ ok: true, status: 200, json: { output: statusWithExtras } })
    assert.deepEqual(await fetchStatus(extraStatus, target), {
        ok: true,
        data: statusWithExtras,
    })

    const wrongManual = fakeServer({
        ok: true,
        status: 200,
        json: { output: { ...snapshotFixture(), manualMode: "false" } },
    })
    assert.deepEqual(await fetchSnapshot(wrongManual, target), invalid)

    const wrongContext = fakeServer({
        ok: true,
        status: 200,
        json: {
            output: {
                ...snapshotFixture(),
                context: { ...snapshotFixture().context, total: "999" },
            },
        },
    })
    assert.deepEqual(await fetchSnapshot(wrongContext, target), invalid)

    const snapshotWithExtras = { ...snapshotFixture(), extra: 1 }
    const extraSnapshot = fakeServer({
        ok: true,
        status: 200,
        json: { output: snapshotWithExtras },
    })
    assert.deepEqual(await fetchSnapshot(extraSnapshot, target), {
        ok: true,
        data: snapshotWithExtras,
    })
})

test("missing or wrong-typed status metadata keeps the stable header fallback", async () => {
    const versionOnlyPayload = { enabled: true, version: "4.0.0" }
    const versionOnly = await fetchStatus(
        fakeServer({ ok: true, status: 200, json: { output: versionOnlyPayload } }),
        target,
    )
    assert.deepEqual(versionOnly, { ok: true, data: versionOnlyPayload })
    assert.equal(statusSecondary(versionOnly.ok ? versionOnly.data : null), "v4.0.0")

    const barePayload = { enabled: true }
    const bare = await fetchStatus(
        fakeServer({ ok: true, status: 200, json: { output: barePayload } }),
        target,
    )
    assert.deepEqual(bare, { ok: true, data: barePayload })
    assert.equal(statusSecondary(bare.ok ? bare.data : null), "DCP")

    for (const commit of [null, "", 4187]) {
        const payload = { enabled: true, version: "4.0.0", commit }
        const result = await fetchStatus(
            fakeServer({ ok: true, status: 200, json: { output: payload } }),
            target,
        )
        assert.deepEqual(result, { ok: true, data: payload })
        assert.equal(statusSecondary(result.ok ? result.data : null), "v4.0.0")
    }

    for (const version of [null, "", 4]) {
        const payload = { enabled: true, version, commit: "4f87ac8" }
        const result = await fetchStatus(
            fakeServer({ ok: true, status: 200, json: { output: payload } }),
            target,
        )
        assert.deepEqual(result, { ok: true, data: payload })
        assert.equal(statusSecondary(result.ok ? result.data : null), "DCP")
    }
})

test("isDcpStatus requires enabled while isDcpSnapshot rejects wrong-typed fields", () => {
    assert.equal(isDcpStatus(statusFixture()), true)
    assert.equal(isDcpStatus({ ...statusFixture(), extra: true }), true)
    assert.equal(isDcpStatus(null), false)
    assert.equal(isDcpStatus({ version: "4.0.0", commit: "4f87ac8" }), false)
    assert.equal(isDcpStatus({ ...statusFixture(), enabled: "yes" }), false)
    assert.equal(isDcpStatus({ enabled: true }), true)
    assert.equal(isDcpStatus({ ...statusFixture(), version: 4 }), true)
    assert.equal(isDcpStatus({ ...statusFixture(), commit: null }), true)

    const snapshot = snapshotFixture()
    assert.equal(isDcpSnapshot(snapshot), true)
    assert.equal(isDcpSnapshot({ ...snapshot, blockedReason: "awaiting user decision" }), true)
    assert.equal(isDcpSnapshot({ ...snapshot, extra: { nested: true } }), true)
    assert.equal(isDcpSnapshot(null), false)
    assert.equal(isDcpSnapshot({ ...snapshot, manualMode: "false" }), false)
    assert.equal(isDcpSnapshot({ ...snapshot, canCompress: 1 }), false)
    assert.equal(isDcpSnapshot({ ...snapshot, blockedReason: 7 }), false)

    for (const context of [
        null,
        { ...snapshot.context, system: "100" },
        { ...snapshot.context, liveTotal: Number.NaN },
        { ...snapshot.context, systemKnown: "true" },
        { ...snapshot.context, reportedFresh: 1 },
    ]) {
        assert.equal(isDcpSnapshot({ ...snapshot, context }), false)
    }

    for (const stats of [
        null,
        { ...snapshot.stats, sessionTokens: "1" },
        { ...snapshot.stats, allTime: null },
        { ...snapshot.stats, allTime: { ...snapshot.stats.allTime, totalTokens: "1" } },
        {
            ...snapshot.stats,
            allTime: { ...snapshot.stats.allTime, sessionCount: Number.POSITIVE_INFINITY },
        },
    ]) {
        assert.equal(isDcpSnapshot({ ...snapshot, stats }), false)
    }
})

function planFixture(overrides: Partial<CompressPlanPayload> = {}): CompressPlanPayload {
    return {
        sessionID: target.sessionId,
        instruction: "Keep the API notes",
        timeoutMinutes: 4,
        permission: "allow",
        before: 12000,
        ...overrides,
    }
}

function liveResultFixture(overrides: Partial<CompressResultPayload> = {}): CompressResultPayload {
    return {
        sessionID: target.sessionId,
        dryRun: false,
        stopped: "completed",
        chunks: 2,
        rounds: 1,
        before: 12000,
        after: 8000,
        blocks: 3,
        blocksBefore: 2,
        runId: "run-1",
        childSessionID: "ses_child",
        ...overrides,
    }
}

test("compress requests match the dcp.compress input schema and always carry a timeout", () => {
    assert.equal(RPC_MAX_TIMEOUT_SECONDS, 300)
    const withInstruction = compressRequest("ses_abc", "  keep notes  ", 4, true)
    const withoutInstruction = compressRequest("ses_abc", "   ", 2, false)
    for (const input of [withInstruction, withoutInstruction]) {
        checkSchemaObject(rpc.methods.compress.input, input as unknown as Record<string, unknown>)
    }
    assert.deepEqual(withInstruction, {
        sessionID: "ses_abc",
        instruction: "  keep notes  ",
        timeoutMinutes: 4,
        dryRun: true,
    })
    assert.deepEqual(withoutInstruction, {
        sessionID: "ses_abc",
        timeoutMinutes: 2,
        dryRun: false,
    })
})

test("dry-run and live responses validate against the published compress schemas", () => {
    const dry = { sessionID: target.sessionId, dryRun: true, plan: planFixture() }
    checkSchemaObject(rpc.methods.compress.output, dry as unknown as Record<string, unknown>)
    checkSchemaObject(
        rpc.methods.compress.output.properties!.plan as never,
        planFixture() as unknown as Record<string, unknown>,
    )
    checkSchemaObject(
        rpc.methods.compress.output,
        liveResultFixture() as unknown as Record<string, unknown>,
    )
    assert.equal(isCompressPlan(planFixture()), true)
    assert.equal(isCompressResult(dry), true)
    assert.equal(isCompressResult(liveResultFixture()), true)
})

test("requestCompressDryRun sends the dry-run payload with the host request bound", async () => {
    const data = { sessionID: target.sessionId, dryRun: true, plan: planFixture() }
    const server = fakeServer({ ok: true, status: 200, json: { output: data } })

    const result = await requestCompressDryRun(server, target, " keep notes ", 4)

    assert.deepEqual(result, { ok: true, data })
    assert.deepEqual(server.calls, [
        [
            "dcp",
            "compress",
            {
                sessionID: "ses_abc",
                instruction: " keep notes ",
                timeoutMinutes: 4,
                dryRun: true,
            },
            { server: "srv-a", directory: "/work/project", timeout: 300 },
        ],
    ])
})

test("requestCompressRun sends the resolved instruction and dryRun false", async () => {
    const data = liveResultFixture()
    const server = fakeServer({ ok: true, status: 200, json: { output: data } })

    const result = await requestCompressRun(server, target, "Keep the API notes", 4)

    assert.deepEqual(result, { ok: true, data })
    assert.deepEqual(server.calls, [
        [
            "dcp",
            "compress",
            {
                sessionID: "ses_abc",
                instruction: "Keep the API notes",
                timeoutMinutes: 4,
                dryRun: false,
            },
            { server: "srv-a", directory: "/work/project", timeout: 300 },
        ],
    ])
})

test("requestCompressRun enforces the 240 second cap before RpcAsync", async () => {
    const server = fakeServer({
        ok: true,
        status: 200,
        json: { output: liveResultFixture() },
    })

    const result = await requestCompressRun(server, target, "instruction", 5)

    assert.deepEqual(result, {
        ok: false,
        kind: "invalid",
        message: COMPRESS_PLAN_TIMEOUT_MESSAGE,
        sent: false,
    })
    assert.deepEqual(server.calls, [])
})

test("the GUI timeout bound covers one to 240 seconds in minutes", () => {
    assert.equal(isCompressTimeoutInRange(1 / 60), true)
    assert.equal(isCompressTimeoutInRange(240 / 60), true)
    assert.equal(isCompressTimeoutInRange(0), false)
    assert.equal(isCompressTimeoutInRange(241 / 60), false)
    assert.equal(isCompressTimeoutInRange(Number.NaN), false)
})

test("compress responses whose dryRun flag disagrees with the request are rejected", async () => {
    const expected = { ok: false, kind: "invalid", message: RPC_MESSAGES.invalid, sent: true }
    const liveRenderedAsDryRun = fakeServer({
        ok: true,
        status: 200,
        json: { output: { sessionID: target.sessionId, dryRun: false } },
    })
    assert.deepEqual(await requestCompressDryRun(liveRenderedAsDryRun, target, "", 4), expected)

    const dryRenderedAsLiveRun = fakeServer({
        ok: true,
        status: 200,
        json: { output: { sessionID: target.sessionId, dryRun: true, plan: planFixture() } },
    })
    assert.deepEqual(await requestCompressRun(dryRenderedAsLiveRun, target, "", 4), expected)
})

test("typed compress failures map from JSON bodies without trusting status alone", async () => {
    const expected = [
        ["permissionDenied", "permission-denied"],
        ["alreadyRunning", "already-running"],
        ["runFailed", "run-failed"],
    ] as const
    for (const [type, kind] of expected) {
        const server = fakeServer({
            ok: false,
            status: 409,
            json: { type, message: "raw server text", data: { sessionID: "ses_abc" } },
            text: "raw secret body",
        })
        const result = await requestCompressRun(server, target, "instruction", 4)
        assert.deepEqual(result, {
            ok: false,
            kind,
            message: COMPRESS_ERROR_MESSAGES[kind],
            sent: true,
        })
    }
})

test("typed compress failures also map from a JSON text body", async () => {
    const server = fakeServer({
        ok: false,
        status: 400,
        text: '{"type":"alreadyRunning","message":"raw"}',
    })
    const result = await requestCompressDryRun(server, target, "", 4)

    assert.deepEqual(result, {
        ok: false,
        kind: "already-running",
        message: COMPRESS_ERROR_MESSAGES["already-running"],
        sent: true,
    })
})

test("typed compress failures are also read from a wrapped output body", async () => {
    const wrappedJson = fakeServer({
        ok: false,
        status: 409,
        json: { output: { type: "permissionDenied", message: "raw" } },
    })
    assert.deepEqual(await requestCompressRun(wrappedJson, target, "", 4), {
        ok: false,
        kind: "permission-denied",
        message: COMPRESS_ERROR_MESSAGES["permission-denied"],
        sent: true,
    })

    const wrappedText = fakeServer({
        ok: false,
        status: 400,
        text: '{"output":{"type":"alreadyRunning"}}',
    })
    assert.deepEqual(await requestCompressDryRun(wrappedText, target, "", 4), {
        ok: false,
        kind: "already-running",
        message: COMPRESS_ERROR_MESSAGES["already-running"],
        sent: true,
    })
})

test("non-typed compress failures use the status message and never leak bodies", async () => {
    const unknownType = fakeServer({
        ok: false,
        status: 500,
        json: { type: "rpc.internal", message: "secret" },
        text: "secret stack trace",
    })
    assert.deepEqual(await requestCompressDryRun(unknownType, target, "", 4), {
        ok: false,
        kind: "response",
        message: "DCP request failed (HTTP 500).",
        sent: true,
    })

    const nonStringType = fakeServer({
        ok: false,
        status: 500,
        json: { type: 7 },
        text: "",
    })
    assert.deepEqual(await requestCompressDryRun(nonStringType, target, "", 4), {
        ok: false,
        kind: "response",
        message: "DCP request failed (HTTP 500).",
        sent: true,
    })

    const invalidJson = fakeServer({
        ok: false,
        status: 502,
        json: "not a failure object",
        text: "not json",
    })
    assert.deepEqual(await requestCompressRun(invalidJson, target, "", 4), {
        ok: false,
        kind: "response",
        message: "DCP request failed (HTTP 502).",
        sent: true,
    })
})

test("compress transport failures record whether the request reached the host", async () => {
    const offline = fakeServer({ ok: true, status: 200, json: { output: {} } }, { live: false })
    assert.deepEqual(await requestCompressRun(offline, target, "", 4), {
        ok: false,
        kind: "offline",
        message: RPC_MESSAGES.offline,
        sent: false,
    })
    assert.deepEqual(offline.calls, [])

    const statusZero = fakeServer({ ok: true, status: 0, json: { output: {} } })
    assert.deepEqual(await requestCompressRun(statusZero, target, "", 4), {
        ok: false,
        kind: "offline",
        message: RPC_MESSAGES.offline,
        sent: true,
    })

    const notLoaded = fakeServer({
        ok: false,
        status: 404,
        json: { type: "permissionDenied" },
        text: "not found",
    })
    assert.deepEqual(await requestCompressRun(notLoaded, target, "", 4), {
        ok: false,
        kind: "unavailable",
        message: RPC_MESSAGES.unavailable,
        sent: true,
    })

    const thrown = fakeServer(async () => {
        throw new Error("network secret")
    })
    assert.deepEqual(await requestCompressRun(thrown, target, "", 4), {
        ok: false,
        kind: "fetch",
        message: RPC_MESSAGES.fetch,
        sent: true,
    })
})

test("invalid compress payloads fail closed instead of reporting invented numbers", async () => {
    const invalidPayloads: unknown[] = [
        null,
        { sessionID: "ses_abc", dryRun: true },
        { sessionID: "ses_abc", dryRun: false },
        { sessionID: "ses_abc", dryRun: true, plan: { ...planFixture(), sessionID: 1 } },
        { sessionID: "ses_abc", dryRun: true, plan: { ...planFixture(), timeoutMinutes: "5" } },
        liveResultFixture({ stopped: undefined }),
        liveResultFixture({ before: undefined }),
        liveResultFixture({ after: undefined }),
    ]
    for (const json of invalidPayloads) {
        const server = fakeServer({ ok: true, status: 200, json: { output: json } })
        assert.deepEqual(await requestCompressRun(server, target, "", 4), {
            ok: false,
            kind: "invalid",
            message: RPC_MESSAGES.invalid,
            sent: true,
        })
    }

    const invalidChunks = fakeServer({
        ok: true,
        status: 200,
        json: { output: { ...liveResultFixture(), chunks: "two" } },
    })
    assert.deepEqual(await requestCompressRun(invalidChunks, target, "", 4), {
        ok: false,
        kind: "invalid",
        message: RPC_MESSAGES.invalid,
        sent: true,
    })

    const invalidRounds = fakeServer({
        ok: true,
        status: 200,
        json: { output: { ...liveResultFixture(), rounds: null } },
    })
    assert.deepEqual(await requestCompressRun(invalidRounds, target, "", 4), {
        ok: false,
        kind: "invalid",
        message: RPC_MESSAGES.invalid,
        sent: true,
    })

    const overCapPlan = fakeServer({
        ok: true,
        status: 200,
        json: {
            output: {
                sessionID: "ses_abc",
                dryRun: true,
                plan: { ...planFixture(), timeoutMinutes: 5 },
            },
        },
    })
    assert.deepEqual(await requestCompressDryRun(overCapPlan, target, "", 4), {
        ok: false,
        kind: "invalid",
        message: COMPRESS_PLAN_TIMEOUT_MESSAGE,
        sent: true,
    })
})

test("compress rejects a body without the host output envelope", async () => {
    const expected = {
        ok: false,
        kind: "invalid",
        message: RPC_MESSAGES.invalid,
        sent: true,
    }
    const directPayload = fakeServer({ ok: true, status: 200, json: liveResultFixture() })
    const missingOutput = fakeServer({ ok: true, status: 200, json: {} })
    const nullOutput = fakeServer({ ok: true, status: 200, json: { output: null } })
    const dryDirectPlan = fakeServer({
        ok: true,
        status: 200,
        json: { sessionID: target.sessionId, dryRun: true, plan: planFixture() },
    })

    for (const server of [directPayload, missingOutput, nullOutput, dryDirectPlan]) {
        assert.deepEqual(await requestCompressRun(server, target, "", 4), expected)
    }
    assert.deepEqual(await requestCompressDryRun(dryDirectPlan, target, "", 4), expected)
})

test("isCompressPlan and isCompressResult reject every malformed field", () => {
    const validPlan = planFixture()
    const badPlans: unknown[] = [
        null,
        { ...validPlan, sessionID: 1 },
        { ...validPlan, instruction: 1 },
        { ...validPlan, timeoutMinutes: Number.NaN },
        { ...validPlan, timeoutMinutes: 0 },
        { ...validPlan, timeoutMinutes: 5 },
        { ...validPlan, permission: "maybe" },
        { ...validPlan, before: "12000" },
    ]
    for (const value of badPlans) {
        assert.equal(isCompressPlan(value), false)
    }
    assert.equal(isCompressPlan({ ...validPlan, timeoutMinutes: 1 / 60 }), true)
    assert.equal(isCompressPlan({ ...validPlan, timeoutMinutes: 4 }), true)

    const validResult = liveResultFixture()
    const badResults: unknown[] = [
        null,
        { ...validResult, sessionID: 1 },
        { ...validResult, dryRun: "false" },
        { sessionID: "ses_abc", dryRun: true, plan: badPlans[1] },
        { ...validResult, stopped: "cancelled" },
        { ...validResult, before: undefined },
        { ...validResult, after: null },
    ]
    for (const value of badResults) {
        assert.equal(isCompressResult(value), false)
    }
    assert.equal(
        isCompressResult({
            sessionID: "ses_abc",
            dryRun: false,
            stopped: "completed",
            before: 10,
            after: 5,
        }),
        true,
    )
})

test("the typed failure names track the compress error map", () => {
    assert.deepEqual(Object.keys(rpc.methods.compress.errors).sort(), [
        "alreadyRunning",
        "permissionDenied",
        "runFailed",
    ])
})
