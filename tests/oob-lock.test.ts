import assert from "node:assert/strict"
import { test } from "node:test"
import {
    OOB_LOCK_LEASE_MS,
    OobLockedError,
    createOobSessionLock,
    type OobLockFileHandle,
    type OobLockFileStat,
    type OobLockFileSystem,
    type OobLockMetadata,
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
    private nextIno = 1

    now = () => Date.now()

    async mkdir(): Promise<unknown> {
        return undefined
    }

    async readFile(path: string): Promise<string> {
        const entry = this.files.get(path)
        if (!entry) {
            throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" })
        }
        return entry.data
    }

    async open(path: string, _flags: "wx"): Promise<OobLockFileHandle> {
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
                entry.data = data
            },
            stat: async () => snapshot(),
            futimes: async (mtimeMs: number) => {
                entry.mtimeMs = mtimeMs
            },
            close: async () => undefined,
        }
    }

    async stat(path: string): Promise<OobLockFileStat> {
        const entry = this.files.get(path)
        if (!entry) {
            throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" })
        }
        return { mtimeMs: entry.mtimeMs, dev: entry.dev, ino: entry.ino }
    }

    async unlink(path: string): Promise<void> {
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
    assert.equal(handle.leaseRemainingMs(), OOB_LOCK_LEASE_MS)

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
    assert.equal(handle.leaseRemainingMs(), OOB_LOCK_LEASE_MS)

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

    assert.equal(await handle.renew(0), false)
    assert.equal(handle.isHeld(), false)
    assert.equal(await handle.heartbeat(), false)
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
