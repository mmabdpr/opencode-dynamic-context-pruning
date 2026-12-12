import assert from "node:assert/strict"
import test from "node:test"
import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises"
import { homedir, hostname as osHostname, tmpdir } from "node:os"
import { join } from "node:path"
import {
    createOobSessionLock,
    isOobLockedError,
    OOB_ALREADY_RUNNING_NOTICE,
    OOB_LOCK_HEARTBEAT_MS,
    OOB_LOCK_LEASE_MS,
    OOB_MUTEX_LEASE_MS,
    OobLockedError,
    notifyIfOobLocked,
    sendOobLockedNotice,
    type OobLockFileHandle,
    type OobLockFileStat,
    type OobLockFileSystem,
    type OobLockHandle,
    type OobLockMetadata,
} from "../lib/compress/oob-lock"

function errno(code: string): NodeJS.ErrnoException {
    const error = new Error(code) as NodeJS.ErrnoException
    error.code = code
    return error
}

interface FakeInode {
    data: string
    mtimeMs: number
    closed: boolean
}

/**
 * In-memory filesystem with real inode identity. Unlinking a path detaches it
 * but leaves the inode alive for open descriptors, which is exactly what the
 * descriptor-owned heartbeat relies on.
 */
class FakeFileSystem implements OobLockFileSystem {
    inodes = new Map<number, FakeInode>()
    paths = new Map<string, number>()
    directories = new Set<string>()
    nextIno = 1
    now: () => number = () => 0
    counts = {
        open: 0,
        read: 0,
        stat: 0,
        unlink: 0,
        futimes: 0,
        close: 0,
        write: 0,
        rename: 0,
        link: 0,
    }
    statCalls = new Map<string, number>()
    openError?: NodeJS.ErrnoException
    openErrorOnce?: NodeJS.ErrnoException
    openErrorFor = new Map<string, NodeJS.ErrnoException>()
    handleStatErrorFor = new Map<string, NodeJS.ErrnoException>()
    writeError?: NodeJS.ErrnoException
    writeErrorOnce?: NodeJS.ErrnoException
    handleStatError?: NodeJS.ErrnoException
    handleStatErrorOnce?: NodeJS.ErrnoException
    statError?: NodeJS.ErrnoException
    statErrorOnce?: NodeJS.ErrnoException
    futimesError?: NodeJS.ErrnoException
    futimesErrorOnce?: NodeJS.ErrnoException
    closeError?: NodeJS.ErrnoException
    closeErrorOnce?: NodeJS.ErrnoException
    unlinkError?: NodeJS.ErrnoException
    unlinkErrorOnce?: NodeJS.ErrnoException
    unlinkErrorFor = new Map<string, NodeJS.ErrnoException>()
    renameError?: NodeJS.ErrnoException
    renameErrorOnce?: NodeJS.ErrnoException
    renameErrorFor = new Map<string, NodeJS.ErrnoException>()
    linkError?: NodeJS.ErrnoException
    linkErrorOnce?: NodeJS.ErrnoException
    linkErrorFor = new Map<string, NodeJS.ErrnoException>()
    readError?: NodeJS.ErrnoException
    readErrorOnce?: NodeJS.ErrnoException
    onOpen?: (path: string) => Promise<void> | void
    onWrite?: (path: string) => Promise<void> | void
    onRead?: (path: string) => Promise<void> | void
    onStat?: (path: string, count: number) => Promise<void> | void
    afterStat?: (path: string, count: number) => Promise<void> | void
    beforeFutimes?: (path: string, ino: number) => Promise<void> | void
    afterFutimes?: (path: string, ino: number) => Promise<void> | void
    beforeUnlink?: (path: string) => Promise<void> | void
    onUnlink?: (path: string) => Promise<void> | void
    beforeRename?: (from: string, to: string) => Promise<void> | void
    onRename?: (from: string, to: string) => Promise<void> | void
    onLink?: (from: string, to: string) => Promise<void> | void
    onClose?: (path: string) => Promise<void> | void

    setFile(path: string, data: string, mtime = this.now()): number {
        const ino = this.nextIno++
        this.inodes.set(ino, { data, mtimeMs: mtime, closed: false })
        this.paths.set(path, ino)
        return ino
    }

    touch(path: string, mtime: number): void {
        const ino = this.paths.get(path)
        if (ino === undefined) throw errno("ENOENT")
        this.inodes.get(ino)!.mtimeMs = mtime
    }

    data(path: string): string | undefined {
        const ino = this.paths.get(path)
        return ino === undefined ? undefined : this.inodes.get(ino)?.data
    }

    mtime(path: string): number | undefined {
        const ino = this.paths.get(path)
        return ino === undefined ? undefined : this.inodes.get(ino)?.mtimeMs
    }

    inode(path: string): number | undefined {
        return this.paths.get(path)
    }

    private statOf(ino: number, inode: FakeInode): OobLockFileStat {
        return { mtimeMs: inode.mtimeMs, dev: 7, ino }
    }

    private async maybeThrow(error: NodeJS.ErrnoException | undefined): Promise<void> {
        if (error) throw error
    }

    async mkdir(path: string): Promise<unknown> {
        this.directories.add(path)
        return path
    }

    async readFile(path: string): Promise<string> {
        if (this.readErrorOnce) {
            const error = this.readErrorOnce
            this.readErrorOnce = undefined
            throw error
        }
        await this.maybeThrow(this.readError)
        const ino = this.paths.get(path)
        if (ino === undefined) throw errno("ENOENT")
        this.counts.read += 1
        await this.onRead?.(path)
        return this.inodes.get(ino)!.data
    }

    async open(path: string): Promise<OobLockFileHandle> {
        if (this.openErrorOnce) {
            const error = this.openErrorOnce
            this.openErrorOnce = undefined
            throw error
        }
        await this.maybeThrow(this.openError)
        const specificOpen = this.openErrorFor.get(path)
        if (specificOpen) throw specificOpen
        if (this.paths.has(path)) throw errno("EEXIST")
        this.counts.open += 1
        const ino = this.nextIno++
        const inode: FakeInode = { data: "", mtimeMs: this.now(), closed: false }
        this.inodes.set(ino, inode)
        this.paths.set(path, ino)
        await this.onOpen?.(path)
        return {
            write: async (data: string) => {
                if (this.writeErrorOnce) {
                    const error = this.writeErrorOnce
                    this.writeErrorOnce = undefined
                    throw error
                }
                await this.maybeThrow(this.writeError)
                this.counts.write += 1
                inode.data = data
                inode.mtimeMs = this.now()
                await this.onWrite?.(path)
                return undefined
            },
            stat: async () => {
                if (this.handleStatErrorOnce) {
                    const error = this.handleStatErrorOnce
                    this.handleStatErrorOnce = undefined
                    throw error
                }
                await this.maybeThrow(this.handleStatError)
                const specificStat = this.handleStatErrorFor.get(path)
                if (specificStat) throw specificStat
                return this.statOf(ino, inode)
            },
            futimes: async (mtimeMs: number) => {
                if (this.futimesErrorOnce) {
                    const error = this.futimesErrorOnce
                    this.futimesErrorOnce = undefined
                    throw error
                }
                await this.maybeThrow(this.futimesError)
                this.counts.futimes += 1
                await this.beforeFutimes?.(path, ino)
                inode.mtimeMs = mtimeMs
                await this.afterFutimes?.(path, ino)
                return undefined
            },
            close: async () => {
                if (this.closeErrorOnce) {
                    const error = this.closeErrorOnce
                    this.closeErrorOnce = undefined
                    throw error
                }
                await this.maybeThrow(this.closeError)
                this.counts.close += 1
                inode.closed = true
                await this.onClose?.(path)
                return undefined
            },
        }
    }

    async unlink(path: string): Promise<void> {
        if (this.unlinkErrorOnce) {
            const error = this.unlinkErrorOnce
            this.unlinkErrorOnce = undefined
            throw error
        }
        await this.maybeThrow(this.unlinkError)
        const specific = this.unlinkErrorFor.get(path)
        if (specific) throw specific
        const ino = this.paths.get(path)
        if (ino === undefined) throw errno("ENOENT")
        this.counts.unlink += 1
        await this.beforeUnlink?.(path)
        this.paths.delete(path)
        await this.onUnlink?.(path)
    }

    async stat(path: string): Promise<OobLockFileStat> {
        if (this.statErrorOnce) {
            const error = this.statErrorOnce
            this.statErrorOnce = undefined
            throw error
        }
        await this.maybeThrow(this.statError)
        const ino = this.paths.get(path)
        if (ino === undefined) throw errno("ENOENT")
        this.counts.stat += 1
        const count = (this.statCalls.get(path) ?? 0) + 1
        this.statCalls.set(path, count)
        await this.onStat?.(path, count)
        const current = this.paths.get(path)
        if (current === undefined) throw errno("ENOENT")
        const result = this.statOf(current, this.inodes.get(current)!)
        await this.afterStat?.(path, count)
        return result
    }

    async readdir(path: string): Promise<string[]> {
        const prefix = path.endsWith("/") ? path : `${path}/`
        const names: string[] = []
        for (const full of this.paths.keys()) {
            if (full.startsWith(prefix) && !full.slice(prefix.length).includes("/")) {
                names.push(full.slice(prefix.length))
            }
        }
        return names
    }

    async rename(from: string, to: string): Promise<void> {
        if (this.renameErrorOnce) {
            const error = this.renameErrorOnce
            this.renameErrorOnce = undefined
            throw error
        }
        await this.maybeThrow(this.renameError)
        const specific = this.renameErrorFor.get(from)
        if (specific) throw specific
        if (!this.paths.has(from)) throw errno("ENOENT")
        this.counts.rename += 1
        await this.beforeRename?.(from, to)
        // Resolve the source at the moment of the atomic move: a hook models a
        // replacement immediately before the syscall, and POSIX rename moves
        // whatever the path names then, not what it named before.
        const ino = this.paths.get(from)
        if (ino === undefined) throw errno("ENOENT")
        // POSIX rename replaces an existing destination atomically.
        this.paths.delete(to)
        this.paths.delete(from)
        this.paths.set(to, ino)
        await this.onRename?.(from, to)
    }

    async link(from: string, to: string): Promise<void> {
        if (this.linkErrorOnce) {
            const error = this.linkErrorOnce
            this.linkErrorOnce = undefined
            throw error
        }
        await this.maybeThrow(this.linkError)
        const specific = this.linkErrorFor.get(from)
        if (specific) throw specific
        const ino = this.paths.get(from)
        if (ino === undefined) throw errno("ENOENT")
        if (this.paths.has(to)) throw errno("EEXIST")
        this.counts.link += 1
        this.paths.set(to, ino)
        await this.onLink?.(from, to)
    }
}

function metadata(overrides: Partial<OobLockMetadata> = {}): OobLockMetadata {
    return {
        sessionID: "ses_a",
        runId: "run-a",
        pid: 999,
        hostname: "host-a",
        startedAt: 1_000,
        heartbeatAt: 1_000,
        ...overrides,
    }
}

function clock(start = 1_000) {
    let value = start
    return {
        now: () => value,
        advance: (ms: number) => {
            value += ms
        },
    }
}

function setup(
    overrides: {
        fileSystem?: FakeFileSystem
        time?: ReturnType<typeof clock>
        leaseMs?: number
        mutexLeaseMs?: number
        isProcessAlive?: (pid: number) => boolean
        sleep?: (ms: number) => Promise<void>
        onWarning?: (message: string, detail: Record<string, unknown>) => void
        directory?: string
        hostname?: () => string
    } = {},
) {
    const fileSystem = overrides.fileSystem ?? new FakeFileSystem()
    const time = overrides.time ?? clock()
    fileSystem.now = time.now
    const directory = overrides.directory ?? "/locks"
    const lock = createOobSessionLock({
        directory,
        fileSystem,
        now: time.now,
        pid: () => 999,
        hostname: overrides.hostname ?? (() => "host-a"),
        leaseMs: overrides.leaseMs ?? 1_000,
        mutexLeaseMs: overrides.mutexLeaseMs ?? OOB_MUTEX_LEASE_MS,
        isProcessAlive: overrides.isProcessAlive ?? (() => true),
        sleep: overrides.sleep ?? (async () => {}),
        onWarning: overrides.onWarning,
    })
    const lockPath = join(directory, "ses_a.lock")
    return { fileSystem, time, lock, lockPath, mutexPath: `${lockPath}.reclaim` }
}

test("acquires a session lock with complete metadata and releases its inode", async () => {
    const { fileSystem, lock, lockPath } = setup()
    const handle = await lock.tryAcquire("ses_a", "run-a")

    assert.equal(handle.isHeld(), true)
    assert.equal(handle.sessionID, "ses_a")
    assert.equal(handle.lockPath, lockPath)
    assert.equal(fileSystem.directories.has("/locks"), true)

    const stored = JSON.parse(fileSystem.data(lockPath)!) as OobLockMetadata
    assert.deepEqual(stored, {
        sessionID: "ses_a",
        runId: "run-a",
        pid: 999,
        hostname: "host-a",
        startedAt: 1_000,
        heartbeatAt: 1_000,
    })
    assert.deepEqual(handle.metadata, stored)
    const owned = fileSystem.inode(lockPath)!
    assert.equal(fileSystem.inodes.get(owned)!.closed, false)

    await handle.release()
    assert.equal(handle.isHeld(), false)
    assert.equal(fileSystem.paths.has(lockPath), false)
    assert.equal(fileSystem.inodes.get(owned)!.closed, true)
    assert.equal(fileSystem.paths.has(`${lockPath}.reclaim`), false)
})

test("fails closed while a live run owns the session", async () => {
    const { fileSystem, lock, lockPath } = setup()
    await lock.tryAcquire("ses_a", "run-a")

    await assert.rejects(
        () => lock.tryAcquire("ses_a", "run-b"),
        (error: unknown) => {
            assert.ok(error instanceof OobLockedError)
            assert.equal(error.code, "OOB_LOCKED")
            assert.equal(error.sessionID, "ses_a")
            assert.equal(error.lockPath, lockPath)
            assert.equal(error.holder?.runId, "run-a")
            assert.match(error.message, /already running/)
            return true
        },
    )
    assert.equal(fileSystem.paths.has(lockPath), true)
})

