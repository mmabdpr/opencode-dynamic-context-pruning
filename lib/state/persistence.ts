/**
 * State persistence module for DCP plugin.
 * Persists pruned tool IDs across sessions so they survive OpenCode restarts.
 * Storage location: ~/.local/share/opencode/storage/plugin/dcp/{sessionId}.json
 */

import * as fs from "fs/promises"
import { existsSync as nodeExistsSync } from "fs"
import { randomUUID } from "crypto"
import { homedir } from "os"
import { join } from "path"
import type { CompressionBlock, PrunedMessageEntry, SessionState, SessionStats } from "./types"
import type { Logger } from "../logger"
import { serializePruneMessagesState } from "./utils"

/** Prune state as stored on disk */
export interface PersistedPruneMessagesState {
    byMessageId: Record<string, PrunedMessageEntry>
    blocksById: Record<string, CompressionBlock>
    activeBlockIds: number[]
    activeByAnchorMessageId: Record<string, number>
    nextBlockId: number
    nextRunId: number
}

export interface PersistedPrune {
    tools?: Record<string, number>
    messages?: PersistedPruneMessagesState
}

export interface PersistedNudges {
    contextLimitAnchors: string[]
    turnNudgeAnchors?: string[]
    iterationNudgeAnchors?: string[]
}

export interface PersistedSessionState {
    sessionName?: string
    manualMode?: boolean
    prune: PersistedPrune
    nudges: PersistedNudges
    stats: SessionStats
    lastUpdated: string
}

/** Filesystem seam so persistence can be exercised with in-memory fakes. */
export interface StorageIo {
    existsSync(path: string): boolean
    mkdir(path: string, options: { recursive: boolean }): Promise<void>
    readFile(path: string, encoding: "utf-8"): Promise<string>
    writeFile(
        path: string,
        content: string,
        encoding: "utf-8",
        options?: { signal?: AbortSignal },
    ): Promise<void>
    readdir(path: string): Promise<string[]>
    /** Atomic publication surface. Present on the real adapter. */
    rename?(oldPath: string, newPath: string): Promise<void>
    /** Removes a staged file whose publication failed. */
    unlink?(path: string): Promise<void>
}

export interface StorageOptions {
    /** Overrides the resolved storage directory (tests). */
    baseDir?: string
    /** Overrides any subset of the filesystem seam. */
    io?: Partial<StorageIo>
    /**
     * Rethrow write failures instead of swallowing them. Callers that must
     * report a failed save (compression RPC) opt in; every legacy caller keeps
     * the best-effort behavior.
     */
    throwOnError?: boolean
    /**
     * Cancels an outstanding write when a caller's bounded cleanup decides the
     * run no longer owns the target. The real adapter forwards it to
     * `fs.writeFile`; in-memory fakes can reject or skip a cancelled write.
     */
    signal?: AbortSignal
    /**
     * Publication fence. Invoked immediately before the authoritative file
     * write (and before creating the storage directory) so a caller that has
     * lost ownership can throw instead of committing stale state. Throwing is
     * a no-write signal; `throwOnError` decides whether the caller observes it.
     */
    assertOwnership?: () => void
    /**
     * Suffix for the staged file. Callers that publish on behalf of a run pass
     * its id so a leftover temp file is attributable; defaults to a UUID.
     */
    publicationId?: string
}

const nodeStorageIo: StorageIo = {
    existsSync: (path) => nodeExistsSync(path),
    mkdir: async (path, options) => {
        await fs.mkdir(path, options)
    },
    readFile: (path, encoding) => fs.readFile(path, encoding),
    writeFile: (path, content, encoding, options) =>
        fs.writeFile(path, content, { encoding, signal: options?.signal }),
    readdir: (path) => fs.readdir(path),
    rename: (oldPath, newPath) => fs.rename(oldPath, newPath),
    unlink: (path) => fs.unlink(path),
}

