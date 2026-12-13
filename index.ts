import { Plugin } from "@opencode/plugin"
import { getConfig } from "./lib/config"
import { createCompressMessageTool, createCompressRangeTool } from "./lib/compress"
import {
    compressDisabledByOpencode,
    hasExplicitToolPermission,
    type HostPermissionSnapshot,
} from "./lib/host-permissions"
import { Logger } from "./lib/logger"
import { createSessionState, type StorageOptions } from "./lib/state"
import { PromptStore } from "./lib/prompts/store"
import {
    createChatMessageTransformHandler,
    createCommandExecuteHandler,
    createEventHandler,
    createSystemPromptHandler,
    createTextCompleteHandler,
} from "./lib/hooks"
import { configureClientAuth, isSecureMode } from "./lib/auth"
import { startAutoUpdate } from "./lib/update"
import { setup, type SetupOptions } from "./lib/v2"

/**
 * Structural V1 host context retained for the legacy server factory. The V2
 * entry no longer types against the legacy plugin package. The factory stays
 * only as a compatibility shim while the V1 surface is removed; it is not the
 * shipped plugin entry and has no V2 command host, so `/dcp-compress --oob`
 * fails closed with `Out-of-band compression is not available`.
 */
export interface LegacyServerContext {
    directory: string
    client: any
}

/**
 * Injectable bootstrap seams. Production uses the real adapters; unit tests
 * replace them so a bootstrap failure can be exercised without touching the
 * filesystem, the environment, or the network.
 */
export interface BootstrapDependencies {
    getConfig?: typeof getConfig
    Logger?: typeof Logger
    PromptStore?: typeof PromptStore
    startAutoUpdate?: typeof startAutoUpdate
    isSecureMode?: typeof isSecureMode
    configureClientAuth?: typeof configureClientAuth
    /**
     * Failure sink that must not depend on debug logging: the debug logger
     * drops every write while disabled, and debug is off by default.
     */
    reportBootstrapError?: (error: unknown) => void
    /**
     * Storage adapter for the legacy command path. The legacy server factory
     * runs inside the legacy host, so tests inject an in-memory adapter here
     * instead of letting session initialization read the real data directory.
     * The V2 entry injects storage through its own setup options instead.
     */
    storageOptions?: StorageOptions
}

const bootstrapDefaults: Required<Omit<BootstrapDependencies, "storageOptions">> = {
    getConfig,
    Logger,
    PromptStore,
    startAutoUpdate,
    isSecureMode,
    configureClientAuth,
    reportBootstrapError: (error) => {
        console.error("DCP bootstrap failed:", error)
    },
}

/**
 * Format a bootstrap failure without ever throwing. `String(error)` throws for
 * objects without a primitive conversion, and `Object.prototype.toString` still
 * consults `Symbol.toStringTag`, which can throw as well. Failure reporting is
 * best effort and must never replace the original rejection.
 */
function formatBootstrapError(error: unknown): string {
    if (error instanceof Error) {
        try {
            return error.message
        } catch {
            return "Unknown bootstrap error"
        }
    }
    try {
        return String(error)
    } catch {
        try {
            return Object.prototype.toString.call(error)
        } catch {
            return "Unknown bootstrap error"
        }
    }
}

