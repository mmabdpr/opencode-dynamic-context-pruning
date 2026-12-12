import * as fsPromises from "node:fs/promises"
import { homedir, hostname as osHostname } from "node:os"
import { basename, join } from "node:path"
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
     * List a directory. Admission uses it to discover detached generations
     * (claim files) left by a contender that died or could not restore one.
     */
    readdir(path: string): Promise<string[]>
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
    readdir: (path) => fsPromises.readdir(path),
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
 *
 * The removal goes through the same detach-and-verify primitive as every other
 * mutation: the path is renamed to a private claim, the moved inode is compared
 * against the descriptor's inode, and only then is the claim unlinked. A
 * successor that displaced the path is restored without clobbering; if the
 * canonical path is occupied the claim is kept and the cleanup fails closed.
 */
async function discardCreated(
    context: LockContext,
    path: string,
    handle: OobLockFileHandle,
    publishedRunId?: string,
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
        const created = owned
        // Two explicitly separate cleanup modes:
        //  - Before any metadata was written, the inode carries no owner token.
        //    The descriptor's inode identity is the only proof available, so a
        //    same-inode claim is descriptor cleanup of a file this process just
        //    created.
        //  - Once the metadata write succeeded, the published token is part of
        //    the proof. A claim whose token changed (or cannot be read) is kept
        //    for admission to resolve instead of being unlinked.
        const proof: RemovalProof =
            publishedRunId === undefined
                ? {
                      expectedStat: created,
                      requireDead: false,
                      accept: (moved) => sameInode(moved.stat, created),
                  }
                : {
                      expectedStat: created,
                      expectedRunId: publishedRunId,
                      requireDead: false,
                  }
        try {
            await removeGeneration(
                context,
                path,
                proof,
                randomUUID(),
                NEVER_ABORTED,
                `${path}.stale-${randomUUID()}`,
            )
        } catch {
            // Best effort: a partial lock is recoverable only by a dead-owner
            // proof, so never let cleanup fail the caller.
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
    expectedRunId?: string,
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
    let published = false
    try {
        // Recheck immediately before the metadata write.
        if (signal.aborted) {
            await discardCreated(context, path, handle)
            return { kind: "aborted" }
        }
        await handle.write(data)
        published = true
        const stat = await handle.stat()
        return { kind: "created", handle, stat }
    } catch (error) {
        // Only a completed write published a token; a failed write never did.
        await discardCreated(context, path, handle, published ? expectedRunId : undefined)
        throw error
    }
}

interface LockContext {
    fileSystem: OobLockFileSystem
    directory: string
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

/** Private name used when a surviving claim itself must be removed. */
function removalClaimPathFor(claimPath: string, ownerRunId: string): string {
    return `${claimPath}.rm-${ownerRunId}`
}

type RemovalOutcome = "removed" | "changed" | "missing" | "aborted" | "blocked"

/** Every fact that must hold for a detached generation to be unlinked. */
interface RemovalProof {
    /** The exact inode the decision was based on. */
    expectedStat: OobLockFileStat
    /** When set, the moved generation must carry this owner token. */
    expectedRunId?: string
    /**
     * When set, the moved generation must still carry the mtime this decision
     * was based on. A retimed same-inode file is a changed generation, not the
     * one that was inspected.
     */
    expectedMtimeMs?: number
    /**
     * When true, the moved owner's pid must be proven dead (same host, valid
     * pid, ESRCH) both before and immediately before the unlink.
     */
    requireDead: boolean
    /**
     * When set, the moved generation must still name the pid that was judged
     * dead. Without this pin, metadata that swaps to a different dead pid
     * inherits the original verdict.
     */
    expectedPid?: number
    /** When set, the moved generation must still name the judged hostname. */
    expectedHostname?: string
    /** Optional extra predicate evaluated on the moved generation. */
    accept?: (moved: ExistingFile) => boolean
}

/**
 * Re-prove the exact dead owner the decision was based on. The pid and host
 * are pinned so a generation whose metadata now names a different dead pid
 * cannot inherit the original verdict, and the probe always runs against the
 * judged owner.
 */
function proveDeadOwner(
    context: LockContext,
    metadata: OobLockMetadata | undefined,
    proof: RemovalProof,
): boolean {
    if (!metadata) {
        return false
    }
    // Both pins are mandatory for a death proof: a caller that omits them
    // compares against undefined and fails closed instead of skipping the
    // check.
    if (metadata.pid !== proof.expectedPid || metadata.hostname !== proof.expectedHostname) {
        return false
    }
    return ownerIsDead(context, metadata)
}

/**
 * Re-establish the removal proof immediately before an unlink. A read, inode,
 * owner-token, or dead-pid mismatch leaves the generation unproven, so callers
 * must keep it and fail closed instead of removing it.
 */
async function proveRemovable(
    context: LockContext,
    claimPath: string,
    proof: RemovalProof,
): Promise<ExistingFile | undefined> {
    let final: ExistingFile | undefined
    try {
        final = await inspectFile(context.fileSystem, claimPath)
    } catch {
        return undefined
    }
    if (!final || !sameInode(final.stat, proof.expectedStat)) {
        return undefined
    }
    if (proof.expectedMtimeMs !== undefined && final.stat.mtimeMs !== proof.expectedMtimeMs) {
        return undefined
    }
    if (proof.requireDead && !proveDeadOwner(context, final.metadata, proof)) {
        return undefined
    }
    if (proof.expectedRunId !== undefined && final.metadata?.runId !== proof.expectedRunId) {
        return undefined
    }
    return final
}

/**
 * Re-link a moved generation without ever clobbering the canonical path.
 *
 * A successfully restored generation returns "changed" only when the extra
 * claim name can be proven removable in the same step: the claim still names
 * the expected inode and owner token (and, for a takeover, a dead same-host
 * pid). If the canonical path is already occupied or the proof cannot be
 * established the claim is deliberately kept and "blocked" is returned:
 * discarding an unverified displaced generation could hide a live owner and
 * let a new contender acquire through the vacant path.
 */
async function restoreClaim(
    context: LockContext,
    claimPath: string,
    path: string,
    proof: RemovalProof,
): Promise<RemovalOutcome> {
    try {
        await context.fileSystem.link(claimPath, path)
    } catch (error) {
        const code = errorCode(error)
        if (code === "EEXIST") return "blocked"
        if (code === "ENOENT") return "missing"
        throw error
    }
    // The canonical name must still hold the restored inode before the extra
    // claim name can be dropped: a successor installed after the link wins and
    // the claim is left for admission to resolve.
    const pathStat = await statFile(context.fileSystem, path)
    const claimStat = await statFile(context.fileSystem, claimPath)
    if (!claimStat || !pathStat || !sameInode(claimStat, pathStat)) {
        return "blocked"
    }
    if (!(await proveRemovable(context, claimPath, proof))) {
        return "blocked"
    }
    try {
        await context.fileSystem.unlink(claimPath)
    } catch (error) {
        if (errorCode(error) !== "ENOENT") throw error
    }
    return "changed"
}

/**
 * Remove exactly the generation that was inspected, atomically with respect to
 * a successor. `rename` is the only POSIX operation that detaches a name
 * without re-reading it, and the claim name is unique to this acquisition so no
 * other contender can move the same generation into it.
 *
 * The moved inode is re-read, compared with the inspected inode/token, and
 * (when required) repledged dead. A mismatch is a successor that replaced the
 * path and it is restored with a no-clobber link. Immediately before the unlink
 * the same proof is established once more on the claim inode; if it cannot be,
 * the file is left and "blocked" is returned. Nothing is ever unlinked on the
 * strength of a stale read.
 */
async function removeGeneration(
    context: LockContext,
    path: string,
    proof: RemovalProof,
    ownerRunId: string,
    signal: AbortSignal,
    claimPath: string = claimPathFor(path, ownerRunId),
): Promise<RemovalOutcome> {
    const existingClaim = await statFile(context.fileSystem, claimPath)
    if (existingClaim) {
        // Never replace or discard a claim left by an earlier acquisition.
        return "blocked"
    }
    try {
        await context.fileSystem.rename(path, claimPath)
    } catch (error) {
        if (errorCode(error) === "ENOENT") return "missing"
        throw error
    }

    let moved: ExistingFile | undefined
    try {
        moved = await inspectFile(context.fileSystem, claimPath)
    } catch (error) {
        // The generation is detached; put it back before surfacing the read
        // failure so a transient filesystem error cannot strand a live file.
        await restoreClaim(context, claimPath, path, proof)
        throw error
    }
    const matches =
        moved !== undefined &&
        sameInode(moved.stat, proof.expectedStat) &&
        (proof.expectedMtimeMs === undefined || moved.stat.mtimeMs === proof.expectedMtimeMs) &&
        (!proof.requireDead || proveDeadOwner(context, moved.metadata, proof)) &&
        (proof.expectedRunId === undefined || moved.metadata?.runId === proof.expectedRunId) &&
        (proof.accept === undefined || proof.accept(moved))
    if (!matches) {
        // A generation that still names the inspected inode keeps the token,
        // mtime, and death requirement it was judged by: a stale-takeover pid
        // that now probes alive, a retimed guard, or metadata that cannot be
        // read must never be adopted as removable just because the path was
        // displaced. A different inode can only be restored under its own
        // published token; a tokenless successor cannot prove ownership, so the
        // original proof is kept and restore refrains from dropping the claim.
        const original = moved !== undefined && sameInode(moved.stat, proof.expectedStat)
        let observed: RemovalProof = proof
        if (moved) {
            if (original) {
                observed = { ...proof, expectedStat: moved.stat }
            } else if (moved.metadata?.runId !== undefined) {
                // A true successor (different inode) with its own token is
                // restored under that token without the takeover's death
                // requirement.
                observed = {
                    expectedStat: moved.stat,
                    expectedRunId: moved.metadata.runId,
                    requireDead: false,
                }
            }
        }
        return await restoreClaim(context, claimPath, path, observed)
    }
    // The signal may have fired while the generation was detached and verified;
    // a caller that already gave up must not destroy the file.
    if (signal.aborted) {
        return await restoreClaim(context, claimPath, path, proof)
    }
    // Final proof in the same step as the unlink.
    if (!(await proveRemovable(context, claimPath, proof))) {
        return "blocked"
    }
    if (signal.aborted) {
        return await restoreClaim(context, claimPath, path, proof)
    }
    try {
        await context.fileSystem.unlink(claimPath)
    } catch (error) {
        // The proof was established, but the claim disappeared before the
        // unlink. That is not an observed removal: callers must not treat an
        // unproven exit as success.
        if (errorCode(error) === "ENOENT") return "missing"
        throw error
    }
    return "removed"
}

/** One surviving claim file and the canonical path it was detached from. */
interface ClaimEntry {
    path: string
    canonical: string
    mutex: boolean
}

/**
 * Discover claim files left behind by detach operations. A claim is a
 * generation that was moved off a canonical path; until it can be proven dead
 * and stale it may correspond to a live run, so admission and guard entry must
 * inspect it rather than treating the vacant canonical path as free.
 */
async function listClaims(context: LockContext, includeLock: boolean): Promise<ClaimEntry[]> {
    const lockBase = basename(context.lockPath)
    const mutexBase = basename(context.mutexPath)
    let names: string[]
    try {
        names = await context.fileSystem.readdir(context.directory)
    } catch (error) {
        if (errorCode(error) === "ENOENT") return []
        throw error
    }
    const claims: ClaimEntry[] = []
    for (const name of names) {
        if (name.startsWith(`${mutexBase}.stale-`)) {
            claims.push({
                path: join(context.directory, name),
                canonical: context.mutexPath,
                mutex: true,
            })
        } else if (includeLock && name.startsWith(`${lockBase}.stale-`)) {
            claims.push({
                path: join(context.directory, name),
                canonical: context.lockPath,
                mutex: false,
            })
        }
    }
    return claims
}

/**
 * Remove every claim that can be proven to hold a dead same-host owner, and
 * report false when any claim cannot be proven dead (or is this acquisition's
 * own displaced generation that cannot be restored). Claims are removed through
 * the same detach-and-verify primitive; a live or unverifiable claim is never
 * discarded, it blocks admission until its owner is dead.
 */
async function clearClaims(
    context: LockContext,
    ownerRunId: string,
    includeLock: boolean,
    ownStat?: OobLockFileStat,
): Promise<boolean> {
    const claims = await listClaims(context, includeLock)
    for (const claim of claims) {
        const existing = await inspectFile(context.fileSystem, claim.path)
        if (!existing) continue
        if (ownStat && sameInode(existing.stat, ownStat)) {
            // This acquisition's own freshly created generation was displaced by
            // a detacher. Publish it back without clobbering. If the canonical
            // path is occupied it can no longer be ours, and an unproven claim
            // must never be unlinked: admission stays refused while it exists.
            const restored = await restoreClaim(context, claim.path, claim.canonical, {
                expectedStat: existing.stat,
                expectedRunId: ownerRunId,
                requireDead: false,
            })
            if (restored === "changed" || restored === "missing") continue
            return false
        }
        if (!existing.metadata || !ownerIsDead(context, existing.metadata)) {
            return false
        }
        const outcome = await removeGeneration(
            context,
            claim.path,
            {
                expectedStat: existing.stat,
                expectedRunId: existing.metadata.runId,
                requireDead: true,
                expectedPid: existing.metadata.pid,
                expectedHostname: existing.metadata.hostname,
            },
            ownerRunId,
            NEVER_ABORTED,
            removalClaimPathFor(claim.path, ownerRunId),
        )
        if (outcome !== "removed" && outcome !== "missing") {
            return false
        }
    }
    return true
}

/**
 * Remove any surviving lock claim that still names this process's own inode.
 * Used by release so a generation that was detached during the run does not
 * outlive it (which would block later admissions until the pid died).
 */
async function removeDetachedOwn(
    context: LockContext,
    expectedStat: OobLockFileStat,
    ownerRunId: string,
): Promise<void> {
    const claims = await listClaims(context, true)
    for (const claim of claims) {
        if (claim.mutex) continue
        const existing = await inspectFile(context.fileSystem, claim.path)
        if (!existing || !sameInode(existing.stat, expectedStat)) continue
        await removeGeneration(
            context,
            claim.path,
            { expectedStat: existing.stat, expectedRunId: ownerRunId, requireDead: false },
            ownerRunId,
            NEVER_ABORTED,
            removalClaimPathFor(claim.path, ownerRunId),
        )
    }
}

function claimBlockedMessage(context: LockContext): string {
    return `An out-of-band compression lock is being reclaimed for session ${context.sessionID}; admission is blocked while a detached generation cannot be proven dead.`
}

/**
 * Create the reclaim mutex and return its inode generation. `wx` makes this an
 * atomic test-and-set: exactly one contender wins the right to inspect and
 * mutate the lock. A surviving claim or a replacement guard that could not be
 * verified fails closed instead of letting two contenders mutate the lock.
 */
async function enterMutex(
    context: LockContext,
    owner: OobLockMetadata,
    signal: AbortSignal,
): Promise<OobLockFileStat | undefined> {
    if (!(await clearClaims(context, owner.runId, false))) {
        return undefined
    }
    if (signal.aborted) {
        return undefined
    }
    const first = await createExclusive(
        context,
        context.mutexPath,
        JSON.stringify(owner),
        owner.runId,
        signal,
    )
    if (first.kind === "created") {
        // A detacher may have moved the guard we just created. Resolve our own
        // generation; if it cannot be published back, remove only our inode and
        // fail closed.
        if (!(await clearClaims(context, owner.runId, false, first.stat))) {
            await removeGeneration(
                context,
                context.mutexPath,
                { expectedStat: first.stat, expectedRunId: owner.runId, requireDead: false },
                owner.runId,
                NEVER_ABORTED,
            )
            await closeQuietly(first.handle)
            return undefined
        }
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
        {
            expectedStat: existing.stat,
            expectedRunId: metadata.runId,
            requireDead: true,
            expectedPid: metadata.pid,
            expectedHostname: metadata.hostname,
        },
        owner.runId,
        signal,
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
    if (!(await clearClaims(context, owner.runId, false))) {
        return undefined
    }
    const retry = await createExclusive(
        context,
        context.mutexPath,
        JSON.stringify(owner),
        owner.runId,
        signal,
    )
    if (retry.kind !== "created") {
        return undefined
    }
    if (!(await clearClaims(context, owner.runId, false, retry.stat))) {
        await removeGeneration(
            context,
            context.mutexPath,
            { expectedStat: retry.stat, expectedRunId: owner.runId, requireDead: false },
            owner.runId,
            NEVER_ABORTED,
        )
        await closeQuietly(retry.handle)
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
 * contender until the mutex lease expired. It uses the same detach-and-verify
 * primitive and never removes a successor.
 *
 * Returns false when the guard could not be resolved (a detached claim, a
 * restored generation, or a failed removal). Strict admission treats that as a
 * failed renewal instead of admitting while an unverifiable guard survives.
 */
async function leaveMutex(
    context: LockContext,
    generation: OobLockFileStat,
    ownerRunId: string,
): Promise<boolean> {
    try {
        const current = await statFile(context.fileSystem, context.mutexPath)
        if (!current || !sameInode(current, generation) || current.mtimeMs !== generation.mtimeMs) {
            // The canonical path no longer names the exact generation this
            // critical section acquired. A detacher may have moved the guard
            // into a live claim that survives; missing or changed is never a
            // proven exit, so the caller must not admit through it.
            return false
        }
        const outcome = await removeGeneration(
            context,
            context.mutexPath,
            {
                expectedStat: generation,
                expectedMtimeMs: generation.mtimeMs,
                expectedRunId: ownerRunId,
                requireDead: false,
            },
            ownerRunId,
            NEVER_ABORTED,
        )
        return outcome === "removed"
    } catch {
        // A failed cleanup is unresolved; the caller must not treat the
        // critical section as safely closed.
        return false
    }
}

/**
 * Inspect the lock again while holding the mutex, then remove it only when the
 * recorded same-host owner is still provably dead and the inode, runId token,
 * and dead pid are all unchanged immediately before the unlink. Any change is
 * a lost race: nothing is unlinked and the acquisition fails closed. A live or
 * invalid owner also fails closed, even when its lease expired.
 *
 * The guard cleanup is propagated before the caller retries acquisition: an
 * unresolved guard is invisible to the next claim scan, so retrying there could
 * install a new lock alongside a detached reclaim warning.
 */
async function reclaimStale(context: LockContext, owner: OobLockMetadata): Promise<void> {
    const generation = await enterMutex(context, owner, NEVER_ABORTED)
    if (!generation) {
        return
    }
    let failure: unknown
    let failed = false
    try {
        await reclaimStaleUnderMutex(context, generation, owner)
    } catch (error) {
        failed = true
        failure = error
    }
    if (!(await leaveMutex(context, generation, owner.runId))) {
        throw new OobLockedError(
            `An out-of-band compression lock guard could not be resolved for session ${context.sessionID}; admission is refused.`,
            context.sessionID,
            context.lockPath,
        )
    }
    if (failed) {
        throw failure
    }
}

async function reclaimStaleUnderMutex(
    context: LockContext,
    generation: OobLockFileStat,
    owner: OobLockMetadata,
): Promise<void> {
    // A detached guard means another contender may now believe it owns the
    // critical section; do not mutate the lock.
    if (!(await mutexStillOwnedBy(context, generation))) {
        return
    }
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
    if (!(await mutexStillOwnedBy(context, generation))) {
        return
    }
    const outcome = await removeGeneration(
        context,
        context.lockPath,
        {
            expectedStat: verdict.stat,
            expectedRunId: verdict.metadata.runId,
            requireDead: true,
            expectedPid: verdict.metadata.pid,
            expectedHostname: verdict.metadata.hostname,
        },
        owner.runId,
        NEVER_ABORTED,
    )
    if (outcome === "removed" || outcome === "missing") {
        return
    }
    throw new OobLockedError(
        `An out-of-band compression lock changed while it was being reclaimed for session ${context.sessionID}.`,
        context.sessionID,
        context.lockPath,
    )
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
            let result: { value: T } | undefined
            try {
                // Recheck after the awaited mutex acquisition: the abort may
                // have landed while the create or stale recovery was in
                // flight. The finally still releases the mutex exactly once.
                if (signal.aborted) {
                    return undefined
                }
                result = { value: await action(generation) }
            } finally {
                // An unresolved guard cleanup invalidates an otherwise
                // successful action: admission must not claim the section was
                // closed while an unverifiable guard survives.
                if (!(await leaveMutex(context, generation, owner.runId))) {
                    result = undefined
                }
            }
            return result?.value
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
                            {
                                expectedStat: ownedNow,
                                expectedRunId: metadata.runId,
                                requireDead: false,
                            },
                            metadata.runId,
                            NEVER_ABORTED,
                        )
                        // A detacher may have moved this generation into a claim
                        // earlier; remove only the claim that still names our
                        // own inode so the lock cannot outlive the run.
                        await removeDetachedOwn(context, ownedNow, metadata.runId)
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
                directory,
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
                // A surviving claim means a generation was detached and may
                // still correspond to a live run. Never treat the vacant
                // canonical path as free until every claim is proven dead.
                if (!(await clearClaims(context, metadata.runId, true))) {
                    throw new OobLockedError(claimBlockedMessage(context), sessionID, lockPath)
                }
                const created = await createExclusive(
                    context,
                    lockPath,
                    JSON.stringify(metadata),
                    metadata.runId,
                )
                if (created.kind === "created") {
                    // A detacher can move our fresh generation in the window
                    // between the claim scan and the create. Re-scan before
                    // admitting; if a claim cannot be resolved, remove only our
                    // own inode and fail closed.
                    if (!(await clearClaims(context, metadata.runId, true, created.stat))) {
                        await removeGeneration(
                            context,
                            lockPath,
                            {
                                expectedStat: created.stat,
                                expectedRunId: metadata.runId,
                                requireDead: false,
                            },
                            metadata.runId,
                            NEVER_ABORTED,
                        )
                        await closeQuietly(created.handle)
                        throw new OobLockedError(claimBlockedMessage(context), sessionID, lockPath)
                    }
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
