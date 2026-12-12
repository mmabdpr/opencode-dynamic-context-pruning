import { randomUUID } from "node:crypto"
import * as fsPromises from "node:fs/promises"
import { homedir, hostname as osHostname } from "node:os"
import { join } from "node:path"

/**
 * One out-of-band compression run per OpenCode session, across every plugin
 * and CLI process. The lock lives in the same DCP data directory as persisted
 * session state and is created with an exclusive write, so acquisition is
 * atomic even when several processes race for the same session.
 *
 * Every mutation of an existing lock (stale takeover, heartbeat, release) is
 * serialized by a second exclusive file, `${lockPath}.reclaim`. A contender
 * that cannot create it fails closed; it never queues. Inside the mutex the
 * lock is re-read and re-verified, so a stale decision taken from an earlier
 * read can never remove a lock another process acquired in the meantime.
 *
 * The mutex is itself crash-recoverable: it carries the owner's runId, pid,
 * hostname and creation time, and is treated as stale when the same-host pid
 * is dead or its file mtime is older than a short mutex lease. A stale mutex
 * is moved aside, re-verified and unlinked before the create is retried, so a
 * process killed mid-compression cannot wedge the session forever.
 */

/**
 * A lock is only considered stale by heartbeat after this lease. It must be
 * longer than the OOB wall-clock limit so a live run is never stolen while a
 * worker round is still in progress; a crashed same-host process is reclaimed
 * immediately through its dead pid instead. Live runs refresh the lease with
 * OOB_LOCK_HEARTBEAT_MS, so the expiry only matters for a crashed or suspended
 * process.
 */
export const OOB_LOCK_LEASE_MS = 60 * 60 * 1000
export const OOB_LOCK_HEARTBEAT_MS = Math.floor(OOB_LOCK_LEASE_MS / 3)

/**
 * How long a `.reclaim` mutex may exist before it is considered abandoned.
 * The mutex is only held across a handful of local filesystem calls, so this
 * is orders of magnitude above the normal hold time while still recovering
 * quickly from a crash. A dead same-host pid is recovered immediately.
 */
export const OOB_MUTEX_LEASE_MS = 45 * 1000

const MAX_ACQUIRE_ATTEMPTS = 5
const MAX_MUTEX_ATTEMPTS = 20
const RELEASE_MUTEX_ATTEMPTS = 60
const MUTEX_RETRY_MS = 5

export type OobLockMetadata = {
    sessionID: string
    runId: string
    pid: number
    hostname: string
    startedAt: number
    heartbeatAt: number
}
/** Minimal filesystem surface; production adapts node:fs/promises, tests fake it. */
export interface OobLockFileSystem {
    mkdir(path: string, options?: { recursive?: boolean }): Promise<unknown>
    readFile(path: string, encoding: "utf8"): Promise<string>
    writeFile(path: string, data: string, options?: { flag?: string }): Promise<unknown>
    unlink(path: string): Promise<void>
    rename(from: string, to: string): Promise<void>
    stat(path: string): Promise<{ mtimeMs: number }>
}

export interface OobLockOptions {
    /** Directory holding lock files. Defaults to the DCP data directory. */
    directory?: string
    fileSystem?: OobLockFileSystem
    now?: () => number
    pid?: () => number
    hostname?: () => string
    leaseMs?: number
    /** Abandoned `.reclaim` mutex lease; defaults to OOB_MUTEX_LEASE_MS. */
    mutexLeaseMs?: number
    /** Process liveness probe; defaults to signal 0 on the same host. */
    isProcessAlive?: (pid: number) => boolean
    /** Environment lookup used for the default directory. */
    env?: (name: string) => string | undefined
    /** Delay between mutex attempts; injected so tests stay synchronous. */
    sleep?: (ms: number) => Promise<void>
    /** Best-effort diagnostics; release failures are otherwise swallowed. */
    onWarning?: (message: string, detail: Record<string, unknown>) => void
}

export class OobLockedError extends Error {
    readonly code = "OOB_LOCKED"

    constructor(
        message: string,
        readonly sessionID: string,
        readonly lockPath: string,
        readonly holder?: OobLockMetadata,
    ) {
        super(message)
        this.name = "OobLockedError"
    }
}

