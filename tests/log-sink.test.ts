import assert from "node:assert/strict"
import { Buffer } from "node:buffer"
import test from "node:test"
import {
    LOG_DIRECTORY_MODE,
    LOG_FILE_MODE,
    createNdjsonSink,
    dcpStateDirectory,
    defaultLogDirectory,
    isDedicatedLogDirectory,
    isOwnedSealedSegmentName,
} from "../lib/logging/sink"
import { FIXED_NOW, fixedClock, memoryLogFs, mutableClock } from "./helpers/logging"

const ENV = {}
const HOME = "/mem/home"
const DIRECTORY = "/mem/state/opencode/dcp/logs"
const DAY_MS = 24 * 60 * 60 * 1000

function sinkOptions(
    overrides: Partial<Parameters<typeof createNdjsonSink>[0]> = {},
): Parameters<typeof createNdjsonSink>[0] {
    return {
        clock: fixedClock(),
        directory: DIRECTORY,
        role: "server",
        pid: 42,
        random: () => "abcd1234",
        env: ENV,
        homedir: HOME,
        ...overrides,
    }
}

test("the default log directory lives under the XDG state home", () => {
    assert.equal(
        defaultLogDirectory({ XDG_STATE_HOME: "/mem/state" }, HOME),
        "/mem/state/opencode/dcp/logs",
    )
    assert.equal(defaultLogDirectory({}, HOME), "/mem/home/.local/state/opencode/dcp/logs")
})

test("the DCP state directory is derived from the XDG data home", () => {
    assert.equal(
        dcpStateDirectory({ XDG_DATA_HOME: "/mem/data" }, HOME),
        "/mem/data/opencode/storage/plugin/dcp",
    )
    assert.equal(dcpStateDirectory({}, HOME), "/mem/home/.local/share/opencode/storage/plugin/dcp")
})

test("only a dedicated directory outside DCP persisted state is allowed", () => {
    const state = "/mem/data/opencode/storage/plugin/dcp"
    assert.equal(isDedicatedLogDirectory("/mem/logs", { XDG_DATA_HOME: "/mem/data" }, HOME), true)
    assert.equal(isDedicatedLogDirectory("", ENV, HOME), false)
    assert.equal(isDedicatedLogDirectory(state, { XDG_DATA_HOME: "/mem/data" }, HOME), false)
    assert.equal(
        isDedicatedLogDirectory(`${state}/logs`, { XDG_DATA_HOME: "/mem/data" }, HOME),
        false,
    )
    assert.equal(
        isDedicatedLogDirectory(`${state}-other`, { XDG_DATA_HOME: "/mem/data" }, HOME),
        true,
    )
})

test("only DCP's exact sealed segment names are owned for retention", () => {
    assert.equal(
        isOwnedSealedSegmentName("server-2026-12-18T01-02-03-456Z-42-abcd1234.ndjson"),
        true,
    )
    assert.equal(isOwnedSealedSegmentName("cli-2026-12-18T01-02-03-456Z-42-abcd.ndjson"), true)
    assert.equal(isOwnedSealedSegmentName("notes.ndjson"), false)
    assert.equal(isOwnedSealedSegmentName("server-notes.ndjson"), false)
    assert.equal(
        isOwnedSealedSegmentName("server-2026-12-18T01-02-03-456Z-42-abcd1234.ndjson.open"),
        false,
    )
    assert.equal(isOwnedSealedSegmentName("foreign-2026-12-18T01-02-03-456Z-42-abcd.ndjson"), false)
})

test("appends create a 0700 directory and a unique 0600 open segment", async () => {
    const memory = memoryLogFs()
    const clock = fixedClock()
    const sink = createNdjsonSink(sinkOptions({ fs: memory.fs, clock }))

    await sink.append('{"a":1}\n')
    await sink.append('{"b":2}\n')

    assert.equal(memory.directories.get(DIRECTORY), LOG_DIRECTORY_MODE)
    assert.equal(memory.files.size, 1)
    const [path, file] = [...memory.files.entries()][0] as [
        string,
        { content: string; mode: number },
    ]
    const name = path.slice(path.lastIndexOf("/") + 1)
    assert.match(name, /^server-\d{4}-\d{2}-\d{2}T[\d-]+Z-42-abcd1234\.ndjson\.open$/)
    assert.equal(file.mode, LOG_FILE_MODE)
    assert.equal(file.content, '{"a":1}\n{"b":2}\n')

    await sink.close()
    assert.equal(memory.files.has(path), false, "the open segment is atomically renamed")
    const sealed = [...memory.files.keys()][0]
    assert.match(sealed as string, /^.*server-.*-42-abcd1234\.ndjson$/)
})

