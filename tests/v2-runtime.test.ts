import assert from "node:assert/strict"
import test from "node:test"
import type { Plugin } from "@opencode/plugin"
import type { ConfigOptions } from "../lib/config"
import {
    OOB_LOCK_HEARTBEAT_MS,
    OOB_LOCK_LEASE_MS,
    createMemoryOobActiveRunRegistry,
    type OobSessionLock,
} from "../lib/compress/oob-lock"
import { DCP_NOTICE_PREFIX } from "../lib/compress/oob"
import { formatStatsMessage } from "../lib/commands/stats"
import type { LoggerDependencies } from "../lib/logger"
import type { PromptStoreOptions } from "../lib/prompts/store"
import type { StorageIo, StorageOptions } from "../lib/state"
import { resolveOobRunRegistry, setup } from "../lib/v2"
import { getV2CommandHost, registerV2CommandHost } from "../lib/v2/command-host"

/**
 * V2 runtime contract suite. The plugin runs entirely against fake V2 domains:
 * every host effect (sessions, agents, tools, commands, RPC, storage) is an
 * in-process fake, so these tests never touch the network, the filesystem, or
 * the process environment.
 */

const DIRECTORY = "/mem/v2-runtime"
const SESSION_ID = "ses_v2_runtime"

function configSeam(): ConfigOptions {
    return {
        env: {},
        homeDir: "/mem/home",
        exists: () => false,
        writeFile: () => {},
        mkdir: () => {},
        readFile: () => "",
    }
}

function loggerSeam(): LoggerDependencies {
    return {
        env: {},
        homedir: () => "/mem/home",
        existsSync: () => false,
        mkdir: async () => ({}),
        writeFile: async () => ({}),
        now: () => new Date(0),
        captureStack: () => [],
    }
}

function promptSeam(): PromptStoreOptions {
    return {
        fileSystem: {
            existsSync: () => false,
            statSync: () => ({ isDirectory: () => false }),
            readFileSync: () => "",
            writeFileSync: () => {},
            mkdirSync: () => ({}),
        },
        environment: {
            get: () => undefined,
            homedir: () => "/mem/home",
        },
    }
}

function lockSeam(calls: { acquire: number; release: number } = { acquire: 0, release: 0 }) {
    const lock: OobSessionLock = {
        directory: "/mem/locks",
        tryAcquire: async (sessionID) => {
            calls.acquire += 1
            const metadata = {
                sessionID,
                runId: "run-runtime",
                pid: 1,
                hostname: "host",
                startedAt: 1_000,
                heartbeatAt: 1_000,
            }
            return {
                sessionID,
                lockPath: `/mem/locks/${sessionID}.lock`,
                metadata,
                isHeld: () => true,
                freshFor: (minRemainingMs: number) =>
                    OOB_LOCK_LEASE_MS - (1_000 - metadata.heartbeatAt) >= minRemainingMs,
                leaseRemainingMs: () => OOB_LOCK_LEASE_MS,
                heartbeat: async () => {
                    metadata.heartbeatAt = 1_000
                    return true
                },
                renew: async (minRemainingMs: number) => {
                    metadata.heartbeatAt = 1_000
                    return OOB_LOCK_LEASE_MS >= minRemainingMs
                },
                release: async () => {
                    calls.release += 1
                },
            }
        },
    }
    return { lock, calls }
}

function memoryStorageIo(): StorageIo {
    const files = new Map<string, string>()
    return {
        existsSync: (path) => files.has(path),
        mkdir: async () => {},
        readFile: async (path) => {
            const content = files.get(path)
            if (content === undefined) {
                const error = new Error("ENOENT") as NodeJS.ErrnoException
                error.code = "ENOENT"
                throw error
            }
            return content
        },
        writeFile: async (path, content) => {
            files.set(path, content)
        },
        readdir: async () => [],
        renameSync: (from, to) => {
            const content = files.get(from)
            if (content === undefined) throw new Error("ENOENT")
            files.delete(from)
            files.set(to, content)
        },
        unlink: async (path) => {
            files.delete(path)
        },
    }
}

function storageSeam(): StorageOptions {
    return { baseDir: "/mem/state", io: memoryStorageIo(), now: () => 1 }
}

interface CommandEntry {
    name: string
    description?: string
    execute: (input: {
        sessionID: string
        prompt: { text: string }
        delivery: string
    }) => Promise<void>
}

interface ToolEntry {
    name: string
    execute?: (input: unknown, context: unknown) => Promise<unknown>
}