export function isOobLockedError(error: unknown): error is OobLockedError {
    return (
        typeof error === "object" &&
        error !== null &&
        (error as { code?: unknown }).code === "OOB_LOCKED"
    )
}

export interface OobLockHandle {
    readonly sessionID: string
    readonly lockPath: string
    readonly metadata: OobLockMetadata
    isHeld(): boolean
    /**
     * Read-only lease proof against the lock's own clock. `minRemainingMs` is
     * the time the caller needs the lease to remain reclaim-proof. A handle
     * that is already stale (age strictly greater than the lease) is fresh for
     * nothing, including `minRemainingMs` of zero.
     */
    freshFor(minRemainingMs: number): boolean
    /** Milliseconds before the lease can be reclaimed, clamped at zero. */
    leaseRemainingMs(): number
    /**
     * Refresh heartbeatAt. Returns false once the lock is no longer ours.
     * Keeps the cached ownership flag when the reclaim mutex stays busy so a
     * transient contention never claims a live lock was lost. Admission must
     * use `renew` instead.
     */
    heartbeat(): Promise<boolean>
    /**
     * Strict admission renewal: unlike `heartbeat`, a busy reclaim mutex, an
     * unverifiable owner, or a lease that cannot cover `minRemainingMs` all
     * fail. On success the lock file and `metadata.heartbeatAt` are advanced.
     *
     * The answer is measured, not configured: after the heartbeat write and
     * the reclaim-mutex release have both settled, the remaining lease is
     * computed from the heartbeat this refresh actually wrote. A caller paused
     * across those awaits therefore fails admission once the written lease no
     * longer covers the requested window. The caller must decide from this
     * result without awaiting anything else before starting work.
     */
    renew(minRemainingMs: number, signal?: AbortSignal): Promise<boolean>
    /** Idempotent release; never throws so it is safe in finally blocks. */
    release(): Promise<void>
}

export interface OobSessionLock {
    readonly directory: string
    /**
     * Non-blocking acquire. Throws OobLockedError when another live run owns
     * the session, or when the existing lock cannot be safely inspected.
     */
    tryAcquire(sessionID: string, runId?: string): Promise<OobLockHandle>
}

/**
 * Minimal session surface needed to tell a user that an OOB run is already in
 * progress. Extracted so the user-visible notice is unit-testable without
 * loading the plugin entry point.
 */
export interface OobNoticeSession {
    synthetic(input: {
        sessionID: string
        text: string
        description: string
        resume: boolean
    }): Promise<unknown>
}

export const OOB_ALREADY_RUNNING_NOTICE =
    "compression request ignored: an out-of-band compression is already running for this session."

/** Send the existing already-running notice through a session's synthetic API. */
export async function sendOobLockedNotice(
    session: OobNoticeSession,
    sessionID: string,
    prefix: string,
): Promise<void> {
    await session.synthetic({
        sessionID,
        text: `${prefix}${OOB_ALREADY_RUNNING_NOTICE}`,
        description: "DCP command output",
        resume: false,
    })
}

/**
 * Send the already-running notice only when the failure is a lost lock race.
 * Returns true when the notice was sent so callers can stop propagating.
 */
export async function notifyIfOobLocked(
    error: unknown,
    session: OobNoticeSession,
    sessionID: string,
    prefix: string,
): Promise<boolean> {
    if (!isOobLockedError(error)) {
        return false
    }
    await sendOobLockedNotice(session, sessionID, prefix)
    return true
}

const defaultFileSystem: OobLockFileSystem = {
    mkdir: (path, options) => fsPromises.mkdir(path, options),
    readFile: (path, encoding) => fsPromises.readFile(path, encoding),
    writeFile: (path, data, options) => fsPromises.writeFile(path, data, options),
    unlink: (path) => fsPromises.unlink(path),
    rename: (from, to) => fsPromises.rename(from, to),
    stat: async (path) => {
        const stats = await fsPromises.stat(path)
        return { mtimeMs: stats.mtimeMs }
    },
}

function defaultSleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
}

function defaultLockDirectory(env: (name: string) => string | undefined): string {
    const base = env("XDG_DATA_HOME") || join(homedir(), ".local", "share")
    return join(base, "opencode", "storage", "plugin", "dcp", "locks")
}