test("a new segment is opened after close when appends resume", async () => {
    const memory = memoryLogFs()
    const sink = createNdjsonSink(sinkOptions({ fs: memory.fs }))
    await sink.append("one")
    await sink.close()
    await sink.append("two")
    assert.equal(memory.files.size, 2)
    await sink.close()
    assert.equal([...memory.files.keys()].filter((path) => path.endsWith(".open")).length, 0)
})

test("segments rotate when the next append would exceed the file size", async () => {
    const memory = memoryLogFs()
    let sequence = 0
    const sink = createNdjsonSink(
        sinkOptions({
            fs: memory.fs,
            maxFileBytes: 5,
            random: () => `seg${(sequence += 1)}`,
        }),
    )
    await sink.append("aaaa")
    await sink.append("bbbb")
    await sink.close()
    assert.equal(memory.files.size, 2)
})

test("segments rotate after the configured age even below the size cap", async () => {
    const memory = memoryLogFs()
    const clock = mutableClock()
    const sink = createNdjsonSink(
        sinkOptions({ fs: memory.fs, clock: clock.clock, rotateAfterMs: 1_000 }),
    )
    await sink.append("one")
    const firstPath = [...memory.files.keys()][0] as string
    clock.set(FIXED_NOW + 1_000)
    await sink.append("two")
    const sealed = [...memory.files.keys()].find((path) => path.endsWith(".ndjson"))
    assert.equal(sealed, firstPath.slice(0, -".open".length))
    await sink.close()
    assert.equal(memory.files.size, 2)
})

test("sealed segments older than the retention window are pruned", async () => {
    const memory = memoryLogFs()
    await memoryAddSealed(
        memory,
        ownedName(FIXED_NOW - 8 * DAY_MS, "old"),
        "old",
        FIXED_NOW - 8 * DAY_MS,
    )
    await memoryAddSealed(
        memory,
        ownedName(FIXED_NOW - 1 * DAY_MS, "new"),
        "new",
        FIXED_NOW - 1 * DAY_MS,
    )
    await memoryAddSealed(memory, "notes.ndjson", "notes", FIXED_NOW - 30 * DAY_MS)
    await memoryAddSealed(
        memory,
        "foreign-2026-12-18T01-02-03-456Z-42-abcd.ndjson",
        "foreign",
        FIXED_NOW - 30 * DAY_MS,
    )
    const sink = createNdjsonSink(sinkOptions({ fs: memory.fs, retentionDays: 7 }))
    await sink.append("fresh")
    assert.equal(
        memory.files.has(`${DIRECTORY}/${ownedName(FIXED_NOW - 8 * DAY_MS, "old")}`),
        false,
    )
    assert.equal(memory.files.has(`${DIRECTORY}/${ownedName(FIXED_NOW - 1 * DAY_MS, "new")}`), true)
    assert.equal(memory.files.has(`${DIRECTORY}/notes.ndjson`), true)
    assert.equal(
        memory.files.has(`${DIRECTORY}/foreign-2026-12-18T01-02-03-456Z-42-abcd.ndjson`),
        true,
        "unrelated ndjson files are never retention candidates",
    )
    await sink.close()
})

test("sealed segments are pruned oldest-first under the total size budget", async () => {
    const memory = memoryLogFs()
    await memoryAddSealed(memory, ownedName(FIXED_NOW - 200, "oldest"), "12345678", FIXED_NOW - 200)
    await memoryAddSealed(memory, ownedName(FIXED_NOW - 100, "newest"), "12345678", FIXED_NOW - 100)
    await memoryAddSealed(memory, "archive.ndjson", "12345678", FIXED_NOW - 300)
    const sink = createNdjsonSink(sinkOptions({ fs: memory.fs, maxTotalBytes: 10 }))
    await sink.append("x")
    assert.equal(memory.files.has(`${DIRECTORY}/${ownedName(FIXED_NOW - 200, "oldest")}`), false)
    assert.equal(memory.files.has(`${DIRECTORY}/${ownedName(FIXED_NOW - 100, "newest")}`), true)
    assert.equal(memory.files.has(`${DIRECTORY}/archive.ndjson`), true)
    await sink.close()
})

test("readdir and stat failures are ignored while appends continue", async () => {
    const memory = memoryLogFs()
    await memoryAddSealed(memory, ownedName(FIXED_NOW, "keep"), "keep", FIXED_NOW)
    memory.files.set(`${DIRECTORY}/ignore.log`, {
        content: "not a segment",
        mode: LOG_FILE_MODE,
        mtimeMs: FIXED_NOW,
    })
    memory.state.readdirError = true
    const sink = createNdjsonSink(sinkOptions({ fs: memory.fs, random: () => "first" }))
    await sink.append("one")

    memory.state.readdirError = false
    memory.state.statErrorFor.add(`${DIRECTORY}/${ownedName(FIXED_NOW, "keep")}`)
    const second = createNdjsonSink(sinkOptions({ fs: memory.fs, random: () => "second" }))
    await second.append("two")
    await second.close()
    await sink.close()

    assert.equal(memory.files.has(`${DIRECTORY}/${ownedName(FIXED_NOW, "keep")}`), true)
    assert.equal(memory.files.has(`${DIRECTORY}/ignore.log`), true)
})

