/**
 * State persistence module for DCP plugin.
 * Persists pruned tool IDs across sessions so they survive OpenCode restarts.
 * Storage location: ~/.local/share/opencode/storage/plugin/dcp/{sessionId}.json
 */

import * as fs from "fs/promises"
import { existsSync as nodeExistsSync, renameSync as nodeRenameSync } from "fs"
import { randomUUID } from "crypto"
import { homedir as osHomedir, hostname as osHostname } from "os"
import { join } from "path"
import { setTimeout as delay } from "timers/promises"
import type { CompressionBlock, PrunedMessageEntry, SessionState, SessionStats } from "./types"
import type { Logger } from "../logger"
import {
    DCP_EVENTS,
    type DcpEventFields,
    type DcpEventName,
    type LogOutcome,
    type LogReason,
} from "../logging/catalog"
import type { StructuredLogger } from "../logging/logger"
import { OobPublicationBlockedError } from "./publication-error"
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
    /**
     * Atomic publication surface. The swap is synchronous so the final
     * ownership check, abort check, and rename happen in one non-yielding
     * block: no event-loop turn can interleave a cancellation or takeover
     * between the check and the rename.
     */
    renameSync?(oldPath: string, newPath: string): void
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

/**
 * The exact persisted baseline a staged save was derived from. A token is the
 * canonical serialization of the record that was read (`null` means the record
 * was absent), so a save can prove the on-disk state has not moved before it
 * publishes a migration on top of it.
 */
export interface PersistedBaselineExpectation {
    token: string | null
}

/**
 * Narrow view of the structured metadata logger that persistence needs. The
 * production `StructuredLogger` satisfies it structurally; tests inject fakes
 * that record, ignore, or throw. Every call is synchronous and fail-open.
 */
export type StatePersistenceLogger = Pick<
    StructuredLogger,
    "isEnabled" | "error" | "warn" | "info" | "debug"
>

type StateLogLevel = "error" | "warn" | "info" | "debug"

/**
 * Record one metadata-only state outcome. The helper never awaits, never
 * takes a lock, and swallows every logger failure, so diagnostics can never
 * change a persistence result, refusal decision, or publication order.
 */
export function logStateEvent(
    log: StatePersistenceLogger | undefined,
    level: StateLogLevel,
    event: DcpEventName,
    fields: DcpEventFields,
): void {
    if (!log) {
        return
    }
    try {
        if (!log.isEnabled(level)) {
            return
        }
        log[level](event, fields)
    } catch {
        // Observability is a side channel: never let a logger or sink failure
        // escape into the persistence path.
    }
}

export interface StorageOptions {
    /**
     * Structured metadata-only logger for state load/save/refusal/migration
     * outcomes. Injected at the composition root; absent means no events.
     */
    log?: StatePersistenceLogger
    /** Overrides the resolved storage directory (tests). */
    baseDir?: string
    /** Environment seam for the platform data home (tests inject XDG_DATA_HOME). */
    env?: NodeJS.ProcessEnv
    /** Home-directory seam used when XDG_DATA_HOME is absent (tests inject a fake). */
    homedir?: () => string
    /**
     * Test-only seam: a complete storage adapter supplied by the caller. The
     * atomic capabilities are read from this adapter's own methods; when any
     * of renameSync/unlink/guard is absent the legacy in-place path is used
     * instead of borrowing the Node adapter's filesystem methods.
     */
    io?: Partial<StorageIo>
    /**
     * Default adapter used when `io` is not supplied. Selected whole, never
     * merged with the Node adapter: an omitted atomic capability means no
     * atomic support, not a staged in-memory write renamed onto the real disk.
     */
    defaultIo?: StorageIo
    /**
     * Injected clock returning epoch milliseconds. Persistence timestamps use
     * this seam so unit tests never read the real clock.
     */
    now?: () => number
    /**
     * Random source for staged-file nonces. Each publication attempt draws a
     * fresh value, so independent writers and processes cannot collide on a
     * temp path. Production uses crypto.randomUUID.
     */
    randomUUID?: () => string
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
    /**
     * Revalidate a staged read-modify-write against the exact record it was
     * built from. The save re-reads the persisted state under the publication
     * guard and refuses (PersistedBaselineChangedError, no write) when another
     * publisher committed in between or the re-read is inconclusive (R-0009).
     */
    expectedPersistedBaseline?: PersistedBaselineExpectation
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
    renameSync?: (oldPath: string, newPath: string) => void
    unlink?: (path: string) => Promise<void>
    /** Exclusive guard creation (`wx`). */
    open?: (path: string, flags: "wx", mode: number) => Promise<PublicationGuardHandle>
    /** Guard-file identity lookup used to release only a guard we still own. */
    stat?: (path: string) => Promise<{ dev: number; ino: number }>
    /** Path identity lookup that does not follow symlinks (cleanup proof). */
    lstat?: (path: string) => Promise<{ dev: number; ino: number }>
    /** Wait between guard acquisition attempts. */
    sleep?: (milliseconds: number) => Promise<void>
    /** Clock for the bounded guard acquisition. */
    now?: () => number
    /** Host recorded in a guard; a waiter never reclaims a guard from another host. */
    host?: string
    /** Process id recorded in a guard. */
    pid?: number
    /** Process start/boot identity recorded in a guard (pid-reuse detection). */
    start?: number
    /** Signal-0 probe used to prove whether a recorded owner process is dead. */
    kill?: (pid: number, signal: 0) => void
    /** Random source for guard-owner tokens. */
    randomUUID?: () => string
}