function errorCode(error: unknown): string | undefined {
    if (typeof error === "object" && error !== null) {
        return (error as { code?: unknown }).code as string | undefined
    }
    return undefined
}

function lockPathFor(directory: string, sessionID: string): string {
    return join(directory, `${encodeURIComponent(sessionID)}.lock`)
}

function defaultIsProcessAlive(pid: number): boolean {
    if (pid <= 0) {
        return false
    }
    try {
        process.kill(pid, 0)
        return true
    } catch (error) {
        return errorCode(error) === "EPERM"
    }
}

function parseJson(raw: string): unknown {
    try {
        return JSON.parse(raw)
    } catch {
        return undefined
    }
}

function toMetadata(value: unknown): OobLockMetadata | undefined {
    if (typeof value !== "object" || value === null) {
        return undefined
    }
    const record = value as Record<string, unknown>
    if (
        typeof record.sessionID !== "string" ||
        typeof record.runId !== "string" ||
        typeof record.pid !== "number" ||
        typeof record.hostname !== "string" ||
        typeof record.startedAt !== "number" ||
        typeof record.heartbeatAt !== "number"
    ) {
        return undefined
    }
    return {
        sessionID: record.sessionID,
        runId: record.runId,
        pid: record.pid,
        hostname: record.hostname,
        startedAt: record.startedAt,
        heartbeatAt: record.heartbeatAt,
    }
}

interface ExistingLock {
    raw: string
    metadata?: OobLockMetadata
}

async function readExisting(
    fileSystem: OobLockFileSystem,
    lockPath: string,
): Promise<ExistingLock | undefined> {
    let raw: string
    try {
        raw = await fileSystem.readFile(lockPath, "utf8")
    } catch (error) {
        if (errorCode(error) === "ENOENT") {
            return undefined
        }
        throw error
    }
    return { raw, metadata: toMetadata(parseJson(raw)) }
}

async function createExclusive(
    fileSystem: OobLockFileSystem,
    lockPath: string,
    metadata: OobLockMetadata,
): Promise<boolean> {
    try {
        await fileSystem.writeFile(lockPath, JSON.stringify(metadata), { flag: "wx" })
        return true
    } catch (error) {
        if (errorCode(error) === "EEXIST") {
            return false
        }
        throw error
    }
}

async function statMtime(fileSystem: OobLockFileSystem, path: string): Promise<number | undefined> {
    try {
        const stats = await fileSystem.stat(path)
        return stats.mtimeMs
    } catch (error) {
        if (errorCode(error) === "ENOENT") {
            return undefined
        }
        throw error
    }
}

interface LockContext {
    fileSystem: OobLockFileSystem
    lockPath: string
    mutexPath: string
    sessionID: string
    leaseMs: number
    mutexLeaseMs: number
    hostname: string
    isProcessAlive: (pid: number) => boolean
    now: () => number
    sleep: (ms: number) => Promise<void>
    onWarning?: (message: string, detail: Record<string, unknown>) => void
}

type LockVerdict =
    | { kind: "gone" }
    | { kind: "live"; holder: OobLockMetadata }
    | { kind: "stale" }
    | { kind: "invalid" }

interface StaleInput {
    metadata: OobLockMetadata
    now: number
    leaseMs: number
    hostname: string
    isProcessAlive: (pid: number) => boolean
}

function staleKind(input: StaleInput): "pid" | "heartbeat" | undefined {
    if (input.metadata.hostname === input.hostname && !input.isProcessAlive(input.metadata.pid)) {
        return "pid"
    }
    if (input.now - input.metadata.heartbeatAt > input.leaseMs) {
        return "heartbeat"
    }
    return undefined
}

/**
 * Decide what an existing lock file means. Valid metadata is judged by pid and
 * heartbeat age. Invalid or truncated metadata (a crash between create and
 * write) is judged conservatively by file mtime: it is only reclaimable once
 * the file itself is older than the lease, so a live writer is never stolen.
 */
