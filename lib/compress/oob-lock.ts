import * as fsPromises from "node:fs/promises"
import { homedir, hostname as osHostname } from "node:os"
import { join } from "node:path"
import { randomUUID } from "node:crypto"

/**
 * One out-of-band compression run per OpenCode session, across every plugin
 * and CLI process. The lock lives in the same DCP data directory as persisted
 * session state and is created with an exclusive open, so acquisition is
 * atomic even when several processes race for the same session.
 *
 * The creator keeps the lock file descriptor open for the whole run. Owner
 * identity is written exactly once; the heartbeat is the owned inode's mtime,
 * advanced through `futimes` on that descriptor. A holder whose path was
 * unlinked and recreated by a successor can therefore only refresh its own
 * orphaned inode, never the successor's file.
 *
 * Every mutation of an existing lock (takeover, release) is serialized by a
 * second exclusive file, `${lockPath}.reclaim`. A contender that cannot
 * create it fails closed; it never queues. Inside the mutex the lock is
 * re-read and re-stat'ed. The removal itself is a `rename` to a claim name
 * unique to this acquisition, followed by a re-read of the moved inode and a
 * compare of dev/ino, owner runId token, and liveness. A successor that
 * replaced the path between the read and the rename is therefore moved into
 * the claim, detected, and restored with a no-clobber hard link instead of
 * being unlinked. The same primitive removes an abandoned mutex and releases a
 * live lock, so a paused contender can never delete the winner's generation.
 *
 * A lease is a freshness hint only; it never authorizes a takeover. Removing
 * an existing lock or mutex requires positive evidence that the recorded
 * same-host owner process is dead: its pid is a valid integer, the hostname
 * matches, and the probe reports only `ESRCH` (an EPERM or ambiguous probe
 * error fails closed). If any evidence changes between the read and the
 * rename, the mutation is aborted and the acquisition fails closed. A hung but
 * live owner therefore blocks the session until it exits; that is the
 * fail-closed reading of one-run-per-session, and the lease never overrides a
 * live owner. Pid reuse is mitigated by requiring the runId token to match as
 * well.
 *
 * The mutex is crash-recoverable under the same rule: it carries the owner's
 * runId, pid, hostname and creation time, and is removed only when its
 * same-host pid is dead and the token and inode still match. Freshness of an
 * existing lock is read from the file mtime. A lock is never renewed by
 * rewriting its bytes.
 */

/**
 * Lease used to decide whether a handle is fresh enough to admit new work and
 * to report a busy lock. It must be longer than the OOB wall-clock limit so a
 * live run's own admission gate does not expire mid-round. It never authorizes
 * a takeover: only a provably dead same-host owner is stealable. Live runs
 * advance the owned inode's mtime with OOB_LOCK_HEARTBEAT_MS.
 */
export const OOB_LOCK_LEASE_MS = 60 * 60 * 1000
export const OOB_LOCK_HEARTBEAT_MS = Math.floor(OOB_LOCK_LEASE_MS / 3)

/**
 * How long a `.reclaim` mutex remains usable for its owner's own ownership
 * proof. The mutex is only held across a handful of local filesystem calls, so
 * this is orders of magnitude above the normal hold time. It never authorizes
 * stealing: an abandoned mutex is recoverable only when its recorded same-host
 * pid is dead and the token and inode still match.
 */
export const OOB_MUTEX_LEASE_MS = 45 * 1000

const MAX_ACQUIRE_ATTEMPTS = 5
const MAX_MUTEX_ATTEMPTS = 20
const RELEASE_MUTEX_ATTEMPTS = 60
const MUTEX_RETRY_MS = 5

/**
 * Acquisition and release have no caller cancellation. A shared never-aborted
 * signal keeps the mutating-syscall guard on one code path so every create and
 * unlink is checked the same way.
 */
const NEVER_ABORTED = new AbortController().signal

export type OobLockMetadata = {
    sessionID: string
    runId: string
    pid: number
    hostname: string
    startedAt: number
    heartbeatAt: number
}

