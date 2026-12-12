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
    type OobLockFileSystem,
    type OobLockMetadata,
} from "../lib/compress/oob-lock"

function errno(code: string): NodeJS.ErrnoException {
    const error = new Error(code) as NodeJS.ErrnoException
    error.code = code
    return error
}

class FakeFileSystem implements OobLockFileSystem {
    files = new Map<string, string>()
    mtimes = new Map<string, number>()
    directories = new Set<string>()
    now: () => number = () => 0
    readError?: NodeJS.ErrnoException
    writeError?: NodeJS.ErrnoException
    writeErrorFor = new Map<string, NodeJS.ErrnoException>()
    unlinkError?: NodeJS.ErrnoException
    unlinkErrorOnce?: NodeJS.ErrnoException
    unlinkErrorFor = new Map<string, NodeJS.ErrnoException>()
    renameError?: NodeJS.ErrnoException
    renameErrorOnce?: NodeJS.ErrnoException
    renameErrorFor = new Map<string, NodeJS.ErrnoException>()
    statError?: NodeJS.ErrnoException
    statErrorOnce?: NodeJS.ErrnoException
    afterRead?: (path: string) => Promise<void> | void
    afterWrite?: (path: string, options?: { flag?: string }) => Promise<void> | void
    afterUnlink?: (path: string) => Promise<void> | void
    afterRename?: (from: string, to: string) => Promise<void> | void

    setFile(path: string, data: string, mtime = this.now()): void {
        this.files.set(path, data)
        this.mtimes.set(path, mtime)
    }

    async mkdir(path: string): Promise<unknown> {
        this.directories.add(path)
        return path
    }

    async readFile(path: string): Promise<string> {
        if (this.readError) throw this.readError
        const value = this.files.get(path)
        if (value === undefined) throw errno("ENOENT")
        await this.afterRead?.(path)
        return value
    }

    async writeFile(path: string, data: string, options?: { flag?: string }): Promise<unknown> {
        if (this.writeError) throw this.writeError
        const specificWrite = this.writeErrorFor.get(path)
        if (specificWrite) throw specificWrite
        if (options?.flag === "wx" && this.files.has(path)) throw errno("EEXIST")
        this.files.set(path, data)
        this.mtimes.set(path, this.now())
        await this.afterWrite?.(path, options)
        return undefined
    }

    async unlink(path: string): Promise<void> {
        if (this.unlinkErrorOnce) {
            const error = this.unlinkErrorOnce
            this.unlinkErrorOnce = undefined
            throw error
        }
        if (this.unlinkError) throw this.unlinkError
        const specificUnlink = this.unlinkErrorFor.get(path)
        if (specificUnlink) throw specificUnlink
        if (!this.files.delete(path)) throw errno("ENOENT")
        this.mtimes.delete(path)
        await this.afterUnlink?.(path)
    }

    async rename(from: string, to: string): Promise<void> {
        if (this.renameErrorOnce) {
            const error = this.renameErrorOnce
            this.renameErrorOnce = undefined
            throw error
        }
        if (this.renameError) throw this.renameError
        const specificRename = this.renameErrorFor.get(from)
        if (specificRename) throw specificRename
        const value = this.files.get(from)
        if (value === undefined) throw errno("ENOENT")
        const mtime = this.mtimes.get(from) ?? this.now()
        this.files.delete(from)
        this.mtimes.delete(from)
        this.files.set(to, value)
        this.mtimes.set(to, mtime)
        await this.afterRename?.(from, to)
    }

    async stat(path: string): Promise<{ mtimeMs: number }> {
        if (this.statErrorOnce) {
            const error = this.statErrorOnce
            this.statErrorOnce = undefined
            throw error
        }
        if (this.statError) throw this.statError
        const mtime = this.mtimes.get(path)
        if (mtime === undefined && !this.files.has(path)) throw errno("ENOENT")
        return { mtimeMs: mtime ?? this.now() }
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
    } = {},
) {
    const fileSystem = overrides.fileSystem ?? new FakeFileSystem()
    const time = overrides.time ?? clock()
    fileSystem.now = time.now
    const lock = createOobSessionLock({
        directory: "/locks",
        fileSystem,
        now: time.now,
        pid: () => 999,
        hostname: () => "host-a",
        leaseMs: overrides.leaseMs ?? 1_000,
        mutexLeaseMs: overrides.mutexLeaseMs ?? OOB_MUTEX_LEASE_MS,
        isProcessAlive: overrides.isProcessAlive ?? (() => true),
        sleep: overrides.sleep ?? (async () => {}),
        onWarning: overrides.onWarning,
    })
    const lockPath = join("/locks", "ses_a.lock")
    return { fileSystem, time, lock, lockPath, mutexPath: `${lockPath}.reclaim` }
}

test("acquires a session lock with complete metadata and releases it", async () => {
    const { fileSystem, lock, lockPath } = setup()
    const handle = await lock.tryAcquire("ses_a", "run-a")

    assert.equal(handle.isHeld(), true)
    assert.equal(handle.sessionID, "ses_a")
    assert.equal(handle.lockPath, lockPath)
    assert.equal(fileSystem.directories.has("/locks"), true)

    const stored = JSON.parse(fileSystem.files.get(lockPath)!) as OobLockMetadata
    assert.deepEqual(stored, {
        sessionID: "ses_a",
        runId: "run-a",
        pid: 999,
        hostname: "host-a",
        startedAt: 1_000,
        heartbeatAt: 1_000,
    })
    assert.deepEqual(handle.metadata, stored)

    await handle.release()
    assert.equal(handle.isHeld(), false)
    assert.equal(fileSystem.files.has(lockPath), false)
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
    assert.equal(fileSystem.files.has(lockPath), true)
})

test("reclaims a lock whose same-host process is dead", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath } = setup({
        fileSystem,
        isProcessAlive: (pid) => pid !== 42,
    })
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))

    const handle = await lock.tryAcquire("ses_a", "run-a")
    assert.equal(handle.isHeld(), true)
    assert.equal((JSON.parse(fileSystem.files.get(lockPath)!) as OobLockMetadata).runId, "run-a")
})