async function judgeLock(context: LockContext, existing: ExistingLock): Promise<LockVerdict> {
    if (!existing.metadata) {
        const mtimeMs = await statMtime(context.fileSystem, context.lockPath)
        if (mtimeMs === undefined) {
            return { kind: "gone" }
        }
        if (context.now() - mtimeMs > context.leaseMs) {
            return { kind: "stale" }
        }
        return { kind: "invalid" }
    }
    const stale = staleKind({
        metadata: existing.metadata,
        now: context.now(),
        leaseMs: context.leaseMs,
        hostname: context.hostname,
        isProcessAlive: context.isProcessAlive,
    })
    return stale ? { kind: "stale" } : { kind: "live", holder: existing.metadata }
}

/**
 * Decide whether an existing `.reclaim` mutex belongs to a crashed process.
 * A same-host pid that is no longer alive is definitive. Otherwise the mutex
 * itself carries a short lease so a process that died before its pid could be
 * probed (or a foreign host that crashed) does not wedge the session forever.
 */
async function mutexIsStale(context: LockContext, existing: ExistingLock): Promise<boolean> {
    if (
        existing.metadata &&
        existing.metadata.hostname === context.hostname &&
        !context.isProcessAlive(existing.metadata.pid)
    ) {
        return true
    }
    const mtimeMs = await statMtime(context.fileSystem, context.mutexPath)
    if (mtimeMs === undefined) {
        return true
    }
    return context.now() - mtimeMs > context.mutexLeaseMs
}

/**
 * Identity of the reclaim mutex this process acquired. The exact bytes we
 * wrote, the runId they record and the file mtime together name one mutex
 * generation. A successor that reclaims an expired mutex creates a different
 * generation, so a displaced owner can neither publish over it nor remove it.
 */
interface MutexGeneration {
    raw: string
    runId: string
    mtimeMs: number
}

/**
 * Record the generation of the mutex this process just created. The stat is
 * what fixes the mtime; a mutex that vanished between the exclusive create and
 * this stat is reported as unowned so the caller retries the bounded loop.
 */
async function captureMutexGeneration(
    context: LockContext,
    owner: OobLockMetadata,
): Promise<MutexGeneration | undefined> {
    const mtimeMs = await statMtime(context.fileSystem, context.mutexPath)
    if (mtimeMs === undefined) {
        return undefined
    }
    return { raw: JSON.stringify(owner), runId: owner.runId, mtimeMs }
}

/**
 * Re-prove that this process still owns the reclaim mutex, by generation. The
 * mutex is the only authority for mutating the lock file, so a mutex that
 * expired, was rewritten, or was taken over while a staged heartbeat was being
 * written must never publish that heartbeat over the new owner's lock. Both the
 * generation and the mutex lease are checked; the caller reads the lock again
 * as well.
 */
async function mutexStillOwnedBy(
    context: LockContext,
    generation: MutexGeneration,
): Promise<boolean> {
    const current = await readExisting(context.fileSystem, context.mutexPath)
    if (!current?.metadata || current.metadata.runId !== generation.runId) {
        return false
    }
    if (current.raw !== generation.raw) {
        return false
    }
    const mtimeMs = await statMtime(context.fileSystem, context.mutexPath)
    if (mtimeMs === undefined || mtimeMs !== generation.mtimeMs) {
        return false
    }
    return context.now() - mtimeMs <= context.mutexLeaseMs
}

/**
 * Remove a mutex judged stale, verifying the bytes we inspected are the bytes
 * we moved. The path is absent between the rename and the retried create, so
 * another contender may win the create; that is safe because only one of the
 * two `wx` creates can succeed. A live mutex that replaced the stale one in the
 * meantime is restored when the path is free and never overwritten.
 */
async function removeStaleMutex(
    context: LockContext,
    existing: ExistingLock,
    owner: OobLockMetadata,
): Promise<void> {
    const movedPath = `${context.mutexPath}.stale.${owner.runId}.${randomUUID()}`
    try {
        await context.fileSystem.rename(context.mutexPath, movedPath)
    } catch (error) {
        if (errorCode(error) === "ENOENT") {
            return
        }
        throw error
    }

    let moved: string
    try {
        moved = await context.fileSystem.readFile(movedPath, "utf8")
    } catch {
        return
    }
    if (moved !== existing.raw) {
        const current = await readExisting(context.fileSystem, context.mutexPath)
        if (!current) {
            try {
                await context.fileSystem.rename(movedPath, context.mutexPath)
            } catch {
                // A contender already created a new mutex; leave it in place.
            }
        } else {
            try {
                await context.fileSystem.unlink(movedPath)
            } catch {
                // The newer mutex wins; the moved copy is harmless.
            }
        }
        return
    }

    try {
        await context.fileSystem.unlink(movedPath)
    } catch {
        // Best effort; a leftover tombstone is inert and never reused.
    }
}

