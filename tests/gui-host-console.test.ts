import test from "node:test"
import assert from "node:assert/strict"
import { createController, refreshFailureReason } from "../gui/controller.ts"
import type { Activation, PanelController } from "../gui/controller.ts"
import {
    createHostConsoleAdapter,
    DEFAULT_HOST_CONSOLE_LEVEL,
    DISABLED_HOST_DIAGNOSTICS,
    guardHostDiagnostics,
} from "../gui/host-console.ts"
import type {
    HostConsoleLike,
    HostDiagnosticEvent,
    HostDiagnosticFields,
    HostDiagnosticLevel,
    HostDiagnosticPort,
} from "../gui/host-console.ts"
import type { DcpSnapshot, GuiTarget, RpcServerLike, ServerResponseLike } from "../gui/rpc.ts"

type Response = ServerResponseLike<unknown>

interface RecordedConsoleCall {
    level: HostDiagnosticLevel
    data: unknown[]
}

interface RecordedDiagnostic {
    level: HostDiagnosticLevel
    event: HostDiagnosticEvent
    fields?: HostDiagnosticFields
}

function fakeConsole(): { host: HostConsoleLike; calls: RecordedConsoleCall[] } {
    const calls: RecordedConsoleCall[] = []
    const record =
        (level: HostDiagnosticLevel) =>
        (...data: unknown[]): void => {
            calls.push({ level, data })
        }
    return {
        host: {
            debug: record("debug"),
            info: record("info"),
            warn: record("warn"),
            error: record("error"),
        },
        calls,
    }
}

function recordDiagnostics(): {
    port: HostDiagnosticPort
    calls: RecordedDiagnostic[]
} {
    const calls: RecordedDiagnostic[] = []
    return {
        port: {
            enabled: true,
            emit(level, event, fields) {
                calls.push({ level, event, fields })
            },
        },
        calls,
    }
}

const target: GuiTarget = {
    server: "srv-a",
    directory: "/work/private-project",
    sessionId: "ses_abc",
}

function statusResponse(enabled = true): Response {
    return {
        ok: true,
        status: 200,
        json: { output: { enabled, version: "4.0.0", commit: "8c2fff1" } },
    }
}

function snapshotResponse(): Response {
    const snapshot: DcpSnapshot = {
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
    }
    return { ok: true, status: 200, json: { output: snapshot } }
}

function serverFor(responses: { status: Response; snapshot?: Response }): RpcServerLike {
    return {
        IsLive: () => true,
        async RpcAsync<T = unknown, TInput = unknown>(
            _rpcId: string,
            method: string,
            _input?: TInput,
        ): Promise<ServerResponseLike<T>> {
            const response = method === "status" ? responses.status : responses.snapshot
            return response as ServerResponseLike<T>
        },
    }
}

function activation(server: RpcServerLike): Activation {
    return { target, server, agentMissing: false }
}

test("an enabled host console receives one metadata-only failure line", () => {
    const { host, calls } = fakeConsole()
    const diagnostics = createHostConsoleAdapter({
        level: "warn",
        console: host,
    })

    diagnostics.emit("warn", "dcp.gui.refresh", {
        outcome: "failed",
        reason: "unavailable",
    })

    assert.equal(diagnostics.enabled, true)
    assert.equal(DEFAULT_HOST_CONSOLE_LEVEL, "warn")
    assert.deepEqual(calls, [
        {
            level: "warn",
            data: ['[dcp] warn dcp.gui.refresh {"outcome":"failed","reason":"unavailable"}'],
        },
    ])
})

test("fields outside the metadata schema are dropped instead of serialized", () => {
    const { host, calls } = fakeConsole()
    const diagnostics = createHostConsoleAdapter({ level: "info", console: host })
    const widened = {
        outcome: "completed",
        reason: "a raw prompt fragment",
        message: "tool output: secret",
        sessionId: "/work/private-project",
    } as unknown as HostDiagnosticFields

    diagnostics.emit("info", "dcp.gui.refresh", widened)

    assert.deepEqual(calls, [
        { level: "info", data: ['[dcp] info dcp.gui.refresh {"outcome":"completed"}'] },
    ])
    assert.equal(JSON.stringify(calls).includes("secret"), false)
    assert.equal(JSON.stringify(calls).includes("private-project"), false)
})

