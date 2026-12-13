import type { SessionState, WithParts } from "./state"
import type { Logger } from "./logger"
import type { PluginConfig } from "./config"
import { assignMessageRefs } from "./message-ids"
import {
    buildPriorityMap,
    buildToolIdList,
    injectCompressNudges,
    injectExtendedSubAgentResults,
    injectMessageIds,
    prune,
    stripHallucinations,
    stripHallucinationsFromString,
    stripStaleMetadata,
    syncCompressionBlocks,
} from "./messages"
import { renderSystemPrompt, type PromptStore } from "./prompts"
import { buildProtectedToolsExtension } from "./prompts/extensions/system"
import {
    applyPendingCompressionDurations,
    buildCompressionTimingKey,
    consumeCompressionStart,
    resolveCompressionDuration,
} from "./compress/timing"
import { filterMessages, filterMessagesInPlace } from "./messages/shape"
import {
    applyPendingManualTrigger,
    handleContextCommand,
    handleDecompressCommand,
    handleHelpCommand,
    handleManualToggleCommand,
    handleManualTriggerCommand,
    handleRecompressCommand,
    handleStatsCommand,
    handleSweepCommand,
} from "./commands"
import { type HostPermissionSnapshot } from "./host-permissions"
import { compressPermission, syncCompressPermissionState } from "./compress-permission"
import {
    DCP_NOTICE_PREFIX,
    liveContextTokens,
    parseOutOfBandFlag,
    resolveOutOfBandDecision,
    type OutOfBandMode,
} from "./compress/oob"
import {
    checkSession,
    ensureSessionInitialized,
    saveSessionState,
    syncToolCache,
    type StorageOptions,
} from "./state"
import { cacheSystemPromptTokens } from "./ui/utils"

const INTERNAL_AGENT_SIGNATURES = [
    "You are a title generator",
    "You are a helpful AI assistant tasked with summarizing conversations",
    "You are an anchored context summarization assistant for coding sessions",
    "Summarize what was done in this conversation",
]

function isInternalAgentCall(systemPrompts: string[]): boolean {
    const primaryPrompt = systemPrompts[0]
    if (typeof primaryPrompt !== "string" || primaryPrompt.length === 0) {
        return false
    }

    return INTERNAL_AGENT_SIGNATURES.some((signature) => primaryPrompt.includes(signature))
}

export function createSystemPromptHandler(
    state: SessionState,
    logger: Logger,
    config: PluginConfig,
    prompts: PromptStore,
) {
    return async (
        input: { sessionID?: string; model: { limit: { context: number } } },
        output: { system: string[] },
    ) => {
        if (input.model?.limit?.context) {
            state.modelContextLimit = input.model.limit.context
            logger.debug("Cached model context limit", { limit: state.modelContextLimit })
        }

        if (state.isSubAgent && !config.experimental.allowSubAgents) {
            return
        }

        if (isInternalAgentCall(output.system)) {
            logger.info("Skipping DCP system prompt injection for internal agent")
            return
        }

        const effectivePermission =
            input.sessionID && state.sessionId === input.sessionID
                ? compressPermission(state, config)
                : config.compress.permission

        if (effectivePermission === "deny") {
            return
        }

        prompts.reload()
        const runtimePrompts = prompts.getRuntimePrompts()
        const newPrompt = renderSystemPrompt(
            runtimePrompts,
            buildProtectedToolsExtension(config.compress.protectedTools),
            !!state.manualMode,
            state.isSubAgent && config.experimental.allowSubAgents,
        )
        if (output.system.length > 0) {
            output.system[output.system.length - 1] += "\n\n" + newPrompt
        } else {
            output.system.push(newPrompt)
        }
    }
}