export function createServer(overrides: BootstrapDependencies = {}) {
    const {
        getConfig: loadConfig,
        Logger: LoggerClass,
        PromptStore: PromptStoreClass,
        startAutoUpdate: startUpdate,
        isSecureMode: secureMode,
        configureClientAuth: applyClientAuth,
        reportBootstrapError: reportFailure,
    } = { ...bootstrapDefaults, ...overrides }
    const storageOptions = overrides.storageOptions

    return async (ctx: LegacyServerContext) => {
        const config = loadConfig(ctx)

        if (!config.enabled) {
            return {}
        }

        const logger = new LoggerClass(config.debug)

        try {
            const state = createSessionState()
            const prompts = new PromptStoreClass(
                logger,
                ctx.directory,
                config.experimental.customPrompts,
            )
            const hostPermissions: HostPermissionSnapshot = {
                global: undefined,
                agents: {},
            }

            if (secureMode()) {
                applyClientAuth(ctx.client)
                // logger.info("Secure mode detected, configured client authentication")
            }

            logger.info("DCP initialized", {
                strategies: config.strategies,
            })

            startUpdate(ctx, config.autoUpdate)

            const compressToolContext = {
                client: ctx.client,
                state,
                logger,
                config,
                prompts,
            }

            return {
                "experimental.chat.system.transform": createSystemPromptHandler(
                    state,
                    logger,
                    config,
                    prompts,
                ),
                "experimental.chat.messages.transform": createChatMessageTransformHandler(
                    ctx.client,
                    state,
                    logger,
                    config,
                    prompts,
                    hostPermissions,
                ) as any,
                "experimental.text.complete": createTextCompleteHandler(),
                "command.execute.before": createCommandExecuteHandler(
                    ctx.client,
                    state,
                    logger,
                    config,
                    ctx.directory,
                    hostPermissions,
                    undefined,
                    storageOptions,
                ),
                event: createEventHandler(state, logger),
                tool: {
                    ...(config.compress.permission !== "deny" && {
                        compress:
                            config.compress.mode === "message"
                                ? createCompressMessageTool(compressToolContext)
                                : createCompressRangeTool(compressToolContext),
                    }),
                },
                config: async (opencodeConfig: any) => {
                    if (
                        config.compress.permission !== "deny" &&
                        compressDisabledByOpencode(opencodeConfig.permission)
                    ) {
                        config.compress.permission = "deny"
                    }

                    if (config.commands.enabled && config.compress.permission !== "deny") {
                        opencodeConfig.command ??= {}
                        opencodeConfig.command["dcp-compress"] = {
                            template: "",
                            description:
                                "Trigger DCP manual compression with: /dcp-compress [focus]",
                        }
                    }

                    const toolsToAdd: string[] = []
                    if (
                        config.compress.permission !== "deny" &&
                        !config.experimental.allowSubAgents
                    ) {
                        toolsToAdd.push("compress")
                    }

                    if (toolsToAdd.length > 0) {
                        const existingPrimaryTools =
                            opencodeConfig.experimental?.primary_tools ?? []
                        opencodeConfig.experimental = {
                            ...opencodeConfig.experimental,
                            primary_tools: [...existingPrimaryTools, ...toolsToAdd],
                        }
                    }

                    if (!hasExplicitToolPermission(opencodeConfig.permission, "compress")) {
                        const permission = opencodeConfig.permission ?? {}
                        opencodeConfig.permission = {
                            ...permission,
                            compress: config.compress.permission,
                        } as typeof permission
                    }

                    hostPermissions.global = opencodeConfig.permission
                    hostPermissions.agents = Object.fromEntries(
                        Object.entries(opencodeConfig.agent ?? {}).map(
                            ([name, agent]: [string, any]) => [name, agent?.permission],
                        ),
                    )
                },
            }
        } catch (error) {
            try {
                reportFailure(error)
            } catch {
                // Reporting is best effort: a throwing sink must not replace
                // the original bootstrap rejection.
            }
            try {
                logger.error("DCP bootstrap failed", {
                    error: formatBootstrapError(error),
                })
            } catch {
                // Logging is best effort too: a throwing logger must not
                // replace the original bootstrap rejection.
            }
            throw error
        }
    }
}

export interface V2EntryDependencies {
    /**
     * Injects the V2 setup seam. Production uses the real `setup`; unit tests
     * replace it to observe the cleanup contract without booting the runtime.
     */
    setup?: (
        context: Plugin.Context,
        options?: SetupOptions,
    ) => Promise<Plugin.Cleanup | void> | Plugin.Cleanup | void
    /** Injects V2 setup options (config, logger, prompts, storage) for tests. */
    options?: SetupOptions
}

/**
 * Build the V2 plugin entry. The host invokes `setup` once and later disposes
 * the returned cleanup; the guard keeps that cleanup single-shot even if the
 * host disposes twice, and preserves setup's void result for a disabled plugin.
 */
export function createV2Plugin(deps: V2EntryDependencies = {}): Plugin.Plugin {
    const runSetup = deps.setup ?? setup
    return Plugin.define({
        id: "opencode-dcp",
        async setup(context) {
            const cleanup = await runSetup(context, deps.options)
            let disposed = false
            return () => {
                if (disposed) return
                disposed = true
                return cleanup?.()
            }
        },
    })
}

export default createV2Plugin()