test("non-string outcomes and reasons are dropped without echoing the value", () => {
    const { host, calls } = fakeConsole()
    const diagnostics = createHostConsoleAdapter({ level: "warn", console: host })
    const widened = { outcome: 7, reason: 9 } as unknown as HostDiagnosticFields

    diagnostics.emit("warn", "dcp.gui.refresh", widened)

    assert.deepEqual(calls, [{ level: "warn", data: ["[dcp] warn dcp.gui.refresh"] }])
})

test("an empty field object adds no payload", () => {
    const { host, calls } = fakeConsole()
    const diagnostics = createHostConsoleAdapter({ level: "warn", console: host })

    diagnostics.emit("warn", "dcp.gui.refresh", {})

    assert.deepEqual(calls, [{ level: "warn", data: ["[dcp] warn dcp.gui.refresh"] }])
})

test("an event without fields writes only the event name", () => {
    const { host, calls } = fakeConsole()
    const diagnostics = createHostConsoleAdapter({ level: "warn", console: host })

    diagnostics.emit("warn", "dcp.gui.refresh")

    assert.deepEqual(calls, [{ level: "warn", data: ["[dcp] warn dcp.gui.refresh"] }])
})

test("levels below the configured threshold are dropped", () => {
    const { host, calls } = fakeConsole()
    const diagnostics = createHostConsoleAdapter({ level: "warn", console: host })

    diagnostics.emit("info", "dcp.gui.refresh", { outcome: "completed" })

    assert.deepEqual(calls, [])
})

test("off disables the adapter", () => {
    const { host, calls } = fakeConsole()
    const diagnostics = createHostConsoleAdapter({ level: "off", console: host })

    diagnostics.emit("error", "dcp.gui.refresh", { outcome: "failed", reason: "internal" })

    assert.equal(diagnostics.enabled, false)
    assert.deepEqual(calls, [])
})

test("a host without the console methods is disabled", () => {
    const diagnostics = createHostConsoleAdapter({
        level: "warn",
        console: {} as HostConsoleLike,
    })

    diagnostics.emit("warn", "dcp.gui.refresh", { outcome: "failed", reason: "internal" })

    assert.equal(diagnostics.enabled, false)
})

test("a missing host console is disabled", () => {
    const diagnostics = createHostConsoleAdapter({ level: "warn", console: null })

    assert.equal(diagnostics.enabled, false)
})

test("a non-object host console is disabled", () => {
    const diagnostics = createHostConsoleAdapter({
        level: "warn",
        console: "host console" as unknown as HostConsoleLike,
    })

    assert.equal(diagnostics.enabled, false)
})

test("an unknown event name is dropped", () => {
    const { host, calls } = fakeConsole()
    const diagnostics = createHostConsoleAdapter({ level: "warn", console: host })

    diagnostics.emit("warn", "dcp.gui.prompt" as HostDiagnosticEvent, { outcome: "failed" })

    assert.deepEqual(calls, [])
})

test("a target level outside the vocabulary never reaches the host", () => {
    const seen: unknown[][] = []
    const host = {
        debug: () => {},
        info: () => {},
        warn: () => {},
        error: () => {},
        trace: (...data: unknown[]) => {
            seen.push(data)
        },
    } as unknown as HostConsoleLike
    const diagnostics = createHostConsoleAdapter({ level: "debug", console: host })

    diagnostics.emit("trace" as HostDiagnosticLevel, "dcp.gui.refresh", { outcome: "completed" })

    assert.equal(diagnostics.enabled, true)
    assert.deepEqual(seen, [])
})

test("a guarded port forwards catalog records unchanged", () => {
    const { port, calls } = recordDiagnostics()
    const guarded = guardHostDiagnostics(port)

    guarded.emit("warn", "dcp.gui.refresh", { outcome: "failed", reason: "internal" })

    assert.equal(guarded.enabled, true)
    assert.deepEqual(calls, [
        {
            level: "warn",
            event: "dcp.gui.refresh",
            fields: { outcome: "failed", reason: "internal" },
        },
    ])
})

test("a guarded port swallows a non-conforming throw and keeps its flag", () => {
    const guarded = guardHostDiagnostics({
        enabled: true,
        emit() {
            throw new Error("port unavailable")
        },
    })

    guarded.emit("warn", "dcp.gui.refresh", { outcome: "failed", reason: "internal" })

    assert.equal(guarded.enabled, true)
})

