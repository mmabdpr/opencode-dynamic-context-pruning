/**
 * State persistence module for DCP plugin.
 * Persists pruned tool IDs across sessions so they survive OpenCode restarts.
 * Storage location: ~/.local/share/opencode/storage/plugin/dcp/{sessionId}.json
 */

import * as fs from "fs/promises"
import { existsSync as nodeExistsSync } from "fs"
import { randomUUID } from "crypto"
import { homedir as osHomedir } from "os"
import { join } from "path"
import { setTimeout as delay } from "timers/promises"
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
    /**
     * Acquire the exclusive per-file publication guard. Resolves once this
     * writer owns the guard; while another writer holds it the implementation
     * waits (bounded by the abort signal and its own timeout) instead of
     * renaming. Absent on legacy partial adapters, which stay in-place.
     */
    acquirePublicationGuard?(
        guardPath: string,
        token: string,
        signal?: AbortSignal,
    ): Promise<PublicationGuardOwner>
    /** Remove the guard file only while it still carries the owner identity. */
    releasePublicationGuard?(owner: PublicationGuardOwner): Promise<void>
}

/** Identity captured from the exclusively created guard file. */
export interface PublicationGuardOwner {
    path: string
    dev: number
    ino: number
}

/** Handle opened exclusively while creating a publication guard. */
export interface PublicationGuardHandle {
    writeFile(content: string): Promise<unknown>
    stat(): Promise<{ dev: number; ino: number }>
    close(): Promise<void>
}

export interface StorageOptions {
    /** Overrides the resolved storage directory (tests). */
    baseDir?: string
    /** Environment seam for the platform data home (tests inject XDG_DATA_HOME). */
    env?: NodeJS.ProcessEnv
    /** Home-directory seam used when XDG_DATA_HOME is absent (tests inject a fake). */
    homedir?: () => string
    /**
     * Test-only seam: overrides any subset of the filesystem seam. Production
     * code never passes partial overrides; it selects the complete Node adapter
     * or the complete injected default. A partial adapter that lacks
     * rename/unlink/guard stays on the legacy in-place path instead of
     * pretending to publish atomically.
     */
    io?: Partial<StorageIo>
    /**
     * Default adapter used when `io` is not supplied. Production selects the
     * Node adapter; unit tests inject a full in-memory fake so the
     * no-override arm of adapter selection also runs without touching disk.
     */
    defaultIo?: StorageIo
    /**
     * Injected clock returning epoch milliseconds. Persistence timestamps use
     * this seam so unit tests never read the real clock.
     */
    now?: () => number
    /**
     * Rethrow write failures instead of swallowing them. Callers that must
     * report a failed save (compression RPC) opt in; every legacy caller keeps
     * the best-effort behavior.
     */
    throwOnError?: boolean
    /**
     * Cancels an outstanding write or publication-guard wait when a caller's
     * bounded cleanup decides the run no longer owns the target. The real
     * adapter forwards it to `fs.writeFile`; in-memory fakes can reject or skip
     * a cancelled write.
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
     * Attribution for a run's staged files. The value is part of the staged
     * name only; a per-attempt UUID keeps every attempt's temp path unique, so
     * overlapping saves of the same run never share or remove each other's temp.
     */
    publicationId?: string
}

/**
 * Filesystem primitives behind the real storage adapter. Unit tests replace
 * them so every adapter method is exercised without touching the disk.
 */
export interface NodeStorageIoDependencies {
    existsSync?: (path: string) => boolean
    mkdir?: (path: string, options: { recursive: boolean }) => Promise<unknown>
    readFile?: (path: string, encoding: "utf-8") => Promise<string>
    writeFile?: (
        path: string,
        content: string,
        options: { encoding: "utf-8"; signal?: AbortSignal },
    ) => Promise<void>
    readdir?: (path: string) => Promise<string[]>
    rename?: (oldPath: string, newPath: string) => Promise<void>
    unlink?: (path: string) => Promise<void>
    /** Exclusive guard creation (`wx`). */
    open?: (path: string, flags: "wx", mode: number) => Promise<PublicationGuardHandle>
    /** Guard-file identity lookup used to release only a guard we still own. */
    stat?: (path: string) => Promise<{ dev: number; ino: number }>
    /** Wait between guard acquisition attempts. */
    sleep?: (milliseconds: number) => Promise<void>
    /** Clock for the bounded guard acquisition. */
    now?: () => number
}