test("reclaims a lock whose heartbeat exceeded the lease", async () => {
    const fileSystem = new FakeFileSystem()
    const time = clock(10_000)
    const { lock, lockPath } = setup({ fileSystem, time, leaseMs: 1_000 })
    fileSystem.setFile(
        lockPath,
        JSON.stringify(metadata({ runId: "old", hostname: "host-b", pid: 1, heartbeatAt: 1_000 })),
    )

    const handle = await lock.tryAcquire("ses_a", "run-a")
    assert.equal(handle.isHeld(), true)
})

test("reclaims a same-host lock once its heartbeat expires", async () => {
    const fileSystem = new FakeFileSystem()
    const time = clock(10_000)
    const { lock, lockPath } = setup({ fileSystem, time, leaseMs: 1_000 })
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "old", heartbeatAt: 1_000 })))

    const handle = await lock.tryAcquire("ses_a", "run-a")
    assert.equal(handle.isHeld(), true)
})

test("heartbeat keeps a live holder from being stolen when the lease would expire", async () => {
    const { fileSystem, time, lock, lockPath } = setup({ leaseMs: 1_000 })
    const holder = await lock.tryAcquire("ses_a", "run-a")

    time.advance(900)
    assert.equal(await holder.heartbeat(), true)
    time.advance(900)

    // Without the heartbeat refresh the original lease would have elapsed.
    assert.equal(time.now() - 1_000, 1_800)
    await assert.rejects(
        () => lock.tryAcquire("ses_a", "run-b"),
        (error: unknown) => error instanceof OobLockedError && error.holder?.runId === "run-a",
    )
    assert.equal((JSON.parse(fileSystem.files.get(lockPath)!) as OobLockMetadata).runId, "run-a")
})

test("does not steal a fresh lock from another host", async () => {
    const fileSystem = new FakeFileSystem()
    const time = clock(1_500)
    const { lock, lockPath } = setup({ fileSystem, time, leaseMs: 1_000 })
    fileSystem.setFile(
        lockPath,
        JSON.stringify(
            metadata({ runId: "other", hostname: "host-b", pid: 1, heartbeatAt: 1_000 }),
        ),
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

test("recovers a truncated lock file once it is older than the lease", async () => {
    const fileSystem = new FakeFileSystem()
    const time = clock(10_000)
    const { lock, lockPath } = setup({ fileSystem, time, leaseMs: 1_000 })
    fileSystem.setFile(lockPath, "", 1_000)

    const handle = await lock.tryAcquire("ses_a", "run-a")
    assert.equal(handle.isHeld(), true)
    assert.equal((JSON.parse(fileSystem.files.get(lockPath)!) as OobLockMetadata).runId, "run-a")
})

test("fails closed on a fresh empty lock file", async () => {
    const fileSystem = new FakeFileSystem()
    const time = clock(10_000)
    const { lock, lockPath } = setup({ fileSystem, time, leaseMs: 1_000 })
    fileSystem.setFile(lockPath, "", 10_000)

    await assert.rejects(
        () => lock.tryAcquire("ses_a", "run-a"),
        (error: unknown) =>
            error instanceof OobLockedError && /invalid metadata/.test(error.message),
    )
})

test("rejects metadata missing any required field", async () => {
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

test("release is idempotent and leaves a lock owned by another run untouched", async () => {
    const { fileSystem, lock, lockPath } = setup()
    const handle = await lock.tryAcquire("ses_a", "run-a")
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "run-b" })))

    await handle.release()
    await handle.release()
    assert.equal(handle.isHeld(), false)
    assert.equal((JSON.parse(fileSystem.files.get(lockPath)!) as OobLockMetadata).runId, "run-b")
    assert.equal(fileSystem.files.size, 1)
})

test("release never moves a foreign live lock aside", async () => {
    const { fileSystem, lock, lockPath } = setup()
    const handle = await lock.tryAcquire("ses_a", "run-a")
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "run-b" })))
    let renames = 0
    fileSystem.afterRename = () => {
        renames += 1
    }

    await handle.release()
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(handle.isHeld(), false)
    assert.equal(renames, 0)
    assert.equal((JSON.parse(fileSystem.files.get(lockPath)!) as OobLockMetadata).runId, "run-b")
})

test("release is a no-op when the lock file already disappeared", async () => {
    const { fileSystem, lock, lockPath } = setup()
    const handle = await lock.tryAcquire("ses_a", "run-a")
    fileSystem.files.delete(lockPath)

    await handle.release()
    assert.equal(handle.isHeld(), false)
})

test("release leaves unreadable metadata untouched", async () => {
    const { fileSystem, lock, lockPath } = setup()
    const handle = await lock.tryAcquire("ses_a", "run-a")
    fileSystem.setFile(lockPath, "{not json")

    await handle.release()
    assert.equal(handle.isHeld(), false)
    assert.equal(fileSystem.files.get(lockPath), "{not json")
})

test("release swallows filesystem failures so it cannot mask a run result", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath } = setup({ fileSystem })
    const handle = await lock.tryAcquire("ses_a", "run-a")
    fileSystem.unlinkErrorFor.set(lockPath, errno("EACCES"))

    await handle.release()
    assert.equal(handle.isHeld(), false)
    assert.equal(fileSystem.files.has(lockPath), true)
})

test("heartbeat refreshes metadata atomically only while the lock is still ours", async () => {
    const { fileSystem, time, lock, lockPath } = setup()
    const handle = await lock.tryAcquire("ses_a", "run-a")
    time.advance(500)

    assert.equal(await handle.heartbeat(), true)
    assert.equal(handle.metadata.heartbeatAt, 1_500)
    assert.equal(
        (JSON.parse(fileSystem.files.get(lockPath)!) as OobLockMetadata).heartbeatAt,
        1_500,
    )
    assert.equal(fileSystem.files.has(`${lockPath}.heartbeat.run-a`), false)

    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "run-b" })))
    assert.equal(await handle.heartbeat(), false)
    assert.equal(handle.isHeld(), false)
    assert.equal(await handle.heartbeat(), false)

    await handle.release()
})

test("heartbeat cleans up its staging file when the rename fails", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath } = setup({ fileSystem })
    const handle = await lock.tryAcquire("ses_a", "run-a")
    const temp = `${lockPath}.heartbeat.run-a`

    fileSystem.renameErrorFor.set(temp, errno("EIO"))
    await assert.rejects(() => handle.heartbeat(), /EIO/)
    assert.equal(fileSystem.files.has(temp), false)
    assert.equal(handle.isHeld(), true)
})

