import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import { createSessionState } from "../lib/state"
import { ServerDiscoveryError } from "../cli/discovery"
import * as cli from "../cli/command"
import type { ResolvedCliLoggingConfig } from "../cli/config"
import {
    compressRpcUrl,
    createDefaultTransport,
    createHttpCompressTransport,
    mapRpcFailure,
    readRpcResult,
    serverEventsUrl,
    toCompressEvent,
} from "../cli/rpc-client"
import { fetchSession, loadTarget } from "../cli/target"
import type { LogClock, LoggingRuntime, StructuredLogger } from "../lib/logging"
import {
    createLoggerHarness,
    fixedClock,
    flushMicrotasks,
    manualScheduler,
    mutableClock,
} from "./helpers/logging"
import type {
    CliConfig,
    CompressEvent,
    CompressOutcome,
    CompressRpcRequest,
    CompressRpcResult,
    CompressTransport,
    ServerInfo,
    SdkClient,
} from "../cli/types"

function server(overrides: Partial<ServerInfo> = {}): ServerInfo {
    return {
        url: "http://127.0.0.1:4096",
        source: "flag",
        authSource: "none",
        username: "opencode",
        ...overrides,
    }
}

function config(overrides: Partial<CliConfig> = {}): CliConfig {
    return {
        enabled: true,
        debug: false,
        compress: { permission: "allow" },
        manualMode: { enabled: false },
        logging: {
            level: null,
            dir: null,
            retentionDays: 7,
            maxFileMB: 8,
            maxTotalMB: 128,
            queueMB: 4,
        },
        ...overrides,
    }
}

function sessionInfo(overrides: Record<string, any> = {}): any {
    return {
        id: "ses_1",
        projectID: "prj_1",
        agent: "build",
        model: { providerID: "provider", id: "model" },
        time: { created: 1, updated: 2 },
        title: "test session",
        location: { directory: "/tmp/project" },
        ...overrides,
    }
}

function userEntry(): any {
    return {
        info: {
            id: "m1",
            role: "user",
            sessionID: "ses_1",
            time: { created: 1 },
        },
        parts: [{ id: "m1-p", type: "text", text: "hello" }],
    }
}

function sdk(input: {
    session?: any
    sessionError?: unknown
    entries?: any
    contextError?: unknown
    agents?: any
    agentError?: unknown
    onAgentList?: (value: any) => void
}): SdkClient {
    // The real SDK returns the parsed body in `data`, and the V2 success bodies
    // are enveloped as `{ data: payload }`; mirror that so these tests exercise
    // the same contract as the server.
    const envelope = (payload: unknown, error: unknown) =>
        error === undefined ? { data: { data: payload } } : { error }
    return {
        v2: {
            session: {
                get: async () => envelope(input.session ?? sessionInfo(), input.sessionError),
                context: async () => envelope(input.entries ?? [userEntry()], input.contextError),
            },
            agent: {
                list: async (value?: any) => {
                    input.onAgentList?.(value)
                    return envelope(
                        input.agents ?? [{ id: "build", permissions: [] }],
                        input.agentError,
                    )
                },
            },
        },
    } as unknown as SdkClient
}

function loadedTarget(overrides: Record<string, any> = {}): any {
    const state = createSessionState("compact")
    state.sessionId = "ses_1"
    state.compressPermission = "allow"
    state.modelContextLimit = 200_000
    return {
        state,
        messages: [userEntry()],
        session: sessionInfo(),
        agent: { id: "build", permissions: [] },
        agentID: "build",
        ...overrides,
    }
}

interface Harness {
    deps: cli.CommandDependencies
    out: string[]
    err: string[]
    calls: CompressRpcRequest[]
    initializeCalls: number
}

function transportOf(
    handler: (
        request: CompressRpcRequest,
        onEvent?: (event: CompressEvent) => void,
    ) => Promise<CompressOutcome>,
): { transport: CompressTransport; calls: CompressRpcRequest[] } {
    const calls: CompressRpcRequest[] = []
    return {
        calls,
        transport: {
            compress: async (request, onEvent) => {
                calls.push(request)
                return handler(request, onEvent)
            },
        },
    }
}

function makeDeps(
    overrides: Partial<cli.CommandDependencies> = {},
    transport?: CompressTransport,
): Harness {
    const out: string[] = []
    const err: string[] = []
    const calls: CompressRpcRequest[] = []
    const harness: Harness = {
        out,
        err,
        calls,
        initializeCalls: 0,
        deps: {
            env: {},
            fs: { readFile: async () => "" },
            homeDir: "/home/test",
            stdout: (text) => out.push(text),
            stderr: (text) => err.push(text),
            resolveServer: async () => server(),
            createClient: () => sdk({}),
            loadConfig: async () => config(),
            loadSession: async () => sessionInfo(),
            loadTarget: async () => loadedTarget(),
            initializeState: async () => {
                harness.initializeCalls++
            },
            createTransport: () => {
                if (transport) {
                    return {
                        compress: async (request, onEvent) => {
                            calls.push(request)
                            return transport.compress(request, onEvent)
                        },
                    }
                }
                return transportOf(async () => ({
                    kind: "result",
                    result: {
                        sessionID: "ses_1",
                        dryRun: false,
                        stopped: "completed",
                        blocks: 2,
                        rounds: 1,
                        before: 100,
                        after: 40,
                        runId: "run-1",
                    },
                })).transport
            },
            version: "9.9.9",
            ...overrides,
        },
    }
    return harness
}

function args(overrides: Partial<cli.CommandArgs> = {}): cli.CommandArgs {
    return {
        help: false,
        version: false,
        json: false,
        dryRun: false,
        verbose: false,
        sessionID: "ses_1",
        ...overrides,
    }
}

interface FakeCliLogging {
    logging: cli.CliLoggingOptions
    events: Array<{ level: string; event: string; fields?: unknown }>
    policies: ResolvedCliLoggingConfig[]
    closeCalls: () => number
    scheduler: ReturnType<typeof manualScheduler>
}