function resolveStorageDir(options?: StorageOptions): string {
    if (options?.baseDir) {
        return options.baseDir
    }
    const dataHome = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share")
    return join(dataHome, "opencode", "storage", "plugin", "dcp")
}

function resolveStorageIo(options?: StorageOptions): StorageIo {
    return { ...nodeStorageIo, ...options?.io }
}

async function ensureStorageDir(io: StorageIo, dir: string): Promise<void> {
    if (!io.existsSync(dir)) {
        await io.mkdir(dir, { recursive: true })
    }
}

function getSessionFilePath(dir: string, sessionId: string): string {
    return join(dir, `${sessionId}.json`)
}

async function writePersistedSessionState(
    sessionId: string,
    state: PersistedSessionState,
    logger: Logger,
    options?: StorageOptions,
): Promise<void> {
    const io = resolveStorageIo(options)
    const dir = resolveStorageDir(options)
    options?.assertOwnership?.()
    await ensureStorageDir(io, dir)

    const filePath = getSessionFilePath(dir, sessionId)
    const content = JSON.stringify(state, null, 2)

    // Only stage when the active adapter can actually publish atomically. A
    // partial test adapter that omits rename/unlink must keep the legacy
    // in-place write instead of calling the real filesystem on fake paths.
    const atomic = options?.io ? Boolean(options.io.rename && options.io.unlink) : true
    if (atomic && io.rename && io.unlink) {
        // Stage the bytes next to the authoritative file, then swap it into
        // place. A crashed or superseded writer can therefore only leave a
        // temp file behind, never a truncated or half-written session file.
        const tempPath = `${filePath}.tmp-${options?.publicationId ?? randomUUID()}`
        try {
            await io.writeFile(tempPath, content, "utf-8", { signal: options?.signal })
            if (options?.signal?.aborted) {
                throw Object.assign(new Error("state publication cancelled"), {
                    name: "AbortError",
                })
            }
            // Re-check at the commit point: losing ownership between the check
            // above and the rename must never publish state for another run.
            options?.assertOwnership?.()
            await io.rename(tempPath, filePath)
        } catch (error) {
            try {
                await io.unlink(tempPath)
            } catch (cleanupError) {
                // Best effort: a leftover temp file never becomes authoritative.
                logger.debug("Failed to remove a staged session file", {
                    sessionId,
                    error: String(cleanupError),
                })
            }
            throw error
        }
    } else {
        // Re-check at the commit point: losing ownership between the check
        // above and this call must never publish state for a lock another run holds.
        options?.assertOwnership?.()
        await io.writeFile(filePath, content, "utf-8", { signal: options?.signal })
    }

    logger.info("Saved session state to disk", {
        sessionId,
        totalTokensSaved: state.stats.totalPruneTokens,
    })
}

export async function saveSessionState(
    sessionState: SessionState,
    logger: Logger,
    sessionName?: string,
    options?: StorageOptions,
): Promise<void> {
    try {
        if (!sessionState.sessionId) {
            return
        }

        // The in-memory "compress-pending" marker is an internal bypass, not a
        // user toggle. Persist only the user's real choice: when the marker is
        // active keep whatever manual mode was already stored instead of
        // turning the temporary bypass into "manual on". With no stored value,
        // omit the field entirely so the next load keeps the configured
        // default instead of silently persisting "off".
        const markerActive = sessionState.manualMode === "compress-pending"
        const persistedManualMode = markerActive
            ? await loadManualModeSetting(sessionState.sessionId, logger, options)
            : undefined

        const state: PersistedSessionState = {
            sessionName: sessionName,
            prune: {
                tools: Object.fromEntries(sessionState.prune.tools),
                messages: serializePruneMessagesState(sessionState.prune.messages),
            },
            nudges: {
                contextLimitAnchors: Array.from(sessionState.nudges.contextLimitAnchors),
                turnNudgeAnchors: Array.from(sessionState.nudges.turnNudgeAnchors),
                iterationNudgeAnchors: Array.from(sessionState.nudges.iterationNudgeAnchors),
            },
            stats: sessionState.stats,
            lastUpdated: new Date().toISOString(),
        }
        if (persistedManualMode !== undefined) {
            state.manualMode = persistedManualMode
        } else if (!markerActive) {
            state.manualMode = sessionState.manualMode === "active"
        }

        await writePersistedSessionState(sessionState.sessionId, state, logger, options)
    } catch (error: any) {
        logger.error("Failed to save session state", {
            sessionId: sessionState.sessionId,
            error: error?.message,
        })
        if (options?.throwOnError) {
            throw error
        }
    }
}

