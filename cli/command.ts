/**
 * `dcp` command logic.
 *
 * The command is a thin client of the plugin's `dcp.compress` RPC. It keeps the
 * standalone CLI foundation (server discovery, SDK adapter, config loader, and
 * target loader) for a read-only preflight, then asks the OpenCode server to
 * run the compression inside the DCP plugin process. The CLI never creates an
 * out-of-band lock, runtime, or session state; the plugin owns all of those.
 *
 * Preflight uses the same permission resolution as the plugin and refuses a
 * live request unless the target resolves to the `allow` permission. The final
 * metrics come from the RPC result, so no projection runs after the plugin has
 * released its lock.
 */

import { Logger } from "../lib/logger"
import { projectContextTokens } from "../lib/compress/oob"
import {
    DCP_EVENTS,
    type DcpEventFields,
    type DcpEventName,
    type LogOutcome,
} from "../lib/logging/catalog"
import type { EnabledLogLevel } from "../lib/logging/levels"
import type { LoggingRuntime, StructuredLogger } from "../lib/logging"
import { createSystemLogClock } from "../lib/logging/adapters"
import type { LogClock, LogScheduler } from "../lib/logging/types"
import { resolveCliLoggingConfig, type ResolvedCliLoggingConfig } from "./config"
import { ServerDiscoveryError, type ResolveServerInput } from "./discovery"
import {
    fetchSession,
    loadTarget,
    type InitializeSessionState,
    type LoadedTarget,
    type LoadTargetInput,
} from "./target"
import type {
    CliConfig,
    CompressEvent,
    CompressFailureCode,
    CompressOutcome,
    CompressRpcResult,
    CompressStopReason,
    CompressTransport,
    DiscoveryEnvironment,
    ReadFileSystem,
    ServerInfo,
    SdkClient,
    SdkClientFactory,
} from "./types"
import type { SessionV2Info } from "@opencode-ai/sdk/v2/types"

/** Keep in sync with package.json; printed by `--version`. */
export const CLI_VERSION = "4.0.1"
export const DEFAULT_TIMEOUT_MINUTES = 30
/**
 * Node clamps `setTimeout` delays above a signed 32-bit millisecond value to
 * 1ms. The plugin owns the real deadline, but the CLI still bounds the value it
 * forwards so a huge `--timeout-minutes` cannot wrap a timer anywhere downstream.
 */
export const MAX_TIMEOUT_MINUTES = Math.floor(2_147_483_647 / 60_000)

/** Bounded metadata-only buffer used until the logging policy resolves. */
export const STARTUP_LOG_BUFFER_LIMIT = 16
/** Best-effort final flush budget on normal CLI return. */
export const DEFAULT_CLI_LOG_FLUSH_MS = 100

export interface BufferedCliLog {
    level: EnabledLogLevel
    event: DcpEventName
    fields?: DcpEventFields
}

export interface StartupLogBuffer {
    readonly size: number
    push(level: EnabledLogLevel, event: DcpEventName, fields?: DcpEventFields): void
    drain(logger: StructuredLogger): void
}

/**
 * Hold at most `limit` metadata records until the config policy is known.
 * Records are dropped once the bound is reached: startup logging must never
 * grow without bound before it can be enabled or discarded.
 */
export function createStartupLogBuffer(limit = STARTUP_LOG_BUFFER_LIMIT): StartupLogBuffer {
    const entries: BufferedCliLog[] = []
    return {
        get size() {
            return entries.length
        },
        push(level, event, fields) {
            if (entries.length >= limit) {
                return
            }
            entries.push(fields === undefined ? { level, event } : { level, event, fields })
        },
        drain(logger) {
            for (const entry of entries) {
                logger[entry.level](entry.event, entry.fields)
            }
            entries.length = 0
        },
    }
}

/**
 * Request a best-effort final flush. The close promise settles first or the
 * timer fires at `timeoutMs`, whichever comes first; the timer stays
 * referenced while the close is awaited and is cleared on every exit path
 * (R-0008). A stalled sink therefore never blocks the CLI return.
 */
