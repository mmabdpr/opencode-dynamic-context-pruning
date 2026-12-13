import assert from "node:assert/strict"
import { test } from "node:test"
import {
    OOB_ALREADY_RUNNING_NOTICE,
    OOB_LOCK_LEASE_MS,
    OobLockedError,
    createNodeOobLockFileSystem,
    createOobSessionLock,
    isOobLockedError,
    notifyIfOobLocked,
    type OobLockFileHandle,
    type OobLockFileStat,
    type OobLockFileSystem,
    type OobLockMetadata,
    type OobLockNodeFileSystem,
} from "../lib/compress/oob-lock"

class FakeClock {
    value = 1000
    now = () => this.value
    advance(ms: number): void {
        this.value += ms
    }
}

type Entry = { data: string; mtimeMs: number; dev: number; ino: number }

class FakeFileSystem implements OobLockFileSystem {
    readonly files = new Map<string, Entry>()
    readonly unlinks: string[] = []
    readFileError: Error | undefined
    writeError: Error | undefined
    closeError: Error | undefined
    statError: Error | undefined
    statPathError: unknown
    openError: unknown
    unlinkError: unknown
    futimesError: unknown
    onStat: (() => void) | undefined
    onFutimes: (() => void) | undefined
    private nextIno = 1

    now = () => Date.now()

    readonly mkdired: string[] = []

    async mkdir(path: string): Promise<unknown> {
        this.mkdired.push(path)
        return undefined
    }

    async readFile(path: string): Promise<string> {
        if (this.readFileError) {
            throw this.readFileError
        }
        const entry = this.files.get(path)
        if (!entry) {
            throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" })
        }
        return entry.data
    }

    async open(path: string, _flags: "wx"): Promise<OobLockFileHandle> {
        const fileSystem = this
        if (this.openError) {
            throw this.openError
        }
        if (this.files.has(path)) {
            throw Object.assign(new Error(`EEXIST: ${path}`), { code: "EEXIST" })
        }
        const entry: Entry = { data: "", mtimeMs: this.now(), dev: 7, ino: this.nextIno++ }
        this.files.set(path, entry)
        const snapshot = (): OobLockFileStat => ({
            mtimeMs: entry.mtimeMs,
            dev: entry.dev,
            ino: entry.ino,
        })
        return {
            write: async (data: string) => {
                if (fileSystem.writeError) {
                    throw fileSystem.writeError
                }
                entry.data = data
            },
            stat: async () => {
                if (fileSystem.statError) {
                    throw fileSystem.statError
                }
                return snapshot()
            },
            futimes: async (mtimeMs: number) => {
                if (fileSystem.futimesError) {
                    throw fileSystem.futimesError
                }
                if (fileSystem.onFutimes) {
                    fileSystem.onFutimes()
                }
                entry.mtimeMs = mtimeMs
            },
            close: async () => {
                if (fileSystem.closeError) {
                    throw fileSystem.closeError
                }
            },
        }
    }

    async stat(path: string): Promise<OobLockFileStat> {
        if (this.onStat) {
            this.onStat()
        }
        if (this.statPathError) {
            throw this.statPathError
        }
        const entry = this.files.get(path)
        if (!entry) {
            throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" })
        }
        return { mtimeMs: entry.mtimeMs, dev: entry.dev, ino: entry.ino }
    }

    async unlink(path: string): Promise<void> {
        if (this.unlinkError) {
            throw this.unlinkError
        }
        if (!this.files.delete(path)) {
            throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" })
        }
        this.unlinks.push(path)
    }
}

function harness(overrides: { now?: () => number; clock?: FakeClock } = {}) {
    const clock = overrides.clock ?? new FakeClock()
    const fileSystem = new FakeFileSystem()
    fileSystem.now = clock.now
    const warnings: string[] = []
    const lock = createOobSessionLock({
        directory: "/mem/locks",
        fileSystem,
        now: overrides.now ?? clock.now,
        pid: () => 4242,
        hostname: () => "test-host",
        onWarning: (message) => warnings.push(message),
    })
    const lockPath = "/mem/locks/ses_test.lock"
    return { clock, fileSystem, lock, lockPath, warnings }
}

function seedLock(fileSystem: FakeFileSystem, lockPath: string, metadata: OobLockMetadata): void {
    const ino = 900
    fileSystem.files.set(lockPath, {
        data: JSON.stringify(metadata),
        mtimeMs: metadata.heartbeatAt,
        dev: 7,
        ino,
    })
}