/** Bounded wait before a blocked publisher gives up on the publication guard. */
const PUBLICATION_GUARD_TIMEOUT_MS = 5_000
const PUBLICATION_GUARD_RETRY_MS = 5

/**
 * Identity of the running process for guard ownership. A later process may
 * reclaim an abandoned guard only when the recorded owner is provably dead on
 * the same host; the start identity distinguishes a reused pid.
 */
const PROCESS_HOST = osHostname()
const PROCESS_ID = process.pid
const PROCESS_START = Math.floor(process.uptime() * 1000)

/** Raised when another writer holds the publication guard for too long. */
export class PublicationGuardTimeoutError extends Error {
    constructor(guardPath: string) {
        super(`timed out acquiring the session publication guard: ${guardPath}`)
        this.name = "PublicationGuardTimeoutError"
    }
}

/**
 * A staged save expected one persisted record and found another (or could not
 * read it). The write is refused so a migration built from a stale baseline
 * can never replace a state another publisher committed in the meantime.
 */
export class PersistedBaselineChangedError extends Error {
    readonly reason: "changed" | "unreadable"

    constructor(reason: "changed" | "unreadable") {
        super(
            reason === "unreadable"
                ? "The persisted session baseline could not be read before publication."
                : "The persisted session baseline changed before publication.",
        )
        this.name = "PersistedBaselineChangedError"
        this.reason = reason
    }
}

/**
 * Fixed outcome/reason for a failed save. Baseline and unreadable-record
 * refusals are already recorded as `dcp.state.refused`, so they return
 * undefined here instead of being logged twice. Raw error text is never
 * inspected or recorded.
 */
function stateSaveFailure(error: unknown): { outcome: LogOutcome; reason?: LogReason } | undefined {
    if (
        error instanceof PersistedBaselineChangedError ||
        error instanceof OobPublicationBlockedError
    ) {
        return undefined
    }
    if (error instanceof Error && error.name === "AbortError") {
        return { outcome: "cancelled" }
    }
    if (error instanceof PublicationGuardTimeoutError) {
        return { outcome: "failed", reason: "timeout" }
    }
    // Only a known errno code is treated as a more precise failure class; an
    // unrecognized error keeps the generic `write_failed` category.
    if (isErrnoCode(error, "EACCES") || isErrnoCode(error, "EPERM")) {
        return { outcome: "failed", reason: "permission" }
    }
    if (isErrnoCode(error, "EBUSY") || isErrnoCode(error, "EEXIST")) {
        return { outcome: "failed", reason: "conflict" }
    }
    return { outcome: "failed", reason: "write_failed" }
}

/** Content of a guard file. A torn or unrecognized record is never reclaimed. */
interface PublicationGuardRecord {
    host: string
    pid: number
    start: number
    token: string
    staged?: string
}

