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
 * The lock is owner-only. The creator keeps the file descriptor open for the
 * whole run; owner identity is written exactly once and the heartbeat is the
 * owned inode's mtime, advanced through `futimes` on that descriptor. Release
 * unlinks only the inode this handle created, proven by comparing the
 * descriptor's dev/ino with the current path.
 *
 * There is deliberately no takeover. A lock file that already exists, whether
 * its owner is alive, hung, or long gone, makes acquisition fail closed with a
 * typed OobLockedError that names the path. No contender ever moves, replaces,
 * or deletes another process's lock, so the publish-and-verify races that
 * reclaim protocols need cannot arise. Reclaiming an abandoned lock is an
 * explicit operator action (see the error message and README): confirm that no
 * run is active for the session, remove the lock file, and retry. Reclaim
 * automation is tracked separately and is not part of this module.
 */

/**
 * Lease used to decide whether an owned handle is fresh enough to admit new
 * work and to describe a busy lock. It must be longer than the OOB wall-clock
 * limit so a live run's own admission gate does not expire mid-round. The
 * lease never authorizes a takeover; an existing lock always fails closed.
 * Live runs advance the owned inode's mtime with OOB_LOCK_HEARTBEAT_MS.
 */
export const OOB_LOCK_LEASE_MS = 60 * 60 * 1000
export const OOB_LOCK_HEARTBEAT_MS = Math.floor(OOB_LOCK_LEASE_MS / 3)

export type OobLockMetadata = {
    sessionID: string
    runId: string
    pid: number
    hostname: string
    startedAt: number
    heartbeatAt: number
}

/** File identity and mtime as needed to prove ownership. */
export interface OobLockFileStat {
    mtimeMs: number
    dev: number
    ino: number
}

/**
 * An open file descriptor for one inode. `futimes` deliberately updates the
 * descriptor's inode, not a path, so the heartbeat can only ever touch the
 * file this process created.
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
    /** Optional surface, unused by the owner-only protocol. */
    readdir?(path: string): Promise<string[]>
    /** Optional surface, unused by the owner-only protocol. */
    rename?(oldPath: string, newPath: string): Promise<void>
    /** Optional surface, unused by the owner-only protocol. */
    link?(existingPath: string, newPath: string): Promise<void>
}

export interface OobLockOptions {
    /** Directory holding lock files. Defaults to the DCP data directory. */
    directory?: string
    fileSystem?: OobLockFileSystem
    now?: () => number
    pid?: () => number
    hostname?: () => string
    leaseMs?: number
    /** Accepted for call-site compatibility; the owner-only protocol ignores it. */
    mutexLeaseMs?: number
    /** Accepted for call-site compatibility; the owner-only protocol ignores it. */
    isProcessAlive?: (pid: number) => boolean
    /** Environment lookup used for the default directory. */
    env?: (name: string) => string | undefined
    /** Accepted for call-site compatibility; the owner-only protocol ignores it. */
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

export const COMPRESSION_ALREADY_ACTIVE_MESSAGE =
    "A compression is already active for this session."

function activeRunBlockedMessage(sessionID: string, activeRunPath: string): string {
    return `${COMPRESSION_ALREADY_ACTIVE_MESSAGE} Session ${sessionID} still has an unreleased active run record at ${activeRunPath}. Confirm that no out-of-band child is still running for this session, then remove that record and the session lock file and retry.`
}

/** A compression request arrived while this session's compression was active. */
export class CompressionInProgressError extends Error {
    readonly code = "COMPRESSION_IN_PROGRESS"