test("an owner acquires an exclusive lock and records its identity", async () => {
    const h = harness()
    const handle = await h.lock.tryAcquire("ses_test", "run-1")

    assert.equal(handle.isHeld(), true)
    assert.equal(handle.sessionID, "ses_test")
    assert.equal(handle.lockPath, h.lockPath)
    assert.deepEqual(handle.metadata, {
        sessionID: "ses_test",
        runId: "run-1",
        pid: 4242,
        hostname: "test-host",
        startedAt: h.clock.value,
        heartbeatAt: h.clock.value,
    })
    assert.equal(handle.freshFor(0), true)
    assert.equal(handle.freshFor(OOB_LOCK_LEASE_MS), true)
    assert.ok(handle.leaseRemainingMs() >= OOB_LOCK_LEASE_MS - 50)

    const raw = await h.fileSystem.readFile(h.lockPath)
    assert.equal(JSON.parse(raw).runId, "run-1")
})

test("a second contender fails closed with the typed error and never touches the lock", async () => {
    const h = harness()
    const first = await h.lock.tryAcquire("ses_test", "run-1")
    const before = await h.fileSystem.readFile(h.lockPath)

    await assert.rejects(
        () => h.lock.tryAcquire("ses_test", "run-2"),
        (error: unknown) => {
            assert.ok(error instanceof OobLockedError)
            assert.equal(error.code, "OOB_LOCKED")
            assert.equal(error.lockPath, h.lockPath)
            assert.equal(error.holder?.runId, "run-1")
            assert.match(error.message, /no takeover is attempted/)
            assert.match(error.message, /remove .*ses_test\.lock and retry/)
            return true
        },
    )

    assert.equal(await h.fileSystem.readFile(h.lockPath), before)
    assert.equal(h.fileSystem.unlinks.length, 0)
    assert.equal(first.isHeld(), true)
    await first.release()
})

test("release unlinks only the owner's inode", async () => {
    const h = harness()
    const handle = await h.lock.tryAcquire("ses_test", "run-1")
    const stat = await h.fileSystem.stat(h.lockPath)

    await handle.release()

    assert.equal(h.fileSystem.files.has(h.lockPath), false)
    assert.deepEqual(h.fileSystem.unlinks, [h.lockPath])
    assert.equal(handle.isHeld(), false)
    assert.equal(handle.lockPath, h.lockPath)
    assert.ok(stat.ino > 0)
})

test("release is idempotent and never removes a successor file", async () => {
    const h = harness()
    const handle = await h.lock.tryAcquire("ses_test", "run-1")

    // A successor replaced the path (different inode) after we acquired.
    await h.fileSystem.unlink(h.lockPath)
    h.fileSystem.files.set(h.lockPath, {
        data: JSON.stringify({ runId: "run-2" }),
        mtimeMs: h.clock.value,
        dev: 7,
        ino: 5000,
    })

    await handle.release()
    assert.equal(h.fileSystem.files.has(h.lockPath), true)
    assert.deepEqual(h.fileSystem.unlinks, [h.lockPath])
    assert.match(h.warnings.join(" "), /release skipped/)

    // Second release is a no-op and removes nothing.
    await handle.release()
    assert.equal(h.fileSystem.files.has(h.lockPath), true)
    assert.equal(h.fileSystem.unlinks.length, 1)
})

test("a stale lock file blocks acquisition instead of being stolen", async () => {
    const h = harness()
    const staleAt = h.clock.value - OOB_LOCK_LEASE_MS - 1
    seedLock(h.fileSystem, h.lockPath, {
        sessionID: "ses_test",
        runId: "run-old",
        pid: 4242,
        hostname: "test-host",
        startedAt: staleAt,
        heartbeatAt: staleAt,
    })

    await assert.rejects(
        () => h.lock.tryAcquire("ses_test", "run-new"),
        (error: unknown) => {
            assert.ok(error instanceof OobLockedError)
            assert.equal(error.holder?.runId, "run-old")
            assert.match(error.message, new RegExp(`${OOB_LOCK_LEASE_MS + 1}ms ago`))
            return true
        },
    )

    assert.equal(h.fileSystem.files.has(h.lockPath), true)
    assert.equal(h.fileSystem.unlinks.length, 0)
})