export type SessionStateLoadResult =
    | { kind: "missing" }
    | { kind: "loaded"; state: PersistedSessionState }
    | { kind: "failed"; error: unknown }

/**
 * Read persisted session state while preserving the difference between a
 * session that was never saved and a read/parse failure. A caller that
 * publishes state must treat `failed` as a no-write terminal outcome instead
 * of assuming an empty state.
 */
export async function loadSessionStateResult(
    sessionId: string,
    logger: Logger,
    options?: StorageOptions,
): Promise<SessionStateLoadResult> {
    const io = resolveStorageIo(options)
    try {
        const filePath = getSessionFilePath(resolveStorageDir(options), sessionId)

        if (!io.existsSync(filePath)) {
            return { kind: "missing" }
        }

        const content = await io.readFile(filePath, "utf-8")
        const state = JSON.parse(content) as PersistedSessionState

        const hasPruneTools = state?.prune?.tools && typeof state.prune.tools === "object"
        const hasPruneMessages = state?.prune?.messages && typeof state.prune.messages === "object"
        const hasNudgeFormat = state?.nudges && typeof state.nudges === "object"
        if (
            !state ||
            !state.prune ||
            !hasPruneTools ||
            !hasPruneMessages ||
            !state.stats ||
            !hasNudgeFormat
        ) {
            logger.warn("Invalid session state file, ignoring", {
                sessionId: sessionId,
            })
            return { kind: "failed", error: new Error("Invalid session state file") }
        }

        const rawContextLimitAnchors = Array.isArray(state.nudges.contextLimitAnchors)
            ? state.nudges.contextLimitAnchors
            : []
        const validAnchors = rawContextLimitAnchors.filter(
            (entry): entry is string => typeof entry === "string",
        )
        const dedupedAnchors = [...new Set(validAnchors)]
        if (validAnchors.length !== rawContextLimitAnchors.length) {
            logger.warn("Filtered out malformed contextLimitAnchors entries", {
                sessionId: sessionId,
                original: rawContextLimitAnchors.length,
                valid: validAnchors.length,
            })
        }
        state.nudges.contextLimitAnchors = dedupedAnchors

        const rawTurnNudgeAnchors = Array.isArray(state.nudges.turnNudgeAnchors)
            ? state.nudges.turnNudgeAnchors
            : []
        const validSoftAnchors = rawTurnNudgeAnchors.filter(
            (entry): entry is string => typeof entry === "string",
        )
        const dedupedSoftAnchors = [...new Set(validSoftAnchors)]
        if (validSoftAnchors.length !== rawTurnNudgeAnchors.length) {
            logger.warn("Filtered out malformed turnNudgeAnchors entries", {
                sessionId: sessionId,
                original: rawTurnNudgeAnchors.length,
                valid: validSoftAnchors.length,
            })
        }
        state.nudges.turnNudgeAnchors = dedupedSoftAnchors

        const rawIterationNudgeAnchors = Array.isArray(state.nudges.iterationNudgeAnchors)
            ? state.nudges.iterationNudgeAnchors
            : []
        const validIterationAnchors = rawIterationNudgeAnchors.filter(
            (entry): entry is string => typeof entry === "string",
        )
        const dedupedIterationAnchors = [...new Set(validIterationAnchors)]
        if (validIterationAnchors.length !== rawIterationNudgeAnchors.length) {
            logger.warn("Filtered out malformed iterationNudgeAnchors entries", {
                sessionId: sessionId,
                original: rawIterationNudgeAnchors.length,
                valid: validIterationAnchors.length,
            })
        }
        state.nudges.iterationNudgeAnchors = dedupedIterationAnchors

        logger.info("Loaded session state from disk", {
            sessionId: sessionId,
        })

        return { kind: "loaded", state }
    } catch (error: any) {
        logger.warn("Failed to load session state", {
            sessionId: sessionId,
            error: error?.message,
        })
        return { kind: "failed", error }
    }
}