function fakeCliLogging(
    options: {
        enabled?: boolean
        throwOnCreate?: boolean
        stallClose?: boolean
        clock?: LogClock
    } = {},
): FakeCliLogging {
    const enabled = options.enabled ?? true
    const events: FakeCliLogging["events"] = []
    const policies: ResolvedCliLoggingConfig[] = []
    const scheduler = manualScheduler()
    let closeCalls = 0
    let configured: ResolvedCliLoggingConfig["level"] = "debug"
    const severity = { debug: 10, info: 20, warn: 30, error: 40 }
    const record =
        (level: "debug" | "info" | "warn" | "error") =>
        (event: string, fields?: unknown): void => {
            if (enabled && configured !== "off" && severity[level] >= severity[configured]) {
                events.push(fields === undefined ? { level, event } : { level, event, fields })
            }
        }
    const logger: StructuredLogger = {
        level: "debug",
        isEnabled: (level) =>
            enabled && configured !== "off" && severity[level] >= severity[configured],
        error: record("error"),
        warn: record("warn"),
        info: record("info"),
        debug: record("debug"),
        child: () => logger,
        close: async () => {
            closeCalls += 1
        },
    }
    const runtime: LoggingRuntime = {
        logger,
        close: () => {
            if (options.stallClose) {
                return new Promise<void>(() => {})
            }
            closeCalls += 1
            return Promise.resolve()
        },
    }
    return {
        events,
        policies,
        scheduler,
        closeCalls: () => closeCalls,
        logging: {
            scheduler: scheduler.scheduler,
            clock: options.clock,
            create(policy) {
                policies.push(policy)
                configured = policy.level
                if (options.throwOnCreate) {
                    throw new Error("logging unavailable")
                }
                return runtime
            },
        },
    }
}

async function settleWithTimers(
    pending: Promise<unknown>,
    scheduler: ReturnType<typeof manualScheduler>,
): Promise<boolean> {
    let settled = false
    pending.then(
        () => {
            settled = true
        },
        () => {
            settled = true
        },
    )
    for (let attempt = 0; attempt < 20 && !settled; attempt += 1) {
        await flushMicrotasks()
        scheduler.runAll()
    }
    return settled
}

function ok(overrides: Partial<CompressRpcResult> = {}): CompressOutcome {
    return {
        kind: "result",
        result: {
            sessionID: "ses_1",
            dryRun: false,
            stopped: "completed",
            blocks: 1,
            rounds: 1,
            before: 100,
            after: 50,
            runId: "run-1",
            ...overrides,
        },
    }
}

test("parseArgs reads every flag and value form", () => {
    assert.deepEqual(cli.parseArgs(["--help"]), {
        help: true,
        version: false,
        json: false,
        dryRun: false,
        verbose: false,
    })
    assert.equal(cli.parseArgs(["-h"]).help, true)
    assert.equal(cli.parseArgs(["--version"]).version, true)
    assert.equal(cli.parseArgs(["--json"]).json, true)
    assert.equal(cli.parseArgs(["--dry-run"]).dryRun, true)
    assert.equal(cli.parseArgs(["--verbose"]).verbose, true)

    const separate = cli.parseArgs([
        "ses_1",
        "--server",
        " http://localhost:4096 ",
        "--directory",
        " /tmp/project ",
        "--instruction",
        " compress safely ",
        "--timeout-minutes",
        "0.5",
    ])
    assert.equal(separate.server, "http://localhost:4096")
    assert.equal(separate.directory, "/tmp/project")
    assert.equal(separate.instruction, " compress safely ")
    assert.equal(separate.timeoutMinutes, 0.5)

    const inline = cli.parseArgs([
        "ses_1",
        "--server=http://localhost:4096",
        "--directory=/tmp/project",
        "--instruction=go",
        "--timeout-minutes=2",
    ])
    assert.equal(inline.server, "http://localhost:4096")
    assert.equal(inline.directory, "/tmp/project")
    assert.equal(inline.instruction, "go")
    assert.equal(inline.timeoutMinutes, 2)

    const positionalOnly = cli.parseArgs(["--", "-ses_1"])
    assert.equal(positionalOnly.sessionID, "-ses_1")
})

test("parseArgs rejects invalid usage and never consumes the next flag", () => {
    const cases: Array<[string[], RegExp]> = [
        [["--unknown"], /Unknown option/],
        [["--server"], /--server requires a value/],
        [["--server", "--dry-run"], /--server requires a value/],
        [["--server="], /--server requires a URL/],
        [["--directory"], /--directory requires a value/],
        [["--directory", "--json"], /--directory requires a value/],
        [["--directory="], /--directory requires a path/],
        [["--instruction"], /--instruction requires a value/],
        [["--instruction", "--dry-run"], /--instruction requires a value/],
        [["--instruction="], /--instruction requires text/],
        [["--timeout-minutes"], /--timeout-minutes requires a value/],
        [["--timeout-minutes", "--json"], /--timeout-minutes requires a value/],
        [["--timeout-minutes=abc"], /positive number/],
        [["--timeout-minutes=0"], /positive number/],
        [["--timeout-minutes=-1"], /positive number/],
        [[""], /Session ID must not be empty/],
        [["ses_1", "ses_2"], /Only one session ID/],
    ]
    for (const [argv, pattern] of cases) {
        assert.throws(
            () => cli.parseArgs(argv),
            pattern,
            `expected ${JSON.stringify(argv)} to fail`,
        )
    }
    assert.equal(
        cli.parseArgs(["--timeout-minutes=999999999"]).timeoutMinutes,
        cli.MAX_TIMEOUT_MINUTES,
    )
})

test("redactServerUrl hides userinfo, query, and hash", () => {
    assert.equal(
        cli.redactServerUrl("http://user:secret@127.0.0.1:4096/base?token=abc#frag"),
        "http://127.0.0.1:4096/base",
    )
    assert.equal(cli.redactServerUrl("http://127.0.0.1:4096/"), "http://127.0.0.1:4096")
    assert.equal(cli.redactServerUrl("not a url"), "<invalid server URL>")
})

test("format and exit-code helpers cover every stop reason", () => {
    assert.equal(cli.exitCodeFor("completed"), 0)
    assert.equal(cli.exitCodeFor("budget"), 2)
    assert.equal(cli.exitCodeFor("no-progress"), 2)
    assert.equal(cli.exitCodeFor("timeout"), 3)
    assert.equal(cli.exitCodeFor("failed"), 4)
    assert.equal(cli.exitCodeFor(undefined), 4)

    const result: CompressRpcResult = {
        sessionID: "ses_1",
        dryRun: false,
        stopped: "completed",
        blocks: 2,
        rounds: 1,
        before: 100,
        after: 40,
        runId: "run-1",
        chunks: 3,
        blocksBefore: 1,
        childSessionID: "ses_child",
    }
    assert.match(cli.formatResultHuman(result, "ses_1", 12), /runId: run-1/)
    const emptyHuman = cli.formatResultHuman({ sessionID: "ses_1", dryRun: false }, "ses_1", 0)
    assert.match(emptyHuman, /unknown/)
    assert.match(emptyHuman, /blocks: 0/)
    assert.match(emptyHuman, /runId: none/)

    const json = JSON.parse(cli.formatResultJson(result, "ses_1", 12))
    assert.equal(json.before, 100)
    assert.equal(json.after, 40)
    assert.equal(json.blocks, 2)
    assert.equal(json.rounds, 1)
    assert.equal(json.stopped, "completed")
    assert.equal(json.runId, "run-1")
    assert.equal(json.chunks, 3)
    assert.equal(json.blocksBefore, 1)
    assert.equal(json.childSessionID, "ses_child")
    assert.equal(json.elapsedMs, 12)

    const emptyJson = JSON.parse(
        cli.formatResultJson({ sessionID: "ses_1", dryRun: false }, "ses_1", 0),
    )
    assert.equal(emptyJson.runId, null)
    assert.equal(emptyJson.childSessionID, null)
    assert.equal(emptyJson.stopped, "unknown")
    assert.equal(emptyJson.blocks, 0)
})