test("reclaims a lock exactly once when the same-host owner pid is dead", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath } = setup({
        fileSystem,
        isProcessAlive: (pid) => pid !== 42,
    })
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))
    let lockClaims = 0
    const rename = fileSystem.rename.bind(fileSystem)
    fileSystem.rename = async (from: string, to: string) => {
        if (from === lockPath) lockClaims += 1
        return rename(from, to)
    }

    const handle = await lock.tryAcquire("ses_a", "run-a")
    assert.equal(handle.isHeld(), true)
    assert.equal((JSON.parse(fileSystem.data(lockPath)!) as OobLockMetadata).runId, "run-a")
    assert.equal(lockClaims, 1, "the dead lock is detached exactly once")
    assert.equal(fileSystem.counts.write, 2, "the dead lock is replaced once, not double-acquired")
})

test("refuses to steal an expired lock whose same-host owner is alive", async () => {
    const fileSystem = new FakeFileSystem()
    const time = clock(10_000)
    const { lock, lockPath } = setup({
        fileSystem,
        time,
        leaseMs: 1_000,
        isProcessAlive: (pid) => pid === 42,
    })
    const stored = JSON.stringify(metadata({ runId: "old", pid: 42 }))
    fileSystem.setFile(lockPath, stored, 1_000)

    await assert.rejects(
        () => lock.tryAcquire("ses_a", "run-a"),
        (error: unknown) => {
            assert.ok(error instanceof OobLockedError)
            assert.equal(error.holder?.runId, "old")
            assert.match(error.message, /already running/)
            assert.match(error.message, /still alive/)
            return true
        },
    )
    assert.equal(fileSystem.data(lockPath), stored)
    assert.equal(fileSystem.mtime(lockPath), 1_000)
})

test("refuses to steal an expired foreign-host lock because liveness cannot be proven", async () => {
    const fileSystem = new FakeFileSystem()
    const time = clock(10_000)
    const { lock, lockPath } = setup({ fileSystem, time, leaseMs: 1_000 })
    const stored = JSON.stringify(metadata({ runId: "old", hostname: "host-b", pid: 1 }))
    fileSystem.setFile(lockPath, stored, 1_000)

    await assert.rejects(
        () => lock.tryAcquire("ses_a", "run-a"),
        (error: unknown) =>
            error instanceof OobLockedError &&
            error.holder?.runId === "old" &&
            /still alive/.test(error.message),
    )
    assert.equal(fileSystem.data(lockPath), stored)
    assert.equal(fileSystem.mtime(lockPath), 1_000)
})

test("does not steal a fresh lock from another host", async () => {
    const fileSystem = new FakeFileSystem()
    const time = clock(1_500)
    const { lock, lockPath } = setup({ fileSystem, time, leaseMs: 1_000 })
    fileSystem.setFile(
        lockPath,
        JSON.stringify(metadata({ runId: "other", hostname: "host-b", pid: 1 })),
        1_000,
    )

    await assert.rejects(() => lock.tryAcquire("ses_a", "run-a"), OobLockedError)
})

test("fails closed on fresh lock metadata that is unreadable", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath } = setup({ fileSystem })
    fileSystem.setFile(lockPath, "{not json")

    await assert.rejects(
        () => lock.tryAcquire("ses_a", "run-a"),
        (error: unknown) => {
            assert.ok(error instanceof OobLockedError)
            assert.equal(error.holder, undefined)
            assert.match(error.message, /invalid metadata/)
            return true
        },
    )
})

test("fails closed on a truncated lock regardless of file age", async () => {
    const fileSystem = new FakeFileSystem()
    const time = clock(10_000)
    const { lock, lockPath } = setup({ fileSystem, time, leaseMs: 1_000 })
    fileSystem.setFile(lockPath, "", 1_000)

    await assert.rejects(
        () => lock.tryAcquire("ses_a", "run-a"),
        (error: unknown) =>
            error instanceof OobLockedError && /invalid metadata/.test(error.message),
    )
    assert.equal(fileSystem.data(lockPath), "")
    assert.equal(fileSystem.mtime(lockPath), 1_000)
})

test("rejects metadata missing any required field and non-object payloads", async () => {
    const required: Array<keyof OobLockMetadata> = [
        "sessionID",
        "runId",
        "pid",
        "hostname",
        "startedAt",
        "heartbeatAt",
    ]
    for (const field of required) {
        const fileSystem = new FakeFileSystem()
        const { lock, lockPath } = setup({ fileSystem })
        const value: Record<string, unknown> = { ...metadata() }
        value[field] = undefined
        fileSystem.setFile(lockPath, JSON.stringify(value))
        await assert.rejects(() => lock.tryAcquire("ses_a", "run-a"), OobLockedError)
    }

    for (const value of [null, "string", 42]) {
        const fileSystem = new FakeFileSystem()
        const { lock, lockPath } = setup({ fileSystem })
        fileSystem.setFile(lockPath, JSON.stringify(value))
        await assert.rejects(() => lock.tryAcquire("ses_a", "run-a"), OobLockedError)
    }
})

test("release is idempotent and leaves a successor's lock inode untouched", async () => {
    const { fileSystem, lock, lockPath } = setup()
    const handle = await lock.tryAcquire("ses_a", "run-a")
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "run-b" })), 2_000)

    await handle.release()
    await handle.release()
    assert.equal(handle.isHeld(), false)
    assert.equal((JSON.parse(fileSystem.data(lockPath)!) as OobLockMetadata).runId, "run-b")
    assert.equal(fileSystem.mtime(lockPath), 2_000)
})

test("release is a no-op when the lock path already disappeared", async () => {
    const { fileSystem, lock, lockPath } = setup()
    const handle = await lock.tryAcquire("ses_a", "run-a")
    await fileSystem.unlink(lockPath)

    await handle.release()
    assert.equal(handle.isHeld(), false)
})

test("release swallows filesystem failures so it cannot mask a run result", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath } = setup({ fileSystem })
    const handle = await lock.tryAcquire("ses_a", "run-a")
    fileSystem.renameErrorFor.set(lockPath, errno("EACCES"))

    await handle.release()
    assert.equal(handle.isHeld(), false)
    assert.equal(fileSystem.paths.has(lockPath), true)
})

test("release fails closed when fstat cannot prove the owned inode", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath } = setup({ fileSystem })
    const handle = await lock.tryAcquire("ses_a", "run-a")
    fileSystem.handleStatErrorFor.set(lockPath, errno("EIO"))

    await handle.release()
    assert.equal(handle.isHeld(), false)
    assert.equal(fileSystem.paths.has(lockPath), true)
})

test("release swallows an ENOENT unlink race", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock } = setup({ fileSystem })
    const handle = await lock.tryAcquire("ses_a", "run-a")
    fileSystem.unlinkErrorOnce = errno("ENOENT")

    await handle.release()
    assert.equal(handle.isHeld(), false)
})

test("release warns when the reclaim mutex stays busy", async () => {
    const fileSystem = new FakeFileSystem()
    const warnings: string[] = []
    const { lock, lockPath } = setup({
        fileSystem,
        onWarning: (message) => warnings.push(message),
    })
    const handle = await lock.tryAcquire("ses_a", "run-a")
    fileSystem.setFile(`${lockPath}.reclaim`, "busy")

    await handle.release()
    assert.equal(handle.isHeld(), false)
    assert.equal(fileSystem.paths.has(lockPath), true)
    assert.equal(warnings.length, 1)
    assert.match(warnings[0]!, /reclaim mutex stayed busy/)
})

test("release stays quiet when the mutex is busy and no warning sink is configured", async () => {
    const { fileSystem, lock, lockPath } = setup()
    const handle = await lock.tryAcquire("ses_a", "run-a")
    fileSystem.setFile(`${lockPath}.reclaim`, "busy")

    await handle.release()
    assert.equal(fileSystem.paths.has(lockPath), true)
})

test("release swallows a failing mutex stat and a failing close", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath } = setup({ fileSystem })
    const handle = await lock.tryAcquire("ses_a", "run-a")
    fileSystem.statError = errno("EIO")
    fileSystem.closeError = errno("EIO")

    await handle.release()
    assert.equal(fileSystem.paths.has(lockPath), true)
})

test("heartbeat advances the owned inode mtime and keeps the path fresh", async () => {
    const { fileSystem, time, lock, lockPath } = setup()
    const handle = await lock.tryAcquire("ses_a", "run-a")
    time.advance(500)

    assert.equal(await handle.heartbeat(), true)
    assert.equal(handle.metadata.heartbeatAt, 1_500)
    assert.equal(fileSystem.mtime(lockPath), 1_500)
    assert.equal(fileSystem.data(lockPath)!.includes('"heartbeatAt":1000'), true)

    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "run-b" })))
    assert.equal(await handle.heartbeat(), false)
    assert.equal(handle.isHeld(), false)
    assert.equal(await handle.heartbeat(), false)

    await handle.release()
})

test("heartbeat surfaces futimes failures", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock } = setup({ fileSystem })
    const handle = await lock.tryAcquire("ses_a", "run-a")
    fileSystem.futimesError = errno("EIO")

    await assert.rejects(() => handle.heartbeat(), /EIO/)
    assert.equal(handle.isHeld(), true)
})

test("heartbeat reports loss when the path is replaced during its update", async () => {
    const { fileSystem, time, lock, lockPath } = setup()
    const handle = await lock.tryAcquire("ses_a", "run-a")
    time.advance(500)
    let replaced = false
    fileSystem.beforeFutimes = () => {
        if (!replaced) {
            replaced = true
            fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "run-b" })), 2_000)
        }
    }

    assert.equal(await handle.heartbeat(), false)
    assert.equal(handle.isHeld(), false)
    assert.equal((JSON.parse(fileSystem.data(lockPath)!) as OobLockMetadata).runId, "run-b")
    assert.equal(fileSystem.mtime(lockPath), 2_000)
})

test("freshFor admits exactly at the lease boundary and rejects one millisecond past it", async () => {
    const time = clock(1_000)
    const { lock } = setup({ time, leaseMs: 1_000 })
    const handle = await lock.tryAcquire("ses_a", "run-a")

    time.advance(1_000)
    assert.equal(handle.freshFor(0), true, "the stale check is strict")
    assert.equal(handle.leaseRemainingMs(), 0)

    time.advance(1)
    assert.equal(handle.freshFor(0), false)
    assert.equal(handle.freshFor(-1), false, "a stale handle is fresh for nothing")
    assert.equal(handle.leaseRemainingMs(), 0)
})

test("renew advances the owned inode mtime and requires the window to fit", async () => {
    const time = clock(1_000)
    const { fileSystem, lock, lockPath } = setup({ time, leaseMs: 1_000 })
    const handle = await lock.tryAcquire("ses_a", "run-a")
    time.advance(500)

    assert.equal(await handle.renew(1_000), true)
    assert.equal(handle.metadata.heartbeatAt, 1_500)
    assert.equal(fileSystem.mtime(lockPath), 1_500)
    assert.equal(handle.freshFor(1_000), true)
})

test("renew fails closed when the requested window cannot be covered", async () => {
    const time = clock(1_000)
    const { fileSystem, lock, lockPath } = setup({ time, leaseMs: 1_000 })
    const handle = await lock.tryAcquire("ses_a", "run-a")

    assert.equal(await handle.renew(1_001), false)
    assert.equal(handle.metadata.heartbeatAt, 1_000)
    assert.equal(fileSystem.mtime(lockPath), 1_000)
})

test("renew fails when the reclaim mutex stays busy instead of accepting a cached heartbeat", async () => {
    const { fileSystem, lock, mutexPath } = setup()
    const handle = await lock.tryAcquire("ses_a", "run-a")
    fileSystem.setFile(mutexPath, "busy")

    assert.equal(await handle.heartbeat(), true, "heartbeat does not need the mutex")
    assert.equal(await handle.renew(1), false, "admission renewal is strict")
    assert.equal(handle.metadata.heartbeatAt, 1_000)
    assert.equal(handle.isHeld(), true)
})

test("renew fails once the handle is released", async () => {
    const { lock } = setup()
    const handle = await lock.tryAcquire("ses_a", "run-a")
    await handle.release()

    assert.equal(await handle.renew(1), false)
    assert.equal(handle.freshFor(0), false, "a released handle is never fresh")
})

test("renew fails when a successor replaced the lock path inode", async () => {
    const time = clock(1_000)
    const { fileSystem, lock, lockPath } = setup({ time })
    const handle = await lock.tryAcquire("ses_a", "run-a")
    fileSystem.setFile(
        lockPath,
        JSON.stringify(metadata({ runId: "other", hostname: "host-b" })),
        1_000,
    )

    assert.equal(await handle.renew(1), false)
    assert.equal(handle.isHeld(), false)
})

test("renew refuses an already-aborted signal without touching either inode", async () => {
    const { fileSystem, lock, lockPath } = setup()
    const handle = await lock.tryAcquire("ses_a", "run-a")
    const stored = fileSystem.data(lockPath)
    const storedMtime = fileSystem.mtime(lockPath)
    const controller = new AbortController()
    controller.abort()

    assert.equal(await handle.renew(1, controller.signal), false)
    assert.equal(fileSystem.data(lockPath), stored)
    assert.equal(fileSystem.mtime(lockPath), storedMtime)
    assert.equal(fileSystem.counts.futimes, 0)
})

test("abort during the mutex read leaves both files unmutated and releases once", async () => {
    const { fileSystem, lock, lockPath, mutexPath } = setup()
    const handle = await lock.tryAcquire("ses_a", "run-a")
    const stored = fileSystem.data(lockPath)
    const storedMtime = fileSystem.mtime(lockPath)
    const controller = new AbortController()
    let released = 0
    const rename = fileSystem.rename.bind(fileSystem)
    fileSystem.rename = async (from: string, to: string) => {
        if (from === mutexPath) released += 1
        return rename(from, to)
    }
    fileSystem.onStat = (path) => {
        if (path === lockPath) controller.abort()
    }

    assert.equal(await handle.renew(1, controller.signal), false)
    assert.equal(fileSystem.data(lockPath), stored)
    assert.equal(fileSystem.mtime(lockPath), storedMtime)
    assert.equal(fileSystem.counts.futimes, 0)
    assert.equal(released, 1, "the mutex is released exactly once")
    assert.equal(fileSystem.paths.has(mutexPath), false)
})