test("heartbeat surfaces the rename failure even when cleanup fails", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath } = setup({ fileSystem })
    const handle = await lock.tryAcquire("ses_a", "run-a")
    const temp = `${lockPath}.heartbeat.run-a`

    fileSystem.renameErrorFor.set(temp, errno("EIO"))
    fileSystem.unlinkErrorFor.set(temp, errno("EACCES"))
    await assert.rejects(() => handle.heartbeat(), /EIO/)
    assert.equal(fileSystem.files.has(temp), true)
    assert.equal(handle.isHeld(), true)
})

test("heartbeat stays held when the mutex never frees", async () => {
    const { fileSystem, lock, lockPath, mutexPath } = setup()
    const handle = await lock.tryAcquire("ses_a", "run-a")
    fileSystem.setFile(mutexPath, "busy")

    assert.equal(await handle.heartbeat(), true)
    assert.equal(handle.isHeld(), true)
    assert.equal(
        (JSON.parse(fileSystem.files.get(lockPath)!) as OobLockMetadata).heartbeatAt,
        1_000,
    )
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

test("renew refreshes the lease and requires the window to fit inside it", async () => {
    const time = clock(1_000)
    const { lock } = setup({ time, leaseMs: 1_000 })
    const handle = await lock.tryAcquire("ses_a", "run-a")
    time.advance(500)

    assert.equal(await handle.renew(1_000), true)
    assert.equal(handle.metadata.heartbeatAt, 1_500)
    assert.equal(handle.freshFor(1_000), true)
})

test("renew fails closed when the requested window cannot be covered", async () => {
    const time = clock(1_000)
    const { fileSystem, lock, lockPath } = setup({ time, leaseMs: 1_000 })
    const handle = await lock.tryAcquire("ses_a", "run-a")

    assert.equal(await handle.renew(1_001), false)
    assert.equal(handle.metadata.heartbeatAt, 1_000)
    assert.equal(
        (JSON.parse(fileSystem.files.get(lockPath)!) as OobLockMetadata).heartbeatAt,
        1_000,
    )
})

test("renew fails when the reclaim mutex stays busy instead of accepting a cached heartbeat", async () => {
    const { fileSystem, lock, mutexPath } = setup()
    const handle = await lock.tryAcquire("ses_a", "run-a")
    fileSystem.setFile(mutexPath, "busy")

    assert.equal(await handle.heartbeat(), true, "heartbeat keeps the cached held flag")
    assert.equal(await handle.renew(1), false, "admission renewal is strict")
    assert.equal(handle.metadata.heartbeatAt, 1_000)
    assert.equal(handle.isHeld(), true)
})

test("renew fails once the handle is no longer held", async () => {
    const { lock } = setup()
    const handle = await lock.tryAcquire("ses_a", "run-a")
    await handle.release()

    assert.equal(await handle.renew(1), false)
    assert.equal(handle.freshFor(0), false, "a released handle is never fresh")
})

test("renew fails when another run has taken over the lock", async () => {
    const time = clock(1_000)
    const { fileSystem, lock, lockPath } = setup({ time })
    const handle = await lock.tryAcquire("ses_a", "run-a")
    fileSystem.setFile(
        lockPath,
        JSON.stringify(metadata({ runId: "other", hostname: "host-b", heartbeatAt: 1_000 })),
    )

    assert.equal(await handle.renew(1), false)
    assert.equal(handle.isHeld(), false)
})

test("renew measures the lease remaining after the staged heartbeat is written", async () => {
    const time = clock(1_000)
    const { fileSystem, lock } = setup({ time, leaseMs: 1_000 })
    const handle = await lock.tryAcquire("ses_a", "run-a")
    const temp = `${handle.lockPath}.heartbeat.run-a`
    // The process is paused after the write: 900ms pass before the refresh
    // settles, leaving only 100ms of the written lease.
    fileSystem.afterWrite = (path) => {
        if (path === temp) {
            time.advance(900)
        }
    }

    assert.equal(await handle.renew(500), false)
    assert.equal(handle.metadata.heartbeatAt, 1_000)
    assert.equal(handle.isHeld(), true)
})

test("renew rejects a lease that expired to a negative remainder during the write", async () => {
    const time = clock(1_000)
    const { fileSystem, lock } = setup({ time, leaseMs: 1_000 })
    const handle = await lock.tryAcquire("ses_a", "run-a")
    const temp = `${handle.lockPath}.heartbeat.run-a`
    fileSystem.afterWrite = (path) => {
        if (path === temp) {
            time.advance(1_100)
        }
    }

    assert.equal(await handle.renew(0), false)
    assert.equal(handle.isHeld(), true)
})

test("renew accepts an unaborted signal", async () => {
    const { lock } = setup()
    const handle = await lock.tryAcquire("ses_a", "run-a")

    assert.equal(await handle.renew(1, new AbortController().signal), true)
})

test("renew refuses an already-aborted signal without touching the lock", async () => {
    const { fileSystem, lock, lockPath } = setup()
    const handle = await lock.tryAcquire("ses_a", "run-a")
    const stored = fileSystem.files.get(lockPath)
    const controller = new AbortController()
    controller.abort()

    assert.equal(await handle.renew(1, controller.signal), false)
    assert.equal(fileSystem.files.get(lockPath), stored)
    assert.equal(fileSystem.files.has(`${lockPath}.heartbeat.run-a`), false)
})

test("renew discards a staged heartbeat when the caller aborts mid-refresh", async () => {
    const { fileSystem, lock, lockPath } = setup()
    const handle = await lock.tryAcquire("ses_a", "run-a")
    const temp = `${lockPath}.heartbeat.run-a`
    const controller = new AbortController()
    fileSystem.afterWrite = (path) => {
        if (path === temp) {
            controller.abort()
        }
    }

    assert.equal(await handle.renew(1, controller.signal), false)
    assert.equal(fileSystem.files.has(temp), false)
    assert.equal(
        (JSON.parse(fileSystem.files.get(lockPath)!) as OobLockMetadata).heartbeatAt,
        1_000,
    )
})

test("renew reports false when its refresh settles after the caller aborted", async () => {
    const { fileSystem, time, lock, lockPath } = setup()
    const handle = await lock.tryAcquire("ses_a", "run-a")
    const controller = new AbortController()
    time.advance(500)
    fileSystem.afterRename = (from, to) => {
        if (from.endsWith(".heartbeat.run-a") && to === lockPath) {
            controller.abort()
        }
    }

    assert.equal(await handle.renew(1, controller.signal), false)
    assert.equal(handle.metadata.heartbeatAt, 1_500)
})

test("renew never publishes a staged heartbeat over a lock another run installed", async () => {
    const { fileSystem, lock, lockPath } = setup()
    const handle = await lock.tryAcquire("ses_a", "run-a")
    const temp = `${lockPath}.heartbeat.run-a`
    let renames = 0
    fileSystem.afterRename = () => {
        renames += 1
    }
    fileSystem.afterWrite = (path) => {
        if (path === temp) {
            fileSystem.setFile(
                lockPath,
                JSON.stringify(metadata({ runId: "run-b", heartbeatAt: 2_000 })),
            )
        }
    }

    assert.equal(await handle.renew(1), false)
    assert.equal(renames, 0)
    assert.equal(fileSystem.files.has(temp), false)
    assert.equal((JSON.parse(fileSystem.files.get(lockPath)!) as OobLockMetadata).runId, "run-b")
})

test("renew never publishes after the reclaim mutex is taken over", async () => {
    const time = clock(1_000)
    const { fileSystem, lock, lockPath, mutexPath } = setup({
        time,
        leaseMs: 5_000,
        mutexLeaseMs: 1_000,
    })
    const handle = await lock.tryAcquire("ses_a", "run-a")
    const temp = `${lockPath}.heartbeat.run-a`
    let renames = 0
    fileSystem.afterRename = () => {
        renames += 1
    }
    fileSystem.afterWrite = (path) => {
        if (path !== temp) {
            return
        }
        // A contender's mutex expired and it took over while this process was
        // paused after the ownership read; it installed its own lock.
        fileSystem.setFile(mutexPath, JSON.stringify(metadata({ runId: "run-b", pid: 2 })))
        fileSystem.setFile(
            lockPath,
            JSON.stringify(metadata({ runId: "run-b", pid: 2, heartbeatAt: 2_000 })),
        )
        time.advance(1_100)
    }

    assert.equal(await handle.renew(1), false)
    assert.equal(renames, 0, "a displaced owner must not rename over the new lock")
    assert.equal(fileSystem.files.has(temp), false)
    assert.equal((JSON.parse(fileSystem.files.get(lockPath)!) as OobLockMetadata).runId, "run-b")
})

test("renew discards a staged heartbeat when its mutex lease expired", async () => {
    const time = clock(1_000)
    const { fileSystem, lock, lockPath } = setup({
        time,
        leaseMs: 60_000,
        mutexLeaseMs: 1_000,
    })
    const handle = await lock.tryAcquire("ses_a", "run-a")
    const temp = `${lockPath}.heartbeat.run-a`
    fileSystem.afterWrite = (path) => {
        if (path === temp) {
            // The mutex still names this run but has aged past its lease; a
            // contender could already have displaced it.
            time.advance(1_100)
        }
    }

    assert.equal(await handle.renew(1), false)
    assert.equal(fileSystem.files.has(temp), false)
    assert.equal((JSON.parse(fileSystem.files.get(lockPath)!) as OobLockMetadata).runId, "run-a")
})

test("renew discards a staged heartbeat when the mutex vanishes before verification", async () => {
    const { fileSystem, lock, lockPath, mutexPath } = setup()
    const handle = await lock.tryAcquire("ses_a", "run-a")
    const temp = `${lockPath}.heartbeat.run-a`
    fileSystem.afterWrite = (path) => {
        if (path === temp) {
            fileSystem.files.delete(mutexPath)
            fileSystem.mtimes.delete(mutexPath)
        }
    }

    assert.equal(await handle.renew(1), false)
    assert.equal(fileSystem.files.has(temp), false)
    assert.equal((JSON.parse(fileSystem.files.get(lockPath)!) as OobLockMetadata).runId, "run-a")
})

test("renew discards a staged heartbeat when the mutex stat disappears", async () => {
    const { fileSystem, lock, lockPath } = setup()
    const handle = await lock.tryAcquire("ses_a", "run-a")
    const temp = `${lockPath}.heartbeat.run-a`
    fileSystem.afterWrite = (path) => {
        if (path === temp) {
            fileSystem.statErrorOnce = errno("ENOENT")
        }
    }

    assert.equal(await handle.renew(1), false)
    assert.equal(fileSystem.files.has(temp), false)
    assert.equal((JSON.parse(fileSystem.files.get(lockPath)!) as OobLockMetadata).runId, "run-a")
})

test("renew never publishes after another run reclaims the mutex and lock during the final read", async () => {
    const time = clock(1_000)
    const { fileSystem, lock, lockPath, mutexPath } = setup({
        time,
        leaseMs: 5_000,
        mutexLeaseMs: 5_000,
    })
    const handle = await lock.tryAcquire("ses_a", "run-a")
    const temp = `${lockPath}.heartbeat.run-a`
    const storedHeartbeat = handle.metadata.heartbeatAt
    let renames = 0
    fileSystem.afterRename = () => {
        renames += 1
    }
    let lockReads = 0
    let paused = false
    let resume!: () => void
    const gate = new Promise<void>((resolve) => {
        resume = resolve
    })
    let successor: Awaited<ReturnType<typeof lock.tryAcquire>> | undefined
    fileSystem.afterRead = async (path) => {
        if (path !== lockPath) {
            return
        }
        lockReads += 1
        if (lockReads !== 2) {
            return
        }
        // The read above has already captured this process's bytes. While it
        // is stalled, its mutex and lock leases lapse and another run claims
        // both, then starts.
        fileSystem.files.delete(mutexPath)
        fileSystem.mtimes.delete(mutexPath)
        fileSystem.files.delete(lockPath)
        fileSystem.mtimes.delete(lockPath)
        successor = await lock.tryAcquire("ses_a", "run-b")
        paused = true
        await gate
    }

    const renewal = handle.renew(1)
    while (!paused) {
        await new Promise((resolve) => setImmediate(resolve))
    }
    assert.ok(successor?.isHeld(), "the successor owns the reclaimed lock")
    const successorLock = fileSystem.files.get(lockPath)
    const successorMutex = fileSystem.files.get(mutexPath)
    resume()

    const admitted = await renewal
    assert.equal(admitted, false, "a displaced renewer is not admitted, so no runner starts")
    assert.equal(renames, 0, "the displaced renewer must not rename over the successor")
    assert.equal(fileSystem.files.get(lockPath), successorLock, "the successor's lock is intact")
    assert.equal(fileSystem.files.get(mutexPath), successorMutex, "the successor's mutex is intact")
    assert.equal(fileSystem.files.has(temp), false, "the staged heartbeat is discarded")
    assert.equal(handle.metadata.heartbeatAt, storedHeartbeat)
})

test("renew never publishes when only the mutex owner id changes", async () => {
    const { fileSystem, lock, lockPath, mutexPath } = setup()
    const handle = await lock.tryAcquire("ses_a", "run-a")
    const temp = `${lockPath}.heartbeat.run-a`
    const storedLock = fileSystem.files.get(lockPath)
    let renames = 0
    fileSystem.afterRename = () => {
        renames += 1
    }
    fileSystem.afterWrite = (path) => {
        if (path === temp) {
            // The lock still names this run; only the mutex generation moved.
            fileSystem.setFile(mutexPath, JSON.stringify(metadata({ runId: "run-b", pid: 2 })))
        }
    }

    assert.equal(await handle.renew(1), false)
    assert.equal(renames, 0)
    assert.equal(fileSystem.files.get(lockPath), storedLock)
    assert.equal(fileSystem.files.has(`${lockPath}.heartbeat.run-a`), false)
    assert.equal(
        (JSON.parse(fileSystem.files.get(mutexPath)!) as OobLockMetadata).runId,
        "run-b",
        "a mutex this process no longer owns is left in place",
    )
})

test("renew never publishes when the mutex bytes change under the same owner id", async () => {
    const { fileSystem, lock, lockPath, mutexPath } = setup()
    const handle = await lock.tryAcquire("ses_a", "run-a")
    const temp = `${lockPath}.heartbeat.run-a`
    const storedLock = fileSystem.files.get(lockPath)
    let renames = 0
    fileSystem.afterRename = () => {
        renames += 1
    }
    fileSystem.afterWrite = (path) => {
        if (path === temp) {
            fileSystem.setFile(
                mutexPath,
                JSON.stringify(metadata({ runId: "run-a", heartbeatAt: 999 })),
            )
        }
    }

    assert.equal(await handle.renew(1), false)
    assert.equal(renames, 0)
    assert.equal(fileSystem.files.get(lockPath), storedLock)
    assert.equal(fileSystem.files.has(temp), false)
})

test("renew never publishes when the mutex mtime changes under identical bytes", async () => {
    const time = clock(1_000)
    const { fileSystem, lock, lockPath, mutexPath } = setup({ time })
    const handle = await lock.tryAcquire("ses_a", "run-a")
    const temp = `${lockPath}.heartbeat.run-a`
    const storedLock = fileSystem.files.get(lockPath)
    const storedMutex = fileSystem.files.get(mutexPath)!
    let renames = 0
    fileSystem.afterRename = () => {
        renames += 1
    }
    fileSystem.afterWrite = (path) => {
        if (path === temp) {
            fileSystem.setFile(mutexPath, storedMutex, time.now() + 1)
        }
    }

    assert.equal(await handle.renew(1), false)
    assert.equal(renames, 0)
    assert.equal(fileSystem.files.get(lockPath), storedLock)
    assert.equal(fileSystem.files.has(temp), false)
})

test("renew discards the staged heartbeat when the caller aborts during the final read", async () => {
    const { fileSystem, lock, lockPath, mutexPath } = setup()
    const handle = await lock.tryAcquire("ses_a", "run-a")
    const temp = `${lockPath}.heartbeat.run-a`
    const storedLock = fileSystem.files.get(lockPath)
    const controller = new AbortController()
    let lockReads = 0
    let renames = 0
    let mutexReleases = 0
    const unlink = fileSystem.unlink.bind(fileSystem)
    fileSystem.unlink = async (path) => {
        if (path === mutexPath) {
            mutexReleases += 1
        }
        return unlink(path)
    }
    fileSystem.afterRename = () => {
        renames += 1
    }
    fileSystem.afterRead = (path) => {
        if (path !== lockPath) {
            return
        }
        lockReads += 1
        if (lockReads === 2) {
            // The ownership read already captured our bytes; the timeout lands
            // only after both async reads completed.
            controller.abort()
        }
    }

    assert.equal(await handle.renew(1, controller.signal), false)
    assert.equal(renames, 0, "an aborted refresh must not publish")
    assert.equal(fileSystem.files.get(lockPath), storedLock, "the lock is not mutated")
    assert.equal(fileSystem.files.has(temp), false)
    assert.equal(mutexReleases, 1, "the mutex is released exactly once")
})

test("retries acquisition when the claimed mutex vanishes after its create", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath, mutexPath } = setup({ fileSystem, isProcessAlive: () => false })
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))
    let first = true
    fileSystem.afterWrite = (path, options) => {
        if (path === mutexPath && options?.flag === "wx" && first) {
            first = false
            fileSystem.files.delete(mutexPath)
            fileSystem.mtimes.delete(mutexPath)
        }
    }

    const handle = await lock.tryAcquire("ses_a", "run-a")
    assert.equal(handle.isHeld(), true)
    assert.equal(fileSystem.files.has(mutexPath), false)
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
    assert.equal(fileSystem.files.has(lockPath), true)
    assert.equal(warnings.length, 1)
    assert.match(warnings[0]!, /reclaim mutex stayed busy/)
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