export function closeLoggingRuntime(
    runtime: Pick<LoggingRuntime, "close">,
    scheduler: LogScheduler,
    timeoutMs = DEFAULT_CLI_LOG_FLUSH_MS,
): Promise<void> {
    return new Promise((resolve) => {
        let settled = false
        let armed = false
        let handle: unknown
        const settle = () => {
            if (settled) {
                return
            }
            settled = true
            if (armed) {
                try {
                    scheduler.cancel(handle)
                } catch {}
            }
            resolve()
        }
        try {
            handle = scheduler.schedule(settle, timeoutMs)
            armed = true
        } catch {
            settle()
            return
        }
        let closing: Promise<void>
        try {
            closing = runtime.close()
        } catch {
            settle()
            return
        }
        closing.then(settle, settle)
    })
}

/**
 * Fixed exit-code to logging-outcome table. Exit 3 is a deadline timeout and
 * therefore a failed run, never a user cancellation; every unlisted code is a
 * failure too.
 */
const OUTCOME_BY_EXIT_CODE: Readonly<Record<number, LogOutcome>> = {
    0: "completed",
    2: "cancelled",
    3: "failed",
}

/** Map a CLI exit code to the fixed logging outcome vocabulary. */
export function loggingOutcomeForExit(exitCode: number): LogOutcome {
    return OUTCOME_BY_EXIT_CODE[exitCode] ?? "failed"
}

/** Injectable CLI logging lifecycle; production binds the real factory. */
export interface CliLoggingOptions {
    create: (policy: ResolvedCliLoggingConfig) => LoggingRuntime
    scheduler: LogScheduler
    /** Injected clock for deterministic START/STOP timing (R-0004). */
    clock?: LogClock
    flushMs?: number
}

interface ActiveCliLogging {
    runtime: LoggingRuntime
    scheduler: LogScheduler
    clock: LogClock
    flushMs: number
}

function beginCliLogging(
    deps: CommandDependencies,
    config: Pick<CliConfig, "debug" | "logging">,
    startup: StartupLogBuffer,
): ActiveCliLogging | undefined {
    const options = deps.logging
    if (!options) {
        return undefined
    }
    const policy = resolveCliLoggingConfig(config, deps.env)
    if (policy.level === "off") {
        return undefined
    }
    let runtime: LoggingRuntime
    try {
        runtime = options.create(policy)
    } catch {
        return undefined
    }
    try {
        startup.drain(runtime.logger)
    } catch {}
    return {
        runtime,
        scheduler: options.scheduler,
        clock: options.clock ?? createSystemLogClock(),
        flushMs: options.flushMs ?? DEFAULT_CLI_LOG_FLUSH_MS,
    }
}

async function finishCliLogging(
    active: ActiveCliLogging | undefined,
    outcome: LogOutcome,
    startedAt: number,
): Promise<void> {
    if (!active) {
        return
    }
    try {
        if (active.runtime.logger.isEnabled("debug")) {
            active.runtime.logger.debug(DCP_EVENTS.pluginStop, {
                outcome,
                durationMs: Math.max(0, active.clock.now() - startedAt),
            })
        }
    } catch {}
    await closeLoggingRuntime(active.runtime, active.scheduler, active.flushMs)
}

export const USAGE = `Usage: dcp <session-id> [options]

Run one out-of-band compression for an OpenCode session. The CLI resolves the
DCP config and target, then asks the running OpenCode server to compress the
session inside the DCP plugin process. The plugin owns the per-session lock and
the worker runtime; the CLI never starts a second lock or a local worker.

Options:
  --instruction <text>     Instruction for the compression agent
                           (default: the plugin's standard OOB instruction)
  --json                   Print machine-readable JSON
  --server <url>           OpenCode server URL (overrides environment and discovery)
  --directory <path>       Directory used to resolve the DCP config
  --timeout-minutes <n>    Overall deadline in minutes (default: ${DEFAULT_TIMEOUT_MINUTES},
                           maximum: ${MAX_TIMEOUT_MINUTES}; the plugin enforces it)
  --dry-run                Resolve config and target, print the plan, change nothing
  --verbose                Stream plugin progress to stderr
  -h, --help               Show this help
  --version                Show the version

Exit codes:
  0  completed, including a legitimate no-target no-op
  2  partial: the budget was exhausted or a round made no progress
  3  timeout: the plugin's deadline was reached
  4  usage, config, permission, or runtime failure
  5  another out-of-band compression already holds this session's lock

Server discovery precedence:
  1. --server <url>
  2. OPENCODE_SERVER_URL
  3. $XDG_STATE_HOME/opencode/service.json
     (default: ~/.local/state/opencode/service.json)

Authentication uses OPENCODE_SERVER_USERNAME (default: opencode) and
OPENCODE_SERVER_PASSWORD. A discovered local service may provide its own
password; credentials are never printed.
`