test("renew reports false when the caller aborts after the heartbeat update", async () => {
    const { fileSystem, time, lock, lockPath } = setup()
    const handle = await lock.tryAcquire("ses_a", "run-a")
    const controller = new AbortController()
    time.advance(500)
    fileSystem.afterFutimes = (path) => {
        if (path === lockPath) controller.abort()
    }

    assert.equal(await handle.renew(1, controller.signal), false)
    assert.equal(handle.metadata.heartbeatAt, 1_500)
    assert.equal(handle.isHeld(), true)
})

test("renew measures the lease remaining after the heartbeat was written", async () => {
    const time = clock(1_000)
    const { fileSystem, lock } = setup({ time, leaseMs: 1_000 })
    const handle = await lock.tryAcquire("ses_a", "run-a")
    // The process is paused after the write: 900ms pass before the refresh
    // settles, leaving only 100ms of the written lease.
    fileSystem.afterFutimes = () => {
        time.advance(900)
    }

    assert.equal(await handle.renew(500), false)
    assert.equal(handle.metadata.heartbeatAt, 1_000)
    assert.equal(handle.isHeld(), true)
})

test("renew rejects a lease that expired to a negative remainder during the write", async () => {
    const time = clock(1_000)
    const { fileSystem, lock } = setup({ time, leaseMs: 1_000 })
    const handle = await lock.tryAcquire("ses_a", "run-a")
    fileSystem.afterFutimes = () => {
        time.advance(1_100)
    }

    assert.equal(await handle.renew(0), false)
    assert.equal(handle.isHeld(), true)
})

test("renew accepts an unaborted signal", async () => {
    const { lock } = setup()
    const handle = await lock.tryAcquire("ses_a", "run-a")

    assert.equal(await handle.renew(1, new AbortController().signal), true)
})

test("a displaced renewer cannot mutate a successor's lock or mutex", async () => {
    const { fileSystem, lock, lockPath, mutexPath } = setup()
    const handle = await lock.tryAcquire("ses_a", "run-a")
    const ownerInode = fileSystem.inode(lockPath)!
    const successorLock = JSON.stringify(metadata({ runId: "run-b", pid: 2 }))
    const successorMutex = JSON.stringify(metadata({ runId: "run-b", pid: 2 }))
    let replaced = false
    fileSystem.beforeFutimes = (path, ino) => {
        if (path === lockPath && ino === ownerInode && !replaced) {
            replaced = true
            // Successor generation is really present while A is paused after
            // its final proof and before its mutating syscall.
            fileSystem.setFile(lockPath, successorLock, 2_000)
            fileSystem.setFile(mutexPath, successorMutex, 2_000)
        }
    }

    assert.equal(await handle.renew(1), false, "a displaced renewer is not admitted")
    assert.equal(replaced, true)
    assert.equal(fileSystem.data(lockPath), successorLock)
    assert.equal(fileSystem.mtime(lockPath), 2_000)
    assert.equal(fileSystem.data(mutexPath), successorMutex)
    assert.equal(fileSystem.mtime(mutexPath), 2_000)
    assert.equal(fileSystem.paths.has(mutexPath), true, "the successor's mutex survives")
    assert.equal(fileSystem.inode(lockPath), fileSystem.paths.get(lockPath))
})

test("a heartbeat after the lock was replaced only updates its own orphaned inode", async () => {
    const { fileSystem, time, lock, lockPath } = setup()
    const handle = await lock.tryAcquire("ses_a", "run-a")
    const ownerInode = fileSystem.inode(lockPath)!
    const successor = JSON.stringify(metadata({ runId: "run-b", pid: 2 }))
    time.advance(500)
    let replaced = false
    fileSystem.beforeFutimes = (path, ino) => {
        if (path === lockPath && ino === ownerInode && !replaced) {
            replaced = true
            fileSystem.setFile(lockPath, successor, 2_000)
        }
    }

    assert.equal(await handle.heartbeat(), false)
    assert.equal(fileSystem.data(lockPath), successor)
    assert.equal(fileSystem.mtime(lockPath), 2_000)
    assert.equal(fileSystem.inodes.get(ownerInode)!.mtimeMs, 1_500)
    assert.equal(handle.metadata.heartbeatAt, 1_500)
})

test("release with the path naming a successor inode does not unlink it and closes", async () => {
    const { fileSystem, lock, lockPath } = setup()
    const handle = await lock.tryAcquire("ses_a", "run-a")
    const ownerInode = fileSystem.inode(lockPath)!
    const successor = JSON.stringify(metadata({ runId: "run-b", pid: 2 }))
    fileSystem.setFile(lockPath, successor, 2_000)

    await handle.release()
    assert.equal(fileSystem.data(lockPath), successor)
    assert.equal(fileSystem.mtime(lockPath), 2_000)
    assert.equal(fileSystem.inodes.get(ownerInode)!.closed, true)
    assert.equal(handle.isHeld(), false)
})

test("release re-verifies the moved inode and keeps a successor installed before the rename", async () => {
    const { fileSystem, lock, lockPath } = setup()
    const handle = await lock.tryAcquire("ses_a", "run-a")
    const successor = JSON.stringify(metadata({ runId: "run-b", pid: 2 }))
    let successorInode: number | undefined
    fileSystem.beforeRename = (from) => {
        if (from === lockPath) {
            successorInode = fileSystem.setFile(lockPath, successor, 2_000)
        }
    }

    await handle.release()
    assert.equal(fileSystem.data(lockPath), successor)
    assert.equal(fileSystem.mtime(lockPath), 2_000)
    assert.equal(fileSystem.inode(lockPath), successorInode)
    assert.equal(handle.isHeld(), false)
})

test("release fails closed when the path vanishes before the atomic detach", async () => {
    const { fileSystem, lock, lockPath } = setup()
    const handle = await lock.tryAcquire("ses_a", "run-a")
    fileSystem.beforeRename = (from) => {
        if (from === lockPath) fileSystem.paths.delete(lockPath)
    }

    await handle.release()
    assert.equal(fileSystem.paths.has(lockPath), false)
    assert.equal(handle.isHeld(), false)
})

test("renew never admits after the mutex is taken over", async () => {
    const { fileSystem, lock, lockPath, mutexPath } = setup()
    const handle = await lock.tryAcquire("ses_a", "run-a")
    const stored = fileSystem.data(lockPath)
    fileSystem.onStat = (path) => {
        if (path === mutexPath) {
            fileSystem.setFile(mutexPath, JSON.stringify(metadata({ runId: "run-b", pid: 2 })))
        }
    }

    assert.equal(await handle.renew(1), false)
    assert.equal(fileSystem.data(lockPath), stored)
    assert.equal(
        (JSON.parse(fileSystem.data(mutexPath)!) as OobLockMetadata).runId,
        "run-b",
        "a mutex this process no longer owns is left in place",
    )
})

test("renew never admits when the mutex mtime changed under the same inode", async () => {
    const { fileSystem, time, lock, lockPath, mutexPath } = setup({
        time: clock(1_000),
        mutexLeaseMs: 5_000,
    })
    const handle = await lock.tryAcquire("ses_a", "run-a")
    const stored = fileSystem.data(lockPath)
    fileSystem.onStat = (path) => {
        if (path === mutexPath) fileSystem.touch(mutexPath, time.now() + 1)
    }

    assert.equal(await handle.renew(1), false)
    assert.equal(fileSystem.data(lockPath), stored)
})

test("renew never admits when the mutex lease expired during the lock read", async () => {
    const time = clock(1_000)
    const { fileSystem, lock, lockPath } = setup({ time, leaseMs: 60_000, mutexLeaseMs: 1_000 })
    const handle = await lock.tryAcquire("ses_a", "run-a")
    fileSystem.onStat = (path) => {
        if (path === lockPath) time.advance(1_100)
    }

    assert.equal(await handle.renew(1), false)
})

test("renew never admits when the mutex vanished during the lock read", async () => {
    const { fileSystem, lock, lockPath, mutexPath } = setup()
    const handle = await lock.tryAcquire("ses_a", "run-a")
    fileSystem.onStat = (path) => {
        if (path === lockPath) {
            fileSystem.paths.delete(mutexPath)
        }
    }

    assert.equal(await handle.renew(1), false)
})

test("renew refuses admission when a successor mutex displaced its own", async () => {
    const { fileSystem, lock, mutexPath } = setup()
    const handle = await lock.tryAcquire("ses_a", "run-a")
    const successorMutex = JSON.stringify(metadata({ runId: "run-b", pid: 2 }))
    fileSystem.afterFutimes = () => {
        fileSystem.setFile(mutexPath, successorMutex, 2_000)
    }

    assert.equal(await handle.renew(1), false, "a displaced guard cannot prove the exit")
    assert.equal(fileSystem.data(mutexPath), successorMutex)
    assert.equal(fileSystem.mtime(mutexPath), 2_000)
})

test("leaveMutex keeps a same-inode mutex whose mtime was advanced", async () => {
    const { fileSystem, time, lock, mutexPath } = setup({ mutexLeaseMs: 5_000 })
    const handle = await lock.tryAcquire("ses_a", "run-a")
    let mutexStats = 0
    fileSystem.onStat = (path) => {
        if (path === mutexPath) {
            mutexStats += 1
            // Only mutate while the leaveMutex check runs; the ownership
            // proof must still see the generation the refresh acquired.
            if (mutexStats === 2) fileSystem.touch(mutexPath, time.now() + 99)
        }
    }

    assert.equal(await handle.renew(1), false, "a changed guard is an unproven exit")
    assert.equal(fileSystem.paths.has(mutexPath), true)
})

test("renew refuses a guard retimed after the initial leaveMutex stat", async () => {
    const { fileSystem, time, lock, mutexPath } = setup({ mutexLeaseMs: 5_000 })
    const handle = await lock.tryAcquire("ses_a", "run-a")
    const claimPath = `${mutexPath}.stale-run-a`
    fileSystem.beforeRename = (from) => {
        // The generation is retimed after leaveMutex accepted the canonical
        // stat but before the atomic detach. Same inode, different generation.
        if (from === mutexPath) fileSystem.touch(mutexPath, time.now() + 5)
    }

    assert.equal(await handle.renew(1), false, "a retimed guard is an unproven exit")
    assert.equal(fileSystem.data(mutexPath), JSON.stringify(metadata()), "the guard is restored")
    assert.equal(fileSystem.data(claimPath), JSON.stringify(metadata()), "the claim is kept")
})

test("renew refuses an unproven exit when the guard claim vanishes at the final unlink", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, mutexPath } = setup({ fileSystem })
    const handle = await lock.tryAcquire("ses_a", "run-a")
    const claimPath = `${mutexPath}.stale-run-a`
    const unlink = fileSystem.unlink.bind(fileSystem)
    let vanished = false
    fileSystem.unlink = async (path: string) => {
        if (path === claimPath && !vanished) {
            vanished = true
            // The claim disappears between the final proof and the unlink.
            fileSystem.paths.delete(path)
            throw errno("ENOENT")
        }
        return unlink(path)
    }

    assert.equal(await handle.renew(1), false, "a vanished claim is not an observed removal")
    assert.equal(fileSystem.paths.has(claimPath), false)
    await assert.rejects(
        () => lock.tryAcquire("ses_a", "run-c"),
        (error: unknown) =>
            error instanceof OobLockedError && /already running/.test(error.message),
    )
})

test("leaveMutex refuses strict renewal when its detached guard cannot be unlinked", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, mutexPath } = setup({ fileSystem })
    const handle = await lock.tryAcquire("ses_a", "run-a")
    const claimPath = `${mutexPath}.stale-run-a`
    fileSystem.unlinkErrorFor.set(claimPath, errno("EACCES"))

    assert.equal(await handle.renew(1), false, "an unresolved guard cleanup is not admission")
    assert.equal(fileSystem.paths.has(mutexPath), false, "the guard was detached")
    assert.equal(fileSystem.paths.has(claimPath), true, "the failed claim is never discarded")
})

test("renew refuses admission when a detacher moves its guard into a live claim", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, mutexPath } = setup({ fileSystem })
    const handle = await lock.tryAcquire("ses_a", "run-a")
    const claimPath = `${mutexPath}.stale-detacher`
    fileSystem.afterFutimes = (path) => {
        if (path !== handle.lockPath) return
        // The guard is detached after the refresh's ownership proof and before
        // the critical section closes; the claim still names this live owner.
        const ino = fileSystem.inode(mutexPath)!
        fileSystem.paths.delete(mutexPath)
        fileSystem.paths.set(claimPath, ino)
    }

    assert.equal(await handle.renew(1), false, "a detached guard cannot prove the exit")
    assert.equal(fileSystem.paths.has(claimPath), true, "the live claim is never discarded")
    await assert.rejects(
        () => lock.tryAcquire("ses_a", "run-c"),
        (error: unknown) => error instanceof OobLockedError,
    )
})

test("retries acquisition when a failed create finds the lock gone", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath } = setup({ fileSystem })
    fileSystem.openErrorOnce = errno("EEXIST")

    const handle = await lock.tryAcquire("ses_a", "run-a")
    assert.equal(handle.isHeld(), true)
    assert.equal(fileSystem.paths.has(lockPath), true)
})

test("recovers when the lock disappears between stat and read", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath } = setup({ fileSystem })
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))
    let first = true
    fileSystem.afterStat = (path) => {
        if (path === lockPath && first) {
            first = false
            fileSystem.paths.delete(lockPath)
        }
    }

    const handle = await lock.tryAcquire("ses_a", "run-a")
    assert.equal(handle.isHeld(), true)
})

test("treats a vanished mutex between create and inspect as contention", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath, mutexPath } = setup({
        fileSystem,
        isProcessAlive: (pid) => pid !== 42,
    })
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))
    fileSystem.openErrorFor.set(mutexPath, errno("EEXIST"))

    await assert.rejects(
        () => lock.tryAcquire("ses_a", "run-a"),
        (error: unknown) =>
            error instanceof OobLockedError && /Could not acquire/.test(error.message),
    )
    assert.equal(fileSystem.paths.has(mutexPath), false)
})