export async function loadSessionState(
    sessionId: string,
    logger: Logger,
    options?: StorageOptions,
): Promise<PersistedSessionState | null> {
    const result = await loadSessionStateResult(sessionId, logger, options)
    return result.kind === "loaded" ? result.state : null
}

function emptyPersistedState(manualMode: boolean): PersistedSessionState {
    return {
        manualMode,
        prune: {
            tools: {},
            messages: {
                byMessageId: {},
                blocksById: {},
                activeBlockIds: [],
                activeByAnchorMessageId: {},
                nextBlockId: 1,
                nextRunId: 1,
            },
        },
        nudges: {
            contextLimitAnchors: [],
            turnNudgeAnchors: [],
            iterationNudgeAnchors: [],
        },
        stats: {
            pruneTokenCounter: 0,
            totalPruneTokens: 0,
        },
        lastUpdated: new Date().toISOString(),
    }
}

export async function loadManualModeSetting(
    sessionId: string,
    logger: Logger,
    options?: StorageOptions,
): Promise<boolean | undefined> {
    const state = await loadSessionState(sessionId, logger, options)
    return typeof state?.manualMode === "boolean" ? state.manualMode : undefined
}

export async function saveManualModeSetting(
    sessionId: string,
    manualMode: boolean,
    logger: Logger,
    options?: StorageOptions,
): Promise<void> {
    const existing = await loadSessionState(sessionId, logger, options)
    const state = existing ?? emptyPersistedState(manualMode)
    state.manualMode = manualMode
    state.lastUpdated = new Date().toISOString()
    await writePersistedSessionState(sessionId, state, logger, options)
}

export interface AggregatedStats {
    totalTokens: number
    totalTools: number
    totalMessages: number
    sessionCount: number
}

export async function loadAllSessionStats(
    logger: Logger,
    options?: StorageOptions,
): Promise<AggregatedStats> {
    const io = resolveStorageIo(options)
    const dir = resolveStorageDir(options)
    const result: AggregatedStats = {
        totalTokens: 0,
        totalTools: 0,
        totalMessages: 0,
        sessionCount: 0,
    }

    try {
        if (!io.existsSync(dir)) {
            return result
        }

        const files = await io.readdir(dir)
        const jsonFiles = files.filter((f) => f.endsWith(".json"))

        for (const file of jsonFiles) {
            try {
                const filePath = join(dir, file)
                const content = await io.readFile(filePath, "utf-8")
                const state = JSON.parse(content) as PersistedSessionState

                if (state?.stats?.totalPruneTokens && state?.prune) {
                    result.totalTokens += state.stats.totalPruneTokens
                    result.totalTools += state.prune.tools
                        ? Object.keys(state.prune.tools).length
                        : 0
                    result.totalMessages += state.prune.messages?.byMessageId
                        ? Object.keys(state.prune.messages.byMessageId).length
                        : 0
                    result.sessionCount++
                }
            } catch {
                // Skip invalid files
            }
        }

        logger.debug("Loaded all-time stats", result)
    } catch (error: any) {
        logger.warn("Failed to load all-time stats", { error: error?.message })
    }

    return result
}