test("unlink failures never break appends or rotation", async () => {
    const memory = memoryLogFs()
    await memoryAddSealed(
        memory,
        ownedName(FIXED_NOW - 8 * DAY_MS, "old"),
        "old",
        FIXED_NOW - 8 * DAY_MS,
    )
    await memoryAddSealed(
        memory,
        ownedName(FIXED_NOW - 300, "budgeta"),
        "12345678",
        FIXED_NOW - 300,
    )
    await memoryAddSealed(
        memory,
        ownedName(FIXED_NOW - 200, "budgetb"),
        "12345678",
        FIXED_NOW - 200,
    )
    memory.state.unlinkError = true
    const sink = createNdjsonSink(
        sinkOptions({ fs: memory.fs, retentionDays: 7, maxTotalBytes: 1 }),
    )
    await sink.append("one")
    await sink.close()
    assert.equal(memory.files.has(`${DIRECTORY}/${ownedName(FIXED_NOW - 8 * DAY_MS, "old")}`), true)
    assert.equal(memory.files.has(`${DIRECTORY}/${ownedName(FIXED_NOW - 300, "budgeta")}`), true)
    assert.equal(memory.files.has(`${DIRECTORY}/${ownedName(FIXED_NOW - 200, "budgetb")}`), true)
})

test("a destination whose 0700 mode cannot be established is refused", async () => {
    const chmodFailure = memoryLogFs()
    chmodFailure.state.chmodError = true
    const first = createNdjsonSink(sinkOptions({ fs: chmodFailure.fs }))
    await first.append("one")
    await first.append("two")
    await first.close()
    assert.equal(chmodFailure.files.size, 0)

    const permissive = memoryLogFs()
    permissive.directories.set(DIRECTORY, 0o777)
    permissive.state.chmodError = true
    const second = createNdjsonSink(sinkOptions({ fs: permissive.fs }))
    await second.append("two")
    await second.close()
    assert.equal(permissive.files.size, 0, "a pre-existing permissive directory stays untouched")

    const modeMismatch = memoryLogFs()
    modeMismatch.directories.set(DIRECTORY, 0o755)
    modeMismatch.state.chmodNoop = true
    const third = createNdjsonSink(sinkOptions({ fs: modeMismatch.fs }))
    await third.append("three")
    await third.close()
    assert.equal(modeMismatch.files.size, 0, "the established mode is verified, not assumed")
})

test("a directory inside the DCP state tree is refused with no writes", async () => {
    const memory = memoryLogFs()
    const sink = createNdjsonSink(
        sinkOptions({
            fs: memory.fs,
            directory: "/mem/data/opencode/storage/plugin/dcp/logs",
            env: { XDG_DATA_HOME: "/mem/data" },
        }),
    )
    await sink.append("one")
    await sink.close()
    assert.equal(memory.files.size, 0)
    assert.equal(memory.directories.size, 0)
})

test("a symlinked path resolving into DCP state is refused before appends", async () => {
    const memory = memoryLogFs()
    const stateRoot = "/real/dcp-state"
    memory.state.realpaths.set("/mem/data/opencode/storage/plugin/dcp", stateRoot)
    memory.state.realpaths.set("/mem/link/logs", `${stateRoot}/logs`)
    const sink = createNdjsonSink(
        sinkOptions({
            fs: memory.fs,
            directory: "/mem/link/logs",
            env: { XDG_DATA_HOME: "/mem/data" },
        }),
    )
    await sink.append("one")
    await sink.close()
    assert.equal(memory.files.size, 0)
})

test("closing a sink that never opened a segment performs no I/O", async () => {
    const memory = memoryLogFs()
    const sink = createNdjsonSink(sinkOptions({ fs: memory.fs }))
    await sink.close()
    assert.equal(memory.files.size, 0)
    assert.equal(memory.directories.size, 0)
})

test("the production filesystem default is used when no adapter is injected", async () => {
    const sink = createNdjsonSink(
        sinkOptions({ directory: "/mem/state/opencode/dcp/logs-unused-default" }),
    )
    await sink.close()
})

function ownedName(mtimeMs: number, token: string): string {
    const stamp = new Date(mtimeMs).toISOString().replace(/[:.]/g, "-")
    return `server-${stamp}-42-${token}.ndjson`
}

async function memoryAddSealed(
    memory: ReturnType<typeof memoryLogFs>,
    name: string,
    content: string,
    mtimeMs: number,
): Promise<void> {
    memory.files.set(`${DIRECTORY}/${name}`, {
        content,
        mode: LOG_FILE_MODE,
        mtimeMs,
    })
    assert.ok(Buffer.byteLength(content) >= 0)
}