test("aborts a renewal during mutex stale inspection before removal", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath, mutexPath } = setup({
        fileSystem,
        isProcessAlive: (pid) => pid !== 42,
    })
    const handle = await lock.tryAcquire("ses_a", "run-a")
    fileSystem.setFile(
        mutexPath,
        JSON.stringify(metadata({ runId: "crashed", pid: 42, hostname: "host-a" })),
        0,
    )
    const controller = new AbortController()
    fileSystem.onRead = (path) => {
        if (path === mutexPath) controller.abort()
    }

    assert.equal(await handle.renew(1, controller.signal), false)
    assert.equal(fileSystem.paths.has(mutexPath), true, "aborted recovery removes nothing")
})

test("aborts a renewal immediately after acquiring the reclaim mutex", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, mutexPath } = setup({ fileSystem })
    const handle = await lock.tryAcquire("ses_a", "run-a")
    const controller = new AbortController()
    fileSystem.onOpen = (path) => {
        if (path === mutexPath) controller.abort()
    }

    assert.equal(await handle.renew(1, controller.signal), false)
    assert.equal(fileSystem.paths.has(mutexPath), false, "the acquired mutex is released")
})

test("aborts a renewal after the mutex metadata write and releases the mutex once", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath, mutexPath } = setup({ fileSystem })
    const handle = await lock.tryAcquire("ses_a", "run-a")
    const stored = fileSystem.data(lockPath)
    const controller = new AbortController()
    fileSystem.onWrite = (path) => {
        if (path === mutexPath) controller.abort()
    }

    assert.equal(await handle.renew(1, controller.signal), false)
    assert.equal(fileSystem.paths.has(mutexPath), false, "the acquired mutex is released")
    assert.equal(fileSystem.data(lockPath), stored)
    assert.equal(fileSystem.counts.futimes, 0)
})

test("aborts a renewal after the mutex proof and before futimes", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, mutexPath } = setup({ fileSystem })
    const handle = await lock.tryAcquire("ses_a", "run-a")
    const controller = new AbortController()
    fileSystem.onStat = (path) => {
        if (path === mutexPath) controller.abort()
    }

    assert.equal(await handle.renew(1, controller.signal), false)
    assert.equal(fileSystem.counts.futimes, 0)
})

test("aborts a busy mutex retry loop between attempts", async () => {
    const fileSystem = new FakeFileSystem()
    const controller = new AbortController()
    const { lock, mutexPath } = setup({
        fileSystem,
        sleep: async () => {
            controller.abort()
        },
    })
    const handle = await lock.tryAcquire("ses_a", "run-a")
    fileSystem.setFile(mutexPath, "busy")

    assert.equal(await handle.renew(1, controller.signal), false)
})

test("aborts before the metadata write of a newly created mutex and removes it", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath, mutexPath } = setup({ fileSystem })
    const handle = await lock.tryAcquire("ses_a", "run-a")
    const stored = fileSystem.data(lockPath)
    const storedMtime = fileSystem.mtime(lockPath)
    const writes = fileSystem.counts.write
    const controller = new AbortController()
    fileSystem.onOpen = (path) => {
        if (path === mutexPath) controller.abort()
    }

    assert.equal(await handle.renew(1, controller.signal), false)
    assert.equal(fileSystem.paths.has(mutexPath), false, "the abandoned mutex is discarded")
    assert.equal(fileSystem.data(lockPath), stored)
    assert.equal(fileSystem.mtime(lockPath), storedMtime)
    assert.equal(fileSystem.counts.write, writes, "no metadata was written")
    assert.equal(fileSystem.counts.futimes, 0)
})

test("abort during the final stale-mutex stat removes nothing and releases once", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath, mutexPath } = setup({
        fileSystem,
        isProcessAlive: (pid) => pid !== 42,
    })
    const handle = await lock.tryAcquire("ses_a", "run-a")
    const stored = fileSystem.data(lockPath)
    const storedMtime = fileSystem.mtime(lockPath)
    const writes = fileSystem.counts.write
    const mutex = JSON.stringify(metadata({ runId: "crashed", pid: 42, hostname: "host-a" }))
    fileSystem.setFile(mutexPath, mutex, 1_000)
    const controller = new AbortController()
    fileSystem.beforeRename = (from) => {
        if (from === mutexPath) controller.abort()
    }

    assert.equal(await handle.renew(1, controller.signal), false)
    assert.equal(fileSystem.data(mutexPath), mutex, "the stale mutex is left in place")
    assert.equal(fileSystem.mtime(mutexPath), 1_000)
    assert.equal(fileSystem.data(lockPath), stored)
    assert.equal(fileSystem.mtime(lockPath), storedMtime)
    assert.equal(fileSystem.counts.write, writes, "no metadata was written")
    assert.equal(fileSystem.counts.futimes, 0)

    let lockClaims = 0
    const rename = fileSystem.rename.bind(fileSystem)
    fileSystem.rename = async (from: string, to: string) => {
        if (from === lockPath) lockClaims += 1
        return rename(from, to)
    }
    await handle.release()
    assert.equal(lockClaims, 1, "the owned lock is released exactly once")
    assert.equal(fileSystem.paths.has(lockPath), false)
    assert.equal(fileSystem.paths.has(mutexPath), false)
})

test("reclaim retries when the stale lock vanished before inspection", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath, mutexPath } = setup({
        fileSystem,
        isProcessAlive: (pid) => pid !== 42,
    })
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))
    fileSystem.setFile(
        mutexPath,
        JSON.stringify(metadata({ runId: "crashed", pid: 42, hostname: "host-a" })),
        0,
    )
    fileSystem.onRead = (path) => {
        if (path === mutexPath) fileSystem.paths.delete(lockPath)
    }

    const handle = await lock.tryAcquire("ses_a", "run-a")
    assert.equal(handle.isHeld(), true)
})

test("a failed guard cleanup after a stale reclaim refuses admission instead of retrying", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath } = setup({
        fileSystem,
        isProcessAlive: (pid) => pid !== 42,
    })
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))
    let staleLockRemoved = false
    fileSystem.onUnlink = (path) => {
        if (path.startsWith(`${lockPath}.stale-`)) {
            staleLockRemoved = true
            // The stale lock is gone; the guard stat now fails, so the section
            // cannot be proven closed before the caller retries.
            fileSystem.statErrorOnce = errno("EIO")
        }
    }

    await assert.rejects(
        () => lock.tryAcquire("ses_a", "run-a"),
        (error: unknown) =>
            error instanceof OobLockedError && /guard could not be resolved/.test(error.message),
    )
    assert.equal(staleLockRemoved, true, "the stale lock was removed before cleanup failed")
    assert.equal(fileSystem.paths.has(lockPath), false, "no new lock was installed")
})

test("reclaim fails closed when fresh invalid metadata appears under the mutex", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath, mutexPath } = setup({
        fileSystem,
        isProcessAlive: (pid) => pid !== 42,
    })
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))
    fileSystem.setFile(
        mutexPath,
        JSON.stringify(metadata({ runId: "crashed", pid: 42, hostname: "host-a" })),
        0,
    )
    fileSystem.onRead = (path) => {
        if (path === mutexPath) fileSystem.setFile(lockPath, "{not json", 1_000)
    }

    await assert.rejects(
        () => lock.tryAcquire("ses_a", "run-a"),
        (error: unknown) =>
            error instanceof OobLockedError && /invalid metadata/.test(error.message),
    )
})

test("reclaim reports a live but lease-expired owner that appears under the mutex", async () => {
    const fileSystem = new FakeFileSystem()
    const time = clock(10_000)
    const { lock, lockPath, mutexPath } = setup({
        fileSystem,
        time,
        leaseMs: 1_000,
        isProcessAlive: (pid) => pid !== 42,
    })
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))
    fileSystem.setFile(
        mutexPath,
        JSON.stringify(metadata({ runId: "crashed", pid: 42, hostname: "host-a" })),
        0,
    )
    fileSystem.onRead = (path) => {
        if (path === mutexPath) {
            fileSystem.setFile(
                lockPath,
                JSON.stringify(metadata({ runId: "holder", pid: 999, hostname: "host-a" })),
                1_000,
            )
        }
    }

    await assert.rejects(
        () => lock.tryAcquire("ses_a", "run-a"),
        (error: unknown) =>
            error instanceof OobLockedError &&
            error.holder?.runId === "holder" &&
            /still alive/.test(error.message),
    )
})

test("reclaim fails closed when a live lock appears under the mutex", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath, mutexPath } = setup({
        fileSystem,
        isProcessAlive: (pid) => pid !== 42,
    })
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))
    fileSystem.setFile(
        mutexPath,
        JSON.stringify(metadata({ runId: "crashed", pid: 42, hostname: "host-a" })),
        0,
    )
    fileSystem.onRead = (path) => {
        if (path === mutexPath) {
            fileSystem.setFile(
                lockPath,
                JSON.stringify(metadata({ runId: "holder", pid: 1, hostname: "host-b" })),
                1_000,
            )
        }
    }

    await assert.rejects(
        () => lock.tryAcquire("ses_a", "run-a"),
        (error: unknown) => error instanceof OobLockedError && error.holder?.runId === "holder",
    )
})

test("retries and acquires when the dead lock vanishes before the atomic detach", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath } = setup({ fileSystem, isProcessAlive: (pid) => pid !== 42 })
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))
    fileSystem.beforeRename = (from) => {
        if (from === lockPath) fileSystem.paths.delete(lockPath)
    }

    const handle = await lock.tryAcquire("ses_a", "run-a")
    assert.equal(handle.isHeld(), true)
    assert.equal((JSON.parse(fileSystem.data(lockPath)!) as OobLockMetadata).runId, "run-a")
})

test("reclaim swallows an ENOENT lock unlink race", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath } = setup({ fileSystem, isProcessAlive: (pid) => pid !== 42 })
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))
    fileSystem.unlinkErrorOnce = errno("ENOENT")

    const handle = await lock.tryAcquire("ses_a", "run-a")
    assert.equal(handle.isHeld(), true)
})

test("reclaim propagates an unexpected lock detach failure", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath } = setup({ fileSystem, isProcessAlive: (pid) => pid !== 42 })
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))
    fileSystem.renameErrorFor.set(lockPath, errno("EIO"))

    await assert.rejects(() => lock.tryAcquire("ses_a", "run-a"), /EIO/)
})

test("default retry delay is used when the mutex stays busy", async () => {
    const fileSystem = new FakeFileSystem()
    const warnings: string[] = []
    const lock = createOobSessionLock({
        directory: "/locks",
        fileSystem,
        now: () => 1_000,
        pid: () => 999,
        hostname: () => "host-a",
        leaseMs: 1_000,
        isProcessAlive: () => true,
        onWarning: (message) => warnings.push(message),
    })
    const lockPath = join("/locks", "ses_a.lock")
    const handle = await lock.tryAcquire("ses_a", "run-a")
    fileSystem.setFile(`${lockPath}.reclaim`, "busy")

    await handle.release()
    assert.equal(handle.isHeld(), false)
    assert.equal(fileSystem.paths.has(lockPath), true)
    assert.equal(warnings.length, 1)
    assert.match(warnings[0]!, /reclaim mutex stayed busy/)
})

test("gives up after the bounded acquire attempts", async () => {
    const fileSystem = new FakeFileSystem()
    fileSystem.openError = errno("EEXIST")
    const { lock } = setup({ fileSystem })

    await assert.rejects(
        () => lock.tryAcquire("ses_a", "run-a"),
        (error: unknown) => {
            assert.ok(error instanceof OobLockedError)
            assert.match(error.message, /Could not acquire/)
            return true
        },
    )
})

test("propagates unexpected read and open failures", async () => {
    const readFileSystem = new FakeFileSystem()
    readFileSystem.setFile(join("/locks", "ses_a.lock"), "stale")
    readFileSystem.openErrorOnce = errno("EEXIST")
    readFileSystem.readError = errno("EIO")
    const reader = setup({ fileSystem: readFileSystem }).lock
    await assert.rejects(() => reader.tryAcquire("ses_a", "run-a"), /EIO/)

    const openFileSystem = new FakeFileSystem()
    openFileSystem.openError = errno("EIO")
    const opener = setup({ fileSystem: openFileSystem }).lock
    await assert.rejects(() => opener.tryAcquire("ses_a", "run-a"), /EIO/)
})

test("propagates a non-error filesystem failure", async () => {
    const fileSystem = new FakeFileSystem()
    fileSystem.open = async () => {
        throw "boom"
    }
    const { lock } = setup({ fileSystem })

    let caught: unknown
    try {
        await lock.tryAcquire("ses_a", "run-a")
    } catch (error) {
        caught = error
    }
    assert.equal(caught, "boom")
})

test("discards a partial lock when the metadata write fails", async () => {
    const fileSystem = new FakeFileSystem()
    fileSystem.writeError = errno("EIO")
    const { lock, lockPath } = setup({ fileSystem })

    await assert.rejects(() => lock.tryAcquire("ses_a", "run-a"), /EIO/)
    assert.equal(fileSystem.paths.has(lockPath), false)
})

test("leaves a partial lock when fstat also fails after a write failure", async () => {
    const fileSystem = new FakeFileSystem()
    fileSystem.writeError = errno("EIO")
    fileSystem.handleStatError = errno("EIO")
    const { lock, lockPath } = setup({ fileSystem })

    await assert.rejects(() => lock.tryAcquire("ses_a", "run-a"), /EIO/)
    assert.equal(fileSystem.paths.has(lockPath), true)
})

test("keeps a successor's file when discarding a partial lock", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath } = setup({ fileSystem })
    fileSystem.handleStatErrorOnce = errno("EIO")
    const successor = JSON.stringify(metadata({ runId: "run-b" }))
    fileSystem.onWrite = () => {
        fileSystem.setFile(lockPath, successor)
    }

    await assert.rejects(() => lock.tryAcquire("ses_a", "run-a"), /EIO/)
    assert.equal(fileSystem.data(lockPath), successor)
})

test("keeps a same-inode claim whose published token changed before cleanup", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath } = setup({ fileSystem })
    fileSystem.handleStatErrorOnce = errno("EIO")
    const rewritten = JSON.stringify(metadata({ runId: "run-z" }))
    let claimPath: string | undefined
    fileSystem.beforeRename = (from, to) => {
        if (from !== lockPath) return
        claimPath = to
        // The metadata write succeeded; this claim now carries a token other
        // than the one this create published.
        const ino = fileSystem.inode(lockPath)!
        fileSystem.inodes.get(ino)!.data = rewritten
    }

    await assert.rejects(() => lock.tryAcquire("ses_a", "run-a"), /EIO/)
    assert.notEqual(claimPath, undefined)
    assert.equal(fileSystem.paths.has(claimPath!), true, "a changed token is never unlinked")
    assert.equal(fileSystem.data(claimPath!), rewritten)
    assert.equal(fileSystem.data(lockPath), rewritten)
})