/**
 * Create the reclaim mutex and record its generation. `wx` makes this an atomic
 * test-and-set: exactly one contender wins the right to inspect and mutate the
 * lock. If a crashed owner left a stale mutex behind, it is removed and the
 * create retried once; the caller's bounded retry loop handles further
 * contention.
 */
async function enterMutex(
    context: LockContext,
    owner: OobLockMetadata,
): Promise<MutexGeneration | undefined> {
    if (await createExclusive(context.fileSystem, context.mutexPath, owner)) {
        return captureMutexGeneration(context, owner)
    }
    const existing = await readExisting(context.fileSystem, context.mutexPath)
    if (!existing) {
        return undefined
    }
    if (!(await mutexIsStale(context, existing))) {
        return undefined
    }
    await removeStaleMutex(context, existing, owner)
    if (!(await createExclusive(context.fileSystem, context.mutexPath, owner))) {
        return undefined
    }
    return captureMutexGeneration(context, owner)
}

/**
 * Remove the mutex, but only while it is still the generation this critical
 * section acquired. A successor may already own a newer mutex after a lease
 * expiry or takeover; removing that one would hand a third contender the
 * authority to mutate a lock it does not own.
 *
 * Best effort: a failed unlink only delays the next contender until the mutex
 * lease expires. Stale mutexes are recovered.
 */
async function leaveMutex(context: LockContext, generation: MutexGeneration): Promise<void> {
    try {
        if (!(await mutexStillOwnedBy(context, generation))) {
            return
        }
        await context.fileSystem.unlink(context.mutexPath)
    } catch {
        // Never mask the compression result because the mutex file vanished.
    }
}

/**
 * Inspect the lock again while holding the mutex, then remove it only when it
 * is still stale. Because every mutation runs under the mutex and the path is
 * never renamed away, the bytes we verified cannot change before the unlink.
 */
async function reclaimStale(
    context: LockContext,
    owner: OobLockMetadata,
): Promise<"removed" | "gone" | "busy"> {
    const generation = await enterMutex(context, owner)
    if (!generation) {
        return "busy"
    }
    try {
        const current = await readExisting(context.fileSystem, context.lockPath)
        if (!current) {
            return "gone"
        }
        const verdict = await judgeLock(context, current)
        if (verdict.kind === "gone") {
            return "gone"
        }
        if (verdict.kind === "invalid") {
            throw new OobLockedError(
                `An out-of-band compression lock exists but has invalid metadata for session ${context.sessionID}.`,
                context.sessionID,
                context.lockPath,
            )
        }
        if (verdict.kind === "live") {
            throw new OobLockedError(
                `An out-of-band compression is already running for session ${context.sessionID}.`,
                context.sessionID,
                context.lockPath,
                verdict.holder,
            )
        }
        try {
            await context.fileSystem.unlink(context.lockPath)
            return "removed"
        } catch (error) {
            if (errorCode(error) === "ENOENT") {
                return "gone"
            }
            throw error
        }
    } finally {
        await leaveMutex(context, generation)
    }
}

/**
 * Run `action` while holding the reclaim mutex. Returns undefined instead of
 * mutating the lock when another process keeps the mutex for the whole bounded
 * retry window; callers fail closed or keep their current ownership state.
 */
async function withMutex<T>(
    context: LockContext,
    owner: OobLockMetadata,
    action: (generation: MutexGeneration) => Promise<T>,
    attempts = MAX_MUTEX_ATTEMPTS,
    signal?: AbortSignal,
): Promise<T | undefined> {
    for (let attempt = 0; attempt < attempts; attempt++) {
        // A caller that already abandoned the operation (for example the RPC
        // deadline expired) must not keep contending for the mutex and then
        // mutate the lock after it reported a timeout.
        if (signal?.aborted) {
            return undefined
        }
        const generation = await enterMutex(context, owner)
        if (generation) {
            try {
                return await action(generation)
            } finally {
                await leaveMutex(context, generation)
            }
        }
        await context.sleep(MUTEX_RETRY_MS)
    }
    return undefined
}