export class UsageError extends Error {
    constructor(message: string) {
        super(message)
        this.name = "UsageError"
    }
}

export interface CommandArgs {
    help: boolean
    version: boolean
    json: boolean
    dryRun: boolean
    verbose: boolean
    sessionID?: string
    server?: string
    directory?: string
    instruction?: string
    timeoutMinutes?: number
}

export interface CommandDependencies {
    env: DiscoveryEnvironment
    fs: ReadFileSystem
    homeDir: string
    stdout: (text: string) => void
    stderr: (text: string) => void
    resolveServer: (input: ResolveServerInput) => Promise<ServerInfo>
    createClient: SdkClientFactory
    /** Resolve config from the session's directory, not the process cwd. */
    loadConfig: (cwd: string) => Promise<CliConfig>
    loadSession: (client: SdkClient, sessionID: string) => Promise<SessionV2Info>
    loadTarget: (input: LoadTargetInput) => Promise<LoadedTarget>
    /** Read-only initializer: preflight must never persist migrated state. */
    initializeState: InitializeSessionState
    /** Transport bound to the target session's plugin directory. */
    createTransport: (server: ServerInfo, directory: string) => CompressTransport
    /** Optional health probe for discovered registrations. */
    healthCheck?: (server: ServerInfo) => Promise<boolean>
    /** Optional structured logging lifecycle; omitted in tests that do not need it. */
    logging?: CliLoggingOptions
    version: string
}

/** Read-only initializer used by CLI preflight; it deliberately writes nothing. */
export const noopInitializeState: InitializeSessionState = async () => undefined

export interface CompressionPlan {
    sessionID: string
    agent: string
    directory: string
    messages: number
    before: number
    permission: string
    timeoutMinutes: number
    instruction: string
}

function readOptionValue(
    arg: string,
    name: string,
    argv: string[],
    index: number,
): { value: string; nextIndex: number } {
    if (arg.startsWith(`${name}=`)) {
        return { value: arg.slice(name.length + 1), nextIndex: index }
    }
    const value = argv[index + 1]
    // A missing value must never consume the next flag. This is what kept a
    // `--instruction --dry-run` invocation from taking the mutating path.
    if (value === undefined || value.startsWith("-")) {
        throw new UsageError(`${name} requires a value`)
    }
    return { value, nextIndex: index + 1 }
}

function parseTimeout(raw: string): number {
    const value = Number(raw)
    if (!Number.isFinite(value) || value <= 0) {
        throw new UsageError("--timeout-minutes must be a positive number")
    }
    return Math.min(value, MAX_TIMEOUT_MINUTES)
}

export function parseArgs(argv: string[]): CommandArgs {
    const result: CommandArgs = {
        help: false,
        version: false,
        json: false,
        dryRun: false,
        verbose: false,
    }
    let positionalOnly = false

    for (let index = 0; index < argv.length; index++) {
        const arg = argv[index]!
        if (!positionalOnly && arg === "--") {
            positionalOnly = true
            continue
        }
        if (!positionalOnly && (arg === "--help" || arg === "-h")) {
            result.help = true
            continue
        }
        if (!positionalOnly && arg === "--version") {
            result.version = true
            continue
        }
        if (!positionalOnly && arg === "--json") {
            result.json = true
            continue
        }
        if (!positionalOnly && arg === "--dry-run") {
            result.dryRun = true
            continue
        }
        if (!positionalOnly && arg === "--verbose") {
            result.verbose = true
            continue
        }
        if (!positionalOnly && (arg === "--server" || arg.startsWith("--server="))) {
            const option = readOptionValue(arg, "--server", argv, index)
            if (!option.value.trim()) {
                throw new UsageError("--server requires a URL")
            }
            result.server = option.value.trim()
            index = option.nextIndex
            continue
        }
        if (!positionalOnly && (arg === "--directory" || arg.startsWith("--directory="))) {
            const option = readOptionValue(arg, "--directory", argv, index)
            if (!option.value.trim()) {
                throw new UsageError("--directory requires a path")
            }
            result.directory = option.value.trim()
            index = option.nextIndex
            continue
        }
        if (!positionalOnly && (arg === "--instruction" || arg.startsWith("--instruction="))) {
            const option = readOptionValue(arg, "--instruction", argv, index)
            if (!option.value.trim()) {
                throw new UsageError("--instruction requires text")
            }
            result.instruction = option.value
            index = option.nextIndex
            continue
        }
        if (
            !positionalOnly &&
            (arg === "--timeout-minutes" || arg.startsWith("--timeout-minutes="))
        ) {
            const option = readOptionValue(arg, "--timeout-minutes", argv, index)
            result.timeoutMinutes = parseTimeout(option.value)
            index = option.nextIndex
            continue
        }
        if (!positionalOnly && arg.startsWith("-")) {
            throw new UsageError(`Unknown option: ${arg}`)
        }
        const sessionID = arg.trim()
        if (!sessionID) {
            throw new UsageError("Session ID must not be empty")
        }
        if (result.sessionID) {
            throw new UsageError("Only one session ID may be given")
        }
        result.sessionID = sessionID
    }

    return result
}

