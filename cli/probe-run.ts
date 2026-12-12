/**
 * `dcp-probe` command logic. Kept separate from the `probe.ts` entrypoint so
 * the parser and output can be unit-tested without executing the process entry.
 */

import { Logger } from "../lib/logger"
import type { ResolveServerInput } from "./discovery"
import { fetchSession, loadTarget, type LoadedTarget, type InitializeSessionState } from "./target"
import type {
    CliConfig,
    DiscoveryEnvironment,
    ReadFileSystem,
    ServerInfo,
    SdkClientFactory,
} from "./types"

export const USAGE = `Usage: dcp-probe <sessionID> [--server <url>]

Print the OpenCode session, agent, model, message count, and server that the
standalone DCP compressor would target.

Options:
  --server <url>   OpenCode server URL (overrides environment and discovery)
  -h, --help       Show this help

Server discovery precedence:
  1. --server <url>
  2. OPENCODE_SERVER_URL
  3. $XDG_STATE_HOME/opencode/service.json
     (default: ~/.local/state/opencode/service.json)

Authentication:
  Basic auth uses OPENCODE_SERVER_USERNAME (default: opencode) and
  OPENCODE_SERVER_PASSWORD. When the server is discovered from the local
  service registration, that registration's password is used unless the
  environment provides one.
`

export class UsageError extends Error {
    constructor(message: string) {
        super(message)
        this.name = "UsageError"
    }
}

export interface ProbeArgs {
    help: boolean
    server?: string
    sessionID?: string
}

export interface ProbeDependencies {
    env: DiscoveryEnvironment
    fs: ReadFileSystem
    homeDir: string
    stdout: (text: string) => void
    stderr: (text: string) => void
    resolveServer: (input: ResolveServerInput) => Promise<ServerInfo>
    createClient: SdkClientFactory
    /** Resolve config from the session's directory, not the process cwd. */
    loadConfig: (cwd: string) => Promise<CliConfig>
    initializeState: InitializeSessionState
    /** Optional health probe for discovered registrations. */
    healthCheck?: (server: ServerInfo) => Promise<boolean>
}

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
}

export function parseArgs(argv: string[]): ProbeArgs {
    const result: ProbeArgs = { help: false }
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
        if (!positionalOnly && (arg === "--server" || arg.startsWith("--server="))) {
            const value = arg === "--server" ? argv[++index] : arg.slice("--server=".length)
            if (value === undefined || !value.trim()) {
                throw new UsageError("--server requires a URL")
            }
            result.server = value.trim()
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

export function formatProbe(loaded: LoadedTarget, server: ServerInfo): string {
    const model = loaded.session.model
    const modelLabel = model
        ? `${model.providerID}/${model.id}${model.variant ? ` (${model.variant})` : ""}`
        : "unknown"
    return [
        `session: ${loaded.session.id}`,
        `agent: ${loaded.agentID}`,
        `model: ${modelLabel}`,
        `messages: ${loaded.messages.length}`,
        `server: ${server.url}`,
        `discovery: ${server.source}`,
        `auth: ${server.authSource}`,
    ].join("\n")
}

export async function runProbe(argv: string[], deps: ProbeDependencies): Promise<number> {
    let args: ProbeArgs
    try {
        args = parseArgs(argv)
    } catch (error) {
        deps.stderr(`dcp-probe: ${messageOf(error)}\n`)
        return 2
    }

    if (args.help) {
        deps.stdout(USAGE)
        return 0
    }

    const sessionID = args.sessionID
    if (!sessionID) {
        deps.stderr(`dcp-probe: missing session ID\n\n${USAGE}`)
        return 2
    }

    try {
        const server = await deps.resolveServer({
            server: args.server,
            env: deps.env,
            fs: deps.fs,
            homeDir: deps.homeDir,
            healthCheck: deps.healthCheck,
        })
        const client = deps.createClient(server)
        const session = await fetchSession(client, sessionID)
        const config = await deps.loadConfig(session.location.directory)
        const logger = new Logger(config.debug)
        const loaded = await loadTarget({
            sessionID,
            client,
            config,
            logger,
            session,
            initializeState: deps.initializeState,
        })
        deps.stdout(`${formatProbe(loaded, server)}\n`)
        return 0
    } catch (error) {
        deps.stderr(`dcp-probe: ${messageOf(error)}\n`)
        return 1
    }
}