export function createChatMessageTransformHandler(
    client: any,
    state: SessionState,
    logger: Logger,
    config: PluginConfig,
    prompts: PromptStore,
    hostPermissions: HostPermissionSnapshot,
) {
    return async (input: {}, output: { messages: WithParts[] }) => {
        const receivedMessages = Array.isArray(output.messages) ? output.messages.length : 0
        const messages = filterMessagesInPlace(output.messages)
        if (messages.length !== receivedMessages) {
            logger.warn("Skipping messages with unexpected shape during chat transform", {
                received: receivedMessages,
                usable: messages.length,
            })
        }

        await checkSession(client, state, logger, output.messages, config.manualMode.enabled)

        syncCompressPermissionState(state, config, hostPermissions, output.messages)

        if (state.isSubAgent && !config.experimental.allowSubAgents) {
            return
        }

        stripHallucinations(output.messages)
        cacheSystemPromptTokens(state, output.messages)
        assignMessageRefs(state, output.messages)
        syncCompressionBlocks(state, logger, output.messages)
        syncToolCache(state, config, logger, output.messages)
        buildToolIdList(state, output.messages)
        prune(state, logger, config, output.messages)
        await injectExtendedSubAgentResults(
            client,
            state,
            logger,
            output.messages,
            config.experimental.allowSubAgents,
        )
        const compressionPriorities = buildPriorityMap(config, state, output.messages)
        prompts.reload()
        injectCompressNudges(
            state,
            config,
            logger,
            output.messages,
            prompts.getRuntimePrompts(),
            compressionPriorities,
        )
        injectMessageIds(state, config, output.messages, compressionPriorities)
        applyPendingManualTrigger(state, output.messages, logger)
        stripStaleMetadata(output.messages)

        if (state.sessionId) {
            await logger.saveContext(state.sessionId, output.messages)
        }
    }
}

export interface CommandHost {
    modelLimit?: number
    notifyOverLimit?: (input: {
        sessionID: string
        live: number
        limit: number
        mode: OutOfBandMode
    }) => Promise<void>
    runOutOfBand?: (input: {
        sessionID: string
        instruction: string
        messages: WithParts[]
    }) => Promise<unknown>
    /** V2 has no writable session.prompt; send command output as a synthetic message. */
    sendMessage?: (input: {
        sessionID: string
        text: string
        description?: string
    }) => Promise<void>
}

interface CommandPromptInput {
    path: { id: string }
    body: { parts: Array<{ text: string }> }
}

/**
 * Adapt command output from the legacy writable `session.prompt` shape onto a
 * synthetic host message. Command handlers always pass a session id and a
 * non-empty list of text parts, so the prompt shape is required rather than
 * defensively parsed.
 */
export function createHostCommandClient(
    client: any,
    sendMessage: NonNullable<CommandHost["sendMessage"]>,
) {
    return {
        ...client,
        session: {
            ...client.session,
            prompt: async (promptInput: CommandPromptInput) => {
                const text = promptInput.body.parts.map((part) => part.text).join("\n")
                if (!text) {
                    return
                }
                await sendMessage({
                    sessionID: promptInput.path.id,
                    text,
                    description: "DCP command output",
                })
            },
        },
    }
}

/**
 * Manual trigger handlers always return a prompt, but the command module types
 * the result as nullable. Keep the defensive rejection and exercise both
 * outcomes directly instead of suppressing the branch.
 */
export function requireManualTriggerPrompt(prompt: string | null): string {
    if (!prompt) {
        throw new Error("__DCP_MANUAL_TRIGGER_BLOCKED__")
    }
    return prompt
}

/**
 * Test-only default storage adapter for the legacy command path. The legacy
 * host has no V2 setup context to carry storage, so the command path falls
 * back here when no adapter is threaded through. Production never calls the
 * setter: the seam stays unset and persistence resolves its Node adapter.
 * Tests install an in-memory adapter so a dropped adapter forwarding fails on
 * the fallback counter instead of probing the real data directory.
 */
let commandStorageDefault: StorageOptions | undefined

export function setCommandStorageDefault(options: StorageOptions | undefined): void {
    commandStorageDefault = options
}