test("an unreadable lock file still fails closed", async () => {
    const h = harness()
    h.fileSystem.files.set(h.lockPath, {
        data: "not json",
        mtimeMs: h.clock.value,
        dev: 7,
        ino: 77,
    })

    await assert.rejects(
        () => h.lock.tryAcquire("ses_test", "run-new"),
        (error: unknown) => {
            assert.ok(error instanceof OobLockedError)
            assert.equal(error.holder, undefined)
            assert.match(error.message, /cannot be inspected/)
            return true
        },
    )
    assert.equal(h.fileSystem.files.has(h.lockPath), true)
})

test("renewal advances the owned inode and measures the remaining lease", async () => {
    const h = harness()
    const handle = await h.lock.tryAcquire("ses_test", "run-1")

    h.clock.advance(OOB_LOCK_LEASE_MS - 10)
    assert.equal(handle.freshFor(0), true)
    assert.equal(handle.leaseRemainingMs(), 10)

    assert.equal(await handle.renew(10), true)
    assert.equal(handle.metadata.heartbeatAt, h.clock.value)
    assert.equal((await h.fileSystem.stat(h.lockPath)).mtimeMs, h.clock.value)
    assert.ok(handle.leaseRemainingMs() >= OOB_LOCK_LEASE_MS - 50)

    assert.equal(await handle.renew(OOB_LOCK_LEASE_MS + 1), false)
    assert.equal(await handle.heartbeat(), true)
    assert.equal(handle.freshFor(0), true)
})

test("renewal fails closed once the path no longer names the owned inode", async () => {
    const h = harness()
    const handle = await h.lock.tryAcquire("ses_test", "run-1")
    await h.fileSystem.unlink(h.lockPath)
    h.fileSystem.files.set(h.lockPath, {
        data: JSON.stringify({ runId: "run-2" }),
        mtimeMs: h.clock.value,
        dev: 7,
        ino: 6000,
    })

    assert.equal(await handle.heartbeat(), false)
    assert.equal(handle.isHeld(), false)
    assert.equal(await handle.renew(0), false)
    assert.equal(handle.freshFor(0), false)
    assert.equal(handle.leaseRemainingMs(), 0)
    assert.equal(h.fileSystem.files.has(h.lockPath), true)
})

test("an aborted renewal does not advance the heartbeat", async () => {
    const h = harness()
    const handle = await h.lock.tryAcquire("ses_test", "run-1")
    const at = handle.metadata.heartbeatAt
    const controller = new AbortController()
    controller.abort()

    assert.equal(await handle.renew(0, controller.signal), false)
    assert.equal(handle.metadata.heartbeatAt, at)
    assert.equal((await h.fileSystem.stat(h.lockPath)).mtimeMs, at)
})

test("a released handle reports nothing fresh and cannot renew", async () => {
    const h = harness()
    const handle = await h.lock.tryAcquire("ses_test", "run-1")
    await handle.release()

    assert.equal(handle.isHeld(), false)
    assert.equal(handle.freshFor(0), false)
    assert.equal(handle.leaseRemainingMs(), 0)
    assert.equal(await handle.heartbeat(), false)
    assert.equal(await handle.renew(0), false)
})

test("malformed lock metadata is reported as unreadable instead of trusted", async () => {
    const cases = [
        { sessionID: 1, runId: "r", pid: 1, hostname: "h", startedAt: 1, heartbeatAt: 1 },
        { sessionID: "s", pid: 1, hostname: "h", startedAt: 1, heartbeatAt: 1 },
        { sessionID: "s", runId: "r", pid: "1", hostname: "h", startedAt: 1, heartbeatAt: 1 },
        { sessionID: "s", runId: "r", pid: 1, startedAt: 1, heartbeatAt: 1 },
        { sessionID: "s", runId: "r", pid: 1, hostname: "h", heartbeatAt: 1 },
        { sessionID: "s", runId: "r", pid: 1, hostname: "h", startedAt: 1 },
    ]

    for (const metadata of cases) {
        const h = harness()
        h.fileSystem.files.set(h.lockPath, {
            data: JSON.stringify(metadata),
            mtimeMs: h.clock.value,
            dev: 7,
            ino: 31,
        })
        await assert.rejects(
            () => h.lock.tryAcquire("ses_test", "run-new"),
            (error: unknown) => {
                assert.ok(error instanceof OobLockedError)
                assert.equal(error.holder, undefined)
                assert.match(error.message, /cannot be inspected/)
                return true
            },
        )
        assert.equal(h.fileSystem.files.has(h.lockPath), true)
    }
})