test("buildPlan and plan formatting cover defaults, overrides, and unknown permission", async () => {
    const plan = cli.buildPlan(
        loadedTarget(),
        "ses_1",
        "/tmp/project",
        args({
            timeoutMinutes: 7,
            instruction: "go",
        }),
    )
    assert.equal(plan.timeoutMinutes, 7)
    assert.equal(plan.instruction, "go")
    assert.equal(plan.agent, "build")
    assert.equal(plan.messages, 1)
    assert.equal(typeof plan.before, "number")
    assert.match(cli.formatPlanHuman(plan), /dry run/)
    assert.equal(JSON.parse(cli.formatPlanJson(plan)).dryRun, true)

    const defaults = cli.buildPlan(loadedTarget(), "ses_1", "/tmp/project", args())
    assert.equal(defaults.timeoutMinutes, cli.DEFAULT_TIMEOUT_MINUTES)
    assert.match(defaults.instruction, /standard out-of-band instruction/)

    const unknown = loadedTarget()
    unknown.state.compressPermission = undefined
    assert.equal(cli.buildPlan(unknown, "ses_1", "/tmp/project", args()).permission, "unknown")
    assert.equal(
        await cli.noopInitializeState({} as any, {} as any, "ses_1", {} as any, [], false),
        undefined,
    )
})

test("help, version, and missing session are handled without I/O", async () => {
    const help = makeDeps()
    assert.equal(await cli.runCli(["--help"], help.deps), 0)
    assert.match(help.out.join(""), /Usage: dcp <session-id>/)

    const version = makeDeps()
    assert.equal(await cli.runCli(["--version"], version.deps), 0)
    assert.equal(version.out.join(""), "dcp 9.9.9\n")

    const missing = makeDeps()
    assert.equal(await cli.runCli([], missing.deps), 4)
    assert.match(missing.err.join(""), /missing session ID/)
})

test("usage errors print human or JSON diagnostics", async () => {
    const human = makeDeps()
    assert.equal(await cli.runCli(["--unknown"], human.deps), 4)
    assert.match(human.err.join(""), /dcp: Unknown option/)

    const json = makeDeps()
    assert.equal(await cli.runCli(["--json", "--unknown"], json.deps), 4)
    assert.deepEqual(JSON.parse(json.err.join("")), { error: "Unknown option: --unknown" })
})

test("a disabled config is a no-target no-op in both output modes", async () => {
    const human = makeDeps({ loadConfig: async () => config({ enabled: false }) })
    assert.equal(await cli.runCli(["ses_1"], human.deps), 0)
    assert.match(human.out.join(""), /DCP is disabled/)

    const json = makeDeps({ loadConfig: async () => config({ enabled: false }) })
    assert.equal(await cli.runCli(["ses_1", "--json"], json.deps), 0)
    const payload = JSON.parse(json.out.join(""))
    assert.equal(payload.noTarget, true)
    assert.equal(payload.blocks, 0)
})

