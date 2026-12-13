/**
 * Filesystem-free fixture for the blockless range-writer guard.
 *
 * This file deliberately does not import ./helpers/isolate-data-home: the case
 * must run entirely on in-memory persistence and an inert in-memory lock so it
 * can never read or write the real OpenCode storage directory.
 */
import assert from "node:assert/strict"
import test from "node:test"
import {
    createOutOfBandRuntime,
    createOutOfBandTools,
    runOutOfBandAgent,
    type OutOfBandToolHost,
} from "../lib/compress/oob"
import { createSessionState, type StorageOptions } from "../lib/state"
import { assignMessageRefs } from "../lib/message-ids"
import type { OobSessionLock } from "../lib/compress/oob-lock"

function message(id: string, role: "user" | "assistant", created: number, text: string): any {
    return {
        info: {
            id,
            role,
            sessionID: "ses_test",
            time: { created },
            agent: "build",
            model: { providerID: "provider", modelID: "model" },
            tokens:
                role === "assistant"
                    ? { input: 5000, output: 100, reasoning: 0, cache: { read: 0, write: 0 } }
                    : undefined,
        },
        parts: [{ id: `${id}:text`, type: "text", text }],
    }
}

function logger(): any {
    return {
        info() {},
        debug() {},
        warn() {},
        error() {},
        saveContext: async () => {},
    }
}

function config(overrides: Record<string, any> = {}): any {
    return {
        compress: {
            mode: "range",
            permission: "allow",
            maxContextLimit: 1,
            outOfBand: "allow",
            outOfBandChunkTokens: 100000,
            outOfBandMaxChunks: 3,
            ...overrides,
        },
    }
}

/**
 * Complete in-memory persistence adapter. `writes` records every authoritative
 * write so the test can prove the cleanup save never reached a real file.
 */
function memoryStorage(): {
    storage: StorageOptions
    files: Map<string, string>
    writes: string[]
} {
    const files = new Map<string, string>()
    const writes: string[] = []
    const storage: StorageOptions = {
        baseDir: "/mem/oob-no-block",
        throwOnError: true,
        io: {
            existsSync: (path) => files.has(path),
            mkdir: async () => {},
            readFile: async (path) => {
                const content = files.get(path)
                if (content === undefined) {
                    throw new Error(`ENOENT: ${path}`)
                }
                return content
            },
            writeFile: async (path, content) => {
                writes.push(path)
                files.set(path, content)
            },
            readdir: async (path) =>
                [...files.keys()]
                    .filter((file) => file.startsWith(`${path}/`))
                    .map((file) => file.slice(path.length + 1)),
        },
    }
    return { storage, files, writes }
}

function inertLock(): OobSessionLock {
    return {
        directory: "/locks",
        async tryAcquire(sessionID) {
            return {
                sessionID,
                lockPath: `/locks/${sessionID}.lock`,
                metadata: {
                    sessionID,
                    runId: "run-inert",
                    pid: 1,
                    hostname: "host",
                    startedAt: 1,
                    heartbeatAt: 1,
                },
                isHeld: () => true,
                freshFor: () => true,
                leaseRemainingMs: () => Number.MAX_SAFE_INTEGER,
                async heartbeat() {
                    return true
                },
                renew: async () => true,
                async release() {},
            }
        },
    }
}

test("a range writer that creates no block fails the round without a reload or chunk", async () => {
    const sessionID = "ses_oob_no_block"
    const state = createSessionState("compact")
    state.sessionId = sessionID
    state.compressPermission = "allow"
    state.modelContextLimit = 100_000
    const messages = [
        message("m1", "user", 1, "alpha ".repeat(100)),
        message("m2", "assistant", 2, "beta ".repeat(100)),
        message("m3", "user", 3, "gamma ".repeat(100)),
        message("m4", "user", 4, "current request"),
    ]
    assignMessageRefs(state, messages)

    const storage = memoryStorage()
    let reloads = 0
    let reloadsAtWrite = -1
    let writerCalls = 0
    const host: OutOfBandToolHost = {
        config: config(),
        logger: logger(),
        runtime: createOutOfBandRuntime(),
        lock: inertLock(),
        loadTarget: async () => {
            reloads += 1
            assignMessageRefs(state, messages)
            return { state, messages }
        },
        // The blockless writer succeeds but never creates a block.
        legacyFor: () => ({
            async execute() {
                writerCalls += 1
                reloadsAtWrite = reloads
                return "Compressed messages."
            },
        }),
    }
    const tools = new Map(createOutOfBandTools(host).map((entry) => [entry.name, entry]))
    let run: { writes: number } | undefined
    const originalRegister = host.runtime.register.bind(host.runtime)
    host.runtime.register = (registered) => {
        originalRegister(registered)
        run = registered
    }

    const childID = "child-no-block"
    const captured: {
        rejection?: unknown
        reloadsBeforeWrite?: number
        reloadsAfterWrite?: number
        writesAfter?: number
    } = {}
    const session = {
        async create() {
            return { id: childID }
        },
        async prompt({ sessionID: childSessionID }: { sessionID: string }) {
            const read = tools.get("dcp_oob_read")
            const compress = tools.get("dcp_oob_compress")
            assert.ok(read && compress)
            await read.execute(
                { startRef: "@1@", endRef: "@3@", maxTokens: 200_000 } as any,
                {
                    id: "call-read",
                    sessionID: childSessionID,
                    agent: "build",
                    messageID: "m3",
                    progress: async () => {},
                    ask: async () => {},
                },
            )
            captured.reloadsBeforeWrite = reloads
            try {
                await compress.execute(
                    {
                        topic: "No block",
                        startId: "@1@",
                        endId: "@3@",
                        summary: "short summary",
                    } as any,
                    {
                        id: "call-compress",
                        sessionID: childSessionID,
                        agent: "build",
                        messageID: "m3",
                        progress: async () => {},
                        ask: async () => {},
                    },
                )
                captured.rejection = new Error("the blockless write unexpectedly succeeded")
            } catch (error) {
                captured.rejection = error
                captured.reloadsAfterWrite = reloads
                captured.writesAfter = run?.writes
            }
            // Drive the round outcome from the tool's own rejection instead of
            // substituting an unrelated prompt error.
            throw captured.rejection
        },
        async wait() {},
        async context() {
            return []
        },
        async get() {
            return {
                id: childID,
                agent: "build",
                model: { providerID: "provider", id: "model" },
                outcome: "succeeded",
            }
        },
        async synthetic() {},
        async interrupt() {},
    }

    const result = await runOutOfBandAgent({
        session: session as any,
        host,
        state,
        messages,
        sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        lock: inertLock(),
        storage: storage.storage,
        suppressSyntheticNotice: true,
    })

    assert.equal(
        (captured.rejection as Error)?.message,
        "The range compressor did not create a compression block.",
    )
    assert.equal(writerCalls, 1)
    assert.ok(captured.reloadsBeforeWrite !== undefined)
    assert.equal(
        reloadsAtWrite,
        (captured.reloadsBeforeWrite ?? 0) + 1,
        "only the pre-write load runs before the writer",
    )
    assert.equal(captured.reloadsAfterWrite, reloadsAtWrite, "the guard fails before the reload")
    assert.equal(captured.writesAfter, 0, "no chunk is counted")
    assert.equal(result.stopped, "failed")
    assert.equal(result.chunks, 0, "the failed round returns zero committed chunks")
    assert.equal(host.runtime.runs.size, 0)
    assert.equal(
        storage.writes.length,
        0,
        "a failed round publishes nothing through the in-memory adapter",
    )
})