/** File identity and mtime as needed to fence generations. */
export interface OobLockFileStat {
    mtimeMs: number
    dev: number
    ino: number
}

/**
 * An open file descriptor for one inode. `futimes` deliberately updates the
 * descriptor's inode, not a path, so a displaced holder cannot publish over a
 * successor's file.
 */
export interface OobLockFileHandle {
    write(data: string): Promise<unknown>
    stat(): Promise<OobLockFileStat>
    futimes(mtimeMs: number): Promise<unknown>
    close(): Promise<void>
}

/** Minimal filesystem surface; production adapts node:fs/promises, tests fake it. */
export interface OobLockFileSystem {
    mkdir(path: string, options?: { recursive?: boolean }): Promise<unknown>
    readFile(path: string, encoding: "utf8"): Promise<string>
    open(path: string, flags: "wx"): Promise<OobLockFileHandle>
    unlink(path: string): Promise<void>
    stat(path: string): Promise<OobLockFileStat>
    /**
     * Atomic move. POSIX rename replaces the destination, so callers only use
     * a claim name that is unique to their acquisition; nobody else can have
     * moved the same source into that name.
     */
    rename(oldPath: string, newPath: string): Promise<void>
    /** Atomic hard link; fails with EEXIST instead of replacing a successor. */
    link(existingPath: string, newPath: string): Promise<void>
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
    /**
     * Process liveness probe. Returning false is the only positive evidence
     * that authorizes a takeover, and only for a same-host owner. Defaults to
     * signal 0: only `ESRCH` means dead; EPERM and every other probe error mean
     * alive (fail closed).
     */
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
     * Refresh the owned inode's mtime. Returns false once the path no longer
     * refers to the inode this process created; a displaced holder only ever
     * updates its own orphaned inode. Keeps the cached ownership flag when the
     * refresh itself cannot prove a loss.
     */
    heartbeat(): Promise<boolean>
    /**
     * Strict admission renewal. The lock path must still name the inode this
     * process created, and the reclaim mutex must still be this process's
     * generation. The heartbeat is then advanced through the owned descriptor
     * and the answer is measured from the mtime that refresh actually wrote:
     * after the heartbeat update and the mutex release have both settled, the
     * remaining lease must cover `minRemainingMs` at that instant. No awaited
     * work may run between this measurement and the caller's admission.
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

function nodeStat(stats: { mtimeMs: number; dev: number; ino: number }): OobLockFileStat {
    return { mtimeMs: stats.mtimeMs, dev: stats.dev, ino: stats.ino }
}

const defaultFileSystem: OobLockFileSystem = {
    mkdir: (path, options) => fsPromises.mkdir(path, options),
    readFile: (path, encoding) => fsPromises.readFile(path, encoding),
    open: async (path, flags) => {
        const handle = await fsPromises.open(path, flags)
        return {
            write: (data) => handle.writeFile(data, "utf8"),
            stat: async () => nodeStat(await handle.stat()),
            futimes: (mtimeMs) => handle.utimes(new Date(mtimeMs), new Date(mtimeMs)),
            close: () => handle.close(),
        }
    },
    unlink: (path) => fsPromises.unlink(path),
    stat: async (path) => nodeStat(await fsPromises.stat(path)),
    rename: (oldPath, newPath) => fsPromises.rename(oldPath, newPath),
    link: (existingPath, newPath) => fsPromises.link(existingPath, newPath),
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

const MAX_PID = 2_147_483_647

/**
 * A pid is usable as dead-owner evidence only when it is a positive integer
 * that fits the platform's int32 pid type. Anything else is invalid metadata:
 * it is never stolen, because an unparseable probe result is not positive
 * evidence of death.
 */
function isValidPid(pid: number): boolean {
    return Number.isInteger(pid) && pid > 0 && pid <= MAX_PID
}

function defaultIsProcessAlive(pid: number): boolean {
    try {
        process.kill(pid, 0)
        return true
    } catch (error) {
        // Only ESRCH is positive evidence of death. EPERM, an invalid pid, and
        // every other probe failure leave the file intact and fail closed.
        return errorCode(error) !== "ESRCH"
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
        !isValidPid(record.pid) ||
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

interface ExistingFile {
    raw: string
    metadata?: OobLockMetadata
    stat: OobLockFileStat
}

function sameInode(left: OobLockFileStat, right: OobLockFileStat): boolean {
    return left.dev === right.dev && left.ino === right.ino
}

async function statFile(
    fileSystem: OobLockFileSystem,
    path: string,
): Promise<OobLockFileStat | undefined> {
    try {
        return await fileSystem.stat(path)
    } catch (error) {
        if (errorCode(error) === "ENOENT") {
            return undefined
        }
        throw error
    }
}

/**
 * Read one lock/mutex generation: stat first, then the bytes. The stat is the
 * inode identity this decision is based on. A successor that replaces the path
 * after this read is caught by the pre-unlink re-stat.
 */
async function inspectFile(
    fileSystem: OobLockFileSystem,
    path: string,
): Promise<ExistingFile | undefined> {
    const stat = await statFile(fileSystem, path)
    if (!stat) {
        return undefined
    }
    let raw: string
    try {
        raw = await fileSystem.readFile(path, "utf8")
    } catch (error) {
        if (errorCode(error) === "ENOENT") {
            return undefined
        }
        throw error
    }
    return { raw, metadata: toMetadata(parseJson(raw)), stat }
}

async function closeQuietly(handle: OobLockFileHandle): Promise<void> {
    try {
        await handle.close()
    } catch {
        // Closing is always safe; a leaked descriptor is not a data hazard.
    }
}

/**
 * Remove a file this process just created, but only while the path still
 * names that inode. Used when the exclusive create succeeded and the metadata
 * write or stat failed, so a partial lock cannot wedge the session until the
 * lease expires. Any replacement wins and is left alone.
 */
async function discardCreated(
    context: LockContext,
    path: string,
    handle: OobLockFileHandle,
): Promise<void> {
    try {
        let owned: OobLockFileStat | undefined
        try {
            owned = await handle.stat()
        } catch {
            owned = undefined
        }
        if (!owned) {
            return
        }
        try {
            const current = await statFile(context.fileSystem, path)
            if (current && sameInode(current, owned)) {
                try {
                    await context.fileSystem.unlink(path)
                } catch {
                    // Best effort: a partial lock is recoverable only by a
                    // dead-owner proof, so never let cleanup fail the caller.
                }
            }
        } catch {
            // A non-ENOENT stat failure during cleanup must not replace the
            // original create error; the descriptor close still runs below.
        }
    } finally {
        await closeQuietly(handle)
    }
}

type ExclusiveCreate =
    | { kind: "created"; handle: OobLockFileHandle; stat: OobLockFileStat }
    | { kind: "exists" }
    | { kind: "aborted" }

/**
 * Create one file atomically with `wx`. The abort signal is rechecked after
 * the descriptor exists and immediately before the metadata write; an aborted
 * create discards its own inode and reports `aborted` so the caller never
 * publishes a lock it already abandoned.
 */
async function createExclusive(
    context: LockContext,
    path: string,
    data: string,
    signal: AbortSignal = NEVER_ABORTED,
): Promise<ExclusiveCreate> {
    let handle: OobLockFileHandle
    try {
        handle = await context.fileSystem.open(path, "wx")
    } catch (error) {
        if (errorCode(error) === "EEXIST") {
            return { kind: "exists" }
        }
        throw error
    }
    try {
        // Recheck immediately before the metadata write.
        if (signal.aborted) {
            await discardCreated(context, path, handle)
            return { kind: "aborted" }
        }
        await handle.write(data)
        const stat = await handle.stat()
        return { kind: "created", handle, stat }
    } catch (error) {
        await discardCreated(context, path, handle)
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
    | { kind: "dead"; metadata: OobLockMetadata; stat: OobLockFileStat }
    | { kind: "live"; holder: OobLockMetadata; leaseExpired: boolean }
    | { kind: "invalid" }

/**
 * The only positive proof that authorizes a takeover: the recorded owner is on
 * this host and its pid no longer exists. A lease expiry proves nothing and is
 * never consulted here. Invalid pids and probe failures are treated as live so
 * the file is left intact.
 */
function ownerIsDead(context: LockContext, metadata: OobLockMetadata): boolean {
    if (metadata.hostname !== context.hostname || !isValidPid(metadata.pid)) {
        return false
    }
    try {
        return !context.isProcessAlive(metadata.pid)
    } catch {
        // An ambiguous probe failure is not positive evidence of death.
        return false
    }
}

/**
 * Decide what an existing lock file means. A valid same-host dead-owner record
 * is stealable. Everything else is live or unusable: an expired lease on a
 * live or foreign-host owner stays busy, and invalid or truncated metadata (a
 * crash between create and write) fails closed because it offers no dead-owner
 * evidence. The lease only decorates the busy message.
 */
function judgeLock(context: LockContext, existing: ExistingFile): LockVerdict {
    if (!existing.metadata) {
        return { kind: "invalid" }
    }
    if (ownerIsDead(context, existing.metadata)) {
        return { kind: "dead", metadata: existing.metadata, stat: existing.stat }
    }
    return {
        kind: "live",
        holder: existing.metadata,
        leaseExpired: context.now() - existing.stat.mtimeMs > context.leaseMs,
    }
}

/**
 * Unique landing name for one moved generation. It is scoped to the acquiring
 * run so two contenders that observed the same dead file can never read,
 * verify, or restore each other's claim.
 */
function claimPathFor(path: string, ownerRunId: string): string {
    return `${path}.stale-${ownerRunId}`
}

type RemovalOutcome = "removed" | "changed" | "missing" | "aborted"

/**
 * Re-link a moved generation without ever clobbering the path. `link` is the
 * only atomic no-clobber publish POSIX offers: if a successor already occupies
 * the path, EEXIST leaves it untouched and the moved inode is simply dropped
 * from this claim (its owner observes the path loss on its next read).
 */
async function restoreClaim(context: LockContext, claimPath: string, path: string): Promise<void> {
    try {
        await context.fileSystem.link(claimPath, path)
    } catch (error) {
        const code = errorCode(error)
        if (code !== "EEXIST" && code !== "ENOENT") {
            throw error
        }
    }
    try {
        await context.fileSystem.unlink(claimPath)
    } catch (error) {
        if (errorCode(error) !== "ENOENT") {
            throw error
        }
    }
}

/**
 * Remove exactly the generation that was inspected, atomically with respect to
 * a successor. `rename` is the only POSIX operation that detaches a name
 * without re-reading it, and the claim name is unique to this acquisition, so
 * no other contender can move the same generation into it. The moved inode is
 * then re-read and compared with the inspected inode, token, and owner state;
 * a mismatch is a successor that replaced the path and is restored with a
 * no-clobber link. The abort signal is rechecked synchronously in the caller's
 * turn, with no awaited work before the rename.
 */
async function removeGeneration(
    context: LockContext,
    path: string,
    expectedMetadata: OobLockMetadata | undefined,
    expectedStat: OobLockFileStat,
    ownerRunId: string,
    signal: AbortSignal,
    accept: (moved: ExistingFile) => boolean,
): Promise<RemovalOutcome> {
    const claimPath = claimPathFor(path, ownerRunId)
    try {
        await context.fileSystem.rename(path, claimPath)
    } catch (error) {
        if (errorCode(error) === "ENOENT") {
            return "missing"
        }
        throw error
    }

    let moved: ExistingFile | undefined
    try {
        moved = await inspectFile(context.fileSystem, claimPath)
    } catch (error) {
        // The generation is detached; put it back before surfacing the read
        // failure so a transient filesystem error cannot strand a live file.
        await restoreClaim(context, claimPath, path)
        throw error
    }
    if (
        !moved ||
        !sameInode(moved.stat, expectedStat) ||
        (expectedMetadata !== undefined &&
            (!moved.metadata || moved.metadata.runId !== expectedMetadata.runId)) ||
        !accept(moved)
    ) {
        await restoreClaim(context, claimPath, path)
        return "changed"
    }
    // The signal may have fired while the generation was being detached and
    // verified; a caller that already gave up must not destroy the file.
    if (signal.aborted) {
        await restoreClaim(context, claimPath, path)
        return "aborted"
    }
    try {
        await context.fileSystem.unlink(claimPath)
    } catch (error) {
        if (errorCode(error) !== "ENOENT") {
            throw error
        }
    }
    return "removed"
}

/**
 * Create the reclaim mutex and return its inode generation. `wx` makes this an
 * atomic test-and-set: exactly one contender wins the right to inspect and
 * mutate the lock. If a crashed owner left a mutex behind, it is detached into
 * this acquisition's claim name and re-verified there; a live successor is
 * restored and the caller fails closed instead of removing it.
 */
async function enterMutex(
    context: LockContext,
    owner: OobLockMetadata,
    signal: AbortSignal,
): Promise<OobLockFileStat | undefined> {
    const first = await createExclusive(context, context.mutexPath, JSON.stringify(owner), signal)
    if (first.kind === "created") {
        await closeQuietly(first.handle)
        return first.stat
    }
    if (first.kind === "aborted") {
        return undefined
    }

    const existing = await inspectFile(context.fileSystem, context.mutexPath)
    if (!existing) {
        return undefined
    }
    const metadata = existing.metadata
    if (!metadata || !ownerIsDead(context, metadata)) {
        return undefined
    }
    if (signal.aborted) {
        return undefined
    }
    const outcome = await removeGeneration(
        context,
        context.mutexPath,
        metadata,
        existing.stat,
        owner.runId,
        signal,
        (moved) => !!moved.metadata && ownerIsDead(context, moved.metadata),
    )
    if (outcome !== "removed") {
        return undefined
    }
    // Recheck after the awaited claim/restore: an abort delivered while the
    // stale mutex was detached must not create a fresh guard for a caller that
    // already gave up.
    if (signal.aborted) {
        return undefined
    }
    const retry = await createExclusive(context, context.mutexPath, JSON.stringify(owner), signal)
    if (retry.kind !== "created") {
        return undefined
    }
    await closeQuietly(retry.handle)
    return retry.stat
}

/**
 * Prove this process still owns the reclaim mutex by inode generation. A mutex
 * that was unlinked and recreated by a successor has a different inode and
 * must never be removed or published over.
 */
async function mutexStillOwnedBy(
    context: LockContext,
    generation: OobLockFileStat,
): Promise<boolean> {
    const current = await statFile(context.fileSystem, context.mutexPath)
    if (!current || !sameInode(current, generation) || current.mtimeMs !== generation.mtimeMs) {
        return false
    }
    return context.now() - current.mtimeMs <= context.mutexLeaseMs
}

/**
 * Remove the mutex only while the path still names the generation this
 * critical section acquired. This is the explicit cleanup exception to the
 * abort rule: disposal of an already-owned mutex runs even when a caller's
 * abort signal fired, because leaving it behind would block every other
 * contender until the mutex lease expired. It never removes a successor: both
 * the inode and the captured mtime must still match.
 */
async function leaveMutex(context: LockContext, generation: OobLockFileStat): Promise<void> {
    try {
        const current = await statFile(context.fileSystem, context.mutexPath)
        if (!current || !sameInode(current, generation) || current.mtimeMs !== generation.mtimeMs) {
            return
        }
        try {
            await context.fileSystem.unlink(context.mutexPath)
        } catch (error) {
            if (errorCode(error) !== "ENOENT") {
                throw error
            }
        }
    } catch {
        // Never mask the compression result because the mutex file vanished.
    }
}

/**
 * Inspect the lock again while holding the mutex, then remove it only when the
 * recorded same-host owner is still provably dead and the inode, runId token,
 * and dead pid are all unchanged immediately before the unlink. Any change is
 * a lost race: nothing is unlinked and the acquisition fails closed. A live or
 * invalid owner also fails closed, even when its lease expired.
 */
async function reclaimStale(context: LockContext, owner: OobLockMetadata): Promise<void> {
    const generation = await enterMutex(context, owner, NEVER_ABORTED)
    if (!generation) {
        return
    }
    try {
        const current = await inspectFile(context.fileSystem, context.lockPath)
        if (!current) {
            return
        }
        const verdict = judgeLock(context, current)
        if (verdict.kind === "invalid") {
            throw new OobLockedError(
                `An out-of-band compression lock exists but has invalid metadata for session ${context.sessionID}.`,
                context.sessionID,
                context.lockPath,
            )
        }
        if (verdict.kind === "live") {
            const hint = verdict.leaseExpired
                ? " The recorded owner is still alive; its heartbeat is older than the lease."
                : ""
            throw new OobLockedError(
                `An out-of-band compression is already running for session ${context.sessionID}.${hint}`,
                context.sessionID,
                context.lockPath,
                verdict.holder,
            )
        }
        const outcome = await removeGeneration(
            context,
            context.lockPath,
            verdict.metadata,
            verdict.stat,
            owner.runId,
            NEVER_ABORTED,
            (moved) => !!moved.metadata && ownerIsDead(context, moved.metadata),
        )
        if (outcome === "removed" || outcome === "missing") {
            return
        }
        throw new OobLockedError(
            `An out-of-band compression lock changed while it was being reclaimed for session ${context.sessionID}.`,
            context.sessionID,
            context.lockPath,
        )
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
    action: (generation: OobLockFileStat) => Promise<T>,
    attempts = MAX_MUTEX_ATTEMPTS,
    signal: AbortSignal = NEVER_ABORTED,
): Promise<T | undefined> {
    for (let attempt = 0; attempt < attempts; attempt++) {
        // A caller that already abandoned the operation (for example the RPC
        // deadline expired) must not keep contending for the mutex and then
        // mutate the lock after it reported a timeout.
        if (signal.aborted) {
            return undefined
        }
        const generation = await enterMutex(context, owner, signal)
        if (generation) {
            try {
                // Recheck after the awaited mutex acquisition: the abort may
                // have landed while the create or stale recovery was in
                // flight. The finally still releases the mutex exactly once.
                if (signal.aborted) {
                    return undefined
                }
                return await action(generation)
            } finally {
                await leaveMutex(context, generation)
            }
        }
        if (signal.aborted) {
            return undefined
        }
        await context.sleep(MUTEX_RETRY_MS)
    }
    return undefined
}

function createHandle(
    context: LockContext,
    metadata: OobLockMetadata,
    file: OobLockFileHandle,
    owned: OobLockFileStat,
): OobLockHandle {
    const { fileSystem, lockPath, now } = context
    let held = true
    let closed = false
    let lastHeartbeat = owned.mtimeMs
    metadata.heartbeatAt = lastHeartbeat

    function remainingMs(): number {
        // A stale handle (age strictly beyond the lease) is fresh for nothing,
        // including a zero requirement, so do not clamp the stale case up.
        return lastHeartbeat + context.leaseMs - now()
    }

    async function pathStillOwned(): Promise<boolean> {
        const current = await statFile(fileSystem, lockPath)
        return !!current && sameInode(current, owned)
    }

    async function closeOnce(): Promise<void> {
        if (closed) {
            return
        }
        closed = true
        await closeQuietly(file)
    }

    /**
     * Advance the owned inode's mtime. The path check makes a displaced
     * holder report false, but the descriptor update can only ever touch the
     * inode this process created, even when a successor now owns the path.
     */
    async function heartbeat(): Promise<boolean> {
        if (!held) {
            return false
        }
        if (!(await pathStillOwned())) {
            held = false
            return false
        }
        await file.futimes(now())
        const stat = await file.stat()
        lastHeartbeat = stat.mtimeMs
        metadata.heartbeatAt = stat.mtimeMs
        if (!(await pathStillOwned())) {
            held = false
            return false
        }
        return true
    }

    async function refresh(signal?: AbortSignal): Promise<boolean | undefined> {
        return withMutex(
            context,
            metadata,
            async (generation) => {
                const current = await statFile(fileSystem, lockPath)
                if (!current || !sameInode(current, owned)) {
                    held = false
                    return false
                }
                // Recheck after the awaited stat: an abort that landed while
                // reading must leave the inode's mtime untouched.
                if (signal?.aborted) {
                    return false
                }
                if (!(await mutexStillOwnedBy(context, generation))) {
                    return false
                }
                // Final recheck immediately before the mutating syscall. The
                // descriptor update itself cannot reach a successor's file.
                if (signal?.aborted) {
                    return false
                }
                await file.futimes(now())
                const stat = await file.stat()
                lastHeartbeat = stat.mtimeMs
                metadata.heartbeatAt = stat.mtimeMs
                if (signal?.aborted) {
                    return false
                }
                // A successor may have replaced the path while the update was
                // in flight; the write touched only this process's inode, but
                // admission must not succeed for a displaced holder.
                if (!(await pathStillOwned())) {
                    held = false
                    return false
                }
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
        heartbeat,
        async renew(minRemainingMs: number, signal?: AbortSignal) {
            if (!held) {
                return false
            }
            // A lease shorter than the window the caller needs can never be
            // extended to cover it, so fail closed without writing.
            if (context.leaseMs < minRemainingMs) {
                return false
            }
            if (signal?.aborted) {
                return false
            }
            const result = await refresh(signal)
            if (result !== true) {
                return false
            }
            // The refresh advanced the owned inode's mtime and has already
            // released the reclaim mutex. Measure the lease actually left at
            // this instant instead of trusting the configured length: a
            // process paused between the write and this point can resume
            // after a contender reclaimed the lock. Admission succeeds only
            // when the measured remainder still covers the caller's window;
            // no awaited work may run before the caller uses it.
            const remaining = lastHeartbeat + context.leaseMs - now()
            if (remaining < 0) {
                return false
            }
            return remaining >= minRemainingMs
        },
        async release() {
            if (!held) {
                await closeOnce()
                return
            }
            held = false
            try {
                const released = await withMutex(
                    context,
                    metadata,
                    async () => {
                        let ownedNow: OobLockFileStat
                        try {
                            // The descriptor remains the authority even if a
                            // successor replaced the path.
                            ownedNow = await file.stat()
                        } catch {
                            return true
                        }
                        // Detach the pathname atomically and verify the moved
                        // inode before discarding it. A successor installed at
                        // any point before the rename is restored with a
                        // no-clobber link and survives; only this process's own
                        // inode is ever unlinked.
                        await removeGeneration(
                            context,
                            lockPath,
                            undefined,
                            ownedNow,
                            metadata.runId,
                            NEVER_ABORTED,
                            () => true,
                        )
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
            } finally {
                await closeOnce()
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
                const created = await createExclusive(context, lockPath, JSON.stringify(metadata))
                if (created.kind === "created") {
                    return createHandle(context, metadata, created.handle, created.stat)
                }

                const existing = await inspectFile(fileSystem, lockPath)
                if (!existing) {
                    // The lock disappeared between the failed create and the
                    // read; retry within the bounded attempt budget.
                    continue
                }
                const verdict = judgeLock(context, existing)
                if (verdict.kind === "invalid") {
                    throw new OobLockedError(
                        `An out-of-band compression lock exists but has invalid metadata for session ${sessionID}.`,
                        sessionID,
                        lockPath,
                    )
                }
                if (verdict.kind === "live") {
                    const hint = verdict.leaseExpired
                        ? " The recorded owner is still alive; its heartbeat is older than the lease."
                        : ""
                    throw new OobLockedError(
                        `An out-of-band compression is already running for session ${sessionID}.${hint}`,
                        sessionID,
                        lockPath,
                        verdict.holder,
                    )
                }

                // Dead owner: only the mutex holder may remove it, and only
                // after re-verifying the inode, token, and dead pid. A busy
                // mutex just consumes one bounded attempt and fails closed if
                // it never frees.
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