function createHandle(context: LockContext, metadata: OobLockMetadata): OobLockHandle {
    const { fileSystem, lockPath, now } = context
    let held = true

    function owns(current: ExistingLock | undefined): boolean {
        return !!current?.metadata && current.metadata.runId === metadata.runId
    }

    function remainingMs(): number {
        // A stale handle (age strictly beyond the lease) is fresh for nothing,
        // including a zero requirement, so do not clamp the stale case up.
        return metadata.heartbeatAt + context.leaseMs - now()
    }

    /**
     * Re-read the lock under the reclaim mutex and refresh heartbeatAt. Returns
     * undefined when another process kept the mutex for the whole retry window,
     * false when the lock is no longer ours, and true on a proven refresh.
     *
     * Publishing the staged heartbeat is itself an admission: the mutex that
     * authorized the read can expire or be taken over while the staged file is
     * written. Both ownership facts are therefore re-proven immediately before
     * the rename, and a displaced owner discards its staged file instead of
     * overwriting a newer owner's lock.
     */
    function refresh(signal?: AbortSignal): Promise<boolean | undefined> {
        return withMutex(
            context,
            metadata,
            async (generation) => {
                const current = await readExisting(fileSystem, lockPath)
                if (!owns(current)) {
                    held = false
                    return false
                }
                const next = { ...metadata, heartbeatAt: now() }
                const temp = `${lockPath}.heartbeat.${metadata.runId}`
                const discardStaged = async () => {
                    try {
                        await fileSystem.unlink(temp)
                    } catch {
                        // Best-effort cleanup; the lock itself is untouched.
                    }
                }
                await fileSystem.writeFile(temp, JSON.stringify(next))
                // Read the lock one last time under the mutex. The read is not
                // atomic with the ownership check: it can capture our bytes and
                // then stall while a successor takes the mutex and lock over.
                if (!owns(await readExisting(fileSystem, lockPath))) {
                    held = false
                    await discardStaged()
                    return false
                }
                // The caller may have abandoned the refresh while those reads
                // were in flight; publishing now would extend a lock everyone
                // else already treats as timed out.
                if (signal?.aborted) {
                    await discardStaged()
                    return false
                }
                // The mutex generation is the final authority for this rename.
                // A mutex that expired, was rewritten, or was taken over after
                // acquisition must discard the staged bytes instead of
                // publishing them over the newer owner's lock.
                if (!(await mutexStillOwnedBy(context, generation))) {
                    await discardStaged()
                    return false
                }
                try {
                    await fileSystem.rename(temp, lockPath)
                } catch (error) {
                    await discardStaged()
                    throw error
                }
                metadata.heartbeatAt = next.heartbeatAt
                return true
            },
            MAX_MUTEX_ATTEMPTS,
            signal,
        )
    }

    return {
        sessionID: metadata.sessionID,
        lockPath,
        metadata,
        isHeld: () => held,
        freshFor(minRemainingMs: number) {
            if (!held) {
                return false
            }
            const remaining = remainingMs()
            // A stale handle (strictly beyond the lease) is fresh for nothing,
            // even a caller that asks for zero remaining milliseconds.
            if (remaining < 0) {
                return false
            }
            return remaining >= minRemainingMs
        },
        leaseRemainingMs() {
            return Math.max(0, remainingMs())
        },
        async heartbeat() {
            if (!held) {
                return false
            }
            const result = await refresh()
            // If the mutex stayed busy we keep the current ownership state
            // rather than claiming a lock we may still hold was lost.
            return result ?? held
        },
        async renew(minRemainingMs: number, signal?: AbortSignal) {
            if (!held) {
                return false
            }
            // A lease shorter than the window the caller needs can never be
            // extended to cover it, so fail closed without writing.
            if (context.leaseMs < minRemainingMs) {
                return false
            }
            const result = await refresh(signal)
            if (result !== true) {
                return false
            }
            if (signal?.aborted) {
                return false
            }
            // The refresh wrote heartbeatAt from the lock's own clock and has
            // already released the reclaim mutex. Measure the lease that is
            // actually left at this instant instead of trusting the configured
            // length: a process paused between the write and this point can
            // resume after a contender reclaimed the lock. Admission succeeds
            // only when the measured remainder still covers the caller's
            // window; no awaited work may run before the caller uses it.
            const remaining = metadata.heartbeatAt + context.leaseMs - now()
            if (remaining < 0) {
                return false
            }
            return remaining >= minRemainingMs
        },
        async release() {
            if (!held) {
                return
            }
            held = false
            try {
                const released = await withMutex(
                    context,
                    metadata,
                    async () => {
                        const current = await readExisting(fileSystem, lockPath)
                        if (!owns(current)) {
                            // The lock was taken over or removed by another run;
                            // never touch a foreign live lock.
                            return true
                        }
                        try {
                            await fileSystem.unlink(lockPath)
                        } catch (error) {
                            if (errorCode(error) !== "ENOENT") {
                                throw error
                            }
                        }
                        return true
                    },
                    RELEASE_MUTEX_ATTEMPTS,
                )
                if (!released) {
                    context.onWarning?.(
                        "Failed to release the out-of-band compression lock: the reclaim mutex stayed busy",
                        { sessionID: metadata.sessionID, lockPath },
                    )
                }
            } catch {
                // Releasing must never mask the compression result. A failed
                // release leaves a lock that dead-pid or lease recovery clears.
            }
        },
    }
}

