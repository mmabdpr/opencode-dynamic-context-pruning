/**
 * Rebuild the `{ state, messages }` pair that the out-of-band compressor needs,
 * using only the OpenCode V2 SDK plus the plugin's existing history/state
 * helpers.
 *
 * This mirrors `lib/v2/index.ts` `load()`:
 *   - fetch the session and its active context entries
 *   - choose the explicit/agent/session agent
 *   - project entries with `history()`
 *   - initialize `SessionState` (persistence stays inside the injected
 *     initializer so unit tests never touch the real state directory)
 *   - resolve `compressPermission` from config plus host agent and session
 *     permissions (session rules are evaluated last, as in `lib/v2/index.ts`)
 */

import type { AgentV2Info, SessionMessage, SessionV2Info } from "@opencode-ai/sdk/v2/types"
import type { Logger } from "../lib/logger"
import { matchesGlob } from "../lib/protected-patterns"
import {
    createSessionState,
    ensureSessionInitialized,
    type SessionState,
    type WithParts,
} from "../lib/state"
import { history } from "../lib/v2/messages"
import type { CliConfig, PermissionAction, SdkClient } from "./types"

export interface PermissionRule {
    action: string
    resource: string
    effect: PermissionAction
}

export type InitializeSessionState = (
    client: any,
    state: SessionState,
    sessionId: string,
    logger: Logger,
    messages: WithParts[],
    manualModeEnabled: boolean,
) => Promise<void>

export const defaultInitializeSessionState: InitializeSessionState = ensureSessionInitialized

export interface LoadTargetInput {
    sessionID: string
    client: SdkClient
    config: CliConfig
    logger: Logger
    /** Overrides the agent recorded on the session/context. */
    agentID?: string
    /**
     * Pre-fetched session, used when the caller already loaded it (for example
     * to resolve the project config directory) to avoid a second request.
     */
    session?: SessionV2Info
    /**
     * Injected so unit tests can avoid the filesystem-backed initializer.
     * Callers that want the real behavior pass `defaultInitializeSessionState`.
     */
    initializeState: InitializeSessionState
}

export interface LoadedTarget {
    state: SessionState
    messages: WithParts[]
    session: SessionV2Info
    agent: AgentV2Info
    agentID: string
}

/**
 * Fetch one session or throw the CLI's stable error.
 *
 * `@opencode-ai/sdk`'s generated `SessionV2Info` type is older than the live
 * payload: it omits `permissions`, while `@opencode/schema` documents the field
 * and the server sends it. Keep the cast in one place.
 */
export async function fetchSession(client: SdkClient, sessionID: string): Promise<SessionV2Info> {
    const result = await client.v2.session.get({ sessionID })
    // SDK envelopes carry either `data` or `error`; an error envelope is a
    // failure even when the generated type leaves both fields optional.
    if (result.error !== undefined || !result.data) {
        throw new Error(`OpenCode returned no session for ${sessionID}`)
    }
    return result.data
}

function sessionPermissionRules(session: SessionV2Info): PermissionRule[] {
    const permissions = (session as SessionV2Info & { permissions?: PermissionRule[] }).permissions
    return permissions ?? []
}

/**
 * Adapter from the V2 SDK client to the legacy `client.session.*` calls used by
 * `ensureSessionInitialized` and fork migration.
 */
export function legacySessionClient(client: SdkClient): any {
    async function load(sessionID: string) {
        const [session, context] = await Promise.all([
            client.v2.session.get({ sessionID }),
            client.v2.session.context({ sessionID }),
        ])
        return { session, context }
    }
    return {
        session: {
            get: async ({ path }: { path: { id: string } }) => {
                const { session } = await load(path.id)
                return session
            },
            messages: async ({ path }: { path: { id: string } }) => {
                const { session, context } = await load(path.id)
                if (!session.data || !context.data) {
                    return { data: [] }
                }
                return { data: history(context.data as any, session.data as any) }
            },
        },
    }
}

function lastAssistantAgent(entries: SessionMessage[]): string | undefined {
    for (let index = entries.length - 1; index >= 0; index--) {
        const entry = entries[index]
        if (entry?.type === "assistant") {
            return entry.agent
        }
    }
    return undefined
}

function selectAgent(session: SessionV2Info, entries: SessionMessage[], explicit?: string): string {
    const selected = explicit ?? session.agent ?? lastAssistantAgent(entries)
    if (!selected) {
        throw new Error("DCP commands require a session with a selected agent")
    }
    return selected
}

/**
 * Mirrors the resolution in `lib/v2/index.ts`:
 * config deny wins, then the last matching host rule; `ask` wins over `allow`.
 */
export function resolveCompressPermission(
    base: PermissionAction,
    agentRules: PermissionRule[],
    sessionRules: PermissionRule[] = [],
): PermissionAction {
    const rule = [...agentRules, ...sessionRules].findLast(
        (candidate) =>
            matchesGlob("compress", candidate.action) && matchesGlob("*", candidate.resource),
    )
    if (base === "deny") {
        return "deny"
    }
    if (rule?.effect === "deny") {
        return "deny"
    }
    if (base === "ask" || rule?.effect === "ask") {
        return "ask"
    }
    return "allow"
}

export async function loadTarget(input: LoadTargetInput): Promise<LoadedTarget> {
    const sessionPromise = input.session
        ? Promise.resolve(input.session)
        : fetchSession(input.client, input.sessionID)
    const [session, contextResult] = await Promise.all([
        sessionPromise,
        input.client.v2.session.context({ sessionID: input.sessionID }),
    ])
    if (contextResult.error !== undefined || !Array.isArray(contextResult.data)) {
        throw new Error(`OpenCode returned no context for ${input.sessionID}`)
    }

    const entries = contextResult.data
    const agentID = selectAgent(session, entries, input.agentID)

    // Agents are directory-scoped, so list them for the session's directory.
    const agentsResult = await input.client.v2.agent.list({
        location: { directory: session.location.directory },
    })
    if (agentsResult.error !== undefined) {
        throw new Error(`OpenCode did not return agent ${agentID}`)
    }
    const agent = agentsResult.data?.find((candidate) => candidate.id === agentID)
    if (!agent) {
        throw new Error(`OpenCode did not return agent ${agentID}`)
    }

    const messages = history(entries as any, session as any)
    const state = createSessionState("compact")
    await input.initializeState(
        legacySessionClient(input.client),
        state,
        input.sessionID,
        input.logger,
        messages,
        input.config.manualMode.enabled,
    )
    // Session rules are evaluated after agent rules, matching lib/v2/index.ts.
    state.compressPermission = resolveCompressPermission(
        input.config.compress.permission,
        agent.permissions as PermissionRule[],
        sessionPermissionRules(session),
    )

    return { state, messages, session, agent, agentID }
}