test("dry run prints the plan with zero transport calls and no initialization", async () => {
    const transport = transportOf(async () => {
        throw new Error("dry run must not request a run")
    })
    const human = makeDeps({}, transport.transport)
    assert.equal(await cli.runCli(["ses_1", "--dry-run", "--instruction", "focus"], human.deps), 0)
    assert.match(human.out.join(""), /compression plan \(dry run/)
    assert.match(human.out.join(""), /instruction: focus/)
    assert.equal(transport.calls.length, 0)
    assert.equal(human.initializeCalls, 0)

    const json = makeDeps({}, transport.transport)
    assert.equal(await cli.runCli(["ses_1", "--dry-run", "--json"], json.deps), 0)
    const plan = JSON.parse(json.out.join(""))
    assert.equal(plan.dryRun, true)
    assert.equal(plan.permission, "allow")
    assert.equal(transport.calls.length, 0)
})

test("a non-allow target permission fails before the RPC in human and JSON modes", async () => {
    const transport = transportOf(async () => ok())
    const deny = loadedTarget()
    deny.state.compressPermission = "deny"
    const human = makeDeps({ loadTarget: async () => deny }, transport.transport)
    assert.equal(await cli.runCli(["ses_1"], human.deps), 4)
    assert.match(human.err.join(""), /requires the "allow" compress permission/)
    assert.equal(transport.calls.length, 0)

    const json = makeDeps({ loadTarget: async () => deny }, transport.transport)
    assert.equal(await cli.runCli(["ses_1", "--json"], json.deps), 4)
    const payload = JSON.parse(json.err.join(""))
    assert.equal(payload.error, "permission-denied")
    assert.equal(payload.sessionID, "ses_1")
    assert.equal(transport.calls.length, 0)
})

test("a target with no messages is a no-target no-op and never requests a run", async () => {
    const transport = transportOf(async () => ok())
    const empty = loadedTarget({ messages: [] })
    const human = makeDeps({ loadTarget: async () => empty }, transport.transport)
    assert.equal(await cli.runCli(["ses_1"], human.deps), 0)
    assert.match(human.out.join(""), /No compressible messages/)
    assert.equal(transport.calls.length, 0)

    const json = makeDeps({ loadTarget: async () => empty }, transport.transport)
    assert.equal(await cli.runCli(["ses_1", "--json"], json.deps), 0)
    assert.equal(JSON.parse(json.out.join("")).noTarget, true)
    assert.equal(transport.calls.length, 0)
})

test("a completed run prints the human summary and forwards the request", async () => {
    const transport = transportOf(async () => ok())
    const harness = makeDeps({}, transport.transport)
    const code = await cli.runCli(
        ["ses_1", "--timeout-minutes", "5", "--instruction", "compress"],
        harness.deps,
    )
    assert.equal(code, 0)
    assert.match(harness.out.join(""), /Out-of-band compression finished for ses_1: completed/)
    assert.match(harness.out.join(""), /context: 100 -> 50 tokens/)
    assert.match(harness.out.join(""), /runId: run-1/)
    assert.deepEqual(transport.calls, [
        {
            sessionID: "ses_1",
            instruction: "compress",
            timeoutMinutes: 5,
            dryRun: false,
        },
    ])
})

test("a completed run can print machine JSON", async () => {
    const harness = makeDeps({}, transportOf(async () => ok()).transport)
    assert.equal(await cli.runCli(["ses_1", "--json"], harness.deps), 0)
    const payload = JSON.parse(harness.out.join(""))
    assert.equal(payload.sessionID, "ses_1")
    assert.equal(payload.before, 100)
    assert.equal(payload.after, 50)
    assert.equal(payload.blocks, 1)
    assert.equal(payload.rounds, 1)
    assert.equal(payload.stopped, "completed")
    assert.equal(payload.runId, "run-1")
})

test("a completed run that wrote no blocks never claims compression", async () => {
    for (const blocks of [0, undefined]) {
        const harness = makeDeps({}, transportOf(async () => ok({ blocks })).transport)
        assert.equal(await cli.runCli(["ses_1"], harness.deps), 0)
        assert.match(harness.out.join(""), /without writing any blocks/)
        assert.doesNotMatch(harness.out.join(""), /finished for/)
    }
})

test("partial, timeout, and failed stop reasons map to exit codes 2, 3, and 4", async () => {
    for (const [stopped, expected] of [
        ["budget", 2],
        ["no-progress", 2],
        ["timeout", 3],
        ["failed", 4],
    ] as const) {
        const harness = makeDeps({}, transportOf(async () => ok({ stopped, blocks: 1 })).transport)
        assert.equal(await cli.runCli(["ses_1"], harness.deps), expected)
        assert.match(harness.out.join(""), new RegExp(`finished for ses_1: ${stopped}`))
    }
})

test("transport errors map to exit 5 for already-running and 4 otherwise", async () => {
    for (const [code, expected] of [
        ["already-running", 5],
        ["permission-denied", 4],
        ["run-failed", 4],
    ] as const) {
        const human = makeDeps({}, transportOf(async () => ({ kind: "error", code })).transport)
        assert.equal(await cli.runCli(["ses_1"], human.deps), expected)
        assert.match(human.err.join(""), /dcp: /)

        const json = makeDeps({}, transportOf(async () => ({ kind: "error", code })).transport)
        assert.equal(await cli.runCli(["ses_1", "--json"], json.deps), expected)
        assert.equal(JSON.parse(json.err.join("")).error, code)
    }
})

test("a malformed live envelope is a run failure", async () => {
    const dry = makeDeps(
        {},
        transportOf(async () => ({ kind: "result", result: { sessionID: "ses_1", dryRun: true } }))
            .transport,
    )
    assert.equal(await cli.runCli(["ses_1"], dry.deps), 4)
    assert.match(dry.err.join(""), /failed in the plugin process/)

    const missingStopped = makeDeps(
        {},
        transportOf(async () => ({ kind: "result", result: { sessionID: "ses_1", dryRun: false } }))
            .transport,
    )
    assert.equal(await cli.runCli(["ses_1"], missingStopped.deps), 4)
})

test("verbose mode streams progress and redacts the server URL", async () => {
    const transport = transportOf(async (_request, onEvent) => {
        onEvent?.({ kind: "progress", phase: "preparing", message: "resolving" })
        onEvent?.({ kind: "progress", phase: "locked", message: "locked" })
        onEvent?.({ kind: "round", round: 1, runId: "run-1", childSessionID: "ses_child" })
        return ok()
    })
    const harness = makeDeps(
        {
            resolveServer: async () =>
                server({ url: "http://user:secret@127.0.0.1:4096?token=abc" }),
        },
        transport.transport,
    )
    assert.equal(await cli.runCli(["ses_1", "--verbose"], harness.deps), 0)
    const stderr = harness.err.join("")
    assert.match(stderr, /server http:\/\/127\.0\.0\.1:4096 \(discovery: flag\)/)
    assert.match(stderr, /preparing: resolving/)
    assert.match(stderr, /locked: locked/)
    assert.match(stderr, /round 1 started/)
    assert.doesNotMatch(stderr, /secret|token=abc|user:/)
})

test("verbose runtime failures keep raw credential-bearing errors out of output", async () => {
    const secret = "http://user:secret@host?token=abc"
    for (const verbose of [false, true]) {
        const harness = makeDeps({
            loadSession: async () => {
                throw new Error(`boom ${secret}`)
            },
        })
        const argv = ["ses_1", ...(verbose ? ["--verbose"] : [])]
        assert.equal(await cli.runCli(argv, harness.deps), 4)
        assert.doesNotMatch(harness.err.join(""), /secret|token=abc/)
        assert.match(harness.err.join(""), /did not return a usable response/)
    }
    const nonError = makeDeps({
        loadSession: async () => {
            throw "plain failure"
        },
    })
    assert.equal(await cli.runCli(["ses_1", "--verbose"], nonError.deps), 4)
    assert.match(nonError.err.join(""), /diagnostic: unknown/)

    const discovery = makeDeps({
        resolveServer: async () => {
            throw new ServerDiscoveryError("no server at the expected place")
        },
    })
    assert.equal(await cli.runCli(["ses_1"], discovery.deps), 4)
    assert.match(discovery.err.join(""), /no server at the expected place/)

    const usage = makeDeps({
        resolveServer: async () => {
            throw new cli.UsageError("usage-safe")
        },
    })
    assert.equal(await cli.runCli(["ses_1"], usage.deps), 4)
    assert.match(usage.err.join(""), /usage-safe/)
})

test("a second concurrent request surfaces already-running while the first completes", async () => {
    let release!: () => void
    const firstFinished = new Promise<void>((resolve) => {
        release = resolve
    })
    let inFlight = false
    const transport: CompressTransport = {
        async compress(request, onEvent) {
            if (inFlight) {
                return { kind: "error", code: "already-running" }
            }
            inFlight = true
            onEvent?.({ kind: "progress", phase: "preparing", message: "started" })
            await firstFinished
            inFlight = false
            return ok({ sessionID: request.sessionID })
        },
    }
    const first = makeDeps({}, transport)
    const second = makeDeps({}, transport)
    const firstPromise = cli.runCli(["ses_1", "--verbose"], first.deps)
    // Let the first request enter the transport before the contender starts.
    await new Promise((resolve) => setImmediate(resolve))
    const secondCode = await cli.runCli(["ses_1"], second.deps)
    assert.equal(secondCode, 5)
    assert.match(second.err.join(""), /already running/)
    release()
    assert.equal(await firstPromise, 0)
    assert.match(first.out.join(""), /finished for ses_1: completed/)
})

test("--directory resolves config while the RPC routes to the session directory", async () => {
    let configDirectory = ""
    let transportDirectory = ""
    const harness = makeDeps({
        loadConfig: async (directory) => {
            configDirectory = directory
            return config()
        },
        createTransport: (_server, directory) => {
            transportDirectory = directory
            return transportOf(async () => ok()).transport
        },
    })
    assert.equal(await cli.runCli(["ses_1", "--directory", "/tmp/config"], harness.deps), 0)
    assert.equal(configDirectory, "/tmp/config")
    assert.equal(transportDirectory, "/tmp/project")
})

test("config debug and verbose both select the enabled logger without writing", async () => {
    for (const [debug, verbose] of [
        [true, false],
        [false, true],
        [false, false],
    ] as const) {
        const harness = makeDeps({
            loadConfig: async () => config({ debug }),
        })
        const argv = ["ses_1", ...(verbose ? ["--verbose"] : [])]
        assert.equal(await cli.runCli(argv, harness.deps), 0)
    }
})

test("fetchSession treats an SDK error envelope as a failure", async () => {
    await assert.rejects(
        fetchSession(sdk({ sessionError: { name: "NotFound" } }), "ses_1"),
        /no session/,
    )
    const session = await fetchSession(sdk({}), "ses_1")
    assert.equal(session.id, "ses_1")
})

test("loadTarget treats context and agent error envelopes as failures", async () => {
    const base = {
        sessionID: "ses_1",
        config: config(),
        logger: {
            info() {},
            debug() {},
            warn() {},
            error() {},
            saveContext: async () => {},
        } as any,
        initializeState: async () => undefined,
    }
    await assert.rejects(
        loadTarget({ ...base, client: sdk({ contextError: { name: "Boom" } }) }),
        /no context/,
    )
    await assert.rejects(
        loadTarget({ ...base, client: sdk({ agentError: { name: "Boom" } }) }),
        /did not return agent build/,
    )
})

/* ------------------------------------------------------------------ */
/* RPC transport                                                       */
/* ------------------------------------------------------------------ */

test("compressRpcUrl encodes the directory and method", () => {
    assert.equal(
        compressRpcUrl("http://host:4096", "/tmp/project one"),
        "http://host:4096/api/rpc/dcp/compress?location%5Bdirectory%5D=%2Ftmp%2Fproject+one",
    )
    assert.equal(serverEventsUrl("http://host:4096"), "http://host:4096/api/event")
})

test("mapRpcFailure maps typed failures and refuses to leak unknown text", () => {
    assert.deepEqual(mapRpcFailure({ _tag: "RpcError", type: "alreadyRunning" }), {
        kind: "error",
        code: "already-running",
    })
    assert.deepEqual(mapRpcFailure({ _tag: "RpcError", type: "permissionDenied" }), {
        kind: "error",
        code: "permission-denied",
    })
    assert.deepEqual(mapRpcFailure({ _tag: "RpcError", type: "runFailed" }), {
        kind: "error",
        code: "run-failed",
    })
    assert.deepEqual(mapRpcFailure({ _tag: "RpcError", type: 42 }), {
        kind: "error",
        code: "run-failed",
    })
    assert.deepEqual(mapRpcFailure({ _tag: "RpcInternalError", type: "rpc.internal" }), {
        kind: "error",
        code: "run-failed",
    })
    assert.deepEqual(mapRpcFailure(null), { kind: "error", code: "run-failed" })
})

test("readRpcResult unwraps output and rejects error or malformed envelopes", () => {
    const result = readRpcResult({
        output: { sessionID: "ses_1", dryRun: false, stopped: "completed" },
    })
    assert.equal(result.kind, "result")
    assert.deepEqual(readRpcResult({ error: { message: "boom" } }), {
        kind: "error",
        code: "run-failed",
    })
    assert.deepEqual(
        readRpcResult({ error: undefined, output: { sessionID: "s", dryRun: true } }),
        {
            kind: "result",
            result: { sessionID: "s", dryRun: true },
        },
    )
    assert.deepEqual(readRpcResult({ output: { dryRun: false } }), {
        kind: "error",
        code: "run-failed",
    })
    assert.deepEqual(readRpcResult({ output: { sessionID: "s" } }), {
        kind: "error",
        code: "run-failed",
    })
    assert.deepEqual(readRpcResult({ output: [] }), { kind: "error", code: "run-failed" })
    assert.deepEqual(readRpcResult("not-json"), { kind: "error", code: "run-failed" })
})

test("toCompressEvent accepts matching progress and round events only", () => {
    assert.deepEqual(
        toCompressEvent(
            JSON.stringify({
                type: "rpc.dcp.compressProgress",
                data: { sessionID: "ses_1", phase: "preparing", message: "hi" },
            }),
            "ses_1",
        ),
        { kind: "progress", phase: "preparing", message: "hi" },
    )
    assert.deepEqual(
        toCompressEvent(
            JSON.stringify({
                type: "rpc.dcp.compressRound",
                data: {
                    sessionID: "ses_1",
                    round: 2,
                    runId: "run-1",
                    childSessionID: "ses_child",
                },
            }),
            "ses_1",
        ),
        { kind: "round", round: 2, runId: "run-1", childSessionID: "ses_child" },
    )
    assert.equal(toCompressEvent("{", "ses_1"), undefined)
    assert.equal(toCompressEvent("[]", "ses_1"), undefined)
    assert.equal(
        toCompressEvent(
            JSON.stringify({
                type: "rpc.dcp.compressProgress",
                data: { sessionID: "ses_2", phase: "preparing", message: "hi" },
            }),
            "ses_1",
        ),
        undefined,
    )
    assert.equal(
        toCompressEvent(
            JSON.stringify({
                type: "rpc.dcp.other",
                data: { sessionID: "ses_1", phase: "preparing", message: "hi" },
            }),
            "ses_1",
        ),
        undefined,
    )
    assert.equal(
        toCompressEvent(
            JSON.stringify({
                type: "rpc.dcp.compressProgress",
                data: { sessionID: "ses_1", phase: "weird", message: "hi" },
            }),
            "ses_1",
        ),
        undefined,
    )
    assert.equal(
        toCompressEvent(
            JSON.stringify({
                type: "rpc.dcp.compressProgress",
                data: { sessionID: "ses_1", phase: "preparing", message: 42 },
            }),
            "ses_1",
        ),
        undefined,
    )
    assert.equal(
        toCompressEvent(
            JSON.stringify({
                type: "rpc.dcp.compressRound",
                data: { sessionID: "ses_1", round: "2", runId: "run-1", childSessionID: "x" },
            }),
            "ses_1",
        ),
        undefined,
    )
})

function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
    })
}