function runtimeHarness(
    options: {
        directory?: string
        sessionID?: string
        storage?: StorageOptions
        entries?: (sessionID: string) => unknown[]
    } = {},
) {
    const directory = options.directory ?? DIRECTORY
    const sessionID = options.sessionID ?? SESSION_ID
    const synthetics: string[] = []
    const prompts: Array<{ sessionID: string; text: string }> = []
    const hooks = new Map<string, (event: any) => Promise<unknown>>()
    const commands = new Map<string, CommandEntry>()
    const tools = new Map<string, ToolEntry>()
    const handlers: Record<string, (input: any, context: any) => Promise<any>> = {}
    const events: Array<{ name: string; data: unknown }> = []
    const permissionPrompts: unknown[] = []
    let contextReads = 0

    const session = {
        id: sessionID,
        agent: "build",
        model: { providerID: "provider", id: "model" },
        location: { directory, workspaceID: "ws-1" },
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
    }

    const ctx = {
        app: { name: "test", version: "0", channel: "test" },
        location: {
            directory,
            workspaceID: "ws-1",
            project: { id: "project-1", directory, canonical: directory },
        },
        model: {
            transform: async (callback: (editor: { list(): unknown[] }) => void) => {
                callback({ list: () => [] })
                return { dispose: async () => {} }
            },
        },
        session: {
            hook: async (name: string, callback: (event: any) => Promise<unknown>) => {
                hooks.set(name, callback)
                return { dispose: async () => {} }
            },
            get: async ({ sessionID: id }: { sessionID: string }) => {
                if (id !== sessionID) throw new Error(`unknown session ${id}`)
                return session
            },
            context: async ({ sessionID: id }: { sessionID: string }) => {
                if (id !== sessionID) throw new Error(`unknown session ${id}`)
                contextReads += 1
                return options.entries?.(id) ?? []
            },
            create: async () => ({ id: "child-1" }),
            wait: async () => {},
            prompt: async (input: { sessionID: string; text: string }) => {
                prompts.push({ sessionID: input.sessionID, text: input.text })
            },
            synthetic: async (input: { text: string }) => {
                synthetics.push(input.text)
            },
            interrupt: async () => {},
        },
        agent: {
            get: async ({ agentID }: { agentID: string }) => ({
                data: {
                    id: agentID,
                    permissions: [{ action: "compress", resource: "*", effect: "allow" }],
                },
            }),
        },
        permission: {
            assert: async (input: unknown) => {
                permissionPrompts.push(input)
            },
        },
        command: {
            transform: async (callback: (editor: { add(entry: CommandEntry): void }) => void) => {
                callback({ add: (entry) => commands.set(entry.name, entry) })
                return { dispose: async () => {} }
            },
        },
        tool: {
            transform: async (callback: (editor: { add(entry: ToolEntry): void }) => void) => {
                callback({ add: (entry) => tools.set(entry.name, entry) })
                return { dispose: async () => {} }
            },
        },
        rpc: {
            register: async (
                _definition: unknown,
                registered: Record<string, (input: any, context: any) => Promise<any>>,
            ) => {
                Object.assign(handlers, registered)
                return {
                    events: {
                        emit: async (name: string, data: unknown) => {
                            events.push({ name, data })
                        },
                    },
                    dispose: async () => {},
                }
            },
        },
    }

    const { lock, calls: lockCalls } = lockSeam()
    const optionsForSetup = {
        config: configSeam(),
        logger: loggerSeam(),
        prompts: promptSeam(),
        storage: options.storage ?? storageSeam(),
        lock,
        now: () => 1_000,
    }

    return {
        ctx,
        optionsForSetup,
        synthetics,
        prompts,
        hooks,
        commands,
        tools,
        handlers,
        events,
        permissionPrompts,
        lockCalls,
        contextReads: () => contextReads,
    }
}

async function boot(harness = runtimeHarness()) {
    const cleanup = await setup(harness.ctx as unknown as Plugin.Context, harness.optionsForSetup)
    return { harness, cleanup }
}

test("setup registers commands, tools, hooks, and RPC handlers through V2 domains", async () => {
    const { harness, cleanup } = await boot()

    assert.deepEqual([...harness.commands.keys()], ["dcp", "dcp-compress"])
    assert.deepEqual(
        [...harness.tools.keys()],
        ["compress", "dcp_oob_overview", "dcp_oob_read", "dcp_oob_compress"],
    )
    assert.deepEqual(
        [...harness.hooks.keys()],
        ["http.response", "experimental.ws.receive", "context", "compaction"],
    )
    assert.deepEqual(Object.keys(harness.handlers).sort(), [
        "compress",
        "manual",
        "snapshot",
        "status",
    ])
    assert.ok(getV2CommandHost(DIRECTORY)?.runOutOfBand)

    await cleanup?.()
    assert.equal(getV2CommandHost(DIRECTORY), undefined)
})