function requestedJson(argv: string[]): boolean {
    return argv.includes("--json")
}

/**
 * Remove credentials and query/hash data from a server URL before it reaches
 * any human-readable output. An unparseable value is never echoed.
 */
export function redactServerUrl(raw: string): string {
    let url: URL
    try {
        url = new URL(raw)
    } catch {
        return "<invalid server URL>"
    }
    const path = url.pathname.replace(/\/+$/, "")
    return `${url.protocol}//${url.host}${path}`
}

function emitError(deps: CommandDependencies, json: boolean, message: string): void {
    if (json) {
        deps.stderr(`${JSON.stringify({ error: message })}\n`)
        return
    }
    deps.stderr(`dcp: ${message}\n`)
}

function failureMessage(code: CompressFailureCode, sessionID: string): string {
    switch (code) {
        case "already-running":
            return `An out-of-band compression is already running for session ${sessionID}.`
        case "permission-denied":
            return `Out-of-band compression requires the "allow" compress permission for this session.`
        case "run-failed":
            return "The out-of-band compression failed in the plugin process."
    }
}

function emitFailure(
    deps: CommandDependencies,
    json: boolean,
    sessionID: string,
    code: CompressFailureCode,
): void {
    const message = failureMessage(code, sessionID)
    if (json) {
        deps.stderr(`${JSON.stringify({ error: code, sessionID, message })}\n`)
        return
    }
    deps.stderr(`dcp: ${message}\n`)
}

function emitNoTarget(
    deps: CommandDependencies,
    json: boolean,
    sessionID: string,
    message: string,
): void {
    if (json) {
        deps.stdout(
            `${JSON.stringify({
                sessionID,
                before: 0,
                after: 0,
                blocks: 0,
                rounds: 0,
                stopped: "completed",
                runId: null,
                noTarget: true,
                message,
            })}\n`,
        )
        return
    }
    deps.stdout(`${message}\n`)
}

function emitEvent(deps: CommandDependencies, event: CompressEvent): void {
    if (event.kind === "progress") {
        deps.stderr(`dcp: ${event.phase}: ${event.message}\n`)
        return
    }
    deps.stderr(
        `dcp: round ${event.round} started (runId: ${event.runId}, child: ${event.childSessionID})\n`,
    )
}

/**
 * Report an expected command error. Discovery and usage messages are written
 * by this project and are safe; any other error is reduced to a generic
 * sentence so raw SDK/server text cannot leak URLs or credentials.
 */
function safeErrorMessage(error: unknown, deps: CommandDependencies, verbose: boolean): string {
    if (error instanceof UsageError || error instanceof ServerDiscoveryError) {
        return error.message
    }
    if (verbose) {
        const name = error instanceof Error ? error.name : "unknown"
        deps.stderr(`dcp: diagnostic: ${name} (details withheld)\n`)
    }
    return "The command failed. The OpenCode server or DCP plugin did not return a usable response."
}