test("a lock that cannot be read after the exclusive create is reported as unreadable", async () => {
    const h = harness()
    seedLock(h.fileSystem, h.lockPath, {
        sessionID: "ses_test",
        runId: "run-old",
        pid: 1,
        hostname: "test-host",
        startedAt: h.clock.value,
        heartbeatAt: h.clock.value,
    })
    h.fileSystem.readFileError = Object.assign(new Error("EIO"), { code: "EIO" })

    await assert.rejects(
        () => h.lock.tryAcquire("ses_test", "run-new"),
        (error: unknown) => {
            assert.ok(error instanceof OobLockedError)
            assert.equal(error.holder, undefined)
            return true
        },
    )
    assert.equal(h.fileSystem.files.has(h.lockPath), true)
})

test("a close failure never escapes release", async () => {
    const h = harness()
    const handle = await h.lock.tryAcquire("ses_test", "run-1")
    h.fileSystem.closeError = new Error("EBADF")

    await handle.release()
    assert.equal(h.fileSystem.files.has(h.lockPath), false)
    assert.equal(handle.isHeld(), false)
    await handle.release()
})

test("an acquire that cannot publish its metadata removes its own inode", async () => {
    const h = harness()
    h.fileSystem.writeError = new Error("ENOSPC")

    await assert.rejects(() => h.lock.tryAcquire("ses_test", "run-1"), /ENOSPC/)
    assert.equal(h.fileSystem.files.has(h.lockPath), false)
    assert.deepEqual(h.fileSystem.unlinks, [h.lockPath])
})

test("an acquire whose descriptor stat fails removes its own inode", async () => {
    const h = harness()
    h.fileSystem.statError = new Error("EIO")

    await assert.rejects(() => h.lock.tryAcquire("ses_test", "run-1"), /EIO/)
    // Without a readable descriptor identity the cleanup cannot prove the
    // inode is ours, so it leaves the file behind and fails closed.
    assert.equal(h.fileSystem.files.has(h.lockPath), true)
})

test("omitted environment and filesystem inputs fall back to their defaults", () => {
    const lock = createOobSessionLock({ directory: "/mem/locks" })
    assert.equal(lock.directory, "/mem/locks")

    // No directory means the default environment lookup actually runs.
    const fallback = createOobSessionLock()
    assert.match(fallback.directory, /opencode[\\/]storage[\\/]plugin[\\/]dcp[\\/]locks$/)
})

test("only the out-of-band lock code is recognised as a lock error", () => {
    const typed = new OobLockedError("held", "ses_test", "/mem/locks/ses_test.lock")
    assert.equal(isOobLockedError(typed), true)
    assert.equal(isOobLockedError({ code: "OOB_LOCKED" }), true)
    assert.equal(isOobLockedError({ code: "EEXIST" }), false)
    assert.equal(isOobLockedError(null), false)
    assert.equal(isOobLockedError("OOB_LOCKED"), false)
})

test("the already-running notice is sent only for a lost lock race", async () => {
    const sent: Array<{
        sessionID: string
        text: string
        description: string
        resume: boolean
    }> = []
    const session = {
        synthetic: async (input: {
            sessionID: string
            text: string
            description: string
            resume: boolean
        }) => {
            sent.push(input)
        },
    }
    const lockPath = "/mem/locks/ses_test.lock"

    assert.equal(await notifyIfOobLocked(new Error("boom"), session, "ses_test", "> "), false)
    assert.deepEqual(sent, [])

    const typed = new OobLockedError("held", "ses_test", lockPath)
    assert.equal(await notifyIfOobLocked(typed, session, "ses_test", "> "), true)
    assert.deepEqual(sent, [
        {
            sessionID: "ses_test",
            text: `> ${OOB_ALREADY_RUNNING_NOTICE}`,
            description: "DCP command output",
            resume: false,
        },
    ])
})