test("run registry resolution never constructs the filesystem adapter for injected locks", async () => {
    const lock = lockSeam().lock
    const explicit = createMemoryOobActiveRunRegistry({ directory: "/mem/explicit" })
    assert.equal(
        resolveOobRunRegistry({ runRegistry: explicit, lock }, lock, () => {
            throw new Error("explicit registry must win over the default factory")
        }),
        explicit,
    )

    const rejectedDefault = () => {
        throw new Error("an injected lock must pair with the in-memory registry")
    }
    const fromLock = resolveOobRunRegistry({ lock }, lock, rejectedDefault)
    assert.equal(fromLock.directory, "/mem/locks")
    await fromLock.write({
        sessionID: "ses_runtime_memory",
        runId: "run-memory",
        childSessionID: "child-memory",
    })
    assert.deepEqual(await fromLock.read("ses_runtime_memory"), {
        sessionID: "ses_runtime_memory",
        runId: "run-memory",
        childSessionID: "child-memory",
    })
    await fromLock.release("ses_runtime_memory", "run-memory")
    assert.equal(await fromLock.read("ses_runtime_memory"), undefined)

    const fromFactory = resolveOobRunRegistry({ createLock: () => lock }, lock, rejectedDefault)
    assert.equal(fromFactory.directory, "/mem/locks")
    assert.notEqual(fromFactory, fromLock, "each injected setup gets its own in-memory registry")

    const returned = createMemoryOobActiveRunRegistry({ directory: "/mem/default-registry" })
    let builtFor: string | undefined
    const defaulted = resolveOobRunRegistry({}, lock, (directory) => {
        builtFor = directory
        return returned
    })
    assert.equal(builtFor, "/mem/locks")
    assert.equal(defaulted, returned)

    // The production default builds the filesystem-backed registry without
    // performing any I/O during construction.
    assert.equal(resolveOobRunRegistry({}, lock).directory, "/mem/locks")
})

test("the V2 command domain executes /dcp context and /dcp-compress", async () => {
    const { harness, cleanup } = await boot()

    const dcp = harness.commands.get("dcp")
    assert.ok(dcp)
    await dcp.execute({ sessionID: SESSION_ID, prompt: { text: "context" }, delivery: "prompt" })
    assert.ok(
        harness.synthetics.some((text) => text.includes("DCP Context Analysis")),
        "the command must publish its analysis through the session domain",
    )

    const compress = harness.commands.get("dcp-compress")
    assert.ok(compress)
    await compress.execute({
        sessionID: SESSION_ID,
        prompt: { text: "focus on auth" },
        delivery: "prompt",
    })
    assert.equal(
        harness.prompts.length,
        1,
        `the manual trigger must be sent as a prompt: ${JSON.stringify(harness.synthetics)}`,
    )
    assert.match(harness.prompts[0]!.text, /compress triggered manually/)
    assert.match(harness.prompts[0]!.text, /focus on auth/)
    assert.deepEqual(harness.lockCalls, { acquire: 1, release: 1 })

    await cleanup?.()
})