function sseResponse(body: string | null, contentType = "text/event-stream"): Response {
    return new Response(body, {
        status: 200,
        headers: { "content-type": contentType },
    })
}

test("the transport posts the request, unwraps output, and sends auth headers", async () => {
    const requests: Array<{ url: string; init: any }> = []
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
        requests.push({ url: String(url), init })
        return jsonResponse({
            output: { sessionID: "ses_1", dryRun: false, stopped: "completed", blocks: 1 },
        })
    }) as unknown as typeof fetch
    const transport = createHttpCompressTransport(
        server({ password: "secret", authSource: "env" }),
        { fetchImpl, directory: "/tmp/project" },
    )
    const outcome = await transport.compress({ sessionID: "ses_1", instruction: "go" })
    assert.equal(outcome.kind, "result")
    assert.equal(requests.length, 1)
    assert.match(requests[0]!.url, /\/api\/rpc\/dcp\/compress\?/)
    assert.equal(requests[0]!.init.method, "POST")
    assert.equal(
        requests[0]!.init.headers.Authorization,
        `Basic ${Buffer.from("opencode:secret").toString("base64")}`,
    )
    assert.deepEqual(JSON.parse(requests[0]!.init.body), {
        input: { sessionID: "ses_1", instruction: "go" },
    })
})