function parsePublicationGuardRecord(content: string): PublicationGuardRecord | undefined {
    let parsed: unknown
    try {
        parsed = JSON.parse(content)
    } catch {
        return undefined
    }
    if (typeof parsed !== "object" || parsed === null) {
        return undefined
    }
    const record = parsed as Record<string, unknown>
    if (typeof record.host !== "string" || record.host.length === 0) {
        return undefined
    }
    if (typeof record.pid !== "number" || !Number.isInteger(record.pid) || record.pid <= 0) {
        return undefined
    }
    if (typeof record.start !== "number") {
        return undefined
    }
    if (typeof record.token !== "string" || record.token.length === 0) {
        return undefined
    }
    return {
        host: record.host,
        pid: record.pid,
        start: record.start,
        token: record.token,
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
 * A probe that could not see the file is only `missing` when the filesystem
 * says so. Any other lookup failure is inconclusive and must stay a failed
 * read, never an empty state that would later be published.
 */
function isMissingFileError(error: unknown): boolean {
    if (isErrnoCode(error, "ENOENT")) {
        return true
    }
    const message = (error as Error | null | undefined)?.message
    return typeof message === "string" && message.startsWith("ENOENT")
}

/** Canonical token for a persisted record; `null` identifies an absent file. */
export function persistedStateToken(state: PersistedSessionState | null): string | null {
    return state === null ? null : JSON.stringify(state)
}

function assertExpectedBaseline(
    result: SessionStateLoadResult,
    expected: PersistedBaselineExpectation,
    log: StatePersistenceLogger | undefined,
    sessionId: string,
): PersistedSessionState | null {
    if (result.kind === "failed") {
        logStateEvent(log, "warn", DCP_EVENTS.stateRefused, {
            sessionId,
            outcome: "skipped",
            reason: "unavailable",
        })
        throw new PersistedBaselineChangedError("unreadable")
    }
    const state = result.kind === "loaded" ? result.state : null
    if (persistedStateToken(state) !== expected.token) {
        logStateEvent(log, "warn", DCP_EVENTS.stateRefused, {
            sessionId,
            outcome: "skipped",
            reason: "conflict",
        })
        throw new PersistedBaselineChangedError("changed")
    }
    return state
}

/**
 * A read-modify-write needs the existing record to preserve the parts it does
 * not own (stored manual mode, refs, metrics). An inconclusive read must refuse
 * the publication instead of substituting an empty baseline and overwriting an
 * unknown record.
 */
function refuseUnreadablePublication(
    log: StatePersistenceLogger | undefined,
    sessionId: string,
): never {
    logStateEvent(log, "warn", DCP_EVENTS.stateRefused, {
        sessionId,
        outcome: "skipped",
        reason: "unavailable",
    })
    throw new OobPublicationBlockedError("validation-failed")
}

/**
 * Filesystem capability required to publish through a staged temp file and an
 * exclusive guard. Legacy partial adapters omit at least one of these and keep
 * the in-place write path.
 */
type AtomicStorageIo = StorageIo & {
    renameSync: NonNullable<StorageIo["renameSync"]>
    unlink: NonNullable<StorageIo["unlink"]>
    acquirePublicationGuard: NonNullable<StorageIo["acquirePublicationGuard"]>
    releasePublicationGuard: NonNullable<StorageIo["releasePublicationGuard"]>
}

function isAtomicStorageIo(io: Partial<StorageIo>): io is AtomicStorageIo {
    return Boolean(
        io.renameSync && io.unlink && io.acquirePublicationGuard && io.releasePublicationGuard,
    )
}

/** Build the real filesystem adapter from injectable Node primitives. */
export function createNodeStorageIo(overrides: NodeStorageIoDependencies = {}): StorageIo {
    const existsSync = overrides.existsSync ?? nodeExistsSync
    const mkdir = overrides.mkdir ?? fs.mkdir
    const readFile = overrides.readFile ?? fs.readFile
    const writeFile = overrides.writeFile ?? fs.writeFile
    const readdir = overrides.readdir ?? fs.readdir
    const renameSync = overrides.renameSync ?? nodeRenameSync
    const unlink = overrides.unlink ?? fs.unlink
    const open = overrides.open ?? fs.open
    const stat = overrides.stat ?? fs.stat
    const lstat = overrides.lstat ?? fs.lstat
    const sleep = overrides.sleep ?? delay
    const now = overrides.now ?? Date.now
    const host = overrides.host ?? PROCESS_HOST
    const pid = overrides.pid ?? PROCESS_ID
    const start = overrides.start ?? PROCESS_START
    const kill = overrides.kill ?? process.kill.bind(process)
    const createToken = overrides.randomUUID ?? randomUUID

    /**
     * Remove a guard whose initialization failed only when the descriptor's
     * fstat identity still matches the path. An unknown identity fails closed
     * and leaves the file for proof-based recovery instead of unlinking a
     * guard another writer may have created.
     */
    const cleanupFailedGuard = async (
        guardPath: string,
        identity: { dev: number; ino: number } | undefined,
    ): Promise<void> => {
        if (!identity) {
            return
        }
        try {
            const pathIdentity = await lstat(guardPath)
            if (pathIdentity.dev !== identity.dev || pathIdentity.ino !== identity.ino) {
                return
            }
            await unlink(guardPath)
        } catch {
            // The path identity could not be established: fail closed.
        }
    }

    /**
     * Reclaim a guard left by a dead process. Reclaim is proof-based: the
     * record must name this host, the recorded pid probe must return ESRCH,
     * and the exact dev+ino+token must still match immediately before the
     * unlink. Torn records, foreign hosts, EPERM, and live processes are never
     * stolen; the caller keeps waiting (and eventually times out).
     */
    const reclaimAbandonedGuard = async (guardPath: string): Promise<boolean> => {
        let content: string
        try {
            content = await readFile(guardPath, "utf-8")
        } catch {
            return false
        }
        const record = parsePublicationGuardRecord(content)
        if (!record || record.host !== host) {
            return false
        }
        try {
            kill(record.pid, 0)
            // The recorded owner still exists; never steal its guard.
            return false
        } catch (error) {
            if (!isErrnoCode(error, "ESRCH")) {
                // EPERM and unknown probe failures mean "possibly alive".
                return false
            }
        }
        let firstIdentity: { dev: number; ino: number }
        let secondIdentity: { dev: number; ino: number }
        let currentContent: string
        try {
            firstIdentity = await stat(guardPath)
            currentContent = await readFile(guardPath, "utf-8")
            secondIdentity = await stat(guardPath)
        } catch {
            return false
        }
        const current = parsePublicationGuardRecord(currentContent)
        if (!current || current.token !== record.token) {
            return false
        }
        if (firstIdentity.dev !== secondIdentity.dev || firstIdentity.ino !== secondIdentity.ino) {
            return false
        }
        try {
            await unlink(guardPath)
            return true
        } catch {
            return false
        }
    }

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
                if (await reclaimAbandonedGuard(guardPath)) {
                    continue
                }
                if (now() - startedAt >= PUBLICATION_GUARD_TIMEOUT_MS) {
                    throw new PublicationGuardTimeoutError(guardPath)
                }
                throwIfAborted(signal)
                await sleep(PUBLICATION_GUARD_RETRY_MS)
                continue
            }
            let owner: PublicationGuardOwner | undefined
            let identity: { dev: number; ino: number } | undefined
            try {
                // fstat the descriptor before writing so a failed write can be
                // cleaned up only when the path still names this exact file.
                identity = await handle.stat()
                const record: PublicationGuardRecord = {
                    host,
                    pid,
                    start,
                    token: createToken(),
                    staged: token,
                }
                await handle.writeFile(JSON.stringify(record))
                owner = { path: guardPath, dev: identity.dev, ino: identity.ino }
                return owner
            } finally {
                try {
                    await handle.close()
                } catch {
                    // A close failure after acquisition does not invalidate the
                    // guard identity; release still compares dev+ino first.
                }
                if (!owner) {
                    await cleanupFailedGuard(guardPath, identity)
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
        renameSync: (oldPath, newPath) => renameSync(oldPath, newPath),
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

/**
 * Resolve the storage adapter. A supplied `io` is a test-only partial overlay
 * on the Node adapter for base filesystem calls; a supplied `defaultIo` is
 * selected whole. Atomic capability detection always looks at the raw
 * injected adapter's own methods (see `selectAtomicStorageIo`), so an adapter
 * that omits an atomic method can never borrow the real Node implementation.
 */
function resolveStorageIo(options?: StorageOptions): StorageIo {
    if (options?.io) {
        return { ...nodeStorageIo, ...options.defaultIo, ...options.io }
    }
    return options?.defaultIo ?? nodeStorageIo
}

/**
 * Pick the adapter used for atomic publication. With no injected adapter the
 * complete Node adapter is used. With an injected adapter, every atomic
 * capability must come from that adapter itself; omitted keys select the
 * legacy in-place path rather than leaking Node filesystem methods.
 */
export function selectAtomicStorageIo(
    options: StorageOptions | undefined,
    io: StorageIo,
): AtomicStorageIo | null {
    const injected = options?.io ?? options?.defaultIo
    if (!injected) {
        return isAtomicStorageIo(io) ? io : null
    }
    return isAtomicStorageIo(injected) ? (io as AtomicStorageIo) : null
}

async function ensureStorageDir(io: StorageIo, dir: string): Promise<void> {
    if (!io.existsSync(dir)) {
        await io.mkdir(dir, { recursive: true })
    }
}

function getSessionFilePath(dir: string, sessionId: string): string {
    return join(dir, `${sessionId}.json`)
}

interface PublicationTarget {
    io: StorageIo
    atomic: AtomicStorageIo | null
    dir: string
    filePath: string
    guardPath: string
}

function publicationTarget(sessionId: string, options?: StorageOptions): PublicationTarget {
    const io = resolveStorageIo(options)
    const dir = resolveStorageDir(options)
    const filePath = getSessionFilePath(dir, sessionId)
    return {
        io,
        atomic: selectAtomicStorageIo(options, io),
        dir,
        filePath,
        guardPath: `${filePath}.publish-guard`,
    }
}

function stagedPath(target: PublicationTarget, options?: StorageOptions): string {
    const nonce = options?.randomUUID?.() ?? randomUUID()
    return `${target.filePath}.tmp-${options?.publicationId ?? "state"}-${nonce}`
}

async function stagePublication(
    atomic: AtomicStorageIo,
    tempPath: string,
    content: string,
    options?: StorageOptions,
): Promise<void> {
    // A revoked run must not create a temp file either: the commit check alone
    // would only stop the rename after the temp write already happened.
    options?.assertOwnership?.()
    throwIfAborted(options?.signal)
    await atomic.writeFile(tempPath, content, "utf-8", { signal: options?.signal })
    throwIfAborted(options?.signal)
}

/**
 * Commit point. The ownership fence, the abort check, and the synchronous
 * rename execute without yielding, so a cancellation or takeover cannot land
 * between the last check and the swap.
 */
function commitPublication(
    target: PublicationTarget,
    atomic: AtomicStorageIo,
    tempPath: string,
    options?: StorageOptions,
): void {
    options?.assertOwnership?.()
    throwIfAborted(options?.signal)
    atomic.renameSync(tempPath, target.filePath)
}

async function discardPublication(
    atomic: AtomicStorageIo,
    tempPath: string,
    logger: Logger,
    sessionId: string,
): Promise<void> {
    try {
        await atomic.unlink(tempPath)
    } catch (cleanupError) {
        // Best effort: a leftover temp file never becomes authoritative.
        logger.debug("Failed to remove a staged session file", {
            sessionId,
            error: String(cleanupError),
        })
    }
}

function acquireGuard(
    target: PublicationTarget,
    atomic: AtomicStorageIo,
    options?: StorageOptions,
): Promise<PublicationGuardOwner> {
    return atomic.acquirePublicationGuard(
        target.guardPath,
        options?.publicationId ?? "state",
        options?.signal,
    )
}

async function releaseGuard(
    atomic: AtomicStorageIo,
    owner: PublicationGuardOwner,
    logger: Logger,
    sessionId: string,
): Promise<void> {
    try {
        await atomic.releasePublicationGuard(owner)
    } catch (releaseError) {
        // The authoritative file already landed (or its temp is removed by
        // the caller); a leftover guard is recoverable by a later writer.
        logger.debug("Failed to release the session publication guard", {
            sessionId,
            error: String(releaseError),
        })
    }
}

async function writePersistedSessionState(
    sessionId: string,
    state: PersistedSessionState,
    logger: Logger,
    options?: StorageOptions,
): Promise<void> {
    const target = publicationTarget(sessionId, options)
    const content = JSON.stringify(state, null, 2)
    options?.assertOwnership?.()
    // A cancelled run must not even create a temp file or its directory.
    throwIfAborted(options?.signal)
    await ensureStorageDir(target.io, target.dir)

    const atomic = target.atomic
    if (atomic) {
        const tempPath = stagedPath(target, options)
        try {
            await stagePublication(atomic, tempPath, content, options)
            const guard = await acquireGuard(target, atomic, options)
            try {
                commitPublication(target, atomic, tempPath, options)
            } finally {
                await releaseGuard(atomic, guard, logger, sessionId)
            }
        } catch (error) {
            await discardPublication(atomic, tempPath, logger, sessionId)
            throw error
        }
    } else {
        // Re-check at the commit point: losing ownership between the check
        // above and this call must never publish state for a run another lock
        // holds. A partial adapter has no atomic swap, so it stays in-place.
        options?.assertOwnership?.()
        await target.io.writeFile(target.filePath, content, "utf-8", {
            signal: options?.signal,
        })
    }

    logStateEvent(options?.log, "info", DCP_EVENTS.stateSave, {
        sessionId,
        outcome: "completed",
        counts: { tokens: state.stats.totalPruneTokens },
    })
    logger.info("Saved session state to disk", {
        sessionId,
        totalTokensSaved: state.stats.totalPruneTokens,
    })
}

/**
 * Publish a freshly read and mutated persisted state while the caller holds
 * the per-file publication guard. The read, the mutation, and the write share
 * one critical section, so a concurrent publisher cannot commit between them
 * and be silently replaced by a stale snapshot (R-0009).
 */
async function publishLocked(
    target: PublicationTarget,
    atomic: AtomicStorageIo,
    sessionId: string,
    state: PersistedSessionState,
    logger: Logger,
    options?: StorageOptions,
): Promise<void> {
    const tempPath = stagedPath(target, options)
    try {
        await stagePublication(atomic, tempPath, JSON.stringify(state, null, 2), options)
        commitPublication(target, atomic, tempPath, options)
    } catch (error) {
        await discardPublication(atomic, tempPath, logger, sessionId)
        throw error
    }
    logStateEvent(options?.log, "info", DCP_EVENTS.stateSave, {
        sessionId,
        outcome: "completed",
        counts: { tokens: state.stats.totalPruneTokens },
    })
    logger.info("Saved session state to disk", {
        sessionId,
        totalTokensSaved: state.stats.totalPruneTokens,
    })
}

async function mutatePersistedStateUnderGuard(
    sessionId: string,
    logger: Logger,
    options: StorageOptions | undefined,
    target: PublicationTarget,
    atomic: AtomicStorageIo,
    mutate: (existing: PersistedSessionState | null) => PersistedSessionState,
    expectedBaseline?: PersistedBaselineExpectation,
): Promise<void> {
    options?.assertOwnership?.()
    throwIfAborted(options?.signal)
    await ensureStorageDir(target.io, target.dir)
    const guard = await acquireGuard(target, atomic, options)
    try {
        const result = await loadSessionStateResult(sessionId, logger, options)
        const existing = expectedBaseline
            ? assertExpectedBaseline(result, expectedBaseline, options?.log, sessionId)
            : result.kind === "failed"
              ? refuseUnreadablePublication(options?.log, sessionId)
              : result.kind === "loaded"
                ? result.state
                : null
        await publishLocked(target, atomic, sessionId, mutate(existing), logger, options)
    } finally {
        await releaseGuard(atomic, guard, logger, sessionId)
    }
}

function buildPersistedSessionState(
    sessionState: SessionState,
    sessionName: string | undefined,
    persistedManualMode: boolean | undefined,
    markerActive: boolean,
    options?: StorageOptions,
): PersistedSessionState {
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
    return state
}

export async function saveSessionState(
    sessionState: SessionState,
    logger: Logger,
    sessionName?: string,
    options?: StorageOptions,
): Promise<void> {
    const sessionId = sessionState.sessionId
    if (!sessionId) {
        return
    }

    try {
        // The in-memory "compress-pending" marker is an internal bypass, not a
        // user toggle. Persist only the user's real choice: when the marker is
        // active keep whatever manual mode was already stored instead of
        // turning the temporary bypass into "manual on". With no stored value,
        // omit the field entirely so the next load keeps the configured
        // default instead of silently persisting "off".
        const markerActive = sessionState.manualMode === "compress-pending"
        const expectedBaseline = options?.expectedPersistedBaseline
        if (expectedBaseline) {
            // A migration save is a read-modify-write: the record it was built
            // from must still be the record on disk when it publishes. The
            // re-read, comparison, and write share one guarded critical
            // section, so a concurrent in-band commit is never overwritten by
            // the stale migration (R-0009).
            const target = publicationTarget(sessionId, options)
            const build = (existing: PersistedSessionState | null) =>
                buildPersistedSessionState(
                    sessionState,
                    sessionName,
                    markerActive && typeof existing?.manualMode === "boolean"
                        ? existing.manualMode
                        : undefined,
                    markerActive,
                    options,
                )
            if (target.atomic) {
                await mutatePersistedStateUnderGuard(
                    sessionId,
                    logger,
                    options,
                    target,
                    target.atomic,
                    build,
                    expectedBaseline,
                )
                return
            }
            // A partial adapter has no guard. Re-read and compare immediately
            // before the in-place write, and fail closed on an inconclusive
            // probe instead of publishing over an unknown record.
            const current = await loadSessionStateResult(sessionId, logger, options)
            const existing = assertExpectedBaseline(
                current,
                expectedBaseline,
                options?.log,
                sessionId,
            )
            await writePersistedSessionState(sessionId, build(existing), logger, options)
            return
        }
        if (markerActive) {
            const target = publicationTarget(sessionId, options)
            const atomic = target.atomic
            if (atomic) {
                // The stored manual mode is read while this writer holds the
                // publication guard, so the write cannot race another
                // publisher that committed after a stale outside read.
                await mutatePersistedStateUnderGuard(
                    sessionId,
                    logger,
                    options,
                    target,
                    atomic,
                    (existing) => {
                        const persistedManualMode =
                            typeof existing?.manualMode === "boolean"
                                ? existing.manualMode
                                : undefined
                        return buildPersistedSessionState(
                            sessionState,
                            sessionName,
                            persistedManualMode,
                            true,
                            options,
                        )
                    },
                )
                return
            }

            // A partial adapter has no guard. Re-read immediately before the
            // in-place write: an inconclusive record must refuse the publication
            // instead of being replaced by an empty baseline snapshot that
            // drops its stored mode, refs, and metrics.
            const current = await loadSessionStateResult(sessionId, logger, options)
            if (current.kind === "failed") {
                refuseUnreadablePublication(options?.log, sessionId)
            }
            const persistedManualMode =
                current.kind === "loaded" && typeof current.state.manualMode === "boolean"
                    ? current.state.manualMode
                    : undefined
            await writePersistedSessionState(
                sessionId,
                buildPersistedSessionState(
                    sessionState,
                    sessionName,
                    persistedManualMode,
                    true,
                    options,
                ),
                logger,
                options,
            )
            return
        }

        const state = buildPersistedSessionState(
            sessionState,
            sessionName,
            undefined,
            false,
            options,
        )
        await writePersistedSessionState(sessionId, state, logger, options)
    } catch (error: any) {
        logger.error("Failed to save session state", {
            sessionId: sessionId,
            error: error?.message,
        })
        const failure = stateSaveFailure(error)
        if (failure) {
            logStateEvent(options?.log, "warn", DCP_EVENTS.stateSave, {
                sessionId,
                outcome: failure.outcome,
                reason: failure.reason,
            })
        }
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

        // Read directly instead of probing with existsSync: a failed lookup
        // must not be mistaken for a missing file, which would stage an empty
        // state over a committed one. Only a definitive ENOENT is missing.
        let content: string
        try {
            content = await io.readFile(filePath, "utf-8")
        } catch (error) {
            if (isMissingFileError(error)) {
                logStateEvent(options?.log, "info", DCP_EVENTS.stateLoad, {
                    sessionId,
                    outcome: "skipped",
                    reason: "not_found",
                })
                return { kind: "missing" }
            }
            throw error
        }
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
            logStateEvent(options?.log, "warn", DCP_EVENTS.stateLoad, {
                sessionId,
                outcome: "failed",
                reason: "invalid_request",
            })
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

        logStateEvent(options?.log, "info", DCP_EVENTS.stateLoad, {
            sessionId,
            outcome: "completed",
        })
        logger.info("Loaded session state from disk", {
            sessionId: sessionId,
        })

        return { kind: "loaded", state }
    } catch (error: any) {
        logStateEvent(options?.log, "warn", DCP_EVENTS.stateLoad, {
            sessionId,
            outcome: "failed",
            reason: "internal",
        })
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
    try {
        const target = publicationTarget(sessionId, options)
        const atomic = target.atomic
        if (atomic) {
            // The full state is loaded and mutated while this writer holds the
            // publication guard, so a block another publisher committed after an
            // outside read can never be replaced with the older snapshot.
            await mutatePersistedStateUnderGuard(
                sessionId,
                logger,
                options,
                target,
                atomic,
                (existing) => {
                    const state = existing ?? emptyPersistedState(manualMode, options)
                    state.manualMode = manualMode
                    state.lastUpdated = nowIso(options)
                    return state
                },
            )
            return
        }

        const existing = await loadSessionState(sessionId, logger, options)
        const state = existing ?? emptyPersistedState(manualMode, options)
        state.manualMode = manualMode
        state.lastUpdated = nowIso(options)
        await writePersistedSessionState(sessionId, state, logger, options)
    } catch (error) {
        const failure = stateSaveFailure(error)
        if (failure) {
            logStateEvent(options?.log, "warn", DCP_EVENTS.stateSave, {
                sessionId,
                outcome: failure.outcome,
                reason: failure.reason,
            })
        }
        throw error
    }
}

export interface AggregatedStats {
    totalTokens: number
    totalTools: number
    totalMessages: number
    sessionCount: number
}

interface SessionStatsContribution {
    tokens: number
    tools: number
    messages: number
}

/** Fixed number of top-level session files read and parsed per batch. */
const ALL_TIME_STATS_BATCH_SIZE = 8

/**
 * Read and parse one session record into its all-time contribution. Any read,
 * parse, or shape failure skips that file silently, preserving legacy scan
 * semantics.
 */
async function readSessionStatsContribution(
    io: StorageIo,
    dir: string,
    file: string,
): Promise<SessionStatsContribution | null> {
    try {
        const content = await io.readFile(join(dir, file), "utf-8")
        const state = JSON.parse(content) as PersistedSessionState

        if (!state?.stats?.totalPruneTokens || !state?.prune) {
            return null
        }

        return {
            tokens: state.stats.totalPruneTokens,
            tools: state.prune.tools ? Object.keys(state.prune.tools).length : 0,
            messages: state.prune.messages?.byMessageId
                ? Object.keys(state.prune.messages.byMessageId).length
                : 0,
        }
    } catch {
        return null
    }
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

        for (
            let batchStart = 0;
            batchStart < jsonFiles.length;
            batchStart += ALL_TIME_STATS_BATCH_SIZE
        ) {
            const batch = jsonFiles.slice(batchStart, batchStart + ALL_TIME_STATS_BATCH_SIZE)
            const contributions = await Promise.all(
                batch.map((file) => readSessionStatsContribution(io, dir, file)),
            )
            // Fold the batch in readdir order before starting the next batch so
            // completion order can never change aggregated totals.
            for (const contribution of contributions) {
                if (!contribution) {
                    continue
                }
                try {
                    result.totalTokens += contribution.tokens
                    result.totalTools += contribution.tools
                    result.totalMessages += contribution.messages
                    result.sessionCount++
                } catch {
                    // Skip malformed records silently, as the legacy scan did.
                }
            }
        }

        logger.debug("Loaded all-time stats", result)
    } catch (error: any) {
        logger.warn("Failed to load all-time stats", { error: error?.message })
    }

    return result
}