export function createCommandExecuteHandler(
    client: any,
    state: SessionState,
    logger: Logger,
    config: PluginConfig,
    workingDirectory: string,
    hostPermissions: HostPermissionSnapshot,
    host?: CommandHost,
    storage?: StorageOptions,
) {
    return async (
        input: { command: string; sessionID: string; arguments: string },
        output: { parts: any[] },
    ) => {
        if (!config.commands.enabled) {
            return
        }

        if (input.command === "dcp" || input.command === "dcp-compress") {
            const effectiveStorage = storage ?? commandStorageDefault
            const messagesResponse = await client.session.messages({
                path: { id: input.sessionID },
            })
            const messages = filterMessages(messagesResponse.data || messagesResponse)

            await ensureSessionInitialized(
                client,
                state,
                input.sessionID,
                logger,
                messages,
                config.manualMode.enabled,
                effectiveStorage,
            )

            syncCompressPermissionState(state, config, hostPermissions, messages)

            const effectivePermission = compressPermission(state, config)
            if (effectivePermission === "deny") {
                return
            }

            const args = (input.arguments || "").trim().split(/\s+/).filter(Boolean)
            const isCompressCommand = input.command === "dcp-compress"
            const subcommand = isCompressCommand ? "compress" : args[0]?.toLowerCase() || ""
            const subArgs = isCompressCommand ? args : args.slice(1)

            const displayClient = host?.sendMessage
                ? createHostCommandClient(client, host.sendMessage)
                : client

            const commandCtx = {
                client: displayClient,
                state,
                config,
                logger,
                sessionId: input.sessionID,
                messages,
                storage: effectiveStorage,
            }

            if (subcommand === "context") {
                await handleContextCommand(commandCtx)
                return
            }

            if (subcommand === "stats") {
                await handleStatsCommand(commandCtx)
                return
            }

            if (subcommand === "sweep") {
                await handleSweepCommand({
                    ...commandCtx,
                    args: subArgs,
                    workingDirectory,
                })
                return
            }

            if (subcommand === "manual") {
                await handleManualToggleCommand(commandCtx, subArgs[0]?.toLowerCase())
                return
            }

            if (subcommand === "compress") {
                const parsed = parseOutOfBandFlag(subArgs.join(" "))
                const instruction = parsed.cleaned
                const limit = host?.modelLimit ?? state.modelContextLimit ?? 0
                let decision: "run" | "notify" | "normal" = "normal"
                let live = 0

                if (limit > 0) {
                    live = liveContextTokens(state, messages)
                    decision = resolveOutOfBandDecision({
                        requested: parsed.requested,
                        mode: config.compress.outOfBand,
                        overLimit: live > Math.floor(limit * 0.9),
                    })
                } else if (parsed.requested || config.compress.outOfBand === "always") {
                    decision = "run"
                }

                if (decision === "notify") {
                    output.parts.length = 0
                    output.parts.push({
                        type: "text",
                        text: `${DCP_NOTICE_PREFIX}compression was not started.`,
                        synthetic: true,
                        ignored: true,
                    })
                    await host?.notifyOverLimit?.({
                        sessionID: input.sessionID,
                        live,
                        limit,
                        mode: config.compress.outOfBand,
                    })
                    return
                }

                if (decision === "run") {
                    if (effectivePermission !== "allow") {
                        throw new Error(
                            'DCP: out-of-band compression requires compress permission "allow"',
                        )
                    }
                    if (config.compress.mode !== "range") {
                        throw new Error(
                            'Out-of-band compression currently requires compress.mode = "range"',
                        )
                    }
                    if (!host?.runOutOfBand) {
                        throw new Error("Out-of-band compression is not available")
                    }
                    output.parts.length = 0
                    output.parts.push({
                        type: "text",
                        text: `${DCP_NOTICE_PREFIX}out-of-band compression is running.`,
                        synthetic: true,
                        ignored: true,
                    })
                    const result = await host.runOutOfBand({
                        sessionID: input.sessionID,
                        instruction,
                        messages,
                    })
                    if (!result) {
                        // The host rejected the run (for example a duplicate
                        // request); do not leave a false "running" placeholder.
                        output.parts.length = 0
                        output.parts.push({
                            type: "text",
                            text: `${DCP_NOTICE_PREFIX}compression request ignored.`,
                            synthetic: true,
                            ignored: true,
                        })
                    }
                    return
                }

                const prompt = requireManualTriggerPrompt(
                    await handleManualTriggerCommand(commandCtx, "compress", instruction),
                )

                state.manualMode = "compress-pending"
                state.pendingManualTrigger = {
                    sessionId: input.sessionID,
                    prompt,
                }
                const rawArgs = (input.arguments || "").trim()
                output.parts.length = 0
                output.parts.push({
                    type: "text",
                    text: isCompressCommand
                        ? rawArgs
                            ? `/dcp-compress ${rawArgs}`
                            : "/dcp-compress"
                        : rawArgs
                          ? `/dcp ${rawArgs}`
                          : `/dcp ${subcommand}`,
                })
                return
            }

            if (subcommand === "decompress") {
                await handleDecompressCommand({
                    ...commandCtx,
                    args: subArgs,
                })
                return
            }

            if (subcommand === "recompress") {
                await handleRecompressCommand({
                    ...commandCtx,
                    args: subArgs,
                })
                return
            }

            await handleHelpCommand(commandCtx)
            return
        }
    }
}