test("a port that cannot report its enabled flag is guarded as disabled", () => {
    const guarded = guardHostDiagnostics({
        get enabled(): boolean {
            throw new Error("blocked")
        },
        emit() {},
    })

    guarded.emit("warn", "dcp.gui.refresh", { outcome: "completed" })

    assert.equal(guarded.enabled, false)
})

test("a throwing host console never surfaces", () => {
    const diagnostics = createHostConsoleAdapter({
        level: "warn",
        console: {
            debug: () => {},
            info: () => {},
            warn: () => {
                throw new Error("console unavailable")
            },
            error: () => {},
        },
    })

    assert.doesNotThrow(() => {
        diagnostics.emit("warn", "dcp.gui.refresh", { outcome: "failed", reason: "internal" })
    })
})

test("a hostile console cannot break adapter construction", () => {
    const hostile = new Proxy(
        {},
        {
            get: () => {
                throw new Error("blocked")
            },
        },
    ) as HostConsoleLike

    const diagnostics = createHostConsoleAdapter({ level: "warn", console: hostile })

    assert.equal(diagnostics.enabled, false)
    assert.equal(diagnostics, DISABLED_HOST_DIAGNOSTICS)
})

test("a controller reports refresh failures through the injected port", async () => {
    const { port, calls } = recordDiagnostics()
    const controller = createController({ now: () => 1000, onChange: () => {}, diagnostics: port })

    await controller.activate(activation(serverFor({ status: { ok: false, status: 503 } })))

    assert.deepEqual(calls, [
        {
            level: "warn",
            event: "dcp.gui.refresh",
            fields: { outcome: "failed", reason: "internal" },
        },
    ])
    assert.equal(JSON.stringify(calls).includes("private-project"), false)
})

test("a ready refresh reports completion", async () => {
    const { port, calls } = recordDiagnostics()
    const controller = createController({ now: () => 1000, onChange: () => {}, diagnostics: port })

    await controller.activate(
        activation(serverFor({ status: statusResponse(), snapshot: snapshotResponse() })),
    )

    assert.deepEqual(calls, [
        { level: "info", event: "dcp.gui.refresh", fields: { outcome: "completed" } },
    ])
})

test("a disabled DCP status reports a skip", async () => {
    const { port, calls } = recordDiagnostics()
    const controller = createController({ now: () => 1000, onChange: () => {}, diagnostics: port })

    await controller.activate(activation(serverFor({ status: statusResponse(false) })))

    assert.deepEqual(calls, [
        {
            level: "info",
            event: "dcp.gui.refresh",
            fields: { outcome: "skipped", reason: "disabled" },
        },
    ])
})

test("a controller without a port keeps the disabled default", async () => {
    const controller = createController({ now: () => 1000, onChange: () => {} })

    await controller.activate(
        activation(serverFor({ status: statusResponse(), snapshot: snapshotResponse() })),
    )

    assert.equal(controller.getState().phase, "ready")
})

test("a throwing port cannot prevent the refreshed state from reaching onChange", async () => {
    const phases: string[] = []
    let controller: PanelController
    controller = createController({
        now: () => 1000,
        onChange: () => {
            phases.push(controller.getState().phase)
        },
        diagnostics: guardHostDiagnostics({
            enabled: true,
            emit() {
                throw new Error("port unavailable")
            },
        }),
    })

    await controller.activate(
        activation(serverFor({ status: statusResponse(), snapshot: snapshotResponse() })),
    )

    assert.equal(controller.getState().phase, "ready")
    assert.equal(phases[phases.length - 1], "ready")
})

test("a throwing host console cannot break the wired diagnostics port", async () => {
    const throwAll = (): never => {
        throw new Error("console unavailable")
    }
    const diagnostics = createHostConsoleAdapter({
        level: "info",
        console: { debug: throwAll, info: throwAll, warn: throwAll, error: throwAll },
    })
    const controller = createController({ now: () => 1000, onChange: () => {}, diagnostics })

    await controller.activate(
        activation(serverFor({ status: statusResponse(), snapshot: snapshotResponse() })),
    )

    assert.equal(controller.getState().phase, "ready")
})

test("transport failures map to the fixed reason vocabulary", () => {
    const kinds = ["offline", "unavailable", "fetch", "response", "invalid"] as const

    const reasons = kinds.map(refreshFailureReason)

    assert.deepEqual(reasons, ["unavailable", "unavailable", "unavailable", "internal", "internal"])
})