test("propagates unexpected read and write failures", async () => {
    const readFileSystem = new FakeFileSystem()
    readFileSystem.writeError = errno("EEXIST")
    readFileSystem.readError = errno("EIO")
    const reader = setup({ fileSystem: readFileSystem }).lock
    await assert.rejects(() => reader.tryAcquire("ses_a", "run-a"), /EIO/)

    const writeFileSystem = new FakeFileSystem()
    writeFileSystem.writeError = errno("EIO")
    const writer = setup({ fileSystem: writeFileSystem }).lock
    await assert.rejects(() => writer.tryAcquire("ses_a", "run-a"), /EIO/)
})

test("propagates a non-error filesystem failure", async () => {
    const fileSystem = new FakeFileSystem()
    fileSystem.writeFile = async () => {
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

test("uses the default clock, pid, hostname, lease, and liveness probe", async () => {
    const fileSystem = new FakeFileSystem()
    const lock = createOobSessionLock({ directory: "/locks", fileSystem })

    const first = await lock.tryAcquire("ses_defaults")
    assert.equal(typeof first.metadata.pid, "number")
    assert.equal(typeof first.metadata.hostname, "string")
    await assert.rejects(() => lock.tryAcquire("ses_defaults"), OobLockedError)
    await first.release()
})

test("propagates unexpected takeover failures", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath } = setup({ fileSystem, isProcessAlive: () => false })
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))
    fileSystem.unlinkErrorFor.set(lockPath, errno("EIO"))

    await assert.rejects(() => lock.tryAcquire("ses_a", "run-a"), /EIO/)
})