    constructor(
        readonly sessionID: string,
        readonly activeRunPath?: string,
    ) {
        super(
            activeRunPath === undefined
                ? COMPRESSION_ALREADY_ACTIVE_MESSAGE
                : activeRunBlockedMessage(sessionID, activeRunPath),
        )
        this.name = "CompressionInProgressError"
    }
}

export interface CompressionAdmission {
    readonly sessionID: string
    /** Idempotent release of this request's in-process admission. */
    release(): void
    /**
     * Keep this admission as the reservation for the prompt emitted by a
     * manual compression command. The reservation is released by `release()`
     * if the prompt's turn finishes without a compress tool call, or handed
     * off to the corresponding in-band compress tool invocation.
     */
    retainForPrompt(): void
    /**
     * Drop only the prompt handoff allowance while keeping the admission slot
     * occupied until the command's outer cleanup finally releases it.
     */
    cancelPromptRetention(): void
}

/**
 * Process-local admission for the one compression allowed per session. The
 * cross-process lock remains the authority across processes; this guard closes
 * the in-process window where a second entry point would otherwise wait behind
 * `serial(sessionID)` and run back-to-back once the active compression ends.
 * Admission never queues and never waits.
 *
 * Entries are process-wide so a plugin setup replacing an older setup still
 * sees in-flight work from that older instance. A slot is retired only when
 * its owner settles (releases it); setup cleanup never clears a live slot.
 */
export interface CompressionAdmissionGuard {
    /**
     * Claim the session's compression slot without waiting. Returns undefined
     * when a compression is already active, reserved, or admitted for that
     * session. This entry point never consumes a prompt reservation.
     */
    tryEnter(sessionID: string): CompressionAdmission | undefined
    /**
     * Admission for the model-facing in-band compress tool. It may take over
     * the pending manual prompt reservation for the same session so the
     * admitted prompt's tool call can run; every other active holder and every
     * other entry point still fails immediately. When no slot is active it
     * behaves like `tryEnter`.
     */
    tryEnterInBandTool(sessionID: string): CompressionAdmission | undefined
}

interface CompressionAdmissionSlot {
    owner: object
    reservedForPrompt: boolean
}

const processCompressionAdmissions = new Map<string, CompressionAdmissionSlot>()

export function createCompressionAdmissionGuard(): CompressionAdmissionGuard {
    function makeAdmission(
        sessionID: string,
        slot: CompressionAdmissionSlot,
    ): CompressionAdmission {
        const admission: CompressionAdmission = {
            sessionID,
            release() {
                if (slot.owner !== admission) {
                    return
                }
                processCompressionAdmissions.delete(sessionID)
                slot.owner = {}
                slot.reservedForPrompt = false
            },
            retainForPrompt() {
                if (slot.owner === admission) {
                    slot.reservedForPrompt = true
                }
            },
            cancelPromptRetention() {
                if (slot.owner === admission) {
                    slot.reservedForPrompt = false
                }
            },
        }
        slot.owner = admission
        return admission
    }

    function claim(sessionID: string): CompressionAdmission {
        const slot: CompressionAdmissionSlot = {
            owner: {},
            reservedForPrompt: false,
        }
        const admission = makeAdmission(sessionID, slot)
        processCompressionAdmissions.set(sessionID, slot)
        return admission
    }

    return {
        tryEnter(sessionID) {
            if (processCompressionAdmissions.has(sessionID)) {
                return undefined
            }
            return claim(sessionID)
        },
        tryEnterInBandTool(sessionID) {
            const slot = processCompressionAdmissions.get(sessionID)
            if (!slot) {
                return claim(sessionID)
            }
            if (!slot.reservedForPrompt) {
                return undefined
            }
            slot.reservedForPrompt = false
            return makeAdmission(sessionID, slot)
        },
    }
}

export interface OobLockHandle {
    readonly sessionID: string
    readonly lockPath: string
    readonly metadata: OobLockMetadata
    isHeld(): boolean
    /**
     * Read-only lease proof against the lock's own clock. `minRemainingMs` is
     * the time the caller needs the lease to remain fresh. A handle that is
     * already stale (age strictly greater than the lease) is fresh for
     * nothing, including `minRemainingMs` of zero.
     */
    freshFor(minRemainingMs: number): boolean
    /** Milliseconds before the lease expires, clamped at zero. */
    leaseRemainingMs(): number
    /**
     * Refresh the owned inode's mtime. Returns false once the handle was
     * released or the path no longer refers to the inode this process
     * created. A displaced holder only ever updates its own orphaned inode.
     */
    heartbeat(): Promise<boolean>
    /**
     * Strict admission renewal. The lock path must still name the inode this
     * process created. The heartbeat is then advanced through the owned
     * descriptor and the answer is measured from the mtime that refresh
     * actually wrote: the remaining lease must cover `minRemainingMs` at that
     * instant. No awaited work may run between this measurement and the
     * caller's admission.
     */
    renew(minRemainingMs: number, signal?: AbortSignal): Promise<boolean>
    /** Idempotent release; never throws so it is safe in finally blocks. */
    release(): Promise<void>
}

export interface OobSessionLock {
    readonly directory: string
    /**
     * Non-blocking acquire. Throws OobLockedError when a lock file already
     * exists for the session. Never queues and never reclaims.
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

/** Node descriptor surface consumed by the default adapter. */
export interface OobLockNodeFileHandle {
    writeFile(data: string, encoding: "utf8"): Promise<unknown>
    stat(): Promise<{ mtimeMs: number; dev: number; ino: number }>
    utimes(atime: Date, mtime: Date): Promise<unknown>
    close(): Promise<void>
}

/** Node filesystem surface consumed by the default adapter; tests inject a fake. */
export interface OobLockNodeFileSystem {
    mkdir(path: string, options?: { recursive?: boolean }): Promise<unknown>
    readFile(path: string, encoding: "utf8"): Promise<string>
    open(path: string, flags: "wx"): Promise<OobLockNodeFileHandle>
    unlink(path: string): Promise<void>
    stat(path: string): Promise<{ mtimeMs: number; dev: number; ino: number }>
}

/**
 * Adapt the node:fs/promises shape to the minimal lock filesystem. The node
 * surface is injected so the descriptor mapping is unit-testable without real
 * files; production passes the default `node:fs/promises` module.
 */
export function createNodeOobLockFileSystem(
    io: OobLockNodeFileSystem = fsPromises,
): OobLockFileSystem {
    return {
        mkdir: (path, options) => io.mkdir(path, options),
        readFile: (path, encoding) => io.readFile(path, encoding),
        open: async (path, flags) => {
            const handle = await io.open(path, flags)
            return {
                write: (data) => handle.writeFile(data, "utf8"),
                stat: async () => nodeStat(await handle.stat()),
                futimes: (mtimeMs) => handle.utimes(new Date(mtimeMs), new Date(mtimeMs)),
                close: () => handle.close(),
            }
        },
        unlink: (path) => io.unlink(path),
        stat: async (path) => nodeStat(await io.stat(path)),
    }
}

const defaultFileSystem: OobLockFileSystem = createNodeOobLockFileSystem()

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
    const { sessionID, runId, pid, hostname, startedAt, heartbeatAt } = record
    if (
        typeof sessionID !== "string" ||
        typeof runId !== "string" ||
        typeof pid !== "number" ||
        typeof hostname !== "string" ||
        typeof startedAt !== "number" ||
        typeof heartbeatAt !== "number"
    ) {
        return undefined
    }
    return { sessionID, runId, pid, hostname, startedAt, heartbeatAt }
}

function sameInode(left: OobLockFileStat, right: OobLockFileStat): boolean {
    return left.dev === right.dev && left.ino === right.ino
}

async function closeQuietly(handle: OobLockFileHandle): Promise<void> {
    try {
        await handle.close()
    } catch {
        // Closing is best effort; the descriptor dies with the process anyway.
    }
}

interface LockContext {
    directory: string
    fileSystem: OobLockFileSystem
    now: () => number
    pid: () => number
    hostname: () => string
    leaseMs: number
    onWarning: (message: string, detail: Record<string, unknown>) => void
}

function describeHolder(
    metadata: OobLockMetadata | undefined,
    lockPath: string,
    now: number,
): string {
    const manual = `If no compression is running for this session, remove ${lockPath} and retry.`
    if (!metadata) {
        return `out-of-band compression lock ${lockPath} already exists and cannot be inspected; no takeover is attempted. ${manual}`
    }
    const age = Math.max(0, now - metadata.heartbeatAt)
    return `out-of-band compression lock ${lockPath} is held by run ${metadata.runId} (pid ${metadata.pid} on ${metadata.hostname}, last heartbeat ${age}ms ago); no takeover is attempted. ${manual}`
}

async function holderFor(
    context: LockContext,
    lockPath: string,
): Promise<OobLockMetadata | undefined> {
    try {
        return toMetadata(parseJson(await context.fileSystem.readFile(lockPath, "utf8")))
    } catch {
        return undefined
    }
}

function createHandle(
    context: LockContext,
    sessionID: string,
    lockPath: string,
    descriptor: OobLockFileHandle,
    descriptorStat: OobLockFileStat,
    metadata: OobLockMetadata,
): OobLockHandle {
    let held = true
    let closed = false
    const cached: OobLockMetadata = { ...metadata }

    const age = (): number => Math.max(0, context.now() - cached.heartbeatAt)

    const closeOnce = async (): Promise<void> => {
        if (closed) {
            return
        }
        closed = true
        await closeQuietly(descriptor)
    }

    const stillOwned = async (): Promise<boolean> => {
        try {
            const current = await context.fileSystem.stat(lockPath)
            return sameInode(current, descriptorStat)
        } catch {
            return false
        }
    }

    return {
        sessionID,
        lockPath,
        metadata: cached,
        isHeld: () => held,
        freshFor: (minRemainingMs) =>
            held && age() <= context.leaseMs && context.leaseMs - age() >= minRemainingMs,
        leaseRemainingMs: () => (held ? Math.max(0, context.leaseMs - age()) : 0),
        heartbeat: async () => {
            if (!held) {
                return false
            }
            if (!(await stillOwned())) {
                held = false
                await closeOnce()
                return false
            }
            const at = context.now()
            try {
                await descriptor.futimes(at)
            } catch (error) {
                context.onWarning("oob lock heartbeat failed", {
                    sessionID,
                    error: String(error),
                })
                return false
            }
            cached.heartbeatAt = at
            return true
        },
        renew: async (minRemainingMs, signal) => {
            if (!held || signal?.aborted) {
                return false
            }
            if (!(await stillOwned())) {
                held = false
                await closeOnce()
                return false
            }
            if (signal?.aborted) {
                return false
            }
            const at = context.now()
            try {
                await descriptor.futimes(at)
            } catch (error) {
                context.onWarning("oob lock renewal failed", {
                    sessionID,
                    error: String(error),
                })
                return false
            }
            if (signal?.aborted) {
                return false
            }
            cached.heartbeatAt = at
            return context.leaseMs - age() >= minRemainingMs
        },
        release: async () => {
            if (!held) {
                await closeOnce()
                return
            }
            held = false
            try {
                const current = await context.fileSystem.stat(lockPath)
                if (sameInode(current, descriptorStat)) {
                    await context.fileSystem.unlink(lockPath)
                } else {
                    context.onWarning("oob lock release skipped: lock file changed", {
                        sessionID,
                        lockPath,
                    })
                }
            } catch (error) {
                if (errorCode(error) !== "ENOENT") {
                    context.onWarning("oob lock release failed", {
                        sessionID,
                        lockPath,
                        error: String(error),
                    })
                }
            } finally {
                await closeOnce()
            }
        },
    }
}

export function createOobSessionLock(options: OobLockOptions = {}): OobSessionLock {
    const env = options.env ?? ((name: string) => process.env[name])
    const directory = options.directory ?? defaultLockDirectory(env)
    const context: LockContext = {
        directory,
        fileSystem: options.fileSystem ?? defaultFileSystem,
        now: options.now ?? (() => Date.now()),
        pid: options.pid ?? (() => process.pid),
        hostname: options.hostname ?? (() => osHostname()),
        leaseMs: options.leaseMs ?? OOB_LOCK_LEASE_MS,
        onWarning:
            options.onWarning ??
            (() => {
                // Diagnostics are opt-in.
            }),
    }

    return {
        directory,
        tryAcquire: async (sessionID, runId) => {
            await context.fileSystem.mkdir(directory, { recursive: true })
            const lockPath = lockPathFor(directory, sessionID)
            let descriptor: OobLockFileHandle
            try {
                descriptor = await context.fileSystem.open(lockPath, "wx")
            } catch (error) {
                if (errorCode(error) === "EEXIST") {
                    throw new OobLockedError(
                        describeHolder(await holderFor(context, lockPath), lockPath, context.now()),
                        sessionID,
                        lockPath,
                        await holderFor(context, lockPath),
                    )
                }
                throw error
            }

            const at = context.now()
            const metadata: OobLockMetadata = {
                sessionID,
                runId: runId ?? randomUUID(),
                pid: context.pid(),
                hostname: context.hostname(),
                startedAt: at,
                heartbeatAt: at,
            }
            try {
                await descriptor.write(JSON.stringify(metadata))
                const descriptorStat = await descriptor.stat()
                return createHandle(
                    context,
                    sessionID,
                    lockPath,
                    descriptor,
                    descriptorStat,
                    metadata,
                )
            } catch (error) {
                // A lock we could not publish is not someone else's: remove the
                // exact inode we opened, then close it.
                try {
                    const current = await context.fileSystem.stat(lockPath)
                    const mine = await descriptor.stat()
                    if (sameInode(current, mine)) {
                        await context.fileSystem.unlink(lockPath)
                    }
                } catch {
                    // Best effort; the stale file fails closed for later runs.
                }
                await closeQuietly(descriptor)
                throw error
            }
        },
    }
}

/**
 * Plugin-owned registry of the active out-of-band agent run for each target
 * session. Unlike the in-process runtime map, this record is persisted next
 * to the per-session lock files, so it survives a server restart: a resumed
 * `dcpOob` child from a previous process keeps the target busy until the
 * owning run releases its record. Every entry point checks this fail-closed
 * before admission, lock acquisition, loading state, or spawning a child.
 */
export interface OobActiveRunRecord {
    sessionID: string
    runId: string
    childSessionID?: string
}

export interface OobActiveRunRegistry {
    readonly directory: string
    /** Persisted active record for this target, or undefined when absent. */
    read(sessionID: string): Promise<OobActiveRunRecord | undefined>
    /** Persist the active child/run identity for its target session. */
    write(record: OobActiveRunRecord): Promise<void>
    /** Remove the record only while it still names this exact run. */
    release(sessionID: string, runId: string): Promise<void>
}

/** Minimal filesystem surface for the registry; tests inject a fake. */
export interface OobActiveRunRegistryFileSystem {
    mkdir(path: string, options?: { recursive?: boolean }): Promise<unknown>
    readFile(path: string, encoding: "utf8"): Promise<string>
    writeFile(path: string, data: string, encoding: "utf8"): Promise<unknown>
    unlink(path: string): Promise<void>
}

/** Node filesystem surface consumed by the default registry adapter. */
export interface OobActiveRunRegistryNodeFileSystem {
    mkdir(path: string, options?: { recursive?: boolean }): Promise<unknown>
    readFile(path: string, encoding: "utf8"): Promise<string>
    writeFile(path: string, data: string, encoding: "utf8"): Promise<unknown>
    unlink(path: string): Promise<void>
}

/**
 * Adapt the node:fs/promises shape to the minimal registry filesystem. The
 * node surface is injected so the adapter stays unit-testable without disk.
 */
export function createNodeOobActiveRunRegistryFileSystem(
    io: OobActiveRunRegistryNodeFileSystem = fsPromises,
): OobActiveRunRegistryFileSystem {
    return {
        mkdir: (path, options) => io.mkdir(path, options),
        readFile: (path, encoding) => io.readFile(path, encoding),
        writeFile: (path, data, encoding) => io.writeFile(path, data, encoding),
        unlink: (path) => io.unlink(path),
    }
}

const defaultActiveRunFileSystem: OobActiveRunRegistryFileSystem =
    createNodeOobActiveRunRegistryFileSystem()

export interface OobActiveRunRegistryOptions {
    directory: string
    fileSystem?: OobActiveRunRegistryFileSystem
}

export class OobActiveRunRegistryError extends Error {
    constructor(readonly path: string) {
        super(`Out-of-band active run record ${path} is invalid.`)
        this.name = "OobActiveRunRegistryError"
    }
}

/** Path of the persisted active-run record for one target session. */
export function activeRunRecordPath(directory: string, sessionID: string): string {
    return join(directory, `${encodeURIComponent(sessionID)}.active.json`)
}

function toActiveRunRecord(value: unknown, sessionID: string): OobActiveRunRecord | undefined {
    if (typeof value !== "object" || value === null) {
        return undefined
    }
    const record = value as Record<string, unknown>
    if (typeof record.sessionID !== "string" || record.sessionID !== sessionID) {
        return undefined
    }
    if (typeof record.runId !== "string") {
        return undefined
    }
    if (record.childSessionID !== undefined && typeof record.childSessionID !== "string") {
        return undefined
    }
    return record.childSessionID === undefined
        ? { sessionID, runId: record.runId }
        : { sessionID, runId: record.runId, childSessionID: record.childSessionID }
}

export function createOobActiveRunRegistry(
    options: OobActiveRunRegistryOptions,
): OobActiveRunRegistry {
    const directory = options.directory
    const fileSystem = options.fileSystem ?? defaultActiveRunFileSystem

    const read = async (sessionID: string): Promise<OobActiveRunRecord | undefined> => {
        const path = activeRunRecordPath(directory, sessionID)
        let raw: string
        try {
            raw = await fileSystem.readFile(path, "utf8")
        } catch (error) {
            if (errorCode(error) === "ENOENT") {
                return undefined
            }
            throw error
        }
        const record = toActiveRunRecord(parseJson(raw), sessionID)
        if (!record) {
            throw new OobActiveRunRegistryError(path)
        }
        return record
    }

    return {
        directory,
        read,
        write: async (record) => {
            await fileSystem.mkdir(directory, { recursive: true })
            await fileSystem.writeFile(
                activeRunRecordPath(directory, record.sessionID),
                JSON.stringify(record),
                "utf8",
            )
        },
        release: async (sessionID, runId) => {
            const current = await read(sessionID)
            if (!current || current.runId !== runId) {
                return
            }
            try {
                await fileSystem.unlink(activeRunRecordPath(directory, sessionID))
            } catch (error) {
                if (errorCode(error) !== "ENOENT") {
                    throw error
                }
            }
        },
    }
}

/**
 * In-memory active-run registry paired with an injected test lock adapter.
 * It keeps the same fail-closed shape and directory without touching disk.
 */
export function createMemoryOobActiveRunRegistry(options: {
    directory: string
}): OobActiveRunRegistry {
    const directory = options.directory
    const records = new Map<string, OobActiveRunRecord>()
    return {
        directory,
        read: async (sessionID) => {
            const record = records.get(sessionID)
            return record === undefined ? undefined : { ...record }
        },
        write: async (record) => {
            records.set(record.sessionID, { ...record })
        },
        release: async (sessionID, runId) => {
            const current = records.get(sessionID)
            if (current && current.runId === runId) {
                records.delete(sessionID)
            }
        },
    }
}

/**
 * Fail-closed duplicate-run probe shared by every entry point. Any persisted
 * record, including one that cannot be parsed or read, means another process
 * may still own a `dcpOob` child for this target, so no new run may start.
 */
export async function hasActiveOobRun(
    registry: OobActiveRunRegistry | undefined,
    sessionID: string,
): Promise<boolean> {
    if (!registry) {
        return false
    }
    try {
        return (await registry.read(sessionID)) !== undefined
    } catch {
        return true
    }
}

/**
 * Build the fail-closed rejection for a persisted active-run record, naming
 * the record path so an operator can follow the documented reclaim steps when
 * a crashed or undisposed run left it behind.
 */
export async function activeOobRunError(
    registry: OobActiveRunRegistry | undefined,
    sessionID: string,
): Promise<CompressionInProgressError | undefined> {
    if (!registry) {
        return undefined
    }
    if (!(await hasActiveOobRun(registry, sessionID))) {
        return undefined
    }
    return new CompressionInProgressError(
        sessionID,
        activeRunRecordPath(registry.directory, sessionID),
    )
}
