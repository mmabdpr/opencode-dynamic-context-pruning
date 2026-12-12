import * as fsPromises from "node:fs/promises"
import { randomUUID } from "node:crypto"
import { homedir, hostname as osHostname } from "node:os"
import { join } from "node:path"

/**
 * One out-of-band compression run per OpenCode session, across every plugin
 * and CLI process. The lock lives in the same DCP data directory as persisted
 * session state and is created with an exclusive write, so acquisition is
 * atomic even when several processes race for the same session.
 */

/**
 * A lock is only considered stale by heartbeat after this lease. It must be
 * longer than the OOB wall-clock limit so a live run is never stolen while a
 * worker round is still in progress; a crashed same-host process is reclaimed
 * immediately through its dead pid instead.
 */
export const OOB_LOCK_LEASE_MS = 60 * 60 * 1000
const MAX_ACQUIRE_ATTEMPTS = 3

export interface OobLockMetadata {
    sessionID: string
    runId: string
    pid: number
    hostname: string
    startedAt: number
    heartbeatAt: number
}

/**
 * Minimal filesystem surface used by the lock. Production passes a small
 * adapter over node:fs/promises; tests pass an in-memory fake.
 */
export interface OobLockFileSystem {
    mkdir(path: string, options?: { recursive?: boolean }): Promise<unknown>
    readFile(path: string, encoding: "utf8"): Promise<string>
    writeFile(path: string, data: string, options?: { flag?: string }): Promise<unknown>
    unlink(path: string): Promise<void>
    rename(from: string, to: string): Promise<void>
}

export interface OobLockOptions {
    /** Directory holding lock files. Defaults to the DCP data directory. */
    directory?: string
    fileSystem?: OobLockFileSystem
    now?: () => number
    pid?: () => number
    hostname?: () => string
    leaseMs?: number
    /** Process liveness probe; defaults to signal 0 on the same host. */
    isProcessAlive?: (pid: number) => boolean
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
    /** Refresh heartbeatAt. Returns false once the lock is no longer ours. */
    heartbeat(): Promise<boolean>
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

const defaultFileSystem: OobLockFileSystem = {
    mkdir: (path, options) => fsPromises.mkdir(path, options),
    readFile: (path, encoding) => fsPromises.readFile(path, encoding),
    writeFile: (path, data, options) => fsPromises.writeFile(path, data, options),
    unlink: (path) => fsPromises.unlink(path),
    rename: (from, to) => fsPromises.rename(from, to),
}

function defaultLockDirectory(): string {
    return join(
        process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"),
        "opencode",
        "storage",
        "plugin",
        "dcp",
        "locks",
    )
}

function lockPathFor(directory: string, sessionID: string): string {
    return join(directory, `${encodeURIComponent(sessionID)}.lock`)
}

function errorCode(error: unknown): string | undefined {
    return typeof error === "object" && error !== null
        ? ((error as { code?: unknown }).code as string | undefined)
        : undefined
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
 * Remove a stale lock. The existing file is renamed to a unique tombstone
 * first, so a contender can verify it removed the same lock it inspected; if
 * the bytes changed under us the stolen (fresh) lock is restored when the
 * path is still free and the acquisition fails closed.
 */
async function reclaimStale(input: {
    fileSystem: OobLockFileSystem
    lockPath: string
    existing: ExistingLock
    owner: OobLockMetadata
    sessionID: string
}): Promise<boolean> {
    const { fileSystem, lockPath, existing, owner, sessionID } = input
    const tombstone = `${lockPath}.stale.${owner.runId}`
    try {
        await fileSystem.rename(lockPath, tombstone)
    } catch (error) {
        if (errorCode(error) === "ENOENT") {
            return false
        }
        throw error
    }

    const moved = await fileSystem.readFile(tombstone, "utf8")

    if (moved !== existing.raw) {
        const current = await readExisting(fileSystem, lockPath)
        if (current) {
            await fileSystem.unlink(tombstone)
        } else {
            await fileSystem.rename(tombstone, lockPath)
        }
        throw new OobLockedError(
            `An out-of-band compression lock changed while being reclaimed for session ${sessionID}.`,
            sessionID,
            lockPath,
            existing.metadata,
        )
    }

    await fileSystem.unlink(tombstone)
    return true
}

function createHandle(input: {
    fileSystem: OobLockFileSystem
    lockPath: string
    metadata: OobLockMetadata
    now: () => number
}): OobLockHandle {
    const { fileSystem, lockPath, metadata, now } = input
    let held = true

    function owns(current: ExistingLock | undefined): boolean {
        return !!current?.metadata && current.metadata.runId === metadata.runId
    }

    return {
        sessionID: metadata.sessionID,
        lockPath,
        metadata,
        isHeld: () => held,
        async heartbeat() {
            if (!held) {
                return false
            }
            const current = await readExisting(fileSystem, lockPath)
            if (!owns(current)) {
                held = false
                return false
            }
            const next = { ...metadata, heartbeatAt: now() }
            await fileSystem.writeFile(lockPath, JSON.stringify(next))
            metadata.heartbeatAt = next.heartbeatAt
            return true
        },
        async release() {
            if (!held) {
                return
            }
            held = false
            try {
                const current = await readExisting(fileSystem, lockPath)
                if (!owns(current)) {
                    return
                }
                await fileSystem.unlink(lockPath)
            } catch {
                // Releasing must never mask the compression result. A failed
                // release leaves a lock that dead-pid or lease recovery clears.
            }
        },
    }
}

export function createOobSessionLock(options: OobLockOptions = {}): OobSessionLock {
    const directory = options.directory ?? defaultLockDirectory()
    const fileSystem = options.fileSystem ?? defaultFileSystem
    const now = options.now ?? (() => Date.now())
    const pid = options.pid ?? (() => process.pid)
    const hostname = options.hostname ?? (() => osHostname())
    const leaseMs = Math.max(1, options.leaseMs ?? OOB_LOCK_LEASE_MS)
    const isProcessAlive = options.isProcessAlive ?? defaultIsProcessAlive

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
            await fileSystem.mkdir(directory, { recursive: true })

            for (let attempt = 0; attempt < MAX_ACQUIRE_ATTEMPTS; attempt++) {
                if (await createExclusive(fileSystem, lockPath, metadata)) {
                    return createHandle({ fileSystem, lockPath, metadata, now })
                }

                const existing = await readExisting(fileSystem, lockPath)
                if (!existing) {
                    // The lock disappeared between the failed create and the
                    // read; retry within the bounded attempt budget.
                    continue
                }
                if (!existing.metadata) {
                    throw new OobLockedError(
                        `An out-of-band compression lock exists but has invalid metadata for session ${sessionID}.`,
                        sessionID,
                        lockPath,
                    )
                }

                const stale = staleKind({
                    metadata: existing.metadata,
                    now: now(),
                    leaseMs,
                    hostname: hostname(),
                    isProcessAlive,
                })
                if (!stale) {
                    throw new OobLockedError(
                        `An out-of-band compression is already running for session ${sessionID}.`,
                        sessionID,
                        lockPath,
                        existing.metadata,
                    )
                }

                const reclaimed = await reclaimStale({
                    fileSystem,
                    lockPath,
                    existing,
                    owner: metadata,
                    sessionID,
                })
                if (!reclaimed) {
                    continue
                }
            }

            throw new OobLockedError(
                `Could not acquire the out-of-band compression lock for session ${sessionID}.`,
                sessionID,
                lockPath,
            )
        },
    }
}