test("propagates an unexpected mutex write failure", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath, mutexPath } = setup({ fileSystem, isProcessAlive: () => false })
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))
    fileSystem.writeErrorFor.set(mutexPath, errno("EIO"))

    await assert.rejects(() => lock.tryAcquire("ses_a", "run-a"), /EIO/)
})

test("acquisition survives a mutex unlink failure", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath, mutexPath } = setup({ fileSystem, isProcessAlive: () => false })
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))
    fileSystem.unlinkErrorFor.set(mutexPath, errno("EACCES"))

    const handle = await lock.tryAcquire("ses_a", "run-a")
    assert.equal(handle.isHeld(), true)
})

test("retries when a contender removes the stale lock during takeover", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath } = setup({ fileSystem, isProcessAlive: () => false })
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))
    let reads = 0
    fileSystem.afterRead = (path) => {
        if (path === lockPath) {
            reads += 1
            if (reads === 2) {
                fileSystem.files.delete(lockPath)
            }
        }
    }

    const handle = await lock.tryAcquire("ses_a", "run-a")
    assert.equal(handle.isHeld(), true)
})

test("gives up after the bounded acquire attempts", async () => {
    const fileSystem = new FakeFileSystem()
    fileSystem.writeFile = async () => {
        throw errno("EEXIST")
    }
    fileSystem.readFile = async () => {
        throw errno("ENOENT")
    }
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

test("recovers when the lock file disappears before staleness can be read", async () => {
    const fileSystem = new FakeFileSystem()
    const time = clock(10_000)
    const { lock, lockPath } = setup({ fileSystem, time, leaseMs: 1_000 })
    fileSystem.setFile(lockPath, "{not json", 10_000)
    fileSystem.statErrorOnce = errno("ENOENT")

    await assert.rejects(
        () => lock.tryAcquire("ses_a", "run-a"),
        (error: unknown) =>
            error instanceof OobLockedError && /invalid metadata/.test(error.message),
    )
})

test("propagates an unexpected stat failure", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath } = setup({ fileSystem })
    fileSystem.setFile(lockPath, "{not json")
    fileSystem.statError = errno("EIO")

    await assert.rejects(() => lock.tryAcquire("ses_a", "run-a"), /EIO/)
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
    assert.equal((JSON.parse(fileSystem.files.get(lockPath)!) as OobLockMetadata).runId, "run-a")
    assert.equal(fileSystem.files.has(mutexPath), false)
})