export function buildPlan(
    loaded: LoadedTarget,
    sessionID: string,
    directory: string,
    args: CommandArgs,
): CompressionPlan {
    return {
        sessionID,
        agent: loaded.agentID,
        directory,
        messages: loaded.messages.length,
        before: projectContextTokens(loaded.state, loaded.messages, 0).projectedContextTokens,
        permission: loaded.state.compressPermission ?? "unknown",
        timeoutMinutes: args.timeoutMinutes ?? DEFAULT_TIMEOUT_MINUTES,
        instruction: args.instruction ?? "the plugin's standard out-of-band instruction",
    }
}

export function formatPlanHuman(plan: CompressionPlan): string {
    return [
        "DCP out-of-band compression plan (dry run; no RPC run, no state writes)",
        `  session: ${plan.sessionID}`,
        `  agent: ${plan.agent}`,
        `  directory: ${plan.directory}`,
        `  messages: ${plan.messages}`,
        `  projected context: ${plan.before} tokens`,
        `  compress permission: ${plan.permission}`,
        `  timeout: ${plan.timeoutMinutes} minutes`,
        `  instruction: ${plan.instruction}`,
        "",
    ].join("\n")
}

export function formatPlanJson(plan: CompressionPlan): string {
    return `${JSON.stringify({
        dryRun: true,
        sessionID: plan.sessionID,
        agent: plan.agent,
        directory: plan.directory,
        messages: plan.messages,
        before: plan.before,
        permission: plan.permission,
        timeoutMinutes: plan.timeoutMinutes,
        instruction: plan.instruction,
    })}\n`
}

export function formatResultHuman(
    result: CompressRpcResult,
    sessionID: string,
    elapsedMs: number,
): string {
    return [
        `Out-of-band compression finished for ${sessionID}: ${result.stopped ?? "unknown"}`,
        `  context: ${result.before ?? 0} -> ${result.after ?? 0} tokens`,
        `  blocks: ${result.blocks ?? 0}`,
        `  rounds: ${result.rounds ?? 0}`,
        `  writes: ${result.chunks ?? 0}`,
        `  runId: ${result.runId ?? "none"}`,
        `  elapsed: ${elapsedMs}ms`,
        "",
    ].join("\n")
}

export function formatResultJson(
    result: CompressRpcResult,
    sessionID: string,
    elapsedMs: number,
): string {
    return `${JSON.stringify({
        sessionID,
        before: result.before ?? 0,
        after: result.after ?? 0,
        blocks: result.blocks ?? 0,
        rounds: result.rounds ?? 0,
        stopped: result.stopped ?? "unknown",
        runId: result.runId ?? null,
        chunks: result.chunks ?? 0,
        blocksBefore: result.blocksBefore ?? 0,
        childSessionID: result.childSessionID ?? null,
        elapsedMs,
    })}\n`
}

export function exitCodeFor(stopped: CompressStopReason | undefined): number {
    switch (stopped) {
        case "completed":
            return 0
        case "budget":
        case "no-progress":
            return 2
        case "timeout":
            return 3
        case "failed":
        default:
            return 4
    }
}