export function createOobSessionLock(options: OobLockOptions = {}): OobSessionLock {
    const env = options.env ?? ((name: string) => process.env[name])
    const directory = options.directory ?? defaultLockDirectory(env)
    const fileSystem = options.fileSystem ?? defaultFileSystem
    const now = options.now ?? (() => Date.now())
    const pid = options.pid ?? (() => process.pid)
    const hostname = options.hostname ?? (() => osHostname())
    const leaseMs = Math.max(1, options.leaseMs ?? OOB_LOCK_LEASE_MS)
    const mutexLeaseMs = Math.max(1, options.mutexLeaseMs ?? OOB_MUTEX_LEASE_MS)
    const isProcessAlive = options.isProcessAlive ?? defaultIsProcessAlive
    const sleep = options.sleep ?? defaultSleep
    const onWarning = options.onWarning

    return {
        directory,
        async tryAcquire(sessionID, runId = randomUUID()) {
            const lockPath = lockPathFor(directory, sessionID)
            const startedAt = now()
            const metadata: OobLockMetadata = {
                sessionID,
                runId,
                pid: pid(),
                hostname: hostname(),
                startedAt,
                heartbeatAt: startedAt,
            }
            const context: LockContext = {
                fileSystem,
                lockPath,
                mutexPath: `${lockPath}.reclaim`,
                sessionID,
                leaseMs,
                mutexLeaseMs,
                hostname: hostname(),
                isProcessAlive,
                now,
                sleep,
                onWarning,
            }
            await fileSystem.mkdir(directory, { recursive: true })

            for (let attempt = 0; attempt < MAX_ACQUIRE_ATTEMPTS; attempt++) {
                if (await createExclusive(fileSystem, lockPath, metadata)) {
                    return createHandle(context, metadata)
                }

                const existing = await readExisting(fileSystem, lockPath)
                if (!existing) {
                    // The lock disappeared between the failed create and the
                    // read; retry within the bounded attempt budget.
                    continue
                }
                const verdict = await judgeLock(context, existing)
                if (verdict.kind === "gone") {
                    continue
                }
                if (verdict.kind === "invalid") {
                    throw new OobLockedError(
                        `An out-of-band compression lock exists but has invalid metadata for session ${sessionID}.`,
                        sessionID,
                        lockPath,
                    )
                }
                if (verdict.kind === "live") {
                    throw new OobLockedError(
                        `An out-of-band compression is already running for session ${sessionID}.`,
                        sessionID,
                        lockPath,
                        verdict.holder,
                    )
                }

                // Stale: only the mutex holder may remove it, and only after
                // re-verifying staleness. A busy mutex just consumes one
                // bounded attempt and fails closed if it never frees.
                await reclaimStale(context, metadata)
            }

            throw new OobLockedError(
                `Could not acquire the out-of-band compression lock for session ${sessionID}.`,
                sessionID,
                lockPath,
            )
        },
    }
}