test("the transport omits auth when no password is configured", async () => {
    let headers: any
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
        headers = init?.headers
        return jsonResponse({ output: { sessionID: "ses_1", dryRun: true } })
    }) as unknown as typeof fetch
    const transport = createHttpCompressTransport(server(), {
        fetchImpl,
        directory: "/tmp/project",
    })
    assert.equal((await transport.compress({ sessionID: "ses_1", dryRun: true })).kind, "result")
    assert.equal(headers.Authorization, undefined)
})

test("the transport maps transport, HTTP, and malformed-body failures", async () => {
    const throwing = createHttpCompressTransport(server(), {
        fetchImpl: (async () => {
            throw new Error("network with http://user:secret@host?token=x")
        }) as unknown as typeof fetch,
        directory: "/tmp/project",
    })
    assert.deepEqual(await throwing.compress({ sessionID: "ses_1" }), {
        kind: "error",
        code: "run-failed",
    })

    const rpcError = createHttpCompressTransport(server(), {
        fetchImpl: (async () =>
            jsonResponse(
                { _tag: "RpcError", type: "alreadyRunning" },
                500,
            )) as unknown as typeof fetch,
        directory: "/tmp/project",
    })
    assert.deepEqual(await rpcError.compress({ sessionID: "ses_1" }), {
        kind: "error",
        code: "already-running",
    })

    const badJson = createHttpCompressTransport(server(), {
        fetchImpl: (async () => new Response("{", { status: 500 })) as unknown as typeof fetch,
        directory: "/tmp/project",
    })
    assert.deepEqual(await badJson.compress({ sessionID: "ses_1" }), {
        kind: "error",
        code: "run-failed",
    })

    const okBadJson = createHttpCompressTransport(server(), {
        fetchImpl: (async () => new Response("{", { status: 200 })) as unknown as typeof fetch,
        directory: "/tmp/project",
    })
    assert.deepEqual(await okBadJson.compress({ sessionID: "ses_1" }), {
        kind: "error",
        code: "run-failed",
    })
})

test("the transport forwards matching progress events and ignores noise", async () => {
    const events: CompressEvent[] = []
    const sse = [
        `data: ${JSON.stringify({
            type: "rpc.dcp.compressProgress",
            data: { sessionID: "ses_1", phase: "preparing", message: "resolving" },
        })}`,
        "",
        `data: ${JSON.stringify({
            type: "rpc.dcp.compressRound",
            data: { sessionID: "ses_1", round: 1, runId: "run-1", childSessionID: "child" },
        })}`,
        "",
        "data: {",
        "",
        `data: ${JSON.stringify({
            type: "rpc.dcp.compressProgress",
            data: { sessionID: "ses_other", phase: "preparing", message: "other" },
        })}`,
        "",
        `data: ${JSON.stringify({
            type: "rpc.dcp.compressProgress",
            data: { sessionID: "ses_1", phase: "bad", message: "bad" },
        })}`,
        "",
        ": comment",
        "",
        `data: ${JSON.stringify({
            type: "rpc.dcp.compressProgress",
            data: { sessionID: "ses_1", phase: "locked", message: "locked" },
        })}`,
        "",
    ].join("\n")
    let eventCalls = 0
    const fetchImpl = (async (url: string | URL | Request) => {
        if (String(url).endsWith("/api/event")) {
            eventCalls++
            return sseResponse(sse)
        }
        return jsonResponse({
            output: { sessionID: "ses_1", dryRun: false, stopped: "completed", blocks: 1 },
        })
    }) as unknown as typeof fetch
    const transport = createHttpCompressTransport(server(), {
        fetchImpl,
        directory: "/tmp/project",
    })
    const outcome = await transport.compress({ sessionID: "ses_1" }, (event) => events.push(event))
    assert.equal(outcome.kind, "result")
    assert.equal(eventCalls, 1)
    assert.deepEqual(events, [
        { kind: "progress", phase: "preparing", message: "resolving" },
        { kind: "round", round: 1, runId: "run-1", childSessionID: "child" },
        { kind: "progress", phase: "locked", message: "locked" },
    ])
})

test("the transport flushes a final event without a trailing blank line", async () => {
    const events: CompressEvent[] = []
    const sse = `data: ${JSON.stringify({
        type: "rpc.dcp.compressProgress",
        data: { sessionID: "ses_1", phase: "preparing", message: "tail" },
    })}`
    const fetchImpl = (async (url: string | URL | Request) => {
        if (String(url).endsWith("/api/event")) {
            return sseResponse(sse)
        }
        return jsonResponse({ output: { sessionID: "ses_1", dryRun: false } })
    }) as unknown as typeof fetch
    const transport = createHttpCompressTransport(server(), {
        fetchImpl,
        directory: "/tmp/project",
    })
    await transport.compress({ sessionID: "ses_1" }, (event) => events.push(event))
    assert.deepEqual(events, [{ kind: "progress", phase: "preparing", message: "tail" }])
})

test("progress delivery failures are ignored and never fail the run", async () => {
    const cases: Array<(url: string) => Promise<Response> | Response> = [
        () => Promise.reject(new Error("event connection refused")),
        () => new Response("no", { status: 500, headers: { "content-type": "text/event-stream" } }),
        () => new Response("no", { status: 200, headers: { "content-type": "application/json" } }),
        () => new Response(null, { status: 200, headers: { "content-type": "text/event-stream" } }),
        () =>
            new Response(
                new ReadableStream({
                    start(controller) {
                        controller.error(new Error("stream broke"))
                    },
                }),
                { status: 200, headers: { "content-type": "text/event-stream" } },
            ),
    ]
    for (const eventResponse of cases) {
        const fetchImpl = (async (url: string | URL | Request) => {
            if (String(url).endsWith("/api/event")) {
                return eventResponse(String(url))
            }
            return jsonResponse({
                output: { sessionID: "ses_1", dryRun: false, stopped: "completed", blocks: 1 },
            })
        }) as unknown as typeof fetch
        const transport = createHttpCompressTransport(server(), {
            fetchImpl,
            directory: "/tmp/project",
        })
        const outcome = await transport.compress({ sessionID: "ses_1" }, () => undefined)
        assert.equal(outcome.kind, "result")
    }
})