export function createTextCompleteHandler() {
    return async (
        _input: { sessionID: string; messageID: string; partID: string },
        output: { text: string },
    ) => {
        output.text = stripHallucinationsFromString(output.text)
    }
}

export function createEventHandler(state: SessionState, logger: Logger) {
    return async (input: { event: any }) => {
        const eventTime =
            typeof input.event?.time === "number" && Number.isFinite(input.event.time)
                ? input.event.time
                : typeof input.event?.properties?.time === "number" &&
                    Number.isFinite(input.event.properties.time)
                  ? input.event.properties.time
                  : undefined

        if (input.event.type !== "message.part.updated") {
            return
        }

        const part = input.event.properties?.part
        if (part?.type !== "tool" || part.tool !== "compress") {
            return
        }

        if (part.state.status === "pending") {
            if (typeof part.callID !== "string" || typeof part.messageID !== "string") {
                return
            }

            const startedAt = eventTime ?? Date.now()
            const key = buildCompressionTimingKey(part.messageID, part.callID)
            if (state.compressionTiming.startsByCallId.has(key)) {
                return
            }
            state.compressionTiming.startsByCallId.set(key, startedAt)
            logger.debug("Recorded compression start", {
                messageID: part.messageID,
                callID: part.callID,
                startedAt,
            })
            return
        }

        if (part.state.status === "completed") {
            if (typeof part.callID !== "string" || typeof part.messageID !== "string") {
                return
            }

            const key = buildCompressionTimingKey(part.messageID, part.callID)
            const start = consumeCompressionStart(state, part.messageID, part.callID)
            const durationMs = resolveCompressionDuration(start, eventTime, part.state.time)
            if (typeof durationMs !== "number") {
                return
            }

            state.compressionTiming.pendingByCallId.set(key, {
                messageId: part.messageID,
                callId: part.callID,
                durationMs,
            })

            const updates = applyPendingCompressionDurations(state)
            if (updates === 0) {
                return
            }

            await saveSessionState(state, logger)

            logger.info("Attached compression time to blocks", {
                messageID: part.messageID,
                callID: part.callID,
                blocks: updates,
                durationMs,
            })
            return
        }

        if (part.state.status === "running") {
            return
        }

        if (typeof part.callID === "string" && typeof part.messageID === "string") {
            state.compressionTiming.startsByCallId.delete(
                buildCompressionTimingKey(part.messageID, part.callID),
            )
        }
    }
}