test("recovers a leaked mutex older than the mutex lease", async () => {
    const fileSystem = new FakeFileSystem()
    const time = clock(10_000)
    const { lock, lockPath, mutexPath } = setup({
        fileSystem,
        time,
        leaseMs: 1_000,
        mutexLeaseMs: 1_000,
    })
    fileSystem.setFile(
        lockPath,
        JSON.stringify(metadata({ runId: "old", hostname: "host-b", heartbeatAt: 1_000 })),
    )
    fileSystem.setFile(
        mutexPath,
        JSON.stringify(metadata({ runId: "leaked", pid: 999, hostname: "host-a" })),
        1_000,
    )

    const handle = await lock.tryAcquire("ses_a", "run-a")
    assert.equal(handle.isHeld(), true)
    assert.equal(fileSystem.files.has(mutexPath), false)
})

test("recovers a leaked invalid mutex older than the mutex lease", async () => {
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

    const handle = await lock.tryAcquire("ses_a", "run-a")
    assert.equal(handle.isHeld(), true)
    assert.equal(fileSystem.files.has(mutexPath), false)
})

test("recovers a mutex whose mtime disappears during the stale check", async () => {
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
    fileSystem.setFile(
        mutexPath,
        JSON.stringify(metadata({ runId: "leaked", pid: 999, hostname: "host-a" })),
    )
    fileSystem.statErrorOnce = errno("ENOENT")

    const handle = await lock.tryAcquire("ses_a", "run-a")
    assert.equal(handle.isHeld(), true)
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
    assert.equal((JSON.parse(fileSystem.files.get(lockPath)!) as OobLockMetadata).runId, "dead")
    assert.equal(fileSystem.files.has(mutexPath), true)
})

test("fails closed when the stale mutex cannot be moved", async () => {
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
    fileSystem.renameErrorFor.set(mutexPath, errno("EACCES"))

    await assert.rejects(() => lock.tryAcquire("ses_a", "run-a"), /EACCES/)
})

test("restores a live mutex that replaced the stale one during recovery", async () => {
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
    fileSystem.afterRename = (from, to) => {
        if (from === mutexPath && to.startsWith(`${mutexPath}.stale.`)) {
            fileSystem.files.set(to, "fresh-bytes")
        }
    }

    await assert.rejects(
        () => lock.tryAcquire("ses_a", "run-a"),
        (error: unknown) =>
            error instanceof OobLockedError && /Could not acquire/.test(error.message),
    )
    assert.equal(fileSystem.files.get(mutexPath), "fresh-bytes")
})

test("drops the moved mutex copy when a newer mutex already holds the path", async () => {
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
    fileSystem.afterRename = (from, to) => {
        if (from === mutexPath && to.startsWith(`${mutexPath}.stale.`)) {
            fileSystem.files.set(to, "fresh-bytes")
            fileSystem.setFile(
                mutexPath,
                JSON.stringify(metadata({ runId: "newer", pid: 999, hostname: "host-a" })),
            )
        }
    }

    await assert.rejects(
        () => lock.tryAcquire("ses_a", "run-a"),
        (error: unknown) =>
            error instanceof OobLockedError && /Could not acquire/.test(error.message),
    )
    const stored = JSON.parse(fileSystem.files.get(mutexPath)!) as OobLockMetadata
    assert.equal(stored.runId, "newer")
    assert.equal(
        [...fileSystem.files.keys()].some((path) => path.startsWith(`${mutexPath}.stale.`)),
        false,
    )
})

