import assert from "node:assert/strict"
import test from "node:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { homedir, hostname as osHostname, tmpdir } from "node:os"
import { join } from "node:path"
import {
    createOobSessionLock,
    isOobLockedError,
    OOB_LOCK_LEASE_MS,
    OobLockedError,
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
    directories = new Set<string>()
    readError?: NodeJS.ErrnoException
    writeError?: NodeJS.ErrnoException
    unlinkError?: NodeJS.ErrnoException
    renameError?: NodeJS.ErrnoException
    renameErrorOnce?: NodeJS.ErrnoException
    onStaleRename?: (from: string, to: string) => void

    async mkdir(path: string): Promise<unknown> {
        this.directories.add(path)
        return path
    }

    async readFile(path: string): Promise<string> {
        if (this.readError) throw this.readError
        const value = this.files.get(path)
        if (value === undefined) throw errno("ENOENT")
        return value
    }

    async writeFile(path: string, data: string, options?: { flag?: string }): Promise<unknown> {
        if (this.writeError) throw this.writeError
        if (options?.flag === "wx" && this.files.has(path)) throw errno("EEXIST")
        this.files.set(path, data)
        return undefined
    }

    async unlink(path: string): Promise<void> {
        if (this.unlinkError) throw this.unlinkError
        if (!this.files.delete(path)) throw errno("ENOENT")
    }

    async rename(from: string, to: string): Promise<void> {
        if (this.renameErrorOnce) {
            const error = this.renameErrorOnce
            this.renameErrorOnce = undefined
            throw error
        }
        if (this.renameError) throw this.renameError
        if (this.onStaleRename && to.includes(".stale.")) {
            this.onStaleRename(from, to)
            return
        }
        const value = this.files.get(from)
        if (value === undefined) throw errno("ENOENT")
        this.files.delete(from)
        this.files.set(to, value)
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
        isProcessAlive?: (pid: number) => boolean
    } = {},
) {
    const fileSystem = overrides.fileSystem ?? new FakeFileSystem()
    const time = overrides.time ?? clock()
    const lock = createOobSessionLock({
        directory: "/locks",
        fileSystem,
        now: time.now,
        pid: () => 999,
        hostname: () => "host-a",
        leaseMs: overrides.leaseMs ?? 1_000,
        isProcessAlive: overrides.isProcessAlive ?? (() => true),
    })
    const lockPath = join("/locks", "ses_a.lock")
    return { fileSystem, time, lock, lockPath }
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
})

test("reclaims a lock whose same-host process is dead", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath } = setup({
        fileSystem,
        isProcessAlive: (pid) => pid !== 42,
    })
    fileSystem.files.set(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))

    const handle = await lock.tryAcquire("ses_a", "run-a")
    assert.equal(handle.isHeld(), true)
    assert.equal((JSON.parse(fileSystem.files.get(lockPath)!) as OobLockMetadata).runId, "run-a")
})

test("reclaims a lock whose heartbeat exceeded the lease", async () => {
    const fileSystem = new FakeFileSystem()
    const time = clock(10_000)
    const { lock, lockPath } = setup({ fileSystem, time, leaseMs: 1_000 })
    fileSystem.files.set(
        lockPath,
        JSON.stringify(metadata({ runId: "old", hostname: "host-b", pid: 1, heartbeatAt: 1_000 })),
    )

    const handle = await lock.tryAcquire("ses_a", "run-a")
    assert.equal(handle.isHeld(), true)
})

test("reclaims a live same-host lock once its heartbeat expires", async () => {
    const fileSystem = new FakeFileSystem()
    const time = clock(10_000)
    const { lock, lockPath } = setup({ fileSystem, time, leaseMs: 1_000 })
    fileSystem.files.set(lockPath, JSON.stringify(metadata({ runId: "old", heartbeatAt: 1_000 })))

    const handle = await lock.tryAcquire("ses_a", "run-a")
    assert.equal(handle.isHeld(), true)
})

test("does not steal a fresh lock from another host", async () => {
    const fileSystem = new FakeFileSystem()
    const time = clock(1_500)
    const { lock, lockPath } = setup({ fileSystem, time, leaseMs: 1_000 })
    fileSystem.files.set(
        lockPath,
        JSON.stringify(
            metadata({ runId: "other", hostname: "host-b", pid: 1, heartbeatAt: 1_000 }),
        ),
    )

    await assert.rejects(() => lock.tryAcquire("ses_a", "run-a"), OobLockedError)
})

test("fails closed on unreadable lock metadata", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath } = setup({ fileSystem })
    fileSystem.files.set(lockPath, "{not json")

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
        fileSystem.files.set(lockPath, JSON.stringify(value))
        await assert.rejects(() => lock.tryAcquire("ses_a", "run-a"), OobLockedError)
    }

    for (const value of [null, "string", 42]) {
        const fileSystem = new FakeFileSystem()
        const { lock, lockPath } = setup({ fileSystem })
        fileSystem.files.set(lockPath, JSON.stringify(value))
        await assert.rejects(() => lock.tryAcquire("ses_a", "run-a"), OobLockedError)
    }
})