test("the V2 /dcp stats command defers its all-time scan outside the session serial queue", async () => {
    const baseDir = "/mem/stats-runtime"
    const files = new Map<string, string>()
    const dirs = new Set<string>([baseDir])
    const sessionFile = `${baseDir}/${SESSION_ID}.json`
    const persisted = (totalPruneTokens: number, tools: Record<string, number>) =>
        JSON.stringify({
            manualMode: false,
            prune: {
                tools,
                messages: {
                    byMessageId: {},
                    blocksById: {},
                    activeBlockIds: [],
                    activeByAnchorMessageId: {},
                    nextBlockId: 1,
                    nextRunId: 1,
                },
            },
            nudges: {
                contextLimitAnchors: [],
                turnNudgeAnchors: [],
                iterationNudgeAnchors: [],
            },
            stats: { pruneTokenCounter: 0, totalPruneTokens },
            lastUpdated: "2026-01-01T00:00:00.000Z",
        })
    files.set(sessionFile, persisted(12, { s1: 1 }))
    files.set(
        `${baseDir}/other.json`,
        JSON.stringify({
            stats: { totalPruneTokens: 9, pruneTokenCounter: 0 },
            prune: {
                tools: { p1: 1, p2: 2 },
                messages: {
                    byMessageId: {
                        m1: { tokenCount: 1, allBlockIds: [1], activeBlockIds: [1] },
                    },
                },
            },
        }),
    )

    let scanStarted = false
    let releaseScan!: () => void
    const scanGate = new Promise<void>((resolve) => {
        releaseScan = resolve
    })
    const io: StorageIo = {
        existsSync: (path) => files.has(path) || dirs.has(path),
        mkdir: async (path) => {
            dirs.add(path)
        },
        readFile: async (path) => {
            const content = files.get(path)
            if (content === undefined) {
                const error = new Error("ENOENT") as NodeJS.ErrnoException
                error.code = "ENOENT"
                throw error
            }
            return content
        },
        writeFile: async (path, content) => {
            files.set(path, content)
        },
        readdir: async (path) => {
            scanStarted = true
            await scanGate
            return [...files.keys()]
                .filter((file) => file.startsWith(`${path}/`))
                .map((file) => file.slice(path.length + 1))
        },
    }
    const storage: StorageOptions = { baseDir, io, now: () => 1 }
    const harness = runtimeHarness({ storage, entries: () => [] })
    const { cleanup } = await boot(harness)
    let commandPromise: Promise<void> | undefined
    let manualPromise: Promise<unknown> | undefined
    try {
        const dcp = harness.commands.get("dcp")
        assert.ok(dcp)
        commandPromise = dcp.execute({
            sessionID: SESSION_ID,
            prompt: { text: "stats" },
            delivery: "prompt",
        })
        for (let tick = 0; tick < 50 && !scanStarted; tick += 1) {
            await new Promise((resolve) => setImmediate(resolve))
        }
        assert.equal(scanStarted, true, "the stats command must start its post-serial scan")
        assert.equal(harness.synthetics.length, 0, "output must wait for the scan to finish")

        let manualDone = false
        manualPromise = Promise.resolve(
            harness.handlers.manual!({ sessionID: SESSION_ID, enabled: true }, {}),
        ).finally(() => {
            manualDone = true
        })
        for (let tick = 0; tick < 50 && !manualDone; tick += 1) {
            await new Promise((resolve) => setImmediate(resolve))
        }
        assert.equal(
            manualDone,
            true,
            "a queued serial operation must run while the post-serial scan is pending",
        )
        assert.equal(
            harness.synthetics.length,
            0,
            "command output must still wait for the pending scan",
        )

        releaseScan()
        await commandPromise
        assert.equal(harness.synthetics.length, 1)
        assert.equal(
            harness.synthetics[0],
            `${DCP_NOTICE_PREFIX}\n${formatStatsMessage(12, 0, 1, 0, 0, {
                totalTokens: 21,
                totalTools: 3,
                totalMessages: 1,
                sessionCount: 2,
            })}`,
        )
    } finally {
        releaseScan()
        await commandPromise?.catch(() => {})
        await manualPromise?.catch(() => {})
        await cleanup?.()
    }
})

test("cleanup is identity-conditional for the command host", async () => {
    const hostA = { runOutOfBand: async () => undefined }
    const hostB = { runOutOfBand: async () => undefined }

    const disposeA = registerV2CommandHost(DIRECTORY, hostA)
    const disposeB = registerV2CommandHost(DIRECTORY, hostB)
    assert.equal(getV2CommandHost(DIRECTORY), hostB)

    // A stale cleanup from the older setup must leave the newer host in place.
    disposeA()
    assert.equal(getV2CommandHost(DIRECTORY), hostB)

    disposeB()
    assert.equal(getV2CommandHost(DIRECTORY), undefined)
    disposeB()
})

test("a stale setup cleanup cannot remove a newer setup's command host", async () => {
    const first = runtimeHarness()
    const second = runtimeHarness()
    const firstCleanup = await setup(first.ctx as unknown as Plugin.Context, first.optionsForSetup)
    const secondCleanup = await setup(
        second.ctx as unknown as Plugin.Context,
        second.optionsForSetup,
    )

    const newerHost = getV2CommandHost(DIRECTORY)
    assert.ok(newerHost?.runOutOfBand)

    await firstCleanup?.()
    assert.equal(
        getV2CommandHost(DIRECTORY),
        newerHost,
        "disposing the older setup must not clear the newer host",
    )

    await secondCleanup?.()
    assert.equal(getV2CommandHost(DIRECTORY), undefined)
})