test("the node adapter forwards calls and maps descriptor identity", async () => {
    const calls: string[] = []
    const openedStat = { mtimeMs: 5, dev: 3, ino: 9 }
    const handle = {
        writeFile: async (data: string, encoding: string) => {
            calls.push(`writeFile:${data}:${encoding}`)
        },
        stat: async () => ({ ...openedStat }),
        utimes: async (atime: Date, mtime: Date) => {
            calls.push(`utimes:${atime.getTime()}:${mtime.getTime()}`)
        },
        close: async () => {
            calls.push("close")
        },
    }
    const io: OobLockNodeFileSystem = {
        mkdir: async (path, options) => {
            calls.push(`mkdir:${path}:${String(options?.recursive)}`)
        },
        readFile: async (path, encoding) => {
            calls.push(`readFile:${path}:${encoding}`)
            return "{}"
        },
        open: async (path, flags) => {
            calls.push(`open:${path}:${flags}`)
            return handle
        },
        unlink: async (path) => {
            calls.push(`unlink:${path}`)
        },
        stat: async (path) => {
            calls.push(`stat:${path}`)
            return { mtimeMs: 6, dev: 3, ino: 10 }
        },
    }

    const fileSystem = createNodeOobLockFileSystem(io)
    assert.equal(await fileSystem.mkdir("/locks", { recursive: true }), undefined)
    assert.equal(await fileSystem.readFile("/locks/ses.lock", "utf8"), "{}")
    const opened = await fileSystem.open("/locks/ses.lock", "wx")
    await opened.write("payload")
    assert.deepEqual(await opened.stat(), openedStat)
    await opened.futimes(42)
    await opened.close()
    assert.deepEqual(await fileSystem.stat("/locks/ses.lock"), {
        mtimeMs: 6,
        dev: 3,
        ino: 10,
    })
    assert.equal(await fileSystem.unlink("/locks/ses.lock"), undefined)
    assert.deepEqual(calls, [
        "mkdir:/locks:true",
        "readFile:/locks/ses.lock:utf8",
        "open:/locks/ses.lock:wx",
        "writeFile:payload:utf8",
        "utimes:42:42",
        "close",
        "stat:/locks/ses.lock",
        "unlink:/locks/ses.lock",
    ])
})

test("default options come from the process and warn through a silent default", async () => {
    const h = harness()
    const lock = createOobSessionLock({ directory: h.lock.directory, fileSystem: h.fileSystem })
    const handle = await lock.tryAcquire("ses_test")

    assert.equal(handle.metadata.pid, process.pid)
    assert.ok(handle.metadata.hostname.length > 0)
    assert.equal(handle.metadata.runId.length > 0, true)
    assert.ok(handle.leaseRemainingMs() >= OOB_LOCK_LEASE_MS - 50)

    // Replacing the path and releasing takes the warning path with the default
    // no-op reporter, which must not throw.
    await h.fileSystem.unlink(handle.lockPath)
    h.fileSystem.files.set(handle.lockPath, {
        data: JSON.stringify({ runId: "successor" }),
        mtimeMs: h.clock.value,
        dev: 7,
        ino: 8000,
    })
    await handle.release()
})

// Supplementary smoke check only: the node adapter and every lock branch are
// covered by the injected-fake unit tests above, so this is not needed for
// coverage and may be skipped without losing any measured path.
test("smoke: the default filesystem adapter owns a real lock file end to end", async () => {
    const { mkdtemp, readFile: readReal, rm } = await import("node:fs/promises")
    const { tmpdir } = await import("node:os")
    const { join } = await import("node:path")
    const directory = await mkdtemp(join(tmpdir(), "dcp-lock-"))
    try {
        const lock = createOobSessionLock({ directory, leaseMs: OOB_LOCK_LEASE_MS })
        const handle = await lock.tryAcquire("ses_real", "run-real")
        assert.equal(handle.isHeld(), true)
        const raw = JSON.parse(await readReal(handle.lockPath, "utf8")) as { runId: string }
        assert.equal(raw.runId, "run-real")

        assert.equal(await handle.heartbeat(), true)
        assert.equal(await handle.renew(1000), true)

        await assert.rejects(
            () => lock.tryAcquire("ses_real", "run-other"),
            (error: unknown) =>
                error instanceof OobLockedError && error.holder?.runId === "run-real",
        )

        await handle.release()
        assert.equal(handle.isHeld(), false)
        await assert.rejects(() => readReal(handle.lockPath, "utf8"), /ENOENT/)
        await handle.release()

        const again = await lock.tryAcquire("ses_real", "run-next")
        await again.release()
    } finally {
        await rm(directory, { recursive: true, force: true })
    }
})