test("a failed unlink while discarding a partial lock keeps the detached claim", async () => {
    const fileSystem = new FakeFileSystem()
    fileSystem.writeError = errno("EIO")
    fileSystem.unlinkError = errno("EACCES")
    const { lock, lockPath } = setup({ fileSystem })

    await assert.rejects(() => lock.tryAcquire("ses_a", "run-a"), /EIO/)
    assert.equal(fileSystem.paths.has(lockPath), false, "the partial lock was detached")
    assert.equal(
        [...fileSystem.paths.keys()].some((path) => path.startsWith(`${lockPath}.stale-`)),
        true,
        "an unverified generation is never discarded",
    )
})

test("an unpublished tokenless successor at cleanup keeps its claim and blocks admission", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath } = setup({ fileSystem })
    fileSystem.writeErrorOnce = errno("EIO")
    let installed = false
    fileSystem.onOpen = (path) => {
        if (path !== lockPath || installed) return
        installed = true
        // Another writer installs an unpublished successor (no owner token)
        // while this process's create is still in flight.
        fileSystem.setFile(lockPath, "")
    }

    await assert.rejects(() => lock.tryAcquire("ses_a", "run-a"), /EIO/)
    const claims = [...fileSystem.paths.keys()].filter((path) =>
        path.startsWith(`${lockPath}.stale-`),
    )
    assert.equal(claims.length, 1, "the tokenless successor's claim is never dropped")
    assert.equal(fileSystem.inode(claims[0]!), fileSystem.inode(lockPath))
    assert.equal(fileSystem.data(claims[0]!), "")
    await assert.rejects(
        () => lock.tryAcquire("ses_a", "run-a"),
        (error: unknown) =>
            error instanceof OobLockedError && /being reclaimed/.test(error.message),
    )
})

test("closes the descriptor and preserves the create error when cleanup stat fails", async () => {
    const fileSystem = new FakeFileSystem()
    fileSystem.writeError = errno("EACCES")
    fileSystem.statError = errno("EIO")
    const { lock } = setup({ fileSystem })

    let caught: unknown
    try {
        await lock.tryAcquire("ses_a", "run-a")
    } catch (error) {
        caught = error
    }
    assert.ok(caught instanceof Error)
    assert.equal((caught as NodeJS.ErrnoException).code, "EACCES")
    assert.equal(fileSystem.counts.close, 1, "the descriptor is closed exactly once")
    assert.equal(fileSystem.counts.open, 1)
})

test("close failures never block acquisition or renewal", async () => {
    const fileSystem = new FakeFileSystem()
    fileSystem.closeError = errno("EIO")
    const { lock } = setup({ fileSystem })
    const handle = await lock.tryAcquire("ses_a", "run-a")

    assert.equal(await handle.renew(1), true)
    await handle.release()
})

test("fails closed while a live foreign mutex exists", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath, mutexPath } = setup({
        fileSystem,
        isProcessAlive: (pid) => pid !== 42,
    })
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))
    fileSystem.setFile(
        mutexPath,
        JSON.stringify(metadata({ runId: "holder", pid: 999, hostname: "host-b" })),
    )

    await assert.rejects(
        () => lock.tryAcquire("ses_a", "run-a"),
        (error: unknown) =>
            error instanceof OobLockedError && /Could not acquire/.test(error.message),
    )
    assert.equal((JSON.parse(fileSystem.data(lockPath)!) as OobLockMetadata).runId, "dead")
    assert.equal(fileSystem.paths.has(mutexPath), true)
})

test("recovers a leaked mutex whose same-host owner pid is dead", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath, mutexPath } = setup({
        fileSystem,
        isProcessAlive: (pid) => pid !== 42,
    })
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))
    fileSystem.setFile(
        mutexPath,
        JSON.stringify(metadata({ runId: "crashed", pid: 42, hostname: "host-a" })),
    )

    const handle = await lock.tryAcquire("ses_a", "run-a")
    assert.equal(handle.isHeld(), true)
    assert.equal((JSON.parse(fileSystem.data(lockPath)!) as OobLockMetadata).runId, "run-a")
    assert.equal(fileSystem.paths.has(mutexPath), false)
})

test("does not remove a live mutex merely because its lease expired", async () => {
    const fileSystem = new FakeFileSystem()
    const time = clock(10_000)
    const { lock, lockPath, mutexPath } = setup({
        fileSystem,
        time,
        leaseMs: 1_000,
        mutexLeaseMs: 1_000,
        isProcessAlive: (pid) => pid !== 42,
    })
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))
    const mutex = JSON.stringify(metadata({ runId: "leaked", pid: 999, hostname: "host-a" }))
    fileSystem.setFile(mutexPath, mutex, 1_000)

    await assert.rejects(
        () => lock.tryAcquire("ses_a", "run-a"),
        (error: unknown) =>
            error instanceof OobLockedError && /Could not acquire/.test(error.message),
    )
    assert.equal(fileSystem.data(mutexPath), mutex)
    assert.equal(fileSystem.paths.has(lockPath), true)
})

test("does not remove an invalid mutex regardless of its age", async () => {
    const fileSystem = new FakeFileSystem()
    const time = clock(10_000)
    const { lock, lockPath, mutexPath } = setup({
        fileSystem,
        time,
        leaseMs: 1_000,
        mutexLeaseMs: 1_000,
        isProcessAlive: (pid) => pid !== 42,
    })
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))
    fileSystem.setFile(mutexPath, "{truncated", 1_000)

    await assert.rejects(
        () => lock.tryAcquire("ses_a", "run-a"),
        (error: unknown) =>
            error instanceof OobLockedError && /Could not acquire/.test(error.message),
    )
    assert.equal(fileSystem.data(mutexPath), "{truncated")
    assert.equal(fileSystem.paths.has(lockPath), true)
})

test("keeps a mutex that a successor installed before stale removal", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath, mutexPath } = setup({
        fileSystem,
        isProcessAlive: (pid) => pid !== 42,
    })
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))
    fileSystem.setFile(
        mutexPath,
        JSON.stringify(metadata({ runId: "crashed", pid: 42, hostname: "host-a" })),
    )
    const successor = JSON.stringify(metadata({ runId: "run-b", pid: 2, hostname: "host-a" }))
    fileSystem.onRead = (path) => {
        if (path === mutexPath) fileSystem.setFile(mutexPath, successor, 2_000)
    }

    await assert.rejects(
        () => lock.tryAcquire("ses_a", "run-a"),
        (error: unknown) =>
            error instanceof OobLockedError && /Could not acquire/.test(error.message),
    )
    assert.equal(fileSystem.data(mutexPath), successor)
})

test("stale mutex removal keeps a successor installed immediately before the detach", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath, mutexPath } = setup({
        fileSystem,
        isProcessAlive: (pid) => pid !== 42,
    })
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))
    fileSystem.setFile(
        mutexPath,
        JSON.stringify(metadata({ runId: "crashed", pid: 42, hostname: "host-a" })),
    )
    const successor = JSON.stringify(metadata({ runId: "run-b", pid: 2, hostname: "host-b" }))
    let successorInode: number | undefined
    fileSystem.beforeRename = (from) => {
        if (from === mutexPath) {
            successorInode = fileSystem.setFile(mutexPath, successor, 2_000)
        }
    }

    await assert.rejects(
        () => lock.tryAcquire("ses_a", "run-a"),
        (error: unknown) =>
            error instanceof OobLockedError && /Could not acquire/.test(error.message),
    )
    assert.equal(fileSystem.data(mutexPath), successor)
    assert.equal(fileSystem.mtime(mutexPath), 2_000)
    assert.equal(fileSystem.inode(mutexPath), successorInode)
    assert.equal(fileSystem.data(lockPath), JSON.stringify(metadata({ runId: "dead", pid: 42 })))
})

test("retries and fails closed when a contender creates a new mutex after stale removal", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath, mutexPath } = setup({
        fileSystem,
        isProcessAlive: (pid) => pid !== 42,
    })
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))
    fileSystem.setFile(
        mutexPath,
        JSON.stringify(metadata({ runId: "crashed", pid: 42, hostname: "host-a" })),
    )
    fileSystem.onRename = (from) => {
        if (from === mutexPath && !fileSystem.paths.has(mutexPath)) {
            fileSystem.setFile(
                mutexPath,
                JSON.stringify(metadata({ runId: "winner", pid: 2, hostname: "host-b" })),
            )
        }
    }

    await assert.rejects(
        () => lock.tryAcquire("ses_a", "run-a"),
        (error: unknown) =>
            error instanceof OobLockedError && /Could not acquire/.test(error.message),
    )
})

test("propagates a stale mutex claim cleanup failure", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath, mutexPath } = setup({
        fileSystem,
        isProcessAlive: (pid) => pid !== 42,
    })
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))
    fileSystem.setFile(
        mutexPath,
        JSON.stringify(metadata({ runId: "crashed", pid: 42, hostname: "host-a" })),
    )
    fileSystem.unlinkErrorFor.set(`${mutexPath}.stale-run-a`, errno("EIO"))

    await assert.rejects(() => lock.tryAcquire("ses_a", "run-a"), /EIO/)
})

test("abort before stale mutex removal leaves the mutex intact and removes nothing", async () => {
    const fileSystem = new FakeFileSystem()
    const time = clock(1_000)
    const { lock, lockPath, mutexPath } = setup({
        fileSystem,
        time,
        leaseMs: 1_000,
        mutexLeaseMs: 1_000,
        isProcessAlive: (pid) => pid !== 42,
    })
    const handle = await lock.tryAcquire("ses_a", "run-a")
    fileSystem.setFile(
        mutexPath,
        JSON.stringify(metadata({ runId: "crashed", pid: 42, hostname: "host-a" })),
        1_000,
    )
    const controller = new AbortController()
    fileSystem.beforeRename = (from) => {
        if (from === mutexPath) controller.abort()
    }

    assert.equal(await handle.renew(1, controller.signal), false)
    assert.equal(
        fileSystem.data(mutexPath),
        JSON.stringify(metadata({ runId: "crashed", pid: 42, hostname: "host-a" })),
    )
    assert.equal(fileSystem.mtime(mutexPath), 1_000)

    await handle.release()
    assert.equal(fileSystem.paths.has(mutexPath), false, "cleanup removes the dead mutex")
    assert.equal(fileSystem.paths.has(lockPath), false)
})

test("reclaiming a lock that a successor replaced before the detach wins, leaving it in place", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath } = setup({
        fileSystem,
        isProcessAlive: (pid) => pid !== 42,
    })
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))
    const successor = JSON.stringify(metadata({ runId: "run-b", pid: 2, hostname: "host-b" }))
    // The successor replaces the dead file immediately before the atomic
    // detach, so the moved inode is not the one that was validated.
    fileSystem.beforeRename = (from) => {
        if (from === lockPath) fileSystem.setFile(lockPath, successor, 2_000)
    }

    await assert.rejects(
        () => lock.tryAcquire("ses_a", "run-a"),
        (error: unknown) =>
            error instanceof OobLockedError &&
            /changed while it was being reclaimed/.test(error.message),
    )
    assert.equal(fileSystem.data(lockPath), successor)
})

test("stale reclaim verifies the moved inode and keeps a successor installed before the detach", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath } = setup({
        fileSystem,
        isProcessAlive: (pid) => pid !== 42,
    })
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))
    const successor = JSON.stringify(metadata({ runId: "run-b", pid: 2, hostname: "host-b" }))
    let successorInode: number | undefined
    fileSystem.beforeRename = (from) => {
        if (from === lockPath) {
            successorInode = fileSystem.setFile(lockPath, successor, 2_000)
        }
    }

    await assert.rejects(
        () => lock.tryAcquire("ses_a", "run-a"),
        (error: unknown) =>
            error instanceof OobLockedError &&
            /changed while it was being reclaimed/.test(error.message),
    )
    assert.equal(fileSystem.data(lockPath), successor)
    assert.equal(fileSystem.mtime(lockPath), 2_000)
    assert.equal(fileSystem.inode(lockPath), successorInode)
})

test("stale reclaim aborts when the dead pid starts probing alive before the unlink", async () => {
    const fileSystem = new FakeFileSystem()
    let probes = 0
    const { lock, lockPath } = setup({
        fileSystem,
        isProcessAlive: () => {
            probes += 1
            return probes > 2
        },
    })
    const stored = JSON.stringify(metadata({ runId: "dead", pid: 42 }))
    fileSystem.setFile(lockPath, stored)

    await assert.rejects(
        () => lock.tryAcquire("ses_a", "run-a"),
        (error: unknown) =>
            error instanceof OobLockedError &&
            /changed while it was being reclaimed/.test(error.message),
    )
    assert.equal(fileSystem.data(lockPath), stored)
    assert.equal(fileSystem.mtime(lockPath), 1_000)
})

test("stale reclaim aborts when the moved file has invalid metadata", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath } = setup({
        fileSystem,
        isProcessAlive: (pid) => pid !== 42,
    })
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))
    fileSystem.beforeRename = (from) => {
        if (from === lockPath) fileSystem.setFile(lockPath, "{broken", 2_000)
    }

    await assert.rejects(
        () => lock.tryAcquire("ses_a", "run-a"),
        (error: unknown) =>
            error instanceof OobLockedError &&
            /changed while it was being reclaimed/.test(error.message),
    )
    assert.equal(fileSystem.data(lockPath), "{broken")
})