/** Bounded wait before a blocked publisher gives up on the publication guard. */
const PUBLICATION_GUARD_TIMEOUT_MS = 5_000
const PUBLICATION_GUARD_RETRY_MS = 5

/** Raised when another writer holds the publication guard for too long. */
export class PublicationGuardTimeoutError extends Error {
    constructor(guardPath: string) {
        super(`timed out acquiring the session publication guard: ${guardPath}`)
        this.name = "PublicationGuardTimeoutError"
    }
}

function createAbortError(): Error {
    return Object.assign(new Error("state publication cancelled"), { name: "AbortError" })
}

function throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted) {
        throw createAbortError()
    }
}

function isErrnoCode(error: unknown, code: string): boolean {
    return (error as NodeJS.ErrnoException | null | undefined)?.code === code
}

/**
 * Filesystem capability required to publish through a staged temp file and an
 * exclusive guard. Legacy partial adapters omit at least one of these and keep
 * the in-place write path.
 */
type AtomicStorageIo = StorageIo & {
    rename: NonNullable<StorageIo["rename"]>
    unlink: NonNullable<StorageIo["unlink"]>
    acquirePublicationGuard: NonNullable<StorageIo["acquirePublicationGuard"]>
    releasePublicationGuard: NonNullable<StorageIo["releasePublicationGuard"]>
}

function isAtomicStorageIo(io: Partial<StorageIo>): io is AtomicStorageIo {
    return Boolean(
        io.rename && io.unlink && io.acquirePublicationGuard && io.releasePublicationGuard,
    )
}

/** Build the real filesystem adapter from injectable Node primitives. */
export function createNodeStorageIo(overrides: NodeStorageIoDependencies = {}): StorageIo {
    const existsSync = overrides.existsSync ?? nodeExistsSync
    const mkdir = overrides.mkdir ?? fs.mkdir
    const readFile = overrides.readFile ?? fs.readFile
    const writeFile = overrides.writeFile ?? fs.writeFile
    const readdir = overrides.readdir ?? fs.readdir
    const rename = overrides.rename ?? fs.rename
    const unlink = overrides.unlink ?? fs.unlink
    const open = overrides.open ?? fs.open
    const stat = overrides.stat ?? fs.stat
    const sleep = overrides.sleep ?? delay
    const now = overrides.now ?? Date.now

    const acquirePublicationGuard = async (
        guardPath: string,
        token: string,
        signal?: AbortSignal,
    ): Promise<PublicationGuardOwner> => {
        const startedAt = now()
        for (;;) {
            throwIfAborted(signal)
            let handle: PublicationGuardHandle
            try {
                handle = await open(guardPath, "wx", 0o600)
            } catch (error) {
                if (!isErrnoCode(error, "EEXIST")) {
                    throw error
                }
                if (now() - startedAt >= PUBLICATION_GUARD_TIMEOUT_MS) {
                    throw new PublicationGuardTimeoutError(guardPath)
                }
                throwIfAborted(signal)
                await sleep(PUBLICATION_GUARD_RETRY_MS)
                continue
            }
            let owner: PublicationGuardOwner | undefined
            try {
                await handle.writeFile(token)
                const stats = await handle.stat()
                owner = { path: guardPath, dev: stats.dev, ino: stats.ino }
                return owner
            } finally {
                try {
                    await handle.close()
                } catch {
                    // A close failure after acquisition does not invalidate the
                    // guard identity; release still compares dev+ino first.
                }
                if (!owner) {
                    try {
                        await unlink(guardPath)
                    } catch {
                        // The guard was never acquired; a leftover file only
                        // delays the next writer until the acquisition timeout.
                    }
                }
            }
        }
    }

    const releasePublicationGuard = async (owner: PublicationGuardOwner): Promise<void> => {
        let stats: { dev: number; ino: number }
        try {
            stats = await stat(owner.path)
        } catch (error) {
            if (isErrnoCode(error, "ENOENT")) {
                return
            }
            throw error
        }
        if (stats.dev !== owner.dev || stats.ino !== owner.ino) {
            return
        }
        await unlink(owner.path)
    }

    return {
        existsSync: (path) => existsSync(path),
        mkdir: async (path, options) => {
            await mkdir(path, options)
        },
        readFile: (path, encoding) => readFile(path, encoding),
        writeFile: (path, content, encoding, options) =>
            writeFile(path, content, { encoding, signal: options?.signal }),
        readdir: (path) => readdir(path),
        rename: (oldPath, newPath) => rename(oldPath, newPath),
        unlink: (path) => unlink(path),
        acquirePublicationGuard,
        releasePublicationGuard,
    }
}