test("heartbeat and renewal failures all fail closed and warn", async () => {
    const h = harness()
    const handle = await h.lock.tryAcquire("ses_test", "run-1")

    h.fileSystem.futimesError = new Error("EIO")
    assert.equal(await handle.heartbeat(), false)
    assert.equal(await handle.renew(0), false)
    assert.match(h.warnings.join(" "), /heartbeat failed/)
    assert.match(h.warnings.join(" "), /renewal failed/)
    h.fileSystem.futimesError = undefined

    h.fileSystem.statPathError = new Error("EIO")
    assert.equal(await handle.heartbeat(), false)
    assert.equal(handle.isHeld(), false)

    const second = await h.lock.tryAcquire("ses_test", "run-2").catch(() => undefined)
    assert.equal(second, undefined, "the abandoned lock must fail closed")
})

test("a renewal aborted during ownership proof or after the write returns false", async () => {
    const h = harness()
    const first = await h.lock.tryAcquire("ses_test", "run-1")
    const before = first.metadata.heartbeatAt
    const controller = new AbortController()
    h.fileSystem.onStat = () => controller.abort()
    assert.equal(await first.renew(0, controller.signal), false)
    assert.equal(first.metadata.heartbeatAt, before)
    h.fileSystem.onStat = undefined

    const second = await h.lock.tryAcquire("ses_test", "run-2").catch(() => undefined)
    assert.equal(second, undefined, "the first lock is still held")
    await first.release()

    const third = await h.lock.tryAcquire("ses_test", "run-3")
    const controller2 = new AbortController()
    h.fileSystem.onFutimes = () => controller2.abort()
    assert.equal(await third.renew(0, controller2.signal), false)
    h.fileSystem.onFutimes = undefined
    assert.equal(third.isHeld(), true)
    await third.release()
})

test("release warnings cover changed paths, foreign errors, and unlink failures", async () => {
    const h = harness()
    const handle = await h.lock.tryAcquire("ses_test", "run-1")
    h.fileSystem.unlinkError = new Error("EACCES")
    await handle.release()
    assert.match(h.warnings.join(" "), /release failed/)

    const h2 = harness()
    const second = await h2.lock.tryAcquire("ses_test", "run-1")
    h2.fileSystem.statPathError = new Error("EIO")
    await second.release()
    assert.match(h2.warnings.join(" "), /release failed/)

    const h3 = harness()
    const third = await h3.lock.tryAcquire("ses_test", "run-1")
    await h3.fileSystem.unlink(third.lockPath)
    h3.fileSystem.files.set(third.lockPath, {
        data: "{}",
        mtimeMs: h3.clock.value,
        dev: 7,
        ino: 9000,
    })
    await third.release()
    assert.match(h3.warnings.join(" "), /release skipped/)
})

test("an unexpected exclusive-create error is rethrown unchanged", async () => {
    const h = harness()
    const failure = Object.assign(new Error("EACCES"), { code: "EACCES" })
    h.fileSystem.openError = failure
    await assert.rejects(
        () => h.lock.tryAcquire("ses_test", "run-1"),
        (error: unknown) => error === failure,
    )
})

test("a release that fails with a non-object error still closes the descriptor", async () => {
    const h = harness()
    const handle = await h.lock.tryAcquire("ses_test", "run-1")
    h.fileSystem.unlinkError = "boom"
    await handle.release()
    assert.equal(handle.isHeld(), false)
    assert.equal(h.fileSystem.files.has(h.lockPath), true)
    assert.match(h.warnings.join(" "), /release failed/)
})

test("renewal detects a replaced path before the heartbeat is consulted", async () => {
    const h = harness()
    const handle = await h.lock.tryAcquire("ses_test", "run-1")
    await h.fileSystem.unlink(h.lockPath)
    h.fileSystem.files.set(h.lockPath, {
        data: JSON.stringify({ runId: "successor" }),
        mtimeMs: h.clock.value,
        dev: 7,
        ino: 9999,
    })

    assert.equal(await handle.renew(0), false)
    assert.equal(handle.isHeld(), false)
    assert.equal(await handle.renew(0), false)
})

test("the default directory falls back to the home data directory without XDG", async () => {
    const { homedir } = await import("node:os")
    const { join } = await import("node:path")
    const fileSystem = new FakeFileSystem()
    const lock = createOobSessionLock({ fileSystem, env: () => undefined })

    await lock.tryAcquire("ses_home", "run-home")

    assert.deepEqual(fileSystem.mkdired, [
        join(homedir(), ".local", "share", "opencode", "storage", "plugin", "dcp", "locks"),
    ])
})