test("two contenders cannot both remove the same dead mutex", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath, mutexPath } = setup({
        fileSystem,
        isProcessAlive: (pid) => pid !== 42,
    })
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))
    fileSystem.setFile(
        mutexPath,
        JSON.stringify(metadata({ runId: "crashed", pid: 42, hostname: "host-a" })),
    )

    let winner: OobLockHandle | undefined
    let triggered = false
    fileSystem.beforeRename = async (from) => {
        // A has passed its final dead-owner proof and is about to detach the
        // stale mutex. B runs the whole acquisition from that point.
        if (from === mutexPath && !triggered) {
            triggered = true
            winner = await lock.tryAcquire("ses_a", "run-b")
        }
    }

    await assert.rejects(
        () => lock.tryAcquire("ses_a", "run-a"),
        (error: unknown) =>
            error instanceof OobLockedError && /already running/.test(error.message),
    )
    assert.equal(triggered, true)
    assert.equal(winner?.isHeld(), true, "the second contender entered instead")
    assert.equal((JSON.parse(fileSystem.data(lockPath)!) as OobLockMetadata).runId, "run-b")
    assert.equal(
        [...fileSystem.paths.keys()].some((path) => path.includes(".stale-")),
        false,
        "no claim file is left behind",
    )
})

test("a contender that lost the stale-mutex race never removes the winner's lock", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath, mutexPath } = setup({
        fileSystem,
        isProcessAlive: (pid) => pid !== 42,
    })
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))
    fileSystem.setFile(
        mutexPath,
        JSON.stringify(metadata({ runId: "crashed", pid: 42, hostname: "host-a" })),
    )

    let winner: OobLockHandle | undefined
    let triggered = false
    fileSystem.beforeRename = async (from) => {
        if (from === mutexPath && !triggered) {
            triggered = true
            winner = await lock.tryAcquire("ses_a", "run-b")
        }
    }

    await assert.rejects(
        () => lock.tryAcquire("ses_a", "run-a"),
        (error: unknown) =>
            error instanceof OobLockedError &&
            /already running/.test(error.message) &&
            error.holder?.runId === "run-b",
    )
    assert.equal((JSON.parse(fileSystem.data(lockPath)!) as OobLockMetadata).runId, "run-b")
    assert.equal(fileSystem.paths.has(lockPath), true, "the winner's lock survives")
})

test("a paused guard reclaimer cannot delete the live successor's guard and admission stays closed", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath, mutexPath } = setup({
        fileSystem,
        isProcessAlive: (pid) => pid !== 42,
    })
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))
    fileSystem.setFile(
        mutexPath,
        JSON.stringify(metadata({ runId: "crashed", pid: 42, hostname: "host-a" })),
    )

    let bHolding = false
    let releaseB = () => {}
    const bGate = new Promise<void>((resolve) => {
        releaseB = resolve
    })
    let triggered = false
    let bPromise: Promise<OobLockHandle> | undefined
    fileSystem.beforeRename = async (from: string) => {
        if (from === mutexPath && !triggered) {
            // A has inspected the crashed mutex and is about to detach it.
            // Start B now so it installs a live guard before A resumes.
            triggered = true
            bPromise = lock.tryAcquire("ses_a", "run-b")
            for (let attempt = 0; attempt < 100 && !bHolding; attempt++) {
                await new Promise((resolve) => setImmediate(resolve))
            }
            return
        }
        if (from === lockPath && bPromise && !bHolding) {
            // B has entered the critical section and holds its guard. Pause it
            // there so A resumes while the guard is still live.
            bHolding = true
            await bGate
        }
    }

    const a = lock.tryAcquire("ses_a", "run-a")
    await assert.rejects(a, (error: unknown) => error instanceof OobLockedError)
    assert.equal(triggered, true)
    assert.equal(bHolding, true, "B must be paused while holding its guard")
    // A fresh contender cannot acquire through the vacant path while B's live
    // guard is (or was) detached.
    await assert.rejects(
        () => lock.tryAcquire("ses_a", "run-c"),
        (error: unknown) => error instanceof OobLockedError,
    )
    releaseB()
    const handle = await bPromise!
    assert.equal(handle.isHeld(), true)
    assert.equal((JSON.parse(fileSystem.data(lockPath)!) as OobLockMetadata).runId, "run-b")
    assert.equal(
        [...fileSystem.paths.keys()].some((path) => path.includes(".stale-")),
        false,
        "the live guard was restored, not discarded",
    )
    await handle.release()
})

test("admission stays closed while a live guard claim is detached and never restored", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath, mutexPath } = setup({
        fileSystem,
        isProcessAlive: (pid) => pid !== 42,
    })
    // The canonical lock is dead and would be reclaimable. A detacher moved a
    // live successor's reclaim guard into a claim and died before restoring it;
    // the surviving claim may still represent a live run.
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))
    const mutexClaim = `${mutexPath}.stale-crashed-reclaimer`
    fileSystem.setFile(
        mutexClaim,
        JSON.stringify(metadata({ runId: "run-b", pid: 999, hostname: "host-a" })),
    )

    await assert.rejects(
        () => lock.tryAcquire("ses_a", "run-c"),
        (error: unknown) =>
            error instanceof OobLockedError && /detached generation/.test(error.message),
    )
    assert.equal(fileSystem.paths.has(mutexClaim), true, "the claim is never discarded")
    assert.equal(fileSystem.paths.has(mutexPath), false, "the live guard is never recreated")
    assert.equal(
        (JSON.parse(fileSystem.data(lockPath)!) as OobLockMetadata).runId,
        "dead",
        "the dead canonical lock is not stolen while the claim is unproven",
    )
})

test("an ambiguous or throwing liveness probe leaves the lock intact", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath } = setup({
        fileSystem,
        isProcessAlive: () => {
            throw new Error("probe failed")
        },
    })
    const stored = JSON.stringify(metadata({ runId: "owner", pid: 42, hostname: "host-a" }))
    fileSystem.setFile(lockPath, stored)

    await assert.rejects(
        () => lock.tryAcquire("ses_a", "run-a"),
        (error: unknown) =>
            error instanceof OobLockedError && /already running/.test(error.message),
    )
    assert.equal(fileSystem.data(lockPath), stored)
})

test("a restore link failure surfaces instead of silently dropping a successor", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath } = setup({
        fileSystem,
        isProcessAlive: (pid) => pid !== 42,
    })
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))
    const successor = JSON.stringify(metadata({ runId: "run-b", pid: 2, hostname: "host-b" }))
    fileSystem.beforeRename = (from) => {
        if (from === lockPath) fileSystem.setFile(lockPath, successor, 2_000)
    }
    fileSystem.linkErrorFor.set(`${lockPath}.stale-run-a`, errno("EIO"))

    await assert.rejects(() => lock.tryAcquire("ses_a", "run-a"), /EIO/)
    assert.equal(fileSystem.data(`${lockPath}.stale-run-a`), successor)
})

test("a restore cleanup failure surfaces after the successor is linked back", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath } = setup({
        fileSystem,
        isProcessAlive: (pid) => pid !== 42,
    })
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))
    const successor = JSON.stringify(metadata({ runId: "run-b", pid: 2, hostname: "host-b" }))
    fileSystem.beforeRename = (from) => {
        if (from === lockPath) fileSystem.setFile(lockPath, successor, 2_000)
    }
    fileSystem.unlinkErrorFor.set(`${lockPath}.stale-run-a`, errno("EIO"))

    await assert.rejects(() => lock.tryAcquire("ses_a", "run-a"), /EIO/)
    assert.equal(fileSystem.data(lockPath), successor)
    assert.equal(fileSystem.paths.has(`${lockPath}.stale-run-a`), true)
})

test("a restore never unlinks a claim whose owner token changed after the link", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath } = setup({
        fileSystem,
        isProcessAlive: (pid) => pid !== 42,
    })
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))
    const successor = JSON.stringify(metadata({ runId: "run-b", pid: 2, hostname: "host-b" }))
    const rewritten = JSON.stringify(metadata({ runId: "run-c", pid: 3, hostname: "host-b" }))
    fileSystem.beforeRename = (from) => {
        if (from === lockPath) fileSystem.setFile(lockPath, successor, 2_000)
    }
    const claimPath = `${lockPath}.stale-run-a`
    fileSystem.onLink = (from) => {
        if (from !== claimPath) return
        const ino = fileSystem.inode(claimPath)!
        fileSystem.inodes.get(ino)!.data = rewritten
    }

    await assert.rejects(
        () => lock.tryAcquire("ses_a", "run-a"),
        /changed while it was being reclaimed/,
    )
    assert.equal(fileSystem.paths.has(claimPath), true, "a changed token is never unlinked")
    assert.equal(fileSystem.data(claimPath), rewritten)
    assert.equal(fileSystem.data(lockPath), rewritten)
})

test("a restore after a claim read failure never unlinks a changed generation", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath } = setup({
        fileSystem,
        isProcessAlive: (pid) => pid !== 42,
    })
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))
    const rewritten = JSON.stringify(metadata({ runId: "run-c", pid: 42, hostname: "host-a" }))
    fileSystem.beforeRename = (from) => {
        if (from === lockPath) fileSystem.readErrorOnce = errno("EIO")
    }
    const claimPath = `${lockPath}.stale-run-a`
    fileSystem.onLink = (from) => {
        if (from !== claimPath) return
        const ino = fileSystem.inode(claimPath)!
        fileSystem.inodes.get(ino)!.data = rewritten
    }

    await assert.rejects(() => lock.tryAcquire("ses_a", "run-a"), /EIO/)
    assert.equal(fileSystem.paths.has(claimPath), true, "a changed token is never unlinked")
    assert.equal(fileSystem.data(claimPath), rewritten)
    assert.equal(fileSystem.data(lockPath), rewritten)
})

test("a restore keeps a takeover claim whose metadata carries no token", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath } = setup({
        fileSystem,
        isProcessAlive: (pid) => pid !== 42,
    })
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))
    const claimPath = `${lockPath}.stale-run-a`
    fileSystem.onRename = (from) => {
        if (from !== lockPath) return
        const ino = fileSystem.inode(claimPath)!
        fileSystem.inodes.get(ino)!.data = "{not json"
    }

    await assert.rejects(
        () => lock.tryAcquire("ses_a", "run-a"),
        (error: unknown) =>
            error instanceof OobLockedError &&
            /changed while it was being reclaimed/.test(error.message),
    )
    assert.equal(fileSystem.paths.has(claimPath), true, "a claim without a token is never unlinked")
    assert.equal(fileSystem.data(claimPath), "{not json")
})

test("a restore leaves a newer generation that wins the path untouched", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath } = setup({
        fileSystem,
        isProcessAlive: (pid) => pid !== 42,
    })
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))
    const successor = JSON.stringify(metadata({ runId: "run-b", pid: 2, hostname: "host-b" }))
    const third = JSON.stringify(metadata({ runId: "run-c", pid: 3, hostname: "host-b" }))
    let thirdInode: number | undefined
    fileSystem.beforeRename = (from) => {
        if (from === lockPath) fileSystem.setFile(lockPath, successor, 2_000)
    }
    fileSystem.onRename = (from) => {
        if (from === lockPath) thirdInode = fileSystem.setFile(lockPath, third, 3_000)
    }

    await assert.rejects(
        () => lock.tryAcquire("ses_a", "run-a"),
        (error: unknown) =>
            error instanceof OobLockedError &&
            /changed while it was being reclaimed/.test(error.message),
    )
    assert.equal(fileSystem.data(lockPath), third)
    assert.equal(fileSystem.mtime(lockPath), 3_000)
    assert.equal(fileSystem.inode(lockPath), thirdInode)
})

test("abort during stale-mutex claim cleanup does not create a replacement guard", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath, mutexPath } = setup({
        fileSystem,
        isProcessAlive: (pid) => pid !== 42,
    })
    const handle = await lock.tryAcquire("ses_a", "run-a")
    const stored = fileSystem.data(lockPath)
    fileSystem.setFile(
        mutexPath,
        JSON.stringify(metadata({ runId: "crashed", pid: 42, hostname: "host-a" })),
        1_000,
    )
    const controller = new AbortController()
    fileSystem.onUnlink = (path) => {
        if (path === `${mutexPath}.stale-run-a`) controller.abort()
    }

    assert.equal(await handle.renew(1, controller.signal), false)
    assert.equal(fileSystem.paths.has(mutexPath), false, "the dead mutex was detached")
    assert.equal(fileSystem.data(lockPath), stored, "the owned lock was not renewed or removed")
    assert.equal(fileSystem.counts.futimes, 0)
})

test("recognizes OOB lock errors by type or code", () => {
    assert.equal(isOobLockedError(new OobLockedError("busy", "ses", "/lock")), true)
    assert.equal(isOobLockedError({ code: "OOB_LOCKED" }), true)
    assert.equal(isOobLockedError({ code: "OTHER" }), false)
    assert.equal(isOobLockedError(null), false)
    assert.equal(isOobLockedError("OOB_LOCKED"), false)
})

test("sends the already-running notice through the injectable session helper", async () => {
    const calls: unknown[] = []
    await sendOobLockedNotice(
        {
            async synthetic(input) {
                calls.push(input)
            },
        },
        "ses_a",
        "DCP internal notice: ",
    )
    assert.deepEqual(calls, [
        {
            sessionID: "ses_a",
            text: `DCP internal notice: ${OOB_ALREADY_RUNNING_NOTICE}`,
            description: "DCP command output",
            resume: false,
        },
    ])
})

test("notifies only when the failure is an OOB lock race", async () => {
    const calls: unknown[] = []
    const session = {
        async synthetic(input: unknown) {
            calls.push(input)
        },
    }
    const locked = await notifyIfOobLocked(
        new OobLockedError("busy", "ses_a", "/locks/ses_a.lock"),
        session,
        "ses_a",
        "P: ",
    )
    assert.equal(locked, true)
    assert.deepEqual(calls, [
        {
            sessionID: "ses_a",
            text: `P: ${OOB_ALREADY_RUNNING_NOTICE}`,
            description: "DCP command output",
            resume: false,
        },
    ])

    const other = await notifyIfOobLocked(new Error("nope"), session, "ses_a", "P: ")
    assert.equal(other, false)
    assert.equal(calls.length, 1)
})

test("uses the default clock, pid, hostname, lease, and liveness probe", async () => {
    const fileSystem = new FakeFileSystem()
    fileSystem.now = () => Date.now()
    const lock = createOobSessionLock({ directory: "/locks", fileSystem })

    const first = await lock.tryAcquire("ses_defaults")
    assert.equal(typeof first.metadata.pid, "number")
    assert.equal(typeof first.metadata.hostname, "string")
    await assert.rejects(() => lock.tryAcquire("ses_defaults"), OobLockedError)
    await first.release()
})