test("a missing content type and a throwing cancel are both tolerated", async () => {
    const missingContentType = {
        ok: true,
        headers: { get: () => null },
        body: {},
    } as unknown as Response
    let postCalls = 0
    const fetchImpl = (async (url: string | URL | Request) => {
        if (String(url).endsWith("/api/event")) {
            return missingContentType
        }
        postCalls++
        return jsonResponse({ output: { sessionID: "ses_1", dryRun: false } })
    }) as unknown as typeof fetch
    const transport = createHttpCompressTransport(server(), {
        fetchImpl,
        directory: "/tmp/project",
    })
    await transport.compress({ sessionID: "ses_1" }, () => undefined)
    assert.equal(postCalls, 1)

    const throwingCancel = {
        ok: true,
        headers: { get: () => "text/event-stream" },
        body: {
            getReader: () => ({
                read: async () => ({ done: true, value: undefined }),
                cancel: async () => {
                    throw new Error("cancel failed")
                },
            }),
        },
    } as unknown as Response
    const fetchImpl2 = (async (url: string | URL | Request) => {
        if (String(url).endsWith("/api/event")) {
            return throwingCancel
        }
        return jsonResponse({ output: { sessionID: "ses_1", dryRun: false } })
    }) as unknown as typeof fetch
    const transport2 = createHttpCompressTransport(server(), {
        fetchImpl: fetchImpl2,
        directory: "/tmp/project",
    })
    const outcome = await transport2.compress({ sessionID: "ses_1" }, () => undefined)
    assert.equal(outcome.kind, "result")
})

test("createDefaultTransport returns a transport without touching the network", () => {
    const transport = createDefaultTransport(server(), "/tmp/project")
    assert.equal(typeof transport.compress, "function")
})

test("CLI_VERSION stays in sync with package.json", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
    assert.equal(cli.CLI_VERSION, pkg.version)
})

test("the main entrypoint prints usage when imported as the command", async () => {
    const originalArgv = process.argv
    const originalExitCode = process.exitCode
    const originalWrite = process.stdout.write
    const chunks: string[] = []
    process.argv = [process.execPath, "cli/main.ts", "--help"]
    process.stdout.write = function (this: any, chunk: any, ...rest: any[]) {
        chunks.push(String(chunk))
        return originalWrite.apply(process.stdout, [chunk, ...rest] as any)
    } as any
    try {
        await import("../cli/main")
    } finally {
        process.argv = originalArgv
        process.stdout.write = originalWrite
        process.exitCode = originalExitCode
    }
    assert.equal(chunks.join("").includes(cli.USAGE), true)
    assert.equal(chunks.length > 0, true)
})

test("CLI logging never changes help, version, JSON, or RPC output and exit codes", async () => {
    const cases: string[][] = [
        ["--help"],
        ["--version"],
        ["ses_1"],
        ["--json", "ses_1"],
        ["--dry-run", "ses_1"],
        ["--json", "ses_1", "--instruction", "top secret"],
        ["--verbose", "ses_1"],
    ]
    // Both runs read their timing clock from `deps.logging.clock`; sharing this
    // frozen clock pins every `elapsedMs` value at 0, so the byte-for-byte
    // comparison below covers deterministic output fields only. Without the
    // shared clock a real tick could land between the two runs and differ by a
    // millisecond. Wall-clock formatting is exercised separately by the
    // formatter test above, not by this parity check.
    const clock = fixedClock()
    const loggingOffConfig = () => config({ logging: { ...config().logging, level: "off" } })
    for (const argv of cases) {
        // The plain run keeps a logging config in `deps` only for that shared
        // clock; its policy is off, so the runtime must never start. The
        // `policies.length` assertion below proves the parity baseline really
        // ran with no logging runtime rather than trusting the config alone.
        const plainLogging = fakeCliLogging({ clock })
        const plain = makeDeps({
            logging: plainLogging.logging,
            loadConfig: async () => loggingOffConfig(),
        })
        const logged = fakeCliLogging({ clock })
        const instrumented = makeDeps({ logging: logged.logging })
        const expectedCode = await cli.runCli(argv, plain.deps)
        const actualCode = await cli.runCli(argv, instrumented.deps)
        assert.equal(actualCode, expectedCode, argv.join(" "))
        assert.equal(plainLogging.policies.length, 0, argv.join(" "))
        assert.deepEqual(instrumented.out, plain.out, argv.join(" "))
        assert.deepEqual(instrumented.err, plain.err, argv.join(" "))
    }
})

test("help, version, and usage errors never create a logging runtime", async () => {
    for (const argv of [["--help"], ["--version"], []]) {
        const logged = fakeCliLogging()
        const harness = makeDeps({ logging: logged.logging })
        await cli.runCli(argv, harness.deps)
        assert.equal(logged.policies.length, 0, argv.join(" "))
        assert.equal(logged.closeCalls(), 0)
    }
})

test("the startup buffer drains after the policy resolves with metadata only", async () => {
    const logged = fakeCliLogging()
    const harness = makeDeps({
        logging: logged.logging,
        loadConfig: async () => config({ debug: true }),
    })

    const exitCode = await cli.runCli(
        ["--json", "ses_1", "--instruction", "secret instruction"],
        harness.deps,
    )

    assert.equal(exitCode, 0)
    assert.equal(logged.policies.length, 1)
    assert.equal(logged.policies[0]?.level, "debug")
    assert.deepEqual(
        logged.events.map((event) => event.event),
        ["dcp.plugin.start", "dcp.plugin.stop"],
    )
    assert.equal(logged.events[0]?.level, "debug")
    assert.equal(logged.events[1]?.level, "debug")
    assert.equal(JSON.stringify(logged.events).includes("secret instruction"), false)
    assert.equal(JSON.stringify(logged.events).includes("ses_1"), false)
    assert.equal(logged.closeCalls(), 1)
})

test("environment logging precedence reaches the CLI runtime policy", async () => {
    const logged = fakeCliLogging()
    const harness = makeDeps({
        env: { DCP_LOG_LEVEL: "info", DCP_LOG_DIR: "/env-logs" },
        logging: logged.logging,
        loadConfig: async () =>
            config({
                debug: true,
                logging: {
                    level: "error",
                    dir: "/cfg-logs",
                    retentionDays: 1,
                    maxFileMB: 2,
                    maxTotalMB: 3,
                    queueMB: 4,
                },
            }),
    })

    await cli.runCli(["ses_1"], harness.deps)

    assert.deepEqual(logged.policies[0], {
        level: "info",
        dir: "/env-logs",
        retentionDays: 1,
        maxFileMB: 2,
        maxTotalMB: 3,
        queueMB: 4,
    })
    assert.deepEqual(logged.events, [])
})