const nodeStorageIo = createNodeStorageIo()

function resolveStorageDir(options?: StorageOptions): string {
    return resolveStorageDirectory(options, process.env, osHomedir)
}

/**
 * Compose the storage directory from explicit environment defaults. Production
 * passes the platform environment; unit tests call this directly with fakes so
 * neither process.env nor the real home directory is read.
 */
export function resolveStorageDirectory(
    options: StorageOptions | undefined,
    env: NodeJS.ProcessEnv,
    home: () => string,
): string {
    if (options?.baseDir) {
        return options.baseDir
    }
    const dataHome =
        (options?.env ?? env).XDG_DATA_HOME || join((options?.homedir ?? home)(), ".local", "share")
    return join(dataHome, "opencode", "storage", "plugin", "dcp")
}

/** Select the injected clock or a caller-supplied fallback deterministically. */
export function selectStorageClock(
    now: (() => number) | undefined,
    fallback: () => number,
): () => number {
    return now ?? fallback
}

function nowIso(options?: StorageOptions): string {
    return new Date(selectStorageClock(options?.now, Date.now)()).toISOString()
}

function resolveStorageIo(options?: StorageOptions): StorageIo {
    return { ...nodeStorageIo, ...options?.defaultIo, ...options?.io }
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
    // A cancelled run must not even create a temp file or its directory.
    throwIfAborted(options?.signal)
    await ensureStorageDir(io, dir)

    const filePath = getSessionFilePath(dir, sessionId)
    const content = JSON.stringify(state, null, 2)

    // Only stage when the active adapter can actually publish atomically. A
    // partial test-only adapter that omits rename/unlink/guard keeps the legacy
    // in-place write instead of calling the real filesystem on fake paths or
    // claiming atomicity it cannot provide. Selection uses the injected adapter
    // (or the resolved default when none was injected), while the merged
    // adapter performs the calls.
    if (isAtomicStorageIo(options?.io ?? io)) {
        const atomicIo = io as AtomicStorageIo
        const signal = options?.signal
        throwIfAborted(signal)
        // Stage the bytes next to the authoritative file. The run id in the
        // name is attribution only; the UUID keeps every attempt's temp path
        // distinct, so overlapping saves of one run never share a file.
        const tempPath = `${filePath}.tmp-${options?.publicationId ?? "state"}-${randomUUID()}`
        const guardPath = `${filePath}.publish-guard`
        try {
            await atomicIo.writeFile(tempPath, content, "utf-8", { signal })
            throwIfAborted(signal)
            // Commit fence: one writer at a time may publish this session.
            // Acquisition waits while another writer holds the guard, and the
            // guard stays held across the ownership and abort re-checks until
            // the rename settles, so a superseded holder never renames.
            const guard = await atomicIo.acquirePublicationGuard(guardPath, tempPath, signal)
            try {
                options?.assertOwnership?.()
                throwIfAborted(signal)
                await atomicIo.rename(tempPath, filePath)
            } finally {
                try {
                    await atomicIo.releasePublicationGuard(guard)
                } catch (releaseError) {
                    // The authoritative file already landed (or the rename
                    // failed and its temp is removed below); a leftover guard
                    // only delays the next writer until its timeout.
                    logger.debug("Failed to release the session publication guard", {
                        sessionId,
                        error: String(releaseError),
                    })
                }
            }
        } catch (error) {
            try {
                await atomicIo.unlink(tempPath)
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
            lastUpdated: nowIso(options),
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

function emptyPersistedState(manualMode: boolean, options?: StorageOptions): PersistedSessionState {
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
        lastUpdated: nowIso(options),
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
    const state = existing ?? emptyPersistedState(manualMode, options)
    state.manualMode = manualMode
    state.lastUpdated = nowIso(options)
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