test("uses the DCP data directory and its lease defaults", () => {
    const original = process.env.XDG_DATA_HOME
    delete process.env.XDG_DATA_HOME
    try {
        const defaults = createOobSessionLock({ fileSystem: new FakeFileSystem() })
        assert.equal(
            defaults.directory,
            join(homedir(), ".local", "share", "opencode", "storage", "plugin", "dcp", "locks"),
        )
    } finally {
        if (original !== undefined) {
            process.env.XDG_DATA_HOME = original
        }
    }

    const xdg = createOobSessionLock({
        fileSystem: new FakeFileSystem(),
        env: (name) => (name === "XDG_DATA_HOME" ? "/xdg" : undefined),
    })
    assert.equal(xdg.directory, join("/xdg", "opencode", "storage", "plugin", "dcp", "locks"))

    const home = createOobSessionLock({
        fileSystem: new FakeFileSystem(),
        env: () => undefined,
    })
    assert.equal(
        home.directory,
        join(homedir(), ".local", "share", "opencode", "storage", "plugin", "dcp", "locks"),
    )
    assert.equal(OOB_LOCK_LEASE_MS, 60 * 60 * 1000)
    assert.equal(OOB_LOCK_HEARTBEAT_MS, Math.floor(OOB_LOCK_LEASE_MS / 3))
    assert.equal(OOB_MUTEX_LEASE_MS, 45 * 1000)
})

test("default process probe recognizes a live pid and a dead pid", async () => {
    const fileSystem = new FakeFileSystem()
    const time = clock()
    const lock = createOobSessionLock({
        directory: "/locks",
        fileSystem,
        now: time.now,
        hostname: () => "host-a",
        leaseMs: 1_000,
    })
    const lockPath = join("/locks", "ses_a.lock")

    fileSystem.setFile(
        lockPath,
        JSON.stringify(metadata({ runId: "alive", pid: process.pid, hostname: "host-a" })),
    )
    await assert.rejects(() => lock.tryAcquire("ses_a", "run-a"), OobLockedError)

    fileSystem.setFile(
        lockPath,
        JSON.stringify(metadata({ runId: "dead", pid: 999_999, hostname: "host-a" })),
    )
    const handle = await lock.tryAcquire("ses_a", "run-a")
    assert.equal(handle.isHeld(), true)
})

test("default process probe treats only ESRCH as death and rejects invalid pids", async () => {
    const fileSystem = new FakeFileSystem()
    const time = clock()
    const lock = createOobSessionLock({
        directory: "/locks",
        fileSystem,
        now: time.now,
        hostname: () => "host-a",
        leaseMs: 1_000,
    })
    const lockPath = join("/locks", "ses_a.lock")

    for (const pid of [0, -1, 1.5, 2_147_483_648]) {
        const stored = JSON.stringify(metadata({ runId: `bad-${pid}`, pid, hostname: "host-a" }))
        fileSystem.setFile(lockPath, stored)
        await assert.rejects(
            () => lock.tryAcquire("ses_a", "run-a"),
            (error: unknown) =>
                error instanceof OobLockedError &&
                /invalid metadata/.test(error.message) &&
                error.holder === undefined,
        )
        assert.equal(fileSystem.data(lockPath), stored, "invalid pid metadata is never stolen")
    }

    const originalKill = process.kill
    process.kill = (() => {
        throw errno("ESRCH")
    }) as typeof process.kill
    try {
        fileSystem.setFile(
            lockPath,
            JSON.stringify(metadata({ runId: "gone", pid: 1, hostname: "host-a" })),
        )
        const handle = await lock.tryAcquire("ses_a", "run-a")
        assert.equal(handle.isHeld(), true)
        await handle.release()
    } finally {
        process.kill = originalKill
    }

    process.kill = (() => {
        throw errno("EPERM")
    }) as typeof process.kill
    try {
        const stored = JSON.stringify(metadata({ runId: "eperm", pid: 1, hostname: "host-a" }))
        fileSystem.setFile(lockPath, stored)
        await assert.rejects(() => lock.tryAcquire("ses_a", "run-a"), OobLockedError)
        assert.equal(fileSystem.data(lockPath), stored, "EPERM leaves the lock intact")
    } finally {
        process.kill = originalKill
    }

    process.kill = (() => {
        throw errno("EINVAL")
    }) as typeof process.kill
    try {
        const stored = JSON.stringify(metadata({ runId: "ambig", pid: 1, hostname: "host-a" }))
        fileSystem.setFile(lockPath, stored)
        await assert.rejects(() => lock.tryAcquire("ses_a", "run-a"), OobLockedError)
        assert.equal(
            fileSystem.data(lockPath),
            stored,
            "an ambiguous probe error leaves the lock intact",
        )
    } finally {
        process.kill = originalKill
    }
})

test("the node adapter refuses to steal a truncated lock by file age", async () => {
    const directory = await mkdtemp(join(tmpdir(), "dcp-oob-lock-age-"))
    try {
        const lockPath = join(directory, "ses-age.lock")
        await writeFile(lockPath, "", "utf8")
        await utimes(lockPath, new Date(1_000), new Date(1_000))

        const lock = createOobSessionLock({
            directory,
            now: () => 100_000,
            pid: () => process.pid,
            hostname: () => osHostname(),
            leaseMs: 1_000,
        })
        await assert.rejects(() => lock.tryAcquire("ses-age", "run-age"), OobLockedError)
        assert.equal(await readFile(lockPath, "utf8"), "")
    } finally {
        await rm(directory, { recursive: true, force: true })
    }
})

test("the node filesystem adapter acquires, heartbeats, takes over, and releases", async () => {
    const directory = await mkdtemp(join(tmpdir(), "dcp-oob-lock-"))
    try {
        const lockPath = join(directory, "ses-real.lock")
        await writeFile(
            lockPath,
            JSON.stringify(metadata({ runId: "dead", pid: 999_999, hostname: osHostname() })),
            "utf8",
        )

        const lock = createOobSessionLock({
            directory,
            now: () => 5_000,
            pid: () => process.pid,
            hostname: () => osHostname(),
            leaseMs: 1_000,
        })
        const handle = await lock.tryAcquire("ses-real", "run-real")
        assert.equal(handle.isHeld(), true)
        assert.equal(JSON.parse(await readFile(lockPath, "utf8")).runId, "run-real")

        assert.equal(await handle.heartbeat(), true)
        await handle.release()
        await assert.rejects(readFile(lockPath, "utf8"), /ENOENT/)
    } finally {
        await rm(directory, { recursive: true, force: true })
    }
})

test("a claim scan failure fails closed instead of admitting through it", async () => {
    const { fileSystem, lock, lockPath } = setup()
    fileSystem.readdir = async () => {
        throw errno("EIO")
    }

    await assert.rejects(() => lock.tryAcquire("ses_a", "run-a"), /EIO/)

    fileSystem.readdir = async () => {
        throw errno("ENOENT")
    }
    const handle = await lock.tryAcquire("ses_a", "run-a")
    assert.equal(handle.isHeld(), true)
    await handle.release()
    assert.equal(fileSystem.paths.has(lockPath), false)
})

test("a claim that vanishes between listing and inspection is skipped", async () => {
    const { fileSystem, lock, lockPath } = setup()
    const original = fileSystem.readdir.bind(fileSystem)
    fileSystem.readdir = async (path) => [...(await original(path)), "ses_a.lock.stale-ghost"]

    const handle = await lock.tryAcquire("ses_a", "run-a")
    assert.equal(handle.isHeld(), true)
    await handle.release()
    assert.equal(fileSystem.paths.has(lockPath), false)
})

test("a surviving removal claim blocks admission instead of being replaced", async () => {
    const { fileSystem, lock, lockPath } = setup({
        isProcessAlive: (pid) => pid !== 42,
    })
    const claim = `${lockPath}.stale-run-x`
    const stored = JSON.stringify(metadata({ runId: "run-x", pid: 42 }))
    fileSystem.setFile(claim, stored)
    fileSystem.setFile(`${claim}.rm-run-a`, JSON.stringify(metadata({ runId: "run-x", pid: 42 })))

    await assert.rejects(
        () => lock.tryAcquire("ses_a", "run-a"),
        (error: unknown) =>
            error instanceof OobLockedError && /detached generation/.test(error.message),
    )
    assert.equal(fileSystem.data(claim), stored, "the surviving claim is never replaced")
})

test("a read failure after detaching a dead lock restores it before failing", async () => {
    const { fileSystem, lock, lockPath } = setup({
        isProcessAlive: (pid) => pid !== 42,
    })
    const stored = JSON.stringify(metadata({ runId: "dead", pid: 42 }))
    fileSystem.setFile(lockPath, stored)
    fileSystem.beforeRename = (from) => {
        if (from === lockPath) fileSystem.readErrorOnce = errno("EIO")
    }

    await assert.rejects(() => lock.tryAcquire("ses_a", "run-a"), /EIO/)
    assert.equal(fileSystem.data(lockPath), stored)
    assert.equal(
        [...fileSystem.paths.keys()].some((path) => path.includes(".stale-")),
        false,
        "the detached generation was restored",
    )
})

test("a final claim read failure blocks the reclaim and keeps the claim", async () => {
    const { fileSystem, lock, lockPath } = setup({
        isProcessAlive: (pid) => pid !== 42,
    })
    const stored = JSON.stringify(metadata({ runId: "dead", pid: 42 }))
    fileSystem.setFile(lockPath, stored)
    const claimPath = `${lockPath}.stale-run-a`
    let reads = 0
    fileSystem.onRead = (path) => {
        if (path !== claimPath) return
        reads += 1
        if (reads === 1) fileSystem.readErrorOnce = errno("EIO")
    }

    await assert.rejects(
        () => lock.tryAcquire("ses_a", "run-a"),
        /changed while it was being reclaimed/,
    )
    assert.equal(fileSystem.data(claimPath), stored)
    assert.equal(fileSystem.paths.has(lockPath), false)
})

test("a claim replaced during final verification blocks the reclaim", async () => {
    const { fileSystem, lock, lockPath } = setup({
        isProcessAlive: (pid) => pid !== 42,
    })
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))
    const claimPath = `${lockPath}.stale-run-a`
    const replacement = JSON.stringify(metadata({ runId: "replace", pid: 42 }))
    let reads = 0
    fileSystem.onRead = (path) => {
        if (path !== claimPath) return
        reads += 1
        if (reads === 1) fileSystem.setFile(claimPath, replacement, 2_000)
    }

    await assert.rejects(
        () => lock.tryAcquire("ses_a", "run-a"),
        /changed while it was being reclaimed/,
    )
    assert.equal(fileSystem.data(claimPath), replacement)
})

test("a claim whose token changed during final verification blocks the reclaim", async () => {
    const { fileSystem, lock, lockPath } = setup({
        isProcessAlive: (pid) => pid !== 42,
    })
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))
    const claimPath = `${lockPath}.stale-run-a`
    const replacement = JSON.stringify(metadata({ runId: "replace", pid: 42 }))
    fileSystem.onStat = (path, count) => {
        if (path !== claimPath || count !== 2) return
        const ino = fileSystem.inode(claimPath)!
        fileSystem.inodes.get(ino)!.data = replacement
    }

    await assert.rejects(
        () => lock.tryAcquire("ses_a", "run-a"),
        /changed while it was being reclaimed/,
    )
    assert.equal(fileSystem.data(claimPath), replacement)
})

test("a claim whose owner is alive at final verification blocks the reclaim", async () => {
    const { fileSystem, lock, lockPath } = setup({
        isProcessAlive: (pid) => pid !== 42,
    })
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))
    const claimPath = `${lockPath}.stale-run-a`
    const alive = JSON.stringify(metadata({ runId: "dead", pid: 999 }))
    fileSystem.onStat = (path, count) => {
        if (path !== claimPath || count !== 2) return
        const ino = fileSystem.inode(claimPath)!
        fileSystem.inodes.get(ino)!.data = alive
    }

    await assert.rejects(
        () => lock.tryAcquire("ses_a", "run-a"),
        /changed while it was being reclaimed/,
    )
    assert.equal(fileSystem.data(claimPath), alive)
})

test("an abort delivered during final verification restores the mutex guard", async () => {
    const { fileSystem, lock, mutexPath } = setup({
        isProcessAlive: (pid) => pid !== 42,
    })
    const handle = await lock.tryAcquire("ses_a", "run-a")
    const crashed = JSON.stringify(metadata({ runId: "crashed", pid: 42 }))
    fileSystem.setFile(mutexPath, crashed, 1_000)
    const claimPath = `${mutexPath}.stale-run-a`
    const controller = new AbortController()
    let reads = 0
    fileSystem.onRead = (path) => {
        if (path !== claimPath) return
        reads += 1
        if (reads === 2) controller.abort()
    }

    assert.equal(await handle.renew(1, controller.signal), false)
    assert.equal(fileSystem.data(mutexPath), crashed)
    assert.equal(fileSystem.paths.has(claimPath), false)
    await handle.release()
})

test("a vanished claim during restore is treated as a missing generation", async () => {
    const { fileSystem, lock, lockPath } = setup({
        isProcessAlive: (pid) => pid !== 42,
    })
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))
    const successor = JSON.stringify(metadata({ runId: "run-b", pid: 2, hostname: "host-b" }))
    fileSystem.beforeRename = (from) => {
        if (from === lockPath) fileSystem.setFile(lockPath, successor, 2_000)
    }
    const claimPath = `${lockPath}.stale-run-a`
    fileSystem.onRead = async (path) => {
        if (path === claimPath && fileSystem.paths.has(path)) await fileSystem.unlink(path)
    }

    const handle = await lock.tryAcquire("ses_a", "run-a")
    assert.equal(handle.isHeld(), true)
    assert.equal((JSON.parse(fileSystem.data(lockPath)!) as OobLockMetadata).runId, "run-a")
    await handle.release()
})

test("a claim that vanishes before the verification read is treated as missing", async () => {
    const { fileSystem, lock, lockPath } = setup({
        isProcessAlive: (pid) => pid !== 42,
    })
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))
    const claimPath = `${lockPath}.stale-run-a`
    fileSystem.onRename = (from) => {
        if (from === lockPath) fileSystem.paths.delete(claimPath)
    }

    const handle = await lock.tryAcquire("ses_a", "run-a")
    assert.equal(handle.isHeld(), true)
    assert.equal(fileSystem.paths.has(claimPath), false, "nothing was left to restore")
    await handle.release()
})