test("release recovers a leaked dead-pid mutex instead of becoming a no-op", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath, mutexPath } = setup({
        fileSystem,
        isProcessAlive: (pid) => pid !== 42,
    })
    const handle = await lock.tryAcquire("ses_a", "run-a")
    fileSystem.setFile(
        mutexPath,
        JSON.stringify(metadata({ runId: "crashed", pid: 42, hostname: "host-a" })),
    )

    await handle.release()
    assert.equal(handle.isHeld(), false)
    assert.equal(fileSystem.files.has(lockPath), false)
    assert.equal(fileSystem.files.has(mutexPath), false)
})

test("heartbeat recovers a leaked dead-pid mutex and refreshes the lease", async () => {
    const fileSystem = new FakeFileSystem()
    const { time, lock, lockPath, mutexPath } = setup({
        fileSystem,
        isProcessAlive: (pid) => pid !== 42,
    })
    const handle = await lock.tryAcquire("ses_a", "run-a")
    time.advance(500)
    fileSystem.setFile(
        mutexPath,
        JSON.stringify(metadata({ runId: "crashed", pid: 42, hostname: "host-a" })),
    )

    assert.equal(await handle.heartbeat(), true)
    assert.equal(
        (JSON.parse(fileSystem.files.get(lockPath)!) as OobLockMetadata).heartbeatAt,
        1_500,
    )
    assert.equal(fileSystem.files.has(mutexPath), false)
})

test("recovers a stale mutex that vanished before it could be moved", async () => {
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
    const originalRename = fileSystem.rename.bind(fileSystem)
    let firstMutexRename = true
    fileSystem.rename = async (from, to) => {
        if (from === mutexPath && firstMutexRename) {
            firstMutexRename = false
            fileSystem.files.delete(mutexPath)
            throw errno("ENOENT")
        }
        return originalRename(from, to)
    }

    const handle = await lock.tryAcquire("ses_a", "run-a")
    assert.equal(handle.isHeld(), true)
    assert.equal(fileSystem.files.has(mutexPath), false)
})

test("leaves the mutex path free when the moved copy vanishes before verification", async () => {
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
    fileSystem.afterRename = (from, to) => {
        if (from === mutexPath) {
            fileSystem.files.delete(to)
        }
    }

    const handle = await lock.tryAcquire("ses_a", "run-a")
    assert.equal(handle.isHeld(), true)
    assert.equal(fileSystem.files.has(mutexPath), false)
})

test("acquires when restoring a raced mutex copy fails and the path is free", async () => {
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
    fileSystem.afterRename = (from, to) => {
        if (from === mutexPath && to.startsWith(`${mutexPath}.stale.`)) {
            fileSystem.files.set(to, "fresh-bytes")
            fileSystem.renameErrorOnce = errno("ENOENT")
        }
    }

    const handle = await lock.tryAcquire("ses_a", "run-a")
    assert.equal(handle.isHeld(), true)
    assert.equal((JSON.parse(fileSystem.files.get(lockPath)!) as OobLockMetadata).runId, "run-a")
})

test("keeps a newer mutex when dropping the moved copy fails", async () => {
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
    fileSystem.afterRename = (from, to) => {
        if (from === mutexPath && to.startsWith(`${mutexPath}.stale.`)) {
            fileSystem.files.set(to, "fresh-bytes")
            fileSystem.setFile(
                mutexPath,
                JSON.stringify(metadata({ runId: "newer", pid: 999, hostname: "host-a" })),
            )
            fileSystem.unlinkErrorOnce = errno("EACCES")
        }
    }

    await assert.rejects(
        () => lock.tryAcquire("ses_a", "run-a"),
        (error: unknown) =>
            error instanceof OobLockedError && /Could not acquire/.test(error.message),
    )
    const stored = JSON.parse(fileSystem.files.get(mutexPath)!) as OobLockMetadata
    assert.equal(stored.runId, "newer")
})

test("keeps a leftover verified tombstone when its unlink fails", async () => {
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
    fileSystem.afterRename = (from, to) => {
        if (from === mutexPath && to.startsWith(`${mutexPath}.stale.`)) {
            fileSystem.unlinkErrorOnce = errno("EACCES")
        }
    }

    const handle = await lock.tryAcquire("ses_a", "run-a")
    assert.equal(handle.isHeld(), true)
    assert.equal(
        [...fileSystem.files.keys()].some((path) => path.startsWith(`${mutexPath}.stale.`)),
        true,
    )
})

test("fails closed when the mutex disappears between create and read", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath, mutexPath } = setup({
        fileSystem,
        isProcessAlive: (pid) => pid !== 42,
    })
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))
    fileSystem.writeErrorFor.set(mutexPath, errno("EEXIST"))

    await assert.rejects(
        () => lock.tryAcquire("ses_a", "run-a"),
        (error: unknown) =>
            error instanceof OobLockedError && /Could not acquire/.test(error.message),
    )
})

test("release stays quiet when the mutex is busy and no warning sink is configured", async () => {
    const { fileSystem, lock, lockPath, mutexPath } = setup()
    const handle = await lock.tryAcquire("ses_a", "run-a")
    fileSystem.setFile(mutexPath, "busy")

    await handle.release()
    assert.equal(handle.isHeld(), false)
    assert.equal(fileSystem.files.has(lockPath), true)
})

test("[interleave a] a stale read cannot remove the lock another run acquired", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath } = setup({ fileSystem, isProcessAlive: (pid) => pid !== 42 })
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))

    const contender = createOobSessionLock({
        directory: "/locks",
        fileSystem,
        now: () => 1_000,
        pid: () => 999,
        hostname: () => "host-a",
        leaseMs: 1_000,
        isProcessAlive: (pid) => pid !== 42,
        sleep: async () => {},
    })
    let holder: Awaited<ReturnType<typeof contender.tryAcquire>> | undefined
    let interleaved = false
    fileSystem.afterRead = async (path) => {
        if (path === lockPath && !interleaved) {
            interleaved = true
            holder = await contender.tryAcquire("ses_a", "run-a")
        }
    }

    await assert.rejects(
        () => lock.tryAcquire("ses_a", "run-b"),
        (error: unknown) => error instanceof OobLockedError && error.holder?.runId === "run-a",
    )

    assert.ok(holder)
    assert.equal(holder.isHeld(), true)
    assert.equal((JSON.parse(fileSystem.files.get(lockPath)!) as OobLockMetadata).runId, "run-a")
    assert.equal(fileSystem.files.has(`${lockPath}.reclaim`), false)
})