test("release is idempotent and leaves a lock owned by another run intact", async () => {
    const { fileSystem, lock, lockPath } = setup()
    const handle = await lock.tryAcquire("ses_a", "run-a")
    fileSystem.files.set(lockPath, JSON.stringify(metadata({ runId: "run-b" })))

    await handle.release()
    await handle.release()
    assert.equal(handle.isHeld(), false)
    assert.equal(fileSystem.files.has(lockPath), true)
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
    fileSystem.files.set(lockPath, "{not json")

    await handle.release()
    assert.equal(handle.isHeld(), false)
    assert.equal(fileSystem.files.get(lockPath), "{not json")
})

test("release swallows filesystem failures so it cannot mask a run result", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath } = setup({ fileSystem })
    const handle = await lock.tryAcquire("ses_a", "run-a")
    fileSystem.unlinkError = errno("EACCES")

    await handle.release()
    assert.equal(handle.isHeld(), false)
    assert.equal(fileSystem.files.has(lockPath), true)
})

test("heartbeat refreshes metadata only while the lock is still ours", async () => {
    const { fileSystem, time, lock, lockPath } = setup()
    const handle = await lock.tryAcquire("ses_a", "run-a")
    time.advance(500)

    assert.equal(await handle.heartbeat(), true)
    assert.equal(handle.metadata.heartbeatAt, 1_500)
    assert.equal(
        (JSON.parse(fileSystem.files.get(lockPath)!) as OobLockMetadata).heartbeatAt,
        1_500,
    )

    fileSystem.files.set(lockPath, JSON.stringify(metadata({ runId: "run-b" })))
    assert.equal(await handle.heartbeat(), false)
    assert.equal(handle.isHeld(), false)
    assert.equal(await handle.heartbeat(), false)

    await handle.release()
})

test("recognizes OOB lock errors by type or code", () => {
    assert.equal(isOobLockedError(new OobLockedError("busy", "ses", "/lock")), true)
    assert.equal(isOobLockedError({ code: "OOB_LOCKED" }), true)
    assert.equal(isOobLockedError({ code: "OTHER" }), false)
    assert.equal(isOobLockedError(null), false)
    assert.equal(isOobLockedError("OOB_LOCKED"), false)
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
    fileSystem.files.set(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))
    fileSystem.renameError = errno("EIO")

    await assert.rejects(() => lock.tryAcquire("ses_a", "run-a"), /EIO/)
})

test("retries when a contender removes the stale lock during takeover", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath } = setup({ fileSystem, isProcessAlive: () => false })
    fileSystem.files.set(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))
    fileSystem.renameErrorOnce = errno("ENOENT")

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

test("fails closed and restores a fresh lock stolen during stale takeover", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath } = setup({ fileSystem, isProcessAlive: () => false })
    fileSystem.files.set(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))
    fileSystem.onStaleRename = (from, to) => {
        fileSystem.files.delete(from)
        fileSystem.files.set(to, "fresh-bytes")
    }

    await assert.rejects(() => lock.tryAcquire("ses_a", "run-a"), OobLockedError)
    assert.equal(fileSystem.files.get(lockPath), "fresh-bytes")
})

test("fails closed and drops a stolen lock when a contender already owns the path", async () => {
    const fileSystem = new FakeFileSystem()
    const { lock, lockPath } = setup({ fileSystem, isProcessAlive: () => false })
    fileSystem.files.set(lockPath, JSON.stringify(metadata({ runId: "dead", pid: 42 })))
    fileSystem.onStaleRename = (from, to) => {
        fileSystem.files.delete(from)
        fileSystem.files.set(to, "fresh-bytes")
        fileSystem.files.set(lockPath, JSON.stringify(metadata({ runId: "contender" })))
    }

    await assert.rejects(() => lock.tryAcquire("ses_a", "run-a"), OobLockedError)
    assert.equal(
        (JSON.parse(fileSystem.files.get(lockPath)!) as OobLockMetadata).runId,
        "contender",
    )
})

test("uses the DCP data directory and its lease defaults", () => {
    const original = process.env.XDG_DATA_HOME
    try {
        process.env.XDG_DATA_HOME = "/xdg"
        const xdg = createOobSessionLock({ fileSystem: new FakeFileSystem() })
        assert.equal(xdg.directory, join("/xdg", "opencode", "storage", "plugin", "dcp", "locks"))

        delete process.env.XDG_DATA_HOME
        const home = createOobSessionLock({ fileSystem: new FakeFileSystem() })
        assert.equal(
            home.directory,
            join(homedir(), ".local", "share", "opencode", "storage", "plugin", "dcp", "locks"),
        )
        assert.equal(OOB_LOCK_LEASE_MS, 60 * 60 * 1000)
    } finally {
        if (original === undefined) {
            delete process.env.XDG_DATA_HOME
        } else {
            process.env.XDG_DATA_HOME = original
        }
    }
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

    fileSystem.files.set(
        lockPath,
        JSON.stringify(metadata({ runId: "alive", pid: process.pid, hostname: "host-a" })),
    )
    await assert.rejects(() => lock.tryAcquire("ses_a", "run-a"), OobLockedError)

    fileSystem.files.set(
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

    fileSystem.files.set(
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
        fileSystem.files.set(
            lockPath,
            JSON.stringify(metadata({ runId: "eperm", pid: 1, hostname: "host-a" })),
        )
        await assert.rejects(() => lock.tryAcquire("ses_a", "run-a"), OobLockedError)
    } finally {
        process.kill = originalKill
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