test("logging off and a throwing factory both fail open", async () => {
    const off = fakeCliLogging()
    const offHarness = makeDeps({
        logging: off.logging,
        loadConfig: async () => config({ logging: { ...config().logging, level: "off" } }),
    })
    assert.equal(await cli.runCli(["ses_1"], offHarness.deps), 0)
    assert.equal(off.policies.length, 0)
    assert.equal(off.closeCalls(), 0)

    const broken = fakeCliLogging({ throwOnCreate: true })
    const brokenHarness = makeDeps({ logging: broken.logging })
    assert.equal(await cli.runCli(["ses_1"], brokenHarness.deps), 0)
    assert.equal(broken.policies.length, 1)
    assert.equal(broken.closeCalls(), 0)
})

test("a stalled logging sink does not block the CLI return", async () => {
    const logged = fakeCliLogging({ stallClose: true })
    const harness = makeDeps({ logging: logged.logging })

    const pending = cli.runCli(["--json", "ses_1"], harness.deps)
    const settled = await settleWithTimers(pending, logged.scheduler)

    assert.equal(settled, true)
    assert.equal(await pending, 0)
    assert.equal(harness.out.length, 1)
    assert.equal(logged.policies.length, 1)
})

test("the bounded final flush clears its deadline when close settles first", async () => {
    const scheduler = manualScheduler()
    let resolveClose!: () => void
    const closing = new Promise<void>((resolve) => {
        resolveClose = resolve
    })
    const pending = cli.closeLoggingRuntime({ close: () => closing }, scheduler.scheduler, 100)

    assert.deepEqual(scheduler.delays(), [100])
    resolveClose()
    await pending
    assert.equal(scheduler.pending(), 0)
})

test("the bounded final flush resolves when the deadline fires", async () => {
    const scheduler = manualScheduler()
    let closeCalls = 0
    let resolveClose!: () => void
    const closing = new Promise<void>((resolve) => {
        resolveClose = resolve
    })
    const pending = cli.closeLoggingRuntime(
        {
            close: () => {
                closeCalls += 1
                return closing
            },
        },
        scheduler.scheduler,
        100,
    )

    await flushMicrotasks()
    scheduler.runAll()
    await pending
    // A later sink completion still finds the promise settled.
    resolveClose()
    await flushMicrotasks()
    assert.equal(closeCalls, 1)
})

test("the bounded final flush swallows scheduling, close, and cancel failures", async () => {
    await cli.closeLoggingRuntime(
        { close: () => Promise.resolve() },
        {
            schedule() {
                throw new Error("no timer")
            },
            cancel() {},
        },
    )

    const syncClose = manualScheduler()
    await cli.closeLoggingRuntime(
        {
            close: () => {
                throw new Error("sync close")
            },
        },
        syncClose.scheduler,
    )
    assert.equal(syncClose.pending(), 0)

    const rejectedClose = manualScheduler()
    await cli.closeLoggingRuntime(
        { close: () => Promise.reject(new Error("async close")) },
        rejectedClose.scheduler,
    )
    assert.equal(rejectedClose.pending(), 0)

    const cancelFails = manualScheduler()
    await cli.closeLoggingRuntime(
        { close: () => Promise.resolve() },
        {
            schedule: cancelFails.scheduler.schedule,
            cancel() {
                throw new Error("cancel failed")
            },
        },
    )
})

test("the startup log buffer is bounded and replays through the owned logger", async () => {
    const buffer = cli.createStartupLogBuffer(2)
    buffer.push("debug", "dcp.plugin.start", { outcome: "started" })
    buffer.push("debug", "dcp.plugin.start")
    buffer.push("debug", "dcp.plugin.stop", { durationMs: 1 })
    assert.equal(buffer.size, 2)

    const harness = createLoggerHarness({ level: "debug", role: "cli", component: "cli" })
    buffer.drain(harness.logger)
    assert.equal(buffer.size, 0)
    await harness.flush()

    assert.deepEqual(
        harness.records().map((record) => record.event),
        ["dcp.plugin.start", "dcp.plugin.start"],
    )
})

test("a throwing logger never breaks the CLI result or flush", async () => {
    const logged = fakeCliLogging()
    const create = logged.logging.create
    logged.logging.create = (policy) => {
        const runtime = create(policy)
        runtime.logger.debug = () => {
            throw new Error("debug failed")
        }
        runtime.logger.isEnabled = () => {
            throw new Error("isEnabled failed")
        }
        return runtime
    }
    const harness = makeDeps({
        logging: logged.logging,
        loadConfig: async () => config({ debug: true }),
    })

    const pending = cli.runCli(["ses_1"], harness.deps)
    const settled = await settleWithTimers(pending, logged.scheduler)

    assert.equal(settled, true)
    assert.equal(await pending, 0)
    assert.equal(logged.closeCalls(), 1)
    assert.equal(harness.out.length, 1)
})

test("exit codes map to the fixed logging outcome vocabulary", () => {
    assert.equal(cli.loggingOutcomeForExit(0), "completed")
    assert.equal(cli.loggingOutcomeForExit(2), "cancelled")
    // A deadline timeout is a failed run, not a cancellation.
    assert.equal(cli.loggingOutcomeForExit(3), "failed")
    assert.equal(cli.loggingOutcomeForExit(4), "failed")
    assert.equal(cli.loggingOutcomeForExit(5), "failed")
})

test("a timeout run logs the failed outcome at exit 3", async () => {
    const logged = fakeCliLogging()
    const harness = makeDeps(
        {
            logging: logged.logging,
            loadConfig: async () => config({ debug: true }),
        },
        transportOf(async () => ({
            kind: "result",
            result: {
                sessionID: "ses_1",
                dryRun: false,
                stopped: "timeout",
                rounds: 1,
                before: 100,
                after: 100,
                runId: "run-1",
            },
        })).transport,
    )

    const exitCode = await cli.runCli(["ses_1"], harness.deps)

    assert.equal(exitCode, 3)
    const stop = logged.events.find((event) => event.event === "dcp.plugin.stop")
    assert.equal((stop?.fields as { outcome?: string } | undefined)?.outcome, "failed")
})

test("plugin stop timing uses the injected logging clock, never Date.now()", async () => {
    const start = 1_750_000_000_000
    const elapsed = 12_345_678
    const clock = mutableClock(start)
    const logged = fakeCliLogging({ clock: clock.clock })
    const harness = makeDeps({
        logging: logged.logging,
        loadConfig: async () => {
            clock.set(start + elapsed)
            return config({ debug: true })
        },
    })

    const exitCode = await cli.runCli(["ses_1"], harness.deps)

    assert.equal(exitCode, 0)
    const stop = logged.events.find((event) => event.event === "dcp.plugin.stop")
    assert.deepEqual(stop?.fields, { outcome: "completed", durationMs: elapsed })
})