test("[interleave b] a fresh acquire that wins during takeover is never overwritten", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath } = setup({ fileSystem, isProcessAlive: (pid) => pid !== 42 })
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))
    fileSystem.afterUnlink = (path) => {
        if (path === lockPath) {
            fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "run-c" })))
        }
    }

    await assert.rejects(
        () => lock.tryAcquire("ses_a", "run-b"),
        (error: unknown) => error instanceof OobLockedError && error.holder?.runId === "run-c",
    )
    assert.equal((JSON.parse(fileSystem.files.get(lockPath)!) as OobLockMetadata).runId, "run-c")
    assert.equal(fileSystem.files.has(`${lockPath}.reclaim`), false)
})

test("[interleave c] a release racing a reclaim fails closed and never deletes the new holder", async () => {
    const fileSystem = new FakeFileSystem()
    const warnings: string[] = []
    const { time, lock, lockPath } = setup({
        fileSystem,
        leaseMs: 1_000,
        onWarning: (message) => warnings.push(message),
    })
    const holder = await lock.tryAcquire("ses_a", "run-a")
    time.advance(2_000)

    fileSystem.afterUnlink = async (path) => {
        if (path === lockPath) {
            await holder.release()
        }
    }

    const next = await lock.tryAcquire("ses_a", "run-b")
    assert.equal(holder.isHeld(), false)
    assert.equal(next.isHeld(), true)
    assert.equal((JSON.parse(fileSystem.files.get(lockPath)!) as OobLockMetadata).runId, "run-b")
    assert.equal(warnings.length, 1)
    assert.match(warnings[0]!, /reclaim mutex stayed busy/)
    assert.equal(fileSystem.files.has(`${lockPath}.reclaim`), false)
})

test("[interleave c2] a release between the stale read and reclaim lets the new run acquire", async () => {
    const { fileSystem, time, lock, lockPath } = setup({ leaseMs: 1_000 })
    const holder = await lock.tryAcquire("ses_a", "run-a")
    time.advance(2_000)

    let released = false
    fileSystem.afterRead = async (path) => {
        if (path === lockPath && !released) {
            released = true
            await holder.release()
        }
    }

    const next = await lock.tryAcquire("ses_a", "run-b")
    assert.equal(holder.isHeld(), false)
    assert.equal(next.isHeld(), true)
    assert.equal((JSON.parse(fileSystem.files.get(lockPath)!) as OobLockMetadata).runId, "run-b")
})

test("[interleave d] two contenders reclaiming one stale lock yield exactly one winner", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath, mutexPath } = setup({
        fileSystem,
        isProcessAlive: (pid) => pid !== 42,
    })
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))

    const other = createOobSessionLock({
        directory: "/locks",
        fileSystem,
        now: () => 1_000,
        pid: () => 999,
        hostname: () => "host-a",
        leaseMs: 1_000,
        isProcessAlive: (pid) => pid !== 42,
        sleep: async () => {},
    })
    let loss: unknown
    let interleaved = false
    fileSystem.afterWrite = async (path, options) => {
        if (path === mutexPath && options?.flag === "wx" && !interleaved) {
            interleaved = true
            try {
                await other.tryAcquire("ses_a", "run-c")
            } catch (error) {
                loss = error
            }
        }
    }

    const winner = await lock.tryAcquire("ses_a", "run-b")
    assert.equal(winner.isHeld(), true)
    assert.ok(loss instanceof OobLockedError)
    assert.equal((JSON.parse(fileSystem.files.get(lockPath)!) as OobLockMetadata).runId, "run-b")
    assert.equal(fileSystem.files.has(mutexPath), false)
})

test("[interleave e] a reclaim that finds the lock gone retries instead of stealing", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath, mutexPath } = setup({
        fileSystem,
        isProcessAlive: () => false,
        leaseMs: 1_000,
    })
    fileSystem.setFile(lockPath, "{not json", -10_000)

    let reads = 0
    fileSystem.afterRead = (path) => {
        if (path === lockPath) {
            reads += 1
            if (reads === 2) {
                fileSystem.statErrorOnce = errno("ENOENT")
            }
        }
    }

    const handle = await lock.tryAcquire("ses_a", "run-a")
    assert.equal(handle.isHeld(), true)
    assert.equal(reads >= 2, true)
    assert.equal(fileSystem.files.has(mutexPath), false)
})

test("[interleave f] a reclaim that finds fresh invalid metadata fails closed", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath } = setup({ fileSystem, isProcessAlive: () => false })
    fileSystem.setFile(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))

    let reads = 0
    fileSystem.afterRead = (path) => {
        if (path === lockPath) {
            reads += 1
            if (reads === 1) {
                fileSystem.setFile(lockPath, "{not json", 1_000)
            }
        }
    }

    await assert.rejects(
        () => lock.tryAcquire("ses_a", "run-a"),
        (error: unknown) =>
            error instanceof OobLockedError && /invalid metadata/.test(error.message),
    )
    assert.equal(fileSystem.files.has(lockPath), true)
    assert.equal(fileSystem.files.has(`${lockPath}.reclaim`), false)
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

test("default process probe treats pid zero as dead and EPERM as alive", async () => {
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
        JSON.stringify(metadata({ runId: "zero", pid: 0, hostname: "host-a" })),
    )
    const handle = await lock.tryAcquire("ses_a", "run-a")
    assert.equal(handle.isHeld(), true)
    await handle.release()

    const originalKill = process.kill
    process.kill = (() => {
        throw errno("EPERM")
    }) as typeof process.kill
    try {
        fileSystem.setFile(
            lockPath,
            JSON.stringify(metadata({ runId: "eperm", pid: 1, hostname: "host-a" })),
        )
        await assert.rejects(() => lock.tryAcquire("ses_a", "run-a"), OobLockedError)
    } finally {
        process.kill = originalKill
    }
})

test("the node adapter reclaims a truncated lock by file age", async () => {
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
        const handle = await lock.tryAcquire("ses-age", "run-age")
        assert.equal(handle.isHeld(), true)
        assert.equal(JSON.parse(await readFile(lockPath, "utf8")).runId, "run-age")
        await handle.release()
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