test("a takeover generation that revives after the detach keeps the claim and refuses admission", async () => {
    const fileSystem = new FakeFileSystem()
    let probes = 0
    const { lock, lockPath } = setup({
        fileSystem,
        isProcessAlive: (pid) => {
            probes += 1
            // Dead while the takeover is judged, alive once the generation is
            // detached. Restoring it must not drop the death requirement.
            return probes > 2
        },
    })
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))
    const claimPath = `${lockPath}.stale-run-a`

    await assert.rejects(
        () => lock.tryAcquire("ses_a", "run-a"),
        (error: unknown) =>
            error instanceof OobLockedError &&
            /changed while it was being reclaimed/.test(error.message),
    )
    assert.equal(probes >= 3, true)
    assert.equal(
        fileSystem.paths.has(claimPath),
        true,
        "a generation that may be alive is never unlinked",
    )
    assert.equal(fileSystem.data(claimPath), JSON.stringify(metadata({ runId: "dead", pid: 42 })))
})

test("a takeover whose metadata pid is swapped to another dead pid mid-detach keeps the claim", async () => {
    const fileSystem = new FakeFileSystem()
    let judgedProbes = 0
    const { lock, lockPath } = setup({
        fileSystem,
        isProcessAlive: (pid) => {
            if (pid === 42) {
                judgedProbes += 1
                // Dead for both takeover judgments; the originally judged pid
                // would be alive if it were probed again after the detach.
                return judgedProbes > 2
            }
            return pid !== 43
        },
    })
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))
    const claimPath = `${lockPath}.stale-run-a`
    const swapped = JSON.stringify(metadata({ runId: "dead", pid: 43 }))
    fileSystem.beforeRename = (from) => {
        if (from !== lockPath) return
        // Same inode and token, but the metadata now names a different dead
        // pid. The judged pid must stay pinned through verification.
        const ino = fileSystem.inode(lockPath)!
        fileSystem.inodes.get(ino)!.data = swapped
    }

    await assert.rejects(
        () => lock.tryAcquire("ses_a", "run-a"),
        (error: unknown) =>
            error instanceof OobLockedError &&
            /changed while it was being reclaimed/.test(error.message),
    )
    assert.equal(fileSystem.data(claimPath), swapped, "an unproven claim is kept")
    assert.equal(fileSystem.data(lockPath), swapped, "the generation is restored without clobber")
})

test("a takeover whose metadata hostname changes mid-detach keeps the claim", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath } = setup({
        fileSystem,
        isProcessAlive: (pid) => pid !== 42,
    })
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))
    const claimPath = `${lockPath}.stale-run-a`
    const moved = JSON.stringify(metadata({ runId: "dead", pid: 42, hostname: "host-b" }))
    fileSystem.beforeRename = (from) => {
        if (from !== lockPath) return
        const ino = fileSystem.inode(lockPath)!
        fileSystem.inodes.get(ino)!.data = moved
    }

    await assert.rejects(
        () => lock.tryAcquire("ses_a", "run-a"),
        (error: unknown) =>
            error instanceof OobLockedError &&
            /changed while it was being reclaimed/.test(error.message),
    )
    assert.equal(fileSystem.data(claimPath), moved, "an unproven claim is kept")
})

test("a takeover generation whose metadata disappears mid-detach keeps the claim", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath } = setup({
        fileSystem,
        isProcessAlive: (pid) => pid !== 42,
    })
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))
    const claimPath = `${lockPath}.stale-run-a`
    fileSystem.beforeRename = (from) => {
        if (from !== lockPath) return
        // The detached generation no longer carries any owner facts.
        const ino = fileSystem.inode(lockPath)!
        fileSystem.inodes.get(ino)!.data = ""
    }

    await assert.rejects(
        () => lock.tryAcquire("ses_a", "run-a"),
        (error: unknown) =>
            error instanceof OobLockedError &&
            /changed while it was being reclaimed/.test(error.message),
    )
    assert.equal(fileSystem.data(claimPath), "", "a generation without metadata is kept")
})

test("a restore that cannot prove the linked generation keeps the claim and blocks", async () => {
    const { fileSystem, lock, lockPath } = setup({
        isProcessAlive: (pid) => pid !== 42,
    })
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))
    const successor = JSON.stringify(metadata({ runId: "run-b", pid: 2, hostname: "host-b" }))
    const third = JSON.stringify(metadata({ runId: "run-c", pid: 3, hostname: "host-b" }))
    fileSystem.beforeRename = (from) => {
        if (from === lockPath) fileSystem.setFile(lockPath, successor, 2_000)
    }
    let linked = false
    fileSystem.onLink = (_from, to) => {
        if (to !== lockPath || linked) return
        linked = true
        fileSystem.setFile(lockPath, third, 3_000)
    }

    await assert.rejects(
        () => lock.tryAcquire("ses_a", "run-a"),
        /changed while it was being reclaimed/,
    )
    assert.equal(linked, true)
    assert.equal(fileSystem.data(lockPath), third)
    assert.equal(fileSystem.data(`${lockPath}.stale-run-a`), successor)
})

test("an acquisition republishes its own guard displaced before admission", async () => {
    const { fileSystem, lock, lockPath, mutexPath } = setup({
        isProcessAlive: (pid) => pid !== 42,
    })
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))
    const claimPath = `${mutexPath}.stale-run-a`
    let displaced = false
    fileSystem.onOpen = (path) => {
        if (path !== mutexPath || displaced) return
        displaced = true
        const ino = fileSystem.inode(mutexPath)!
        fileSystem.paths.delete(mutexPath)
        fileSystem.paths.set(claimPath, ino)
    }

    const handle = await lock.tryAcquire("ses_a", "run-a")
    assert.equal(handle.isHeld(), true)
    assert.equal(fileSystem.paths.has(claimPath), false, "the guard was republished")
    assert.equal(fileSystem.paths.has(mutexPath), false)
    await handle.release()
})

test("admission fails closed when its own displaced guard cannot be republished", async () => {
    const { fileSystem, lock, lockPath, mutexPath } = setup({
        isProcessAlive: (pid) => pid !== 42,
    })
    const stored = JSON.stringify(metadata({ runId: "dead", pid: 42 }))
    fileSystem.setFile(lockPath, stored)
    const claimPath = `${mutexPath}.stale-run-a`
    const successor = JSON.stringify(metadata({ runId: "run-b", pid: 2, hostname: "host-b" }))
    let displaced = false
    fileSystem.onOpen = (path) => {
        if (path !== mutexPath || displaced) return
        displaced = true
        const ino = fileSystem.inode(mutexPath)!
        fileSystem.paths.delete(mutexPath)
        fileSystem.paths.set(claimPath, ino)
        fileSystem.setFile(mutexPath, successor, 2_000)
    }

    await assert.rejects(
        () => lock.tryAcquire("ses_a", "run-a"),
        (error: unknown) =>
            error instanceof OobLockedError && /detached generation/.test(error.message),
    )
    assert.equal(fileSystem.paths.has(claimPath), true, "an unrepublished guard is never discarded")
    assert.equal(fileSystem.data(mutexPath), successor)
    assert.equal(fileSystem.data(lockPath), stored)
})

test("an abort during the pre-acquisition claim scan keeps the section closed", async () => {
    const { fileSystem, lock } = setup()
    const handle = await lock.tryAcquire("ses_a", "run-a")
    const original = fileSystem.readdir.bind(fileSystem)
    const controller = new AbortController()
    let scans = 0
    fileSystem.readdir = async (path) => {
        scans += 1
        const names = await original(path)
        if (scans === 1) controller.abort()
        return names
    }

    assert.equal(await handle.renew(1, controller.signal), false)
    assert.equal(scans, 1)
    fileSystem.readdir = original
    await handle.release()
})

test("a live mutex claim blocks re-entry without being removed", async () => {
    const { fileSystem, lock, mutexPath } = setup()
    const handle = await lock.tryAcquire("ses_a", "run-a")
    const claim = `${mutexPath}.stale-live`
    const live = JSON.stringify(metadata({ runId: "run-b", pid: 999, hostname: "host-a" }))
    fileSystem.setFile(claim, live)

    assert.equal(await handle.renew(1), false)
    assert.equal(fileSystem.data(claim), live)
    await handle.release()
})

test("a claim that appears after a stale mutex removal closes admission", async () => {
    const { fileSystem, lock, mutexPath } = setup({
        isProcessAlive: (pid) => pid !== 42,
    })
    const handle = await lock.tryAcquire("ses_a", "run-a")
    fileSystem.setFile(mutexPath, JSON.stringify(metadata({ runId: "crashed", pid: 42 })), 1_000)
    const late = `${mutexPath}.stale-late`
    const live = JSON.stringify(metadata({ runId: "late", pid: 999, hostname: "host-a" }))
    fileSystem.onRename = (from) => {
        if (from === mutexPath) fileSystem.setFile(late, live)
    }

    assert.equal(await handle.renew(1), false)
    assert.equal(fileSystem.data(late), live)
})

test("a retry guard displaced before admission is kept when it cannot be republished", async () => {
    const { fileSystem, lock, mutexPath } = setup({
        isProcessAlive: (pid) => pid !== 42,
    })
    const handle = await lock.tryAcquire("ses_a", "run-a")
    fileSystem.setFile(mutexPath, JSON.stringify(metadata({ runId: "crashed", pid: 42 })), 1_000)
    const claimPath = `${mutexPath}.stale-run-a`
    const successor = JSON.stringify(metadata({ runId: "run-b", pid: 2, hostname: "host-b" }))
    let displaced = false
    fileSystem.onOpen = (path) => {
        if (path !== mutexPath || displaced) return
        displaced = true
        const ino = fileSystem.inode(mutexPath)!
        fileSystem.paths.delete(mutexPath)
        fileSystem.paths.set(claimPath, ino)
        fileSystem.setFile(mutexPath, successor, 2_000)
    }

    assert.equal(await handle.renew(1), false)
    assert.equal(fileSystem.paths.has(claimPath), true, "the unrepublished guard is kept")
    assert.equal(fileSystem.data(mutexPath), successor)
})

test("release leaves unrelated claims and only removes its own detached generation", async () => {
    const { fileSystem, lock, lockPath, mutexPath } = setup()
    const handle = await lock.tryAcquire("ses_a", "run-a")
    const own = fileSystem.inode(lockPath)!
    fileSystem.paths.delete(lockPath)
    const ownClaim = `${lockPath}.stale-run-a`
    fileSystem.paths.set(ownClaim, own)
    const late = `${mutexPath}.stale-late`
    const other = `${lockPath}.stale-other`
    const otherStored = JSON.stringify(metadata({ runId: "other", pid: 998 }))
    let created = false
    fileSystem.onStat = (path) => {
        if (path !== ownClaim || created) return
        created = true
        fileSystem.setFile(late, JSON.stringify(metadata({ runId: "late", pid: 999 })))
        fileSystem.setFile(other, otherStored)
    }

    await handle.release()
    assert.equal(created, true)
    assert.equal(fileSystem.paths.has(ownClaim), false)
    assert.equal(fileSystem.paths.has(late), true, "the mutex claim is not release's to remove")
    assert.equal(fileSystem.data(other), otherStored, "another generation is left untouched")
})

test("a guard displaced while the mutex section opens closes the section", async () => {
    const { fileSystem, lock, lockPath, mutexPath } = setup({
        isProcessAlive: (pid) => pid !== 42,
    })
    const stored = JSON.stringify(metadata({ runId: "dead", pid: 42 }))
    fileSystem.setFile(lockPath, stored)
    const successor = JSON.stringify(metadata({ runId: "run-b", pid: 2, hostname: "host-b" }))
    let displaced = false
    fileSystem.onClose = (path) => {
        if (path !== mutexPath || displaced) return
        displaced = true
        fileSystem.setFile(mutexPath, successor, 2_000)
    }

    await assert.rejects(
        () => lock.tryAcquire("ses_a", "run-a"),
        (error: unknown) =>
            error instanceof OobLockedError && /guard could not be resolved/.test(error.message),
    )
    assert.equal(displaced, true)
    assert.equal(fileSystem.data(lockPath), stored)
    assert.equal(fileSystem.data(mutexPath), successor)
})

test("a guard displaced while the stale lock is inspected aborts the reclaim", async () => {
    const { fileSystem, lock, lockPath, mutexPath } = setup({
        isProcessAlive: (pid) => pid !== 42,
    })
    const stored = JSON.stringify(metadata({ runId: "dead", pid: 42 }))
    fileSystem.setFile(lockPath, stored)
    const successor = JSON.stringify(metadata({ runId: "run-b", pid: 2, hostname: "host-b" }))
    let displaced = false
    fileSystem.onRead = (path) => {
        if (path !== lockPath || displaced || !fileSystem.paths.has(mutexPath)) return
        displaced = true
        fileSystem.setFile(mutexPath, successor, 2_000)
    }

    await assert.rejects(
        () => lock.tryAcquire("ses_a", "run-a"),
        (error: unknown) =>
            error instanceof OobLockedError && /guard could not be resolved/.test(error.message),
    )
    assert.equal(displaced, true)
    assert.equal(fileSystem.data(lockPath), stored)
    assert.equal(fileSystem.data(mutexPath), successor)
})

test("a lock claim that cannot be resolved after creation refuses admission", async () => {
    const { fileSystem, lock, lockPath } = setup()
    const claimPath = `${lockPath}.stale-run-a`
    const successor = JSON.stringify(metadata({ runId: "run-b", pid: 2, hostname: "host-b" }))
    let displaced = false
    fileSystem.onOpen = (path) => {
        if (path !== lockPath || displaced) return
        displaced = true
        const ino = fileSystem.inode(lockPath)!
        fileSystem.paths.delete(lockPath)
        fileSystem.paths.set(claimPath, ino)
        fileSystem.setFile(lockPath, successor, 2_000)
    }

    await assert.rejects(
        () => lock.tryAcquire("ses_a", "run-a"),
        (error: unknown) =>
            error instanceof OobLockedError && /detached generation/.test(error.message),
    )
    assert.equal(displaced, true)
    assert.equal(fileSystem.data(lockPath), successor)
    assert.equal(fileSystem.paths.has(claimPath), true, "the unresolved claim is kept")
})