async function executeCommand(
    sessionID: string,
    args: CommandArgs,
    deps: CommandDependencies,
): Promise<number> {
    const clock = deps.logging?.clock ?? createSystemLogClock()
    const loggingStartedAt = clock.now()
    const startup = createStartupLogBuffer()
    if (deps.logging) {
        startup.push("debug", DCP_EVENTS.pluginStart, { outcome: "started" })
    }
    let activeLogging: ActiveCliLogging | undefined
    let logOutcome: LogOutcome = "failed"
    try {
        const server = await deps.resolveServer({
            server: args.server,
            env: deps.env,
            fs: deps.fs,
            homeDir: deps.homeDir,
            healthCheck: deps.healthCheck,
        })
        if (args.verbose) {
            deps.stderr(
                `dcp: server ${redactServerUrl(server.url)} (discovery: ${server.source})\n`,
            )
        }

        const client = deps.createClient(server)
        // `fetchSession` unwraps the SDK envelope and raises on `{ error }`; a
        // missing or rejected session is a failure, never an empty target.
        const session = await deps.loadSession(client, sessionID)
        const directory = args.directory ?? session.location.directory
        const config = await deps.loadConfig(directory)
        if (args.verbose) {
            deps.stderr(
                `dcp: directory ${directory}; enabled=${config.enabled} permission=${config.compress.permission}\n`,
            )
        }

        // The policy is known only after the config resolves; replay the
        // bounded startup buffer once the owned logger exists.
        activeLogging = beginCliLogging(deps, config, startup)

        if (!config.enabled) {
            emitNoTarget(
                deps,
                args.json,
                sessionID,
                "DCP is disabled for this project; nothing to do.",
            )
            logOutcome = "skipped"
            return 0
        }

        // Read-only preflight: the no-op initializer keeps dry-run and validation
        // from initializing or persisting any session state.
        const loaded = await deps.loadTarget({
            sessionID,
            client,
            config,
            logger: new Logger(config.debug || args.verbose),
            session,
            initializeState: deps.initializeState,
        })

        if (args.dryRun) {
            const plan = buildPlan(loaded, sessionID, directory, args)
            deps.stdout(args.json ? formatPlanJson(plan) : formatPlanHuman(plan))
            // Dry run never requests the plugin's compression RPC.
            logOutcome = "completed"
            return 0
        }

        // Enforce the resolved permission before the live request. The plugin
        // re-checks the exact record under its lock, but the CLI must not ask for a
        // run it already knows is disallowed.
        const permission = loaded.state.compressPermission
        if (permission !== "allow") {
            emitFailure(deps, args.json, sessionID, "permission-denied")
            logOutcome = "failed"
            return 4
        }

        if (loaded.messages.length === 0) {
            emitNoTarget(
                deps,
                args.json,
                sessionID,
                "No compressible messages were found for this session; nothing to do.",
            )
            logOutcome = "skipped"
            return 0
        }

        const transport = deps.createTransport(server, session.location.directory)
        const onEvent = args.verbose ? (event: CompressEvent) => emitEvent(deps, event) : undefined
        const startedAt = clock.now()
        const outcome: CompressOutcome = await transport.compress(
            {
                sessionID,
                instruction: args.instruction,
                timeoutMinutes: args.timeoutMinutes,
                dryRun: false,
            },
            onEvent,
        )
        const elapsedMs = Math.max(0, clock.now() - startedAt)

        if (outcome.kind === "error") {
            emitFailure(deps, args.json, sessionID, outcome.code)
            logOutcome = "failed"
            return outcome.code === "already-running" ? 5 : 4
        }

        const result = outcome.result
        if (result.dryRun || result.stopped === undefined) {
            // A live request must return a live outcome. Anything else is a broken
            // envelope, not a completed compression.
            emitFailure(deps, args.json, sessionID, "run-failed")
            logOutcome = "failed"
            return 4
        }

        // Never claim a compression that wrote no blocks. The plugin result is the
        // only authority: the CLI does not project or reload after the lock.
        if (result.stopped === "completed" && (result.blocks ?? 0) <= 0) {
            emitNoTarget(
                deps,
                args.json,
                sessionID,
                "The compression completed without writing any blocks; nothing changed.",
            )
            logOutcome = "skipped"
            return 0
        }

        deps.stdout(
            args.json
                ? formatResultJson(result, sessionID, elapsedMs)
                : formatResultHuman(result, sessionID, elapsedMs),
        )
        const exitCode = exitCodeFor(result.stopped)
        logOutcome = loggingOutcomeForExit(exitCode)
        return exitCode
    } finally {
        await finishCliLogging(activeLogging, logOutcome, loggingStartedAt)
    }
}

export async function runCli(argv: string[], deps: CommandDependencies): Promise<number> {
    let args: CommandArgs
    try {
        args = parseArgs(argv)
    } catch (error) {
        // parseArgs is the only source of parse failures and always throws UsageError.
        emitError(deps, requestedJson(argv), (error as UsageError).message)
        return 4
    }

    if (args.help) {
        deps.stdout(USAGE)
        return 0
    }
    if (args.version) {
        deps.stdout(`dcp ${deps.version}\n`)
        return 0
    }
    if (!args.sessionID) {
        deps.stderr(`dcp: missing session ID\n\n${USAGE}`)
        return 4
    }

    try {
        return await executeCommand(args.sessionID, args, deps)
    } catch (error) {
        emitError(deps, args.json, safeErrorMessage(error, deps, args.verbose))
        return 4
    }
}
