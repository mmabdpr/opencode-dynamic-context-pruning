// Must stay first: points persistence at a throwaway XDG data directory.
import "./helpers/isolate-data-home"
import assert from "node:assert/strict"
import test, { after } from "node:test"
import { existsSync, unlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
    buildTranscript,
    DCP_NOTICE_PREFIX,
    createOutOfBandRuntime,
    createOutOfBandTools,
    OOB_DEFAULT_INSTRUCTION,
    OOB_DEFAULT_READ_TOKENS,
    OOB_READ_TOKEN_BUDGET,
    OOB_ROUND_READ_TOKEN_BUDGET,
    OOB_WALL_CLOCK_MS,
    OobDeadlineExceededError,
    parseOutOfBandWorkerDecision,
    projectContextTokens,
    PROTECTED_CONTENT_HEADINGS,
    runOutOfBandAgent,
    targetRevision,
    type OobRun,
    type OutOfBandToolHost,
} from "../lib/compress/oob"
import { assignMessageRefs } from "../lib/message-ids"
import {
    createSessionState,
    saveSessionState,
    type SessionState,
    type StorageOptions,
    type WithParts,
} from "../lib/state"
import { countAllMessageTokens, countTokens } from "../lib/token-utils"
import { allocateBlockId, wrapCompressedSummary } from "../lib/compress/state"
import { syncCompressionBlocks } from "../lib/messages"
import type { OobSessionLock } from "../lib/compress/oob-lock"

const sessionsToClean = new Set<string>()
const dataHome = process.env.XDG_DATA_HOME ?? ""
if (!dataHome) {
    throw new Error("tests must set XDG_DATA_HOME via tests/helpers/isolate-data-home")
}

after(() => {
    for (const sessionID of sessionsToClean) {
        const statePath = join(
            dataHome,
            "opencode",
            "storage",
            "plugin",
            "dcp",
            `${sessionID}.json`,
        )
        if (existsSync(statePath)) {
            unlinkSync(statePath)
        }
    }
})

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

/** Persistence seam backed by a Map so worker writes never touch the disk. */
function memoryStorage(): StorageOptions {
    const files = new Map<string, string>()
    return {
        io: {
            existsSync: (path) => files.has(path),
            mkdir: async () => {},
            readFile: async (path) => {
                const content = files.get(path)
                if (content === undefined) {
                    throw new Error(`unexpected read: ${path}`)
                }
                return content
            },
            writeFile: async (path, content) => {
                files.set(path, content)
            },
            readdir: async () => [...files.keys()],
        },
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

let sessionCounter = 0

function createTarget(options: { withBlock?: boolean; blockSummary?: string } = {}) {
    const sessionID = `ses_oob_tools_${Date.now()}_${sessionCounter++}`
    sessionsToClean.add(sessionID)
    const state = createSessionState("compact")
    state.sessionId = sessionID
    state.compressPermission = "allow"
    state.modelContextLimit = 100000
    const messages: WithParts[] = [
        message("m1", "user", 1, "alpha ".repeat(100)),
        message("m2", "assistant", 2, "beta ".repeat(100)),
        message("m3", "user", 3, "gamma ".repeat(100)),
        message("m4", "user", 4, "current request"),
    ]
    assignMessageRefs(state, messages)

    let block: any
    if (options.withBlock) {
        const body = [
            "old block summary ".repeat(200),
            PROTECTED_CONTENT_HEADINGS[0],
            "verbatim user prompt",
        ].join("\n")
        const summary = options.blockSummary ?? wrapCompressedSummary(1, body, "compact")
        block = {
            blockId: 1,
            runId: 1,
            active: true,
            deactivatedByUser: false,
            compressedTokens: 1000,
            summaryTokens: countTokens(summary),
            durationMs: 1,
            topic: "old block",
            startId: "@1@",
            endId: "@2@",
            anchorMessageId: "m2",
            compressMessageId: "m2",
            includedBlockIds: [],
            consumedBlockIds: [],
            parentBlockIds: [],
            directMessageIds: ["m1", "m2"],
            directToolIds: [],
            effectiveMessageIds: ["m1", "m2"],
            effectiveToolIds: [],
            createdAt: 1,
            summary,
        }
        state.prune.messages.blocksById.set(1, block)
        state.prune.messages.activeBlockIds.add(1)
        state.prune.messages.activeByAnchorMessageId.set("m2", 1)
        state.prune.messages.nextBlockId = 2
        for (const id of ["m1", "m2"]) {
            state.prune.messages.byMessageId.set(id, {
                tokenCount: 500,
                allBlockIds: [1],
                activeBlockIds: [1],
            })
        }
    }

    syncCompressionBlocks(state, logger(), messages)
    return { sessionID, state, messages, block }
}

function createHarness(
    options: {
        withBlock?: boolean
        blockSummary?: string
        storage?: StorageOptions
        maxWrites?: number
        maxToolCalls?: number
    } = {},
) {
    const target = createTarget(options)
    const runtime = createOutOfBandRuntime()
    const legacyCalls: Array<{ args: any; toolCtx: any }> = []

    const fakeLegacyFor = (state: SessionState, hooks?: { assertOwnership?: () => void }) => ({
        async execute(args: any, toolCtx: any) {
            // Mirror the production legacy writer's commit fence.
            hooks?.assertOwnership?.()
            legacyCalls.push({ args, toolCtx })
            const entry = args.content[0]
            const startId = state.messageIds.byRef.get(entry.startId)
            const endId = state.messageIds.byRef.get(entry.endId)
            if (!startId || !endId) {
                throw new Error("fake legacy could not resolve refs")
            }
            const startIndex = target.messages.findIndex((item) => item.info.id === startId)
            const endIndex = target.messages.findIndex((item) => item.info.id === endId)
            if (startIndex === -1 || endIndex === -1 || endIndex < startIndex) {
                throw new Error("fake legacy range is invalid")
            }
            const included = target.messages.slice(startIndex, endIndex + 1)
            const effectiveMessageIds = included.map((item) => item.info.id)
            const compressedTokens = included.reduce(
                (sum, item) => sum + countAllMessageTokens(item),
                0,
            )
            const blockId = allocateBlockId(state)
            const summary = wrapCompressedSummary(blockId, entry.summary, state.idFormat)
            const summaryTokens = countTokens(summary)
            const anchorMessageId = included[0]!.info.id
            state.prune.messages.blocksById.set(blockId, {
                blockId,
                runId: 1,
                active: true,
                deactivatedByUser: false,
                compressedTokens,
                summaryTokens,
                durationMs: 1,
                topic: args.topic,
                startId: entry.startId,
                endId: entry.endId,
                anchorMessageId,
                compressMessageId: toolCtx.messageID,
                compressCallId: toolCtx.id,
                includedBlockIds: [],
                consumedBlockIds: [],
                parentBlockIds: [],
                directMessageIds: effectiveMessageIds,
                directToolIds: [],
                effectiveMessageIds,
                effectiveToolIds: [],
                createdAt: Date.now(),
                summary,
            })
            state.prune.messages.activeBlockIds.add(blockId)
            state.prune.messages.activeByAnchorMessageId.set(anchorMessageId, blockId)
            for (const id of effectiveMessageIds) {
                const existing = state.prune.messages.byMessageId.get(id)
                if (existing) {
                    existing.allBlockIds.push(blockId)
                    existing.activeBlockIds.push(blockId)
                } else {
                    state.prune.messages.byMessageId.set(id, {
                        tokenCount: 0,
                        allBlockIds: [blockId],
                        activeBlockIds: [blockId],
                    })
                }
            }
            return "Compressed messages."
        },
    })

    const hostLogger = logger()
    // These tests exercise the agent loop, not cross-process locking. Inject an
    // inert lock so the unit suite never touches the real data directory.
    const inertLock: OobSessionLock = {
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
    const host: OutOfBandToolHost = {
        config: config({ outOfBandMaxChunks: options.maxWrites ?? 3 }),
        logger: hostLogger,
        runtime,
        lock: inertLock,
        loadTarget: async (sessionID) => {
            if (sessionID !== target.sessionID) {
                throw new Error("unexpected target")
            }
            assignMessageRefs(target.state, target.messages)
            syncCompressionBlocks(target.state, hostLogger, target.messages)
            return { state: target.state, messages: target.messages }
        },
        legacyFor: fakeLegacyFor,
        storage: options.storage,
    }
    const definitions = createOutOfBandTools(host)
    const tools = new Map(definitions.map((entry) => [entry.name, entry]))

    function registerRun(overrides: Partial<OobRun> = {}): OobRun {
        const run: OobRun = {
            targetSessionID: target.sessionID,
            childSessionID: "child-1",
            runId: "run-1",
            startedAt: Date.now(),
            expiresAt: Date.now() + 60_000,
            now: () => Date.now(),
            agent: "build",
            directory: "/tmp/project",
            instruction: "test instruction",
            toolCalls: 0,
            writes: 0,
            readTokens: 0,
            maxToolCalls: options.maxToolCalls ?? 20,
            maxWrites: options.maxWrites ?? 3,
            maxReadTokens: 2_000_000,
            lastProjectedTokens: 0,
            reclaimedTokens: 0,
            consecutiveNoProgress: 0,
            status: "running",
            initialBlockIds: [...target.state.prune.messages.activeBlockIds],
            revision: targetRevision(target.state, target.messages),
            blockReads: new Map(),
            rangeReads: new Map(),
            ownership: {
                runId: "run-1",
                active: true,
                controller: new AbortController(),
            },
            ...overrides,
        }
        runtime.register(run)
        return run
    }

    async function call(name: string, args: Record<string, unknown>, childID = "child-1") {
        const descriptor = tools.get(name as "dcp_oob_overview")
        assert.ok(descriptor, `missing tool ${name}`)
        const result = await descriptor.execute(args, {
            id: "call-oob",
            sessionID: childID,
            agent: "build",
            messageID: "msg-oob",
            progress: async () => {},
            ask: async () => {},
        })
        return typeof result === "string" ? result : String(result.output)
    }

    return { target, host, runtime, legacyCalls, registerRun, call, tools }
}

function childEntries(report: string) {
    return [
        {
            type: "assistant",
            id: "child-message-1",
            agent: "build",
            model: { providerID: "provider", id: "model" },
            time: { created: 1 },
            tokens: { input: 10, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
            content: [{ type: "text", text: report }],
        },
    ]
}

test("session persistence from this file lands in the isolated data home", async () => {
    const state = createSessionState("compact")
    state.sessionId = "ses_oob_tools_persistence_check"
    state.stats.totalPruneTokens = 3
    sessionsToClean.add(state.sessionId)

    await saveSessionState(state, logger())

    const statePath = join(
        dataHome,
        "opencode",
        "storage",
        "plugin",
        "dcp",
        `${state.sessionId}.json`,
    )
    assert.equal(statePath.startsWith(tmpdir()), true)
    assert.equal(existsSync(statePath), true)
})

test("overview exposes projected tokens, block refs, and paginated ranges", async () => {
    const harness = createHarness({ withBlock: true })
    harness.registerRun()

    const output = await harness.call("dcp_oob_overview", {})
    assert.match(output, /projectedContextTokens: \d+/)
    assert.match(output, /modelContextLimit: 100000/)
    assert.match(output, /activeCompressionBlocks: 1/)
    assert.match(output, /ref: @b1@/)
    assert.match(output, /candidateRanges:/)
    assert.match(output, /startRef: @3@/)
    assert.match(output, /endRef: @3@/)
    assert.match(output, /nextCursor: none/)
})

test("read is cursor-resumable and accounts for cumulative read tokens", async () => {
    const harness = createHarness()
    const run = harness.registerRun()

    const first = await harness.call("dcp_oob_read", {
        startRef: "@1@",
        endRef: "@3@",
        maxTokens: 50,
    })
    assert.match(first, /source: messages @1@\.\.@3@/)
    assert.match(first, /nextCursor: \d+/)
    assert.ok(run.readTokens > 0)
    const next = Number(/nextCursor: (\d+)/.exec(first)![1])

    let output = first
    let cursor = next
    for (let attempt = 0; attempt < 50; attempt++) {
        output = await harness.call("dcp_oob_read", {
            startRef: "@1@",
            endRef: "@3@",
            cursor,
            maxTokens: 50,
        })
        const match = /nextCursor: (\d+|none)/.exec(output)!
        if (match[1] === "none") {
            break
        }
        cursor = Number(match[1])
    }
    assert.match(output, /nextCursor: none/)
    assert.ok(run.readTokens > 50)
    assert.ok(run.readTokens <= run.maxReadTokens)
})

test("read of a block only marks it fully read after the cursor completes", async () => {
    const harness = createHarness({ withBlock: true })
    const run = harness.registerRun()

    const partial = await harness.call("dcp_oob_read", { startRef: "@b1@", maxTokens: 5 })
    assert.match(partial, /nextCursor: \d+/)
    assert.equal(run.blockReads.size, 0)

    const next = Number(/nextCursor: (\d+)/.exec(partial)![1])
    const complete = await harness.call("dcp_oob_read", {
        startRef: "@b1@",
        cursor: next,
        maxTokens: 200000,
    })
    assert.match(complete, /nextCursor: none/)
    assert.equal(run.blockReads.size, 1)
})

test("a final-character read completes the block so the follow-up write is accepted", async () => {
    // One UTF-16 code unit whose NFKC form costs more than the read allowance.
    // The forced one-character slice consumes the rest of the source, so the
    // read must be recorded as complete even though it hit the token bound.
    const summary = `${"filler ".repeat(400).trimEnd()}㍿`
    assert.ok(countTokens("㍿") > 1)
    const harness = createHarness({
        withBlock: true,
        blockSummary: summary,
        storage: memoryStorage(),
    })
    const run = harness.registerRun()

    const final = await harness.call("dcp_oob_read", {
        startRef: "@b1@",
        cursor: summary.length - 1,
        maxTokens: 1,
    })
    assert.match(final, /nextCursor: none/)
    assert.equal(run.blockReads.get(1), summary)

    const output = await harness.call("dcp_oob_compress", {
        topic: "Final character",
        startId: "@b1@",
        endId: "@b1@",
        summary: "short replacement",
    })
    assert.match(output, /block: @b2@/)
    assert.equal(harness.target.state.prune.messages.blocksById.get(1)?.active, false)
})

test("block replacement bypasses the range tool and preserves protected content", async () => {
    const harness = createHarness({ withBlock: true })
    const run = harness.registerRun()

    await harness.call("dcp_oob_read", { startRef: "@b1@" })
    const output = await harness.call("dcp_oob_compress", {
        topic: "New block",
        startId: "@b1@",
        endId: "@b1@",
        summary: "short replacement summary",
    })

    assert.equal(harness.legacyCalls.length, 0)
    assert.match(output, /block: @b2@/)
    assert.equal(run.writes, 1)
    assert.equal(harness.target.state.prune.messages.blocksById.get(1)?.active, false)
    const created = harness.target.state.prune.messages.blocksById.get(2)
    assert.equal(created?.active, true)
    assert.match(created?.summary ?? "", /short replacement summary/)
    assert.match(created?.summary ?? "", /verbatim user prompt/)
    assert.deepEqual(created?.consumedBlockIds, [1])
})

test("block replacement requires a completed read and rejects changed summaries", async () => {
    const harness = createHarness({ withBlock: true })
    harness.registerRun()

    await assert.rejects(
        harness.call("dcp_oob_compress", {
            topic: "No read",
            startId: "@b1@",
            endId: "@b1@",
            summary: "short",
        }),
        /Read compressed block/,
    )

    await harness.call("dcp_oob_read", { startRef: "@b1@" })
    harness.target.block.summary = harness.target.block.summary.replace(
        "old block summary",
        "OLD BLOCK SUMMARY",
    )
    await assert.rejects(
        harness.call("dcp_oob_compress", {
            topic: "Stale",
            startId: "@b1@",
            endId: "@b1@",
            summary: "short",
        }),
        /changed since it was read/,
    )
})

test("mixed block and message boundaries are rejected", async () => {
    const harness = createHarness({ withBlock: true })
    harness.registerRun()
    await harness.call("dcp_oob_read", { startRef: "@b1@" })

    await assert.rejects(
        harness.call("dcp_oob_compress", {
            topic: "Mixed",
            startId: "@b1@",
            endId: "@3@",
            summary: "short",
        }),
        /Mixed or multi-block ranges/,
    )
    assert.equal(harness.legacyCalls.length, 0)
})

test("raw range compression uses the range tool and enforces the write budget", async () => {
    const harness = createHarness({ maxWrites: 1 })
    const run = harness.registerRun()
    const beforeOverview = await harness.call("dcp_oob_overview", {})
    const beforeProjected = Number(/projectedContextTokens: (\d+)/.exec(beforeOverview)![1])
    await harness.call("dcp_oob_read", {
        startRef: "@1@",
        endRef: "@3@",
        maxTokens: 200_000,
    })

    const output = await harness.call("dcp_oob_compress", {
        topic: "Auth",
        startId: "@1@",
        endId: "@3@",
        summary: "short summary",
    })

    assert.equal(harness.legacyCalls.length, 1)
    assert.match(output, /write: 1\/1/)
    assert.match(output, /status: round write budget exhausted/)
    assert.equal(run.status, "budget-exhausted")
    assert.equal(run.writes, 1)
    assert.ok(run.reclaimedTokens > 0)

    const afterOverview = await harness.call("dcp_oob_overview", {})
    const afterProjected = Number(/projectedContextTokens: (\d+)/.exec(afterOverview)![1])
    assert.ok(afterProjected < beforeProjected)

    await assert.rejects(
        harness.call("dcp_oob_compress", {
            topic: "Again",
            startId: "@1@",
            endId: "@3@",
            summary: "another summary",
        }),
        /write budget is exhausted/,
    )
})

test("a mid-run permission denial blocks writes", async () => {
    const harness = createHarness({ maxWrites: 3 })
    harness.registerRun()
    harness.target.state.compressPermission = "deny"

    await assert.rejects(
        harness.call("dcp_oob_compress", {
            topic: "Denied",
            startId: "@1@",
            endId: "@3@",
            summary: "short",
        }),
        /requires compress permission "allow"/,
    )
    assert.equal(harness.legacyCalls.length, 0)
})

test("a raw range that changed after it was read is rejected", async () => {
    const harness = createHarness({ maxWrites: 3 })
    harness.registerRun()
    await harness.call("dcp_oob_read", { startRef: "@1@", endRef: "@3@" })

    const first = harness.target.messages[0]!.parts[0] as any
    first.text = first.text.replace("alpha", "ALPHA")
    await assert.rejects(
        harness.call("dcp_oob_compress", {
            topic: "Stale read",
            startId: "@1@",
            endId: "@3@",
            summary: "short",
        }),
        /changed since it was read/,
    )
    assert.equal(harness.legacyCalls.length, 0)
})

test("concurrent target changes are rejected before a write", async () => {
    const harness = createHarness({ maxWrites: 3 })
    harness.registerRun()

    harness.target.messages.push(message("m5", "user", 5, "concurrent message"))
    assignMessageRefs(harness.target.state, harness.target.messages)

    await assert.rejects(
        harness.call("dcp_oob_compress", {
            topic: "Stale",
            startId: "@1@",
            endId: "@3@",
            summary: "short",
        }),
        /target context changed/,
    )
    assert.equal(harness.legacyCalls.length, 0)

    await harness.call("dcp_oob_overview", {})
    await harness.call("dcp_oob_read", {
        startRef: "@1@",
        endRef: "@3@",
        maxTokens: 200_000,
    })
    const recovered = await harness.call("dcp_oob_compress", {
        topic: "Recovered",
        startId: "@1@",
        endId: "@3@",
        summary: "short",
    })
    assert.match(recovered, /write applied/)
    assert.equal(harness.legacyCalls.length, 1)
})

function rangeWriter(consumedBlockIds: number[], withCallId: boolean) {
    return (state: SessionState, hooks?: { assertOwnership?: () => void }) => ({
        async execute(args: any, toolCtx: any) {
            hooks?.assertOwnership?.()
            const entry = args.content[0]
            const blockId = allocateBlockId(state)
            const summary = wrapCompressedSummary(blockId, entry.summary, state.idFormat)
            state.prune.messages.blocksById.set(blockId, {
                blockId,
                runId: 1,
                active: true,
                deactivatedByUser: false,
                compressedTokens: 1000,
                summaryTokens: countTokens(summary),
                durationMs: 1,
                topic: args.topic,
                startId: entry.startId,
                endId: entry.endId,
                anchorMessageId: "m1",
                compressMessageId: "m1",
                compressCallId: withCallId ? toolCtx.id : undefined,
                includedBlockIds: [],
                consumedBlockIds,
                parentBlockIds: [],
                directMessageIds: ["m1", "m2", "m3"],
                directToolIds: [],
                effectiveMessageIds: ["m1", "m2", "m3"],
                effectiveToolIds: [],
                createdAt: Date.now(),
                summary,
            } as any)
            state.prune.messages.activeBlockIds.add(blockId)
            state.prune.messages.activeByAnchorMessageId.set("m1", blockId)
            return "Compressed messages."
        },
    })
}

test("a range writer without a call-id stamp is matched by the new-block diff", async () => {
    const harness = createHarness({ maxWrites: 3 })
    const run = harness.registerRun()
    run.rangeReads.set("@1@:@3@", buildTranscript(harness.target.messages, 0, 2))
    // The diff fallback must find a new block when the writer does not stamp
    // the call ID, and a consumed block that is already gone contributes zero.
    harness.host.legacyFor = rangeWriter([999], false) as any

    const output = await harness.call("dcp_oob_compress", {
        topic: "diff fallback",
        startId: "@1@",
        endId: "@3@",
        summary: "short",
    })
    assert.match(output, /write applied/)
    assert.equal(run.writes, 1)
})

test("a range write that consumes an existing block subtracts its summary tokens", async () => {
    const harness = createHarness({ maxWrites: 3, withBlock: true })
    const run = harness.registerRun()
    run.rangeReads.set("@1@:@3@", buildTranscript(harness.target.messages, 0, 2))
    harness.host.legacyFor = rangeWriter([1], false) as any

    const output = await harness.call("dcp_oob_compress", {
        topic: "consumed block",
        startId: "@1@",
        endId: "@3@",
        summary: "short",
    })
    assert.match(output, /write applied/)
    assert.equal(run.writes, 1)
    const created = harness.target.state.prune.messages.blocksById.get(2)!
    const consumed = harness.target.block
    const expected = created.compressedTokens + consumed.summaryTokens - created.summaryTokens
    assert.equal(
        run.reclaimedTokens,
        expected,
        "reclaimed tokens include the consumed block's summary tokens",
    )
    assert.match(output, new RegExp(`reclaimedTokens: ${expected}`))
})

test("a successful write response reports the post-reload token projection", async () => {
    const harness = createHarness({ maxWrites: 3 })
    const run = harness.registerRun()
    run.rangeReads.set("@1@:@3@", buildTranscript(harness.target.messages, 0, 2))
    const baseLoadTarget = harness.host.loadTarget
    let loads = 0
    let commitSnapshot: OobRun["committed"]
    harness.host.loadTarget = async (sessionID: string) => {
        loads += 1
        if (loads === 2) {
            // Entry to the post-write reload: take a deep copy of the whole
            // commit snapshot before the reload can mutate the target.
            commitSnapshot = structuredClone(run.committed)
            harness.target.messages.push(message("m-extra", "user", 99, "extra ".repeat(200)))
        }
        return baseLoadTarget(sessionID)
    }

    const output = await harness.call("dcp_oob_compress", {
        topic: "Projection",
        startId: "@1@",
        endId: "@3@",
        summary: "short summary",
    })
    const expected = projectContextTokens(
        harness.target.state,
        harness.target.messages,
        run.reclaimedTokens,
    )
    const projected = Number(/projectedContextTokens: (\d+)/.exec(output)![1])
    assert.equal(projected, expected.projectedContextTokens)
    assert.ok(commitSnapshot, "the post-write reload must find a recorded commit")
    assert.deepEqual(
        run.committed,
        commitSnapshot,
        "the reload and tool response must not mutate the commit snapshot",
    )
    assert.notEqual(
        run.lastProjectedTokens,
        expected.projectedContextTokens,
        "the commit snapshot must differ from the post-reload projection",
    )
    assert.equal(
        commitSnapshot?.tokens,
        run.lastProjectedTokens,
        "the timeout fallback keeps the commit-time projection",
    )
    assert.match(output, new RegExp(`reportedContextTokens: ${expected.reportedContextTokens}`))
})

test("only one active out-of-band run is allowed per target", () => {
    const harness = createHarness()
    harness.registerRun()
    assert.throws(
        () => harness.registerRun({ childSessionID: "child-2" }),
        /already active for this target/,
    )
})

test("unknown, expired, and over-budget runs fail closed", async () => {
    const unknown = createHarness()
    await assert.rejects(
        unknown.call("dcp_oob_overview", {}, "not-a-run"),
        /no active out-of-band run/,
    )

    const expired = createHarness()
    expired.registerRun({ expiresAt: Date.now() - 1 })
    await assert.rejects(expired.call("dcp_oob_overview", {}), /expired/)
    assert.equal(expired.runtime.runs.size, 0)

    const budget = createHarness({ maxToolCalls: 1 })
    budget.registerRun()
    await budget.call("dcp_oob_overview", {})
    await assert.rejects(budget.call("dcp_oob_overview", {}), /tool-call budget exhausted/)
})

test("a worker write fence entered after the deadline writes nothing and the round times out", async () => {
    const harness = createHarness({ maxWrites: 3 })
    const state = harness.target.state
    const blocksBefore = state.prune.messages.activeBlockIds.size
    // The worker tools carry an independent wall-clock expiry derived from the
    // remaining monotonic budget. Keep that window far larger than this test's
    // real runtime so the injected monotonic clock, not real elapsed time (or
    // c8's instrumentation overhead), decides when the commit fence expires.
    const deadline = 60_000
    let clock = 0
    const interrupts: string[] = []
    const rejections: unknown[] = []
    const files = new Map<string, string>()
    const writes: string[] = []
    const storage = {
        baseDir: "/mem/oob-deadline",
        throwOnError: true,
        io: {
            existsSync: (path: string) => files.has(path),
            mkdir: async () => {},
            readFile: async (path: string) => {
                const content = files.get(path)
                if (content === undefined) throw new Error(`ENOENT: ${path}`)
                return content
            },
            writeFile: async (path: string, content: string) => {
                writes.push(path)
                files.set(path, content)
            },
            readdir: async (path: string) =>
                [...files.keys()]
                    .filter((file) => file.startsWith(`${path}/`))
                    .map((file) => file.slice(path.length + 1)),
        },
    }
    const session = {
        async create() {
            return { id: "child-deadline-write" }
        },
        async prompt({ sessionID }: { sessionID: string }) {
            const overview = await harness.call("dcp_oob_overview", {}, sessionID)
            assert.match(overview, /candidateRanges/)
            await harness.call("dcp_oob_read", { startRef: "@1@", endRef: "@3@" }, sessionID)
            // Cross the run's monotonic deadline before the worker's commit
            // fence is consulted.
            clock = deadline + 1
            try {
                await harness.call(
                    "dcp_oob_compress",
                    {
                        topic: "Too late",
                        startId: "@1@",
                        endId: "@3@",
                        summary: "late summary",
                    },
                    sessionID,
                )
            } catch (error) {
                // Capture the rejection instead of asserting here. An
                // AssertionError thrown from the fake prompt would itself be
                // classified as the round timeout, letting a plain error pass
                // as the typed fence; the type is asserted after the run.
                rejections.push(error)
            }
        },
        async wait() {},
        async context() {
            return childEntries("done\nDCP-OOB: DONE")
        },
        async get() {
            return {
                id: "child-deadline-write",
                agent: "build",
                model: { providerID: "provider", id: "model" },
                outcome: "succeeded",
            }
        },
        async synthetic() {},
        async interrupt({ sessionID }: { sessionID: string }) {
            interrupts.push(sessionID)
        },
    }

    const result = await runOutOfBandAgent({
        session: session as any,
        host: harness.host,
        state,
        messages: harness.target.messages,
        sessionID: harness.target.sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        deadlineAt: deadline,
        now: () => clock,
        cleanupTimeoutMs: 10,
        removeChild: async (sessionID: string) => {
            interrupts.push(sessionID)
        },
        lock: harness.host.lock,
        storage,
        suppressSyntheticNotice: true,
    })

    assert.equal(result.stopped, "timeout")
    assert.equal(result.rounds, 1)
    assert.equal(rejections.length, 1, "the worker commit fence must reject the write")
    const isTypedDeadline = (error: unknown) => error instanceof OobDeadlineExceededError
    assert.equal(
        isTypedDeadline(rejections[0]),
        true,
        `expected the typed deadline fence, got ${String(rejections[0])}`,
    )
    // The typed check must discriminate a plain error, not accept any
    // rejection the prompt happened to carry.
    assert.equal(isTypedDeadline(new Error("plain")), false)
    assert.equal(state.prune.messages.activeBlockIds.size, blocksBefore)
    assert.equal(harness.legacyCalls.length, 0, "the fenced write must not be applied")
    assert.deepEqual(interrupts, ["child-deadline-write"])
    assert.equal(writes.length, 0, "a deadlined run must not persist")
})

test("a worker tool rejected by the wall-clock expiry at the monotonic deadline is a timeout", async () => {
    const harness = createHarness()
    const state = harness.target.state
    const interrupts: string[] = []
    const rejections: unknown[] = []
    let clock = 0
    const childID = "child-late-rejection"
    const originalNow = Date.now
    const frozenNow = Date.now()

    // Freeze the real clock so the worker's `Date.now() >= expiresAt` guard is
    // evaluated at exact equality rather than a few milliseconds late.
    Date.now = () => frozenNow

    try {
        const session = {
            async create() {
                return { id: childID }
            },
            async prompt({ sessionID }: { sessionID: string }) {
                const run = harness.runtime.runs.get(sessionID)
                if (!run) {
                    throw new Error("the run must be registered before the prompt")
                }
                // Exercise the real wall-clock guard at the boundary: a `>`
                // comparison would let the tool proceed, `>=` must reject it.
                run.expiresAt = frozenNow
                // Reach the monotonic deadline exactly; the runner's fallback
                // must treat equality as expired.
                clock = 100
                try {
                    await harness.call("dcp_oob_overview", {}, sessionID)
                } catch (error) {
                    rejections.push(error)
                    throw error
                }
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
            async interrupt({ sessionID }: { sessionID: string }) {
                interrupts.push(sessionID)
            },
        }

        const result = await runOutOfBandAgent({
            session: session as any,
            host: harness.host,
            state,
            messages: harness.target.messages,
            sessionID: harness.target.sessionID,
            directory: "/tmp/project",
            instruction: "compress",
            deadlineAt: 100,
            now: () => clock,
            cleanupTimeoutMs: 10,
            removeChild: async (sessionID: string) => {
                interrupts.push(sessionID)
            },
            lock: harness.host.lock,
            suppressSyntheticNotice: true,
        })

        assert.equal(
            rejections.length,
            1,
            "the wall-clock expiry guard must reject the real tool call",
        )
        assert.match(String(rejections[0]), /expired/)
        assert.equal(result.stopped, "timeout")
        assert.equal(result.rounds, 1)
        assert.equal(result.chunks, 0)
        assert.equal(harness.legacyCalls.length, 0)
        assert.deepEqual(interrupts, [childID])
    } finally {
        Date.now = originalNow
    }
})

test("a non-expiry worker rejection at the exact deadline fails instead of reporting a timeout", async () => {
    const harness = createHarness({ maxWrites: 3 })
    const state = harness.target.state
    const childID = "child-failure-at-deadline"
    const notices: string[] = []
    const interrupts: string[] = []
    const deadline = 100
    let clock = 0
    const session = {
        async create() {
            return { id: childID }
        },
        async prompt() {
            // Reach the monotonic deadline exactly without tripping the
            // worker's own wall-clock expiry guard: a plain SDK rejection at
            // equality must stay a failure, not become a timeout partial.
            clock = deadline
        },
        wait() {
            return Promise.reject(new Error("worker wait failed at the deadline"))
        },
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
        async synthetic(input: any) {
            notices.push(input.text)
        },
        async interrupt({ sessionID }: { sessionID: string }) {
            interrupts.push(sessionID)
        },
    }

    const result = await runOutOfBandAgent({
        session: session as any,
        host: harness.host,
        state,
        messages: harness.target.messages,
        sessionID: harness.target.sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        deadlineAt: deadline,
        now: () => clock,
        cleanupTimeoutMs: 10,
        lock: harness.host.lock,
        removeChild: async (sessionID: string) => {
            interrupts.push(sessionID)
        },
    })

    assert.equal(
        result.stopped,
        "failed",
        "a plain rejection at the deadline must not be classified as a timeout",
    )
    assert.equal(result.rounds, 1)
    assert.equal(result.chunks, 0)
    assert.equal(result.publication!.kind, "skipped", "a failed round must not publish")
    assert.equal(harness.legacyCalls.length, 0)
    assert.deepEqual(interrupts, [childID])
    assert.equal(notices.length, 1)
    assert.match(notices[0], /Stop: a worker round failed/)
    assert.match(notices[0], /Error: worker wait failed at the deadline/)
    assert.doesNotMatch(notices[0], /wall-clock limit/)
})

test("an unrelated rejection after a recorded deadline rejection stays a failure", async () => {
    const harness = createHarness()
    const state = harness.target.state
    const childID = "child-recorded-expiry-then-failure"
    const notices: string[] = []
    const interrupts: string[] = []
    const deadline = 60_000
    let clock = 0
    let recorded: unknown
    const originalNow = Date.now
    const frozenNow = Date.now()
    // Freeze the real clock so the worker guard sees exact expiry equality.
    Date.now = () => frozenNow
    try {
        const session = {
            async create() {
                return { id: childID }
            },
            async prompt({ sessionID }: { sessionID: string }) {
                const run = harness.runtime.runs.get(sessionID)
                if (!run) {
                    throw new Error("the run must be registered before the prompt")
                }
                run.expiresAt = frozenNow
                // Reach the monotonic deadline so the real tool guard records
                // this run's own deadline rejection before it rejects.
                clock = deadline
                try {
                    await harness.call("dcp_oob_overview", {}, sessionID)
                } catch (error) {
                    recorded = error
                }
                assert.ok(recorded instanceof Error, "the guard must reject the tool call")
                assert.equal(
                    run.deadlineRejection,
                    recorded,
                    "the guard must record its own rejection on the run",
                )
                // A different rejection after the recorded evidence must stay
                // a failure: identity covers only the exact recorded rejection.
                throw new Error("worker transport failed after the recorded expiry")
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
            async synthetic(input: any) {
                notices.push(input.text)
            },
            async interrupt() {},
        }

        const result = await runOutOfBandAgent({
            session: session as any,
            host: harness.host,
            state,
            messages: harness.target.messages,
            sessionID: harness.target.sessionID,
            directory: "/tmp/project",
            instruction: "compress",
            deadlineAt: deadline,
            now: () => clock,
            cleanupTimeoutMs: 10,
            lock: harness.host.lock,
            removeChild: async (sessionID: string) => {
                interrupts.push(sessionID)
            },
        })

        assert.equal(
            result.stopped,
            "failed",
            "a recorded deadline rejection must not classify a different rejection as a timeout",
        )
        assert.equal(result.rounds, 1)
        assert.equal(result.chunks, 0)
        assert.equal(result.publication!.kind, "skipped", "a failed round must not publish")
        assert.equal(harness.legacyCalls.length, 0)
        assert.deepEqual(interrupts, [childID])
        assert.equal(notices.length, 1)
        assert.match(notices[0], /Stop: a worker round failed/)
        assert.match(notices[0], /worker transport failed after the recorded expiry/)
        assert.doesNotMatch(notices[0], /wall-clock limit/)
    } finally {
        Date.now = originalNow
    }
})

test("a deadline error two cause levels deep is not deadline evidence", async () => {
    const harness = createHarness()
    const state = harness.target.state
    const childID = "child-depth-two-deadline"
    const notices: string[] = []
    const interrupts: string[] = []
    // Only one level of SDK wrapping proves the deadline caused the rejection.
    // A deeper cause chain is incidental transport structure and must fail.
    const wrapped = Object.assign(new Error("outer transport failure"), {
        cause: Object.assign(new Error("inner transport failure"), {
            cause: new OobDeadlineExceededError(),
        }),
    })
    const session = {
        async create() {
            return { id: childID }
        },
        async prompt() {},
        wait() {
            return Promise.reject(wrapped)
        },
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
        async synthetic(input: any) {
            notices.push(input.text)
        },
        async interrupt() {},
    }

    const result = await runOutOfBandAgent({
        session: session as any,
        host: harness.host,
        state,
        messages: harness.target.messages,
        sessionID: harness.target.sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        deadlineAt: 60_000,
        now: () => 0,
        cleanupTimeoutMs: 10,
        lock: harness.host.lock,
        removeChild: async (sessionID: string) => {
            interrupts.push(sessionID)
        },
    })

    assert.equal(
        result.stopped,
        "failed",
        "a depth-2 cause must not be classified as deadline evidence",
    )
    assert.equal(result.rounds, 1)
    assert.equal(result.chunks, 0)
    assert.equal(result.publication!.kind, "skipped", "a failed round must not publish")
    assert.equal(harness.legacyCalls.length, 0)
    assert.deepEqual(interrupts, [childID])
    assert.equal(notices.length, 1)
    assert.match(notices[0], /Stop: a worker round failed/)
    assert.match(notices[0], /Error: outer transport failure/)
    assert.doesNotMatch(notices[0], /wall-clock limit/)
})

test("the lock-lost stop is idempotent across overlapping heartbeats", async () => {
    const harness = createHarness()
    const state = harness.target.state
    const childID = "child-lock-lost"
    const interrupts: string[] = []
    // Distinguish the takeover guard: a second stopForLostLock would revoke the
    // child a third time, so exactly two revocations (takeover + disposal)
    // prove the second overlapping heartbeat returned early.
    const revocations: Array<{ childID: string; status?: string }> = []
    const realRevoke = harness.runtime.revoke.bind(harness.runtime)
    harness.runtime.revoke = (childSessionID, status) => {
        revocations.push({ childID: childSessionID, status })
        realRevoke(childSessionID, status)
    }
    let beats = 0
    let release: (stillHeld: boolean) => void = () => {}
    const heartbeatGate = new Promise<boolean>((resolve) => {
        release = resolve
    })
    const lock: OobSessionLock = {
        directory: "/locks",
        async tryAcquire(sessionID) {
            return {
                sessionID,
                lockPath: `/locks/${sessionID}.lock`,
                metadata: {
                    sessionID,
                    runId: "run-lost",
                    pid: 1,
                    hostname: "host",
                    startedAt: 1,
                    heartbeatAt: 1,
                },
                isHeld: () => true,
                freshFor: () => true,
                leaseRemainingMs: () => Number.MAX_SAFE_INTEGER,
                async heartbeat() {
                    // Leave the first beats pending so a second interval tick
                    // starts before any of them reports the takeover. Both then
                    // settle false and reach the idempotency guard.
                    beats += 1
                    if (beats >= 2) release(false)
                    return heartbeatGate
                },
                renew: async () => true,
                async release() {},
            }
        },
    }
    const session = {
        async create() {
            return { id: childID }
        },
        async prompt() {
            return new Promise<void>(() => {})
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
        async interrupt({ sessionID }: { sessionID: string }) {
            interrupts.push(sessionID)
        },
    }

    const result = await runOutOfBandAgent({
        session: session as any,
        host: harness.host,
        state,
        messages: harness.target.messages,
        sessionID: harness.target.sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        timeoutMs: 1000,
        cleanupTimeoutMs: 1000,
        lock,
        lockHeartbeatIntervalMs: 1,
        removeChild: async (sessionID: string) => {
            interrupts.push(sessionID)
        },
        suppressSyntheticNotice: true,
    })

    assert.equal(result.stopped, "failed")
    assert.equal(result.rounds, 1)
    assert.ok(beats >= 2, "a second heartbeat must overlap the first takeover")
    assert.deepEqual(interrupts, [childID], "the lost lock disposes the child exactly once")
    assert.deepEqual(
        revocations.filter((entry) => entry.childID === childID && entry.status === "revoked"),
        [
            { childID, status: "revoked" },
            { childID, status: "revoked" },
        ],
        "exactly the takeover and the single disposal revoke the child",
    )
})

test("a lock takeover observed alongside the deadline reports the takeover, not a timeout", async () => {
    const harness = createHarness()
    const state = harness.target.state
    const childID = "child-takeover-deadline"
    const interrupts: string[] = []
    const notices: string[] = []
    const deadline = 60_000
    let clock = 0
    let releases = 0
    let releaseHeartbeat: (stillHeld: boolean) => void = () => {}
    const heartbeatGate = new Promise<boolean>((resolve) => {
        releaseHeartbeat = resolve
    })
    let notifyHeartbeat: () => void = () => {}
    const heartbeatCalled = new Promise<void>((resolve) => {
        notifyHeartbeat = resolve
    })

    const lock: OobSessionLock = {
        directory: "/locks",
        async tryAcquire(sessionID) {
            return {
                sessionID,
                lockPath: `/locks/${sessionID}.lock`,
                metadata: {
                    sessionID,
                    runId: "run-takeover-deadline",
                    pid: 1,
                    hostname: "host",
                    startedAt: 1,
                    heartbeatAt: 1,
                },
                isHeld: () => true,
                freshFor: () => true,
                leaseRemainingMs: () => Number.MAX_SAFE_INTEGER,
                heartbeat() {
                    notifyHeartbeat()
                    return heartbeatGate
                },
                renew: async () => true,
                async release() {
                    releases++
                },
            }
        },
    }

    const session = {
        async create() {
            return { id: childID }
        },
        async prompt() {
            // The monotonic deadline is reached while the worker is waiting.
            clock = deadline
        },
        wait() {
            // Settle a non-typed wait rejection first, then let the heartbeat
            // observe the takeover in the same microtask drain. The rejection
            // wins the round's race, so the catch must still honor the
            // concurrently observed lockLost instead of the deadline fallback.
            return new Promise<void>((_resolve, reject) => {
                void heartbeatCalled.then(() => {
                    reject(new Error("worker wait rejected at the deadline"))
                    queueMicrotask(() => releaseHeartbeat(false))
                })
            })
        },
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
        async synthetic(input: any) {
            notices.push(input.text)
        },
        async interrupt({ sessionID }: { sessionID: string }) {
            interrupts.push(sessionID)
        },
    }

    const result = await runOutOfBandAgent({
        session: session as any,
        host: harness.host,
        state,
        messages: harness.target.messages,
        sessionID: harness.target.sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        deadlineAt: deadline,
        now: () => clock,
        cleanupTimeoutMs: 10,
        lock,
        lockHeartbeatIntervalMs: 1,
        removeChild: async (sessionID: string) => {
            interrupts.push(sessionID)
        },
    })

    assert.equal(result.stopped, "failed", "the observed takeover must win the settlement")
    assert.equal(result.rounds, 1)
    assert.equal(result.chunks, 0)
    assert.equal(harness.legacyCalls.length, 0, "a revoked run must not write")
    assert.equal(harness.runtime.runs.size, 0)
    assert.deepEqual(interrupts, [childID], "the takeover disposes the child exactly once")
    assert.equal(releases, 1, "the lock is released exactly once")
    assert.equal(notices.length, 1, "the takeover must surface one user-visible notice")
    assert.match(
        notices[0],
        /the out-of-band compression lock was taken over by another process/,
        "the takeover reason must survive to the user-visible stop detail",
    )
    assert.doesNotMatch(
        notices[0],
        /did not report a successful terminal outcome/,
        "the generic missing-outcome detail must not replace the takeover reason",
    )
    assert.doesNotMatch(notices[0], /wall-clock limit/, "the deadline must not mask the takeover")
})

test("a lock takeover observed while the worker disposal is pending wins over a timeout", async () => {
    const harness = createHarness()
    const state = harness.target.state
    const childID = "child-takeover-during-disposal"
    const deadline = 30
    const notices: string[] = []
    const interrupts: string[] = []
    const writes: string[] = []
    let releases = 0
    const clock = 0

    // Hold the heartbeat verdict until the round's finally is awaiting the
    // child disposal, so the takeover is guaranteed to arrive while the
    // deadline outcome is already settled but the interrupt has not returned.
    let releaseHeartbeat: (stillHeld: boolean) => void = () => {}
    const heartbeatGate = new Promise<boolean>((resolve) => {
        releaseHeartbeat = resolve
    })
    let lockLostObserved: () => void = () => {}
    const lockLostSeen = new Promise<void>((resolve) => {
        lockLostObserved = resolve
    })
    const logWarn = harness.host.logger.warn.bind(harness.host.logger)
    harness.host.logger.warn = async (message: string, ...rest: unknown[]) => {
        if (message.includes("lock was taken over")) {
            lockLostObserved()
        }
        logWarn(message, ...rest)
    }

    let startDisposal: () => void = () => {}
    const disposalStarted = new Promise<void>((resolve) => {
        startDisposal = resolve
    })
    let finishDisposal: () => void = () => {}
    const disposalGate = new Promise<void>((resolve) => {
        finishDisposal = resolve
    })

    const lock: OobSessionLock = {
        directory: "/locks",
        async tryAcquire(sessionID) {
            return {
                sessionID,
                lockPath: `/locks/${sessionID}.lock`,
                metadata: {
                    sessionID,
                    runId: "run-takeover-disposal",
                    pid: 1,
                    hostname: "host",
                    startedAt: 1,
                    heartbeatAt: 1,
                },
                isHeld: () => true,
                freshFor: () => true,
                leaseRemainingMs: () => Number.MAX_SAFE_INTEGER,
                heartbeat() {
                    return heartbeatGate
                },
                renew: async () => true,
                async release() {
                    releases++
                },
            }
        },
    }

    const storage = {
        baseDir: "/mem/oob-takeover-disposal",
        throwOnError: true,
        io: {
            existsSync: () => false,
            mkdir: async () => {},
            readFile: async () => {
                throw new Error("unexpected read")
            },
            writeFile: async (path: string) => {
                writes.push(path)
            },
            readdir: async () => [],
        },
    }

    const session = {
        async create() {
            return { id: childID }
        },
        async prompt() {},
        // The child never settles, so the round's deadline timer wins the race.
        wait() {
            return new Promise<void>(() => {})
        },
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
        async synthetic(input: any) {
            notices.push(input.text)
        },
        async interrupt() {
            throw new Error("an injected removeChild must own disposal")
        },
    }

    const running = runOutOfBandAgent({
        session: session as any,
        host: harness.host,
        state,
        messages: harness.target.messages,
        sessionID: harness.target.sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        deadlineAt: deadline,
        now: () => clock,
        cleanupTimeoutMs: 1000,
        lock,
        lockHeartbeatIntervalMs: 1,
        storage,
        removeChild: async (sessionID: string) => {
            interrupts.push(sessionID)
            startDisposal()
            await disposalGate
        },
    })

    // The round timed out and its finally is now blocked inside the interrupt.
    await disposalStarted
    releaseHeartbeat(false)
    await lockLostSeen
    finishDisposal()
    const result = await running

    assert.equal(result.stopped, "failed", "a takeover must not be reported as a timeout")
    assert.equal(result.rounds, 1)
    assert.equal(result.chunks, 0)
    assert.equal(result.publication!.kind, "skipped", "a lost lock must block publication")
    assert.equal(harness.legacyCalls.length, 0)
    assert.equal(writes.length, 0, "a revoked run must not persist")
    assert.deepEqual(
        interrupts,
        [childID],
        "the pending disposal interrupts the child exactly once",
    )
    assert.equal(releases, 1, "the lock is released exactly once")
    assert.equal(notices.length, 1)
    assert.match(
        notices[0],
        /the out-of-band compression lock was taken over by another process/,
        "the takeover reason must survive a deadline that won the round race",
    )
    assert.doesNotMatch(notices[0], /wall-clock limit/, "the deadline must not mask the takeover")
})

test("a takeover observed after the round re-read still fails the run", async () => {
    const harness = createHarness()
    const state = harness.target.state
    const childID = "child-takeover-after-round"
    const notices: string[] = []
    const interrupts: string[] = []
    const writes: string[] = []
    let releases = 0

    let releaseHeartbeat: (stillHeld: boolean) => void = () => {}
    const heartbeatGate = new Promise<boolean>((resolve) => {
        releaseHeartbeat = resolve
    })
    let lossArmed = false
    let lockLostObserved: () => void = () => {}
    const lockLostSeen = new Promise<void>((resolve) => {
        lockLostObserved = resolve
    })
    const logWarn = harness.host.logger.warn.bind(harness.host.logger)
    harness.host.logger.warn = async (message: string, ...rest: unknown[]) => {
        if (message.includes("lock was taken over")) lockLostObserved()
        logWarn(message, ...rest)
    }

    // Loads 1-2 are the initial read and the pre-round reload; load 3 is the
    // worker's overview read. Report the loss during load 4, the post-round
    // verification, which runs after the round's own lockLost re-read, so only
    // a final classification at the outer cleanup boundary keeps it failed.
    let loads = 0
    const realLoadTarget = harness.host.loadTarget
    harness.host.loadTarget = async (sessionID) => {
        loads += 1
        if (loads === 4) {
            lossArmed = true
            releaseHeartbeat(false)
            await lockLostSeen
        }
        return realLoadTarget(sessionID)
    }

    const lock: OobSessionLock = {
        directory: "/locks",
        async tryAcquire(sessionID) {
            return {
                sessionID,
                lockPath: `/locks/${sessionID}.lock`,
                metadata: {
                    sessionID,
                    runId: "run-takeover-after-round",
                    pid: 1,
                    hostname: "host",
                    startedAt: 1,
                    heartbeatAt: 1,
                },
                isHeld: () => true,
                freshFor: () => true,
                leaseRemainingMs: () => Number.MAX_SAFE_INTEGER,
                heartbeat() {
                    return lossArmed ? heartbeatGate : Promise.resolve(true)
                },
                renew: async () => true,
                async release() {
                    releases++
                },
            }
        },
    }
    const storage = {
        baseDir: "/mem/oob-takeover-after-round",
        throwOnError: true,
        io: {
            existsSync: () => false,
            mkdir: async () => {},
            readFile: async () => {
                throw new Error("unexpected read")
            },
            writeFile: async (path: string) => {
                writes.push(path)
            },
            readdir: async () => [],
        },
    }
    const session = {
        async create() {
            return { id: childID }
        },
        async prompt({ sessionID }: { sessionID: string }) {
            const overview = await harness.call("dcp_oob_overview", {}, sessionID)
            assert.match(overview, /candidateRanges/)
        },
        async wait() {},
        async context() {
            return childEntries("done\nDCP-OOB: DONE")
        },
        async get() {
            return {
                id: childID,
                agent: "build",
                model: { providerID: "provider", id: "model" },
                outcome: "succeeded",
            }
        },
        async synthetic(input: any) {
            notices.push(input.text)
        },
        async interrupt() {
            throw new Error("the injected removeChild must own disposal")
        },
    }

    const result = await runOutOfBandAgent({
        session: session as any,
        host: harness.host,
        state,
        messages: harness.target.messages,
        sessionID: harness.target.sessionID,
        directory: "/tmp/project",
        instruction: "compress",
        deadlineAt: 60_000,
        now: () => 0,
        cleanupTimeoutMs: 1000,
        lock,
        lockHeartbeatIntervalMs: 1,
        storage,
        removeChild: async (sessionID: string) => {
            interrupts.push(sessionID)
        },
    })

    assert.equal(
        result.stopped,
        "failed",
        "a takeover observed after the round re-read must not return completed",
    )
    assert.equal(result.rounds, 1)
    assert.equal(result.chunks, 0)
    assert.equal(result.publication!.kind, "skipped", "a lost lock must block publication")
    assert.equal(harness.legacyCalls.length, 0)
    assert.equal(writes.length, 0, "a revoked run must not persist")
    assert.deepEqual(interrupts, [childID], "the round disposes the child exactly once")
    assert.equal(releases, 1, "the lock is released exactly once")
    assert.equal(notices.length, 1)
    assert.match(
        notices[0],
        /the out-of-band compression lock was taken over by another process/,
        "the takeover reason must survive the outer cleanup classification",
    )
    assert.doesNotMatch(notices[0], /wall-clock limit/)
})

test("a worker creation rejection during the startup timeout fails closed", async (t) => {
    // No rejection from the clock seam may escape the runner unhandled.
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on("unhandledRejection", onUnhandled)
    t.after(() => process.off("unhandledRejection", onUnhandled))
    // An Error and a non-Error rejection must both fail the run: the first
    // keeps its message, the second is stringified for the notice.
    for (const rejection of [
        new Error("worker creation failed during cleanup"),
        "worker creation failed during cleanup",
    ]) {
        const harness = createHarness()
        const state = harness.target.state
        const notices: string[] = []
        const interrupts: string[] = []
        const writes: string[] = []
        let releases = 0

        let createStarted = false
        let createRejected = false
        let rejectCreate: (error: unknown) => void = () => {}
        const createGate = new Promise<never>((_resolve, reject) => {
            rejectCreate = reject
        })
        // Reject the pending create from the injected clock instead of a real
        // sleep. The runner calls `now()` again only inside `settleLateChild`,
        // which it reaches solely after the startup timeout won the create
        // race, so this rejection ordering is deterministic under c8.
        const now = () => {
            if (createStarted && !createRejected) {
                createRejected = true
                rejectCreate(rejection)
            }
            return 0
        }

        const lock: OobSessionLock = {
            directory: "/locks",
            async tryAcquire(sessionID) {
                return {
                    sessionID,
                    lockPath: `/locks/${sessionID}.lock`,
                    metadata: {
                        sessionID,
                        runId: "run-create-rejection",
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
                    async release() {
                        releases++
                    },
                }
            },
        }
        const storage = {
            baseDir: "/mem/oob-create-rejection",
            throwOnError: true,
            io: {
                existsSync: () => false,
                mkdir: async () => {},
                readFile: async () => {
                    throw new Error("unexpected read")
                },
                writeFile: async (path: string) => {
                    writes.push(path)
                },
                readdir: async () => [],
            },
        }
        const session = {
            create() {
                createStarted = true
                return createGate
            },
            async prompt() {
                throw new Error("a rejected create must never prompt")
            },
            async wait() {},
            async context() {
                return []
            },
            async get() {
                return {
                    id: "child-never-created",
                    agent: "build",
                    model: { providerID: "provider", id: "model" },
                    outcome: "succeeded",
                }
            },
            async synthetic(input: any) {
                notices.push(input.text)
            },
            async interrupt() {
                throw new Error("a rejected create has no child to interrupt")
            },
        }

        const timeoutCount = () =>
            process.getActiveResourcesInfo().filter((resource) => resource === "Timeout").length
        const timeoutsBefore = timeoutCount()
        const running = runOutOfBandAgent({
            session: session as any,
            host: harness.host,
            state,
            messages: harness.target.messages,
            sessionID: harness.target.sessionID,
            directory: "/tmp/project",
            instruction: "compress",
            // The frozen clock leaves the startup timer as the only live path;
            // it wins the create race, then the injected clock rejects the
            // pending create during bounded cleanup.
            deadlineAt: 10,
            now,
            cleanupTimeoutMs: 200,
            lock,
            lockHeartbeatIntervalMs: 1000,
            storage,
            removeChild: async (sessionID: string) => {
                interrupts.push(sessionID)
            },
        })

        const result = await running
        // Drain the event loop so a rejected promise with no handler would be
        // reported before the assertions below.
        await new Promise<void>((resolve) => setImmediate(resolve))
        assert.equal(createRejected, true, "the clock seam must reject the pending create")
        assert.equal(unhandled.length, 0, "the rejected create must stay handled")
        assert.ok(
            timeoutCount() <= timeoutsBefore,
            "the startup and cleanup timers must be cleared before the run returns",
        )

        assert.equal(
            result.stopped,
            "failed",
            "a create rejection must not become a timeout partial",
        )
        assert.equal(result.rounds, 0)
        assert.equal(result.publication!.kind, "skipped", "an uncreated worker must not publish")
        assert.equal(harness.legacyCalls.length, 0)
        assert.equal(writes.length, 0, "a failed create must not persist")
        // No child ever existed, so the failed create cannot interrupt anything.
        assert.deepEqual(interrupts, [])
        assert.equal(releases, 1, "the lock is released exactly once")
        assert.equal(notices.length, 1)
        assert.match(notices[0], /Stop: the out-of-band worker could not be created/)
        assert.match(notices[0], /worker creation failed during cleanup/)
        assert.doesNotMatch(notices[0], /wall-clock limit/)
    }
})

test("a wall-clock expiry before the monotonic deadline fails instead of timing out", async () => {
    const harness = createHarness()
    const state = harness.target.state
    const childID = "child-wall-clock-skew"
    const deadline = 60_000
    const clock = 0
    const notices: string[] = []
    const interrupts: string[] = []
    const rejections: unknown[] = []
    const writes: string[] = []
    const originalNow = Date.now
    // Freeze the real clock so the worker's wall-clock guard is deterministic.
    const frozenNow = Date.now()
    Date.now = () => frozenNow

    const storage = {
        baseDir: "/mem/oob-wall-clock-skew",
        throwOnError: true,
        io: {
            existsSync: () => false,
            mkdir: async () => {},
            readFile: async () => {
                throw new Error("unexpected read")
            },
            writeFile: async (path: string) => {
                writes.push(path)
            },
            readdir: async () => [],
        },
    }

    try {
        const session = {
            async create() {
                return { id: childID }
            },
            async prompt({ sessionID }: { sessionID: string }) {
                const run = harness.runtime.runs.get(sessionID)
                if (!run) {
                    throw new Error("the run must be registered before the prompt")
                }
                // Simulate a forward wall-clock adjustment: the worker's
                // derived window looks closed while the authoritative
                // monotonic deadline still has the whole budget.
                run.expiresAt = frozenNow
                try {
                    await harness.call("dcp_oob_overview", {}, sessionID)
                } catch (error) {
                    rejections.push(error)
                    throw error
                }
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
            async synthetic(input: any) {
                notices.push(input.text)
            },
            async interrupt({ sessionID }: { sessionID: string }) {
                interrupts.push(sessionID)
            },
        }

        const result = await runOutOfBandAgent({
            session: session as any,
            host: harness.host,
            state,
            messages: harness.target.messages,
            sessionID: harness.target.sessionID,
            directory: "/tmp/project",
            instruction: "compress",
            deadlineAt: deadline,
            now: () => clock,
            cleanupTimeoutMs: 10,
            lock: harness.host.lock,
            storage,
            removeChild: async (sessionID: string) => {
                interrupts.push(sessionID)
            },
        })

        assert.equal(rejections.length, 1, "the wall-clock guard must reject the tool call")
        assert.match(
            String(rejections[0]),
            /wall-clock window closed before the monotonic deadline/,
        )
        assert.equal(
            result.stopped,
            "failed",
            "a wall-clock-only expiry must not masquerade as a timeout partial",
        )
        assert.equal(result.rounds, 1)
        assert.equal(result.chunks, 0)
        assert.equal(result.publication!.kind, "skipped", "a failed round must not publish")
        assert.equal(harness.legacyCalls.length, 0)
        assert.equal(writes.length, 0, "a failed round must not persist")
        assert.deepEqual(interrupts, [childID])
        assert.equal(notices.length, 1)
        assert.match(notices[0], /Stop: a worker round failed/)
        assert.doesNotMatch(notices[0], /wall-clock limit/)
    } finally {
        Date.now = originalNow
    }
})

test("a worker write rejected by a wall-clock skew before the monotonic deadline stays mutable", async () => {
    const harness = createHarness({ maxWrites: 3 })
    const run = harness.registerRun({ deadlineAt: 100, now: () => 0 })
    await harness.call("dcp_oob_overview", {})
    await harness.call("dcp_oob_read", { startRef: "@4@", endRef: "@4@" })
    const baseLoad = harness.host.loadTarget
    harness.host.loadTarget = async (id, options) => {
        run.expiresAt = Date.now() - 1
        return baseLoad(id, options)
    }

    await assert.rejects(
        harness.call("dcp_oob_compress", {
            topic: "Skewed",
            startId: "@4@",
            endId: "@4@",
            summary: "short",
        }),
        /wall-clock window closed before the monotonic deadline/,
    )
    assert.equal(run.status, "running", "a wall-clock skew must not expire the run")
    assert.equal(
        harness.runtime.runs.get(run.childSessionID),
        run,
        "the run must stay registered after a wall-clock-only expiry",
    )
})

test("runs an autonomous child that reads, decides, writes, and reports", async () => {
    const harness = createHarness({ maxWrites: 3 })
    const state = harness.target.state
    state.manualMode = "active"
    const createdInputs: any[] = []
    const prompts: any[] = []
    const notices: any[] = []
    const removals: any[] = []
    const createdMarks: string[] = []
    const childID = "child-orchestrator"
    const instruction = "Keep only authentication decisions; stop once those are preserved."

    const session = {
        async create(input: any) {
            createdInputs.push(input)
            return { id: childID }
        },
        async prompt(input: any) {
            prompts.push(input)
            const overview = await harness.call("dcp_oob_overview", {}, childID)
            assert.match(overview, /candidateRanges/)
            const read = await harness.call(
                "dcp_oob_read",
                { startRef: "@1@", endRef: "@3@" },
                childID,
            )
            assert.match(read, /alpha/)
            const write = await harness.call(
                "dcp_oob_compress",
                {
                    topic: "Authentication",
                    startId: "@1@",
                    endId: "@3@",
                    summary: "Authentication decisions preserved.",
                },
                childID,
            )
            assert.match(write, /write: 1\/3/)
        },
        async wait() {},
        async context() {
            return childEntries("Compressed one auth range; nothing else left.")
        },
        async get() {
            return {
                id: childID,
                agent: "build",
                model: { providerID: "provider", id: "model" },
                outcome: "succeeded",
            }
        },
        async synthetic(input: any) {
            notices.push(input)
        },
        async interrupt() {},
    }

    const result = await runOutOfBandAgent({
        session: session as any,
        host: harness.host,
        state,
        messages: harness.target.messages,
        sessionID: harness.target.sessionID,
        directory: "/tmp/project",
        removeChild: async (sessionID: string) => {
            removals.push({ sessionID })
        },
        instruction,
        onChildSessionCreated: (id) => createdMarks.push(id),
    })

    assert.equal(createdMarks[0], childID)
    assert.equal(createdInputs.length, 1)
    assert.equal(createdInputs[0].metadata.dcpOob, true)
    assert.equal(createdInputs[0].metadata.dcpOobTarget, harness.target.sessionID)
    assert.equal(createdInputs[0].metadata.dcpOobRunId, result.runId)
    assert.equal(createdInputs[0].parentID, undefined)
    assert.equal(createdInputs[0].agent, "build")
    assert.equal(createdInputs[0].model.id, "model")
    assert.deepEqual(createdInputs[0].location, { directory: "/tmp/project" })
    assert.equal(createdInputs[0].permissions[0].effect, "deny")
    assert.equal(createdInputs[0].permissions[1].action, "dcp_oob")
    assert.equal(createdInputs[0].permissions[1].effect, "allow")

    assert.equal(prompts.length, 1)
    assert.ok(prompts[0].text.includes(instruction))
    assert.match(prompts[0].text, /does not parse it/)
    assert.match(prompts[0].text, /dcp_oob_read/)

    assert.equal(result.chunks, 1)
    assert.equal(result.stopped, "completed")
    assert.equal(result.blocks, 1)
    assert.ok(result.before > 0)
    assert.ok(result.after < result.before)
    assert.equal(state.manualMode, "active")
    assert.equal(harness.runtime.runs.size, 0)
    assert.equal(removals.length, 1)
    assert.equal(removals[0].sessionID, childID)
    assert.equal(notices.length, 1)
    assert.equal(notices[0].resume, false)
    assert.ok(notices[0].text.startsWith("DCP internal notice: "))
    assert.match(notices[0].text, /projected context ~[\d,]+ -> ~[\d,]+ tokens/)
    assert.match(notices[0].text, /Final worker report:\nCompressed one auth range/)
    assert.match(notices[0].text, /1 round/)
    assert.doesNotMatch(notices[0].text, /target reached/i)
})

test("starts a fresh worker round when the previous worker reports CONTINUE", async () => {
    const harness = createHarness({ maxWrites: 8 })
    const state = harness.target.state
    const instruction = "Keep every authentication decision; continue until the context is lean."
    const createdInputs: any[] = []
    const prompts: any[] = []
    const marks: string[] = []
    const runsAtCreate: number[] = []
    const runsAtRemove: number[] = []
    const reports = new Map<string, string>()
    let nextChild = 0

    const session = {
        async create(input: any) {
            runsAtCreate.push(harness.runtime.runs.size)
            createdInputs.push(input)
            return { id: `child-round-${++nextChild}` }
        },
        async prompt(input: any) {
            prompts.push(input)
            const childID = input.sessionID as string
            const overview = await harness.call("dcp_oob_overview", {}, childID)
            assert.match(overview, /candidateRanges:/)
            if (childID === "child-round-1") {
                assert.match(overview, /activeCompressionBlocks: 0/)
                await harness.call("dcp_oob_read", { startRef: "@1@", endRef: "@2@" }, childID)
                await harness.call(
                    "dcp_oob_compress",
                    {
                        topic: "First range",
                        startId: "@1@",
                        endId: "@2@",
                        summary: "first range summary",
                    },
                    childID,
                )
            } else {
                assert.match(overview, /activeCompressionBlocks: 1/)
                await harness.call("dcp_oob_read", { startRef: "@3@" }, childID)
                await harness.call(
                    "dcp_oob_compress",
                    {
                        topic: "Second range",
                        startId: "@3@",
                        endId: "@3@",
                        summary: "second range summary",
                    },
                    childID,
                )
            }
        },
        async wait() {},
        async context({ sessionID }: any) {
            return childEntries(reports.get(sessionID)!)
        },
        async get({ sessionID }: any) {
            return {
                id: sessionID,
                agent: "build",
                model: { providerID: "provider", id: "model" },
                outcome: "succeeded",
            }
        },
        async synthetic() {},
        async interrupt() {},
    }
    reports.set("child-round-1", "First range compressed.\nDCP-OOB: CONTINUE")
    reports.set("child-round-2", "Second range compressed.\nDCP-OOB: DONE")

    const result = await runOutOfBandAgent({
        session: session as any,
        host: harness.host,
        state,
        messages: harness.target.messages,
        sessionID: harness.target.sessionID,
        directory: "/tmp/project",
        instruction,
        removeChild: async (sessionID: string) => {
            runsAtRemove.push(harness.runtime.runs.size)
            marks.push(sessionID)
        },
    })

    assert.equal(result.rounds, 2)
    assert.equal(result.chunks, 2)
    assert.equal(result.stopped, "completed")
    assert.equal(result.report, "Second range compressed.\nDCP-OOB: DONE")
    assert.equal(result.budget?.writes, 2)
    assert.equal(result.budget?.maxWrites, 8)
    assert.equal(createdInputs.length, 2)
    assert.deepEqual(runsAtCreate, [0, 0])
    assert.deepEqual(runsAtRemove, [0, 0])
    assert.deepEqual(marks, ["child-round-1", "child-round-2"])
    assert.equal(createdInputs[0].metadata.dcpOobTarget, harness.target.sessionID)
    assert.equal(createdInputs[1].metadata.dcpOobTarget, harness.target.sessionID)
    assert.notEqual(createdInputs[0].metadata.dcpOobRunId, createdInputs[1].metadata.dcpOobRunId)
    assert.match(createdInputs[0].title, /round 1/)
    assert.match(createdInputs[1].title, /round 2/)
    assert.equal(prompts.length, 2)
    assert.ok(prompts[0].text.includes(instruction))
    assert.ok(prompts[1].text.includes(instruction))
    assert.match(prompts[0].text, /worker round 1/)
    assert.match(prompts[1].text, /worker round 2/)
    assert.match(prompts[0].text, /at most 4 successful write\(s\)/)
    assert.match(prompts[1].text, /at most 4 successful write\(s\)/)
    assert.equal(harness.runtime.runs.size, 0)
})

test("continues after a worker exhausts its round write budget even if it reports DONE", async () => {
    const harness = createHarness({ maxWrites: 8 })
    const created: string[] = []
    let nextChild = 0

    const session = {
        async create() {
            const id = `child-budget-done-${++nextChild}`
            created.push(id)
            return { id }
        },
        async prompt(input: any) {
            if (input.sessionID !== "child-budget-done-1") {
                return
            }
            const childID = input.sessionID
            await harness.call("dcp_oob_read", { startRef: "@1@", endRef: "@2@" }, childID)
            await harness.call(
                "dcp_oob_compress",
                {
                    topic: "First budgeted range",
                    startId: "@1@",
                    endId: "@2@",
                    summary: "first budgeted summary",
                },
                childID,
            )
            await harness.call("dcp_oob_read", { startRef: "@3@" }, childID)
            await harness.call(
                "dcp_oob_compress",
                {
                    topic: "Second budgeted range",
                    startId: "@3@",
                    endId: "@3@",
                    summary: "second budgeted summary",
                },
                childID,
            )
        },
        async wait() {},
        async context({ sessionID }: any) {
            return childEntries(
                sessionID === "child-budget-done-1"
                    ? "Hit the round budget.\nDCP-OOB: DONE"
                    : "No more ranges.\nDCP-OOB: DONE",
            )
        },
        async get({ sessionID }: any) {
            return {
                id: sessionID,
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
        host: harness.host,
        state: harness.target.state,
        messages: harness.target.messages,
        sessionID: harness.target.sessionID,
        directory: "/tmp/project",
        instruction: "compress as much as possible",
        roundWriteBudget: 2,
    })

    assert.equal(result.rounds, 2)
    assert.equal(result.chunks, 2)
    assert.equal(result.stopped, "completed")
    assert.equal(result.budget?.writes, 2)
    assert.equal(result.budget?.maxWrites, 8)
    assert.deepEqual(created, ["child-budget-done-1", "child-budget-done-2"])
    assert.equal(result.report, "No more ranges.\nDCP-OOB: DONE")
})

test("a worker that requests CONTINUE without net progress stops the loop", async () => {
    const harness = createHarness({ maxWrites: 8 })
    const createdInputs: any[] = []
    let nextChild = 0

    const session = {
        async create(input: any) {
            createdInputs.push(input)
            return { id: `child-stalled-${++nextChild}` }
        },
        async prompt(input: any) {
            const childID = input.sessionID as string
            await harness.call("dcp_oob_read", { startRef: "@1@", endRef: "@3@" }, childID)
            await harness.call(
                "dcp_oob_compress",
                {
                    topic: "Oversized",
                    startId: "@1@",
                    endId: "@3@",
                    summary: "oversized ".repeat(5000),
                },
                childID,
            )
        },
        async wait() {},
        async context() {
            return childEntries("Compression did not reduce tokens.\nDCP-OOB: CONTINUE")
        },
        async get() {
            return {
                id: "child-stalled-1",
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
        host: harness.host,
        state: harness.target.state,
        messages: harness.target.messages,
        sessionID: harness.target.sessionID,
        directory: "/tmp/project",
        instruction: "compress everything",
    })

    assert.equal(result.rounds, 1)
    assert.equal(result.chunks, 1)
    assert.equal(result.stopped, "no-progress")
    assert.equal(createdInputs.length, 1)
    assert.equal(harness.runtime.runs.size, 0)
})

test("global write budget prevents another worker round", async () => {
    const harness = createHarness({ maxWrites: 1 })
    let creates = 0

    const session = {
        async create() {
            creates += 1
            return { id: "child-global-write-budget" }
        },
        async prompt(input: any) {
            const childID = input.sessionID as string
            await harness.call("dcp_oob_read", { startRef: "@1@" }, childID)
            await harness.call(
                "dcp_oob_compress",
                { topic: "One", startId: "@1@", endId: "@1@", summary: "one" },
                childID,
            )
        },
        async wait() {},
        async context() {
            return childEntries("Need more.\nDCP-OOB: CONTINUE")
        },
        async get() {
            return {
                id: "child-global-write-budget",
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
        host: harness.host,
        state: harness.target.state,
        messages: harness.target.messages,
        sessionID: harness.target.sessionID,
        directory: "/tmp/project",
        instruction: "compress more",
    })

    assert.equal(creates, 1)
    assert.equal(result.rounds, 1)
    assert.equal(result.chunks, 1)
    assert.equal(result.stopped, "budget")
})

test("worker-round defaults are sized for multi-million-token targets", () => {
    assert.equal(OOB_WALL_CLOCK_MS, 30 * 60 * 1000)
    assert.equal(OOB_READ_TOKEN_BUDGET, 8_000_000)
    assert.equal(OOB_ROUND_READ_TOKEN_BUDGET, 600_000)
    assert.equal(OOB_DEFAULT_READ_TOKENS, 200_000)
})

test("worker control lines default to DONE when missing or ambiguous", () => {
    assert.deepEqual(parseOutOfBandWorkerDecision(undefined), {
        signal: "done",
        explicit: false,
    })
    assert.deepEqual(parseOutOfBandWorkerDecision("ordinary report"), {
        signal: "done",
        explicit: false,
    })
    assert.deepEqual(parseOutOfBandWorkerDecision("report\nDCP-OOB: CONTINUE"), {
        signal: "continue",
        explicit: true,
    })
    assert.deepEqual(parseOutOfBandWorkerDecision("DCP-OOB: DONE"), {
        signal: "done",
        explicit: true,
    })
    assert.deepEqual(parseOutOfBandWorkerDecision("DCP-OOB: DONE\nDCP-OOB: CONTINUE"), {
        signal: "done",
        explicit: true,
    })
})

test("per-round read budgets refresh while global reads accumulate", async () => {
    const harness = createHarness({ maxWrites: 8 })
    const firstReadCost = countTokens(buildTranscript(harness.target.messages, 0, 0))
    const secondReadCost = countTokens(buildTranscript(harness.target.messages, 2, 2))
    const roundReadBudget = Math.max(firstReadCost, secondReadCost) + 5
    const globalReadBudget = firstReadCost + secondReadCost + 10
    const runRefs: OobRun[] = []
    const prompts: any[] = []
    let nextChild = 0

    const session = {
        async create() {
            return { id: `child-read-${++nextChild}` }
        },
        async prompt(input: any) {
            prompts.push(input)
            const childID = input.sessionID as string
            const run = harness.runtime.runs.get(childID)
            assert.ok(run)
            runRefs.push(run)
            const ref = childID.endsWith("1") ? "@1@" : "@3@"
            await harness.call("dcp_oob_read", { startRef: ref }, childID)
            await harness.call(
                "dcp_oob_compress",
                { topic: "Read", startId: ref, endId: ref, summary: "short" },
                childID,
            )
        },
        async wait() {},
        async context({ sessionID }: any) {
            return childEntries(
                sessionID.endsWith("1")
                    ? "Need another round.\nDCP-OOB: CONTINUE"
                    : "Finished.\nDCP-OOB: DONE",
            )
        },
        async get({ sessionID }: any) {
            return {
                id: sessionID,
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
        host: harness.host,
        state: harness.target.state,
        messages: harness.target.messages,
        sessionID: harness.target.sessionID,
        directory: "/tmp/project",
        instruction: "compress bounded sections",
        roundReadTokenBudget: roundReadBudget,
        readTokenBudget: globalReadBudget,
    })

    assert.equal(result.rounds, 2)
    assert.equal(result.chunks, 2)
    assert.equal(runRefs.length, 2)
    assert.equal(runRefs[0]!.maxReadTokens, roundReadBudget)
    assert.equal(
        runRefs[1]!.maxReadTokens,
        Math.min(roundReadBudget, globalReadBudget - runRefs[0]!.readTokens),
    )
    assert.ok(runRefs[0]!.readTokens > 0)
    assert.ok(runRefs[1]!.readTokens > 0)
    assert.equal(result.budget?.readTokens, runRefs[0]!.readTokens + runRefs[1]!.readTokens)
    assert.equal(result.budget?.maxReadTokens, globalReadBudget)
    assert.equal(prompts.length, 2)
})

test("global read budget stops before another worker round", async () => {
    const harness = createHarness({ maxWrites: 8 })
    const readCost = countTokens(buildTranscript(harness.target.messages, 0, 0))
    const createdInputs: any[] = []

    const session = {
        async create(input: any) {
            createdInputs.push(input)
            return { id: "child-read-budget" }
        },
        async prompt(input: any) {
            const childID = input.sessionID as string
            await harness.call("dcp_oob_read", { startRef: "@1@" }, childID)
            await harness.call(
                "dcp_oob_compress",
                { topic: "One", startId: "@1@", endId: "@1@", summary: "one" },
                childID,
            )
        },
        async wait() {},
        async context() {
            return childEntries("Need more.\nDCP-OOB: CONTINUE")
        },
        async get() {
            return {
                id: "child-read-budget",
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
        host: harness.host,
        state: harness.target.state,
        messages: harness.target.messages,
        sessionID: harness.target.sessionID,
        directory: "/tmp/project",
        instruction: "compress more",
        roundReadTokenBudget: readCost,
        readTokenBudget: readCost,
    })

    assert.equal(createdInputs.length, 1)
    assert.equal(result.rounds, 1)
    assert.equal(result.chunks, 1)
    assert.equal(result.stopped, "budget")
    assert.equal(result.budget?.readTokens, readCost)
    assert.equal(result.budget?.maxReadTokens, readCost)
})

test("default round read budget is capped by the child model limit", async () => {
    const harness = createHarness({ maxWrites: 1 })
    const state = harness.target.state
    state.modelContextLimit = 100000
    let maxReadTokens: number | undefined

    const session = {
        async create() {
            return { id: "child-read-cap" }
        },
        async prompt(input: any) {
            maxReadTokens = harness.runtime.runs.get(input.sessionID)?.maxReadTokens
        },
        async wait() {},
        async context() {
            return childEntries("No writes.\nDCP-OOB: DONE")
        },
        async get() {
            return {
                id: "child-read-cap",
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
        host: harness.host,
        state,
        messages: harness.target.messages,
        sessionID: harness.target.sessionID,
        directory: "/tmp/project",
        instruction: "compress",
    })

    assert.equal(maxReadTokens, 50000)
    assert.equal(result.budget?.roundReadTokens, 50000)
})

test("timeout revokes the run before interrupting and reports the wall-clock stop", async () => {
    const harness = createHarness({ maxWrites: 3 })
    const state = harness.target.state
    const notices: string[] = []
    const childID = "child-timeout"
    let runsAtInterrupt = -1
    // Advance the monotonic clock only once the worker has actually started
    // waiting. A loaded host can otherwise reach the pre-create deadline check
    // late and time out before any child exists, where no interrupt is a
    // correct result and this assertion would be meaningless.
    let waiting = false
    const now = () => (waiting ? 11 : 0)

    const session = {
        async create() {
            return { id: childID }
        },
        async prompt() {},
        async wait() {
            waiting = true
            return new Promise(() => {})
        },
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
        async synthetic(input: any) {
            notices.push(input.text)
        },
        async interrupt() {
            runsAtInterrupt = harness.runtime.runs.size
        },
    }

    const result = await runOutOfBandAgent({
        session: session as any,
        host: harness.host,
        state,
        messages: harness.target.messages,
        sessionID: harness.target.sessionID,
        directory: "/tmp/project",
        instruction: "compress as much as possible",
        now,
        deadlineAt: 10,
    })

    assert.equal(result.stopped, "timeout")
    assert.equal(result.chunks, 0)
    assert.equal(runsAtInterrupt, 0)
    assert.equal(harness.runtime.runs.size, 0)
    assert.match(notices[0], /wall-clock limit reached/)
    assert.match(notices[0], /revoked and interrupted/)
})

test("orchestrator reports budget exhaustion without claiming the target was reached", async () => {
    const harness = createHarness({ maxWrites: 1 })
    const state = harness.target.state
    const notices: string[] = []
    const childID = "child-budget"

    const session = {
        async create() {
            return { id: childID }
        },
        async prompt() {
            await harness.call(
                "dcp_oob_read",
                { startRef: "@1@", endRef: "@3@", maxTokens: 200_000 },
                childID,
            )
            await harness.call(
                "dcp_oob_compress",
                {
                    topic: "Budget",
                    startId: "@1@",
                    endId: "@3@",
                    summary: "short",
                },
                childID,
            )
        },
        async wait() {},
        async context() {
            return childEntries("Used the available write budget.\nDCP-OOB: CONTINUE")
        },
        async get() {
            return {
                id: childID,
                agent: "build",
                model: { providerID: "provider", id: "model" },
                outcome: "succeeded",
            }
        },
        async synthetic(input: any) {
            notices.push(input.text)
        },
        async interrupt() {},
    }

    const result = await runOutOfBandAgent({
        session: session as any,
        host: harness.host,
        state,
        messages: harness.target.messages,
        sessionID: harness.target.sessionID,
        directory: "/tmp/project",
        instruction: "",
    })

    assert.equal(result.stopped, "budget")
    assert.equal(result.chunks, 1)
    assert.match(notices[0], /budget exhausted/)
    assert.match(notices[0], /may still need more compression/)
    assert.doesNotMatch(notices[0], /target reached/i)
})

test("an empty user instruction falls back to the default agent instruction", async () => {
    const harness = createHarness()
    const prompts: any[] = []
    const session = {
        async create() {
            return { id: "child-default" }
        },
        async prompt(input: any) {
            prompts.push(input)
        },
        async wait() {},
        async context() {
            return []
        },
        async get() {
            return {
                id: "child-default",
                agent: "build",
                model: { providerID: "provider", id: "model" },
                outcome: "succeeded",
            }
        },
        async synthetic() {},
        async interrupt() {},
    }

    await runOutOfBandAgent({
        session: session as any,
        host: harness.host,
        state: harness.target.state,
        messages: harness.target.messages,
        sessionID: harness.target.sessionID,
        directory: "/tmp/project",
        instruction: "   ",
    })

    assert.ok(prompts[0].text.includes(OOB_DEFAULT_INSTRUCTION))
})

test("worker writes reject invalid status, boundaries, refs, and unread ranges", async () => {
    const harness = createHarness({ maxWrites: 3 })
    const run = harness.registerRun()
    await harness.call("dcp_oob_overview", {})

    run.status = "no-progress"
    await assert.rejects(
        harness.call("dcp_oob_compress", {
            topic: "Bad status",
            startId: "@1@",
            endId: "@2@",
            summary: "short",
        }),
        /DCP out-of-band run is no-progress; no further writes are allowed/,
    )
    run.status = "running"

    await assert.rejects(
        harness.call("dcp_oob_compress", {
            topic: "Bad ref",
            startId: "not-a-ref",
            endId: "not-a-ref",
            summary: "short",
        }),
        /must be message refs/,
    )

    await assert.rejects(
        harness.call("dcp_oob_compress", {
            topic: "Unmapped",
            startId: "@99@",
            endId: "@99@",
            summary: "short",
        }),
        /not mapped to a current message/,
    )

    await assert.rejects(
        harness.call("dcp_oob_compress", {
            topic: "Reversed",
            startId: "@3@",
            endId: "@1@",
            summary: "short",
        }),
        /startId appears after endId/,
    )

    await assert.rejects(
        harness.call("dcp_oob_compress", {
            topic: "Unread",
            startId: "@1@",
            endId: "@3@",
            summary: "short",
        }),
        /Read messages @1@\.\.@3@ to completion/,
    )
    assert.equal(harness.legacyCalls.length, 0)
})

test("replacing an inactive block is rejected", async () => {
    const harness = createHarness({ withBlock: true, maxWrites: 3 })
    const run = harness.registerRun()
    const overview = await harness.call("dcp_oob_overview", {})
    const blockRef = /@b\d+@/.exec(overview)?.[0] ?? "@b1@"
    harness.target.block.active = false
    harness.target.block.deactivatedByUser = true
    run.revision = targetRevision(harness.target.state, harness.target.messages)

    await assert.rejects(
        harness.call("dcp_oob_compress", {
            topic: "Inactive",
            startId: blockRef,
            endId: blockRef,
            summary: "short",
        }),
        /is not active/,
    )
    assert.equal(run.writes, 0)
})

test("consecutive writes with no net reduction stop the round", async () => {
    const harness = createHarness({ maxWrites: 10 })
    const run = harness.registerRun()
    await harness.call("dcp_oob_overview", {})
    await harness.call("dcp_oob_read", { startRef: "@4@", endRef: "@4@" })

    let output = ""
    for (let index = 0; index < 3; index++) {
        output = await harness.call("dcp_oob_compress", {
            topic: `Pointless ${index}`,
            startId: "@4@",
            endId: "@4@",
            summary: "an intentionally verbose summary ".repeat(60),
        })
        await harness.call("dcp_oob_read", { startRef: "@4@", endRef: "@4@" })
    }

    assert.match(output, /stopped after consecutive writes with no net token reduction/)
    assert.equal(run.status, "no-progress")
})

test("a reference that maps to a missing message is rejected", async () => {
    const harness = createHarness({ maxWrites: 3 })
    const run = harness.registerRun()
    await harness.call("dcp_oob_overview", {})
    harness.target.state.messageIds.byRef.set("@9@", "ghost-message")
    run.revision = targetRevision(harness.target.state, harness.target.messages)

    await assert.rejects(
        harness.call("dcp_oob_compress", {
            topic: "Ghost",
            startId: "@9@",
            endId: "@9@",
            summary: "short",
        }),
        /no longer in the target context/,
    )
    assert.equal(harness.legacyCalls.length, 0)
})

test("read rejects refs that are malformed, unmapped, or missing from the context", async () => {
    const harness = createHarness({ withBlock: true })
    harness.registerRun()

    await assert.rejects(
        harness.call("dcp_oob_read", { startRef: "not-a-ref" }),
        /Invalid startRef/,
    )
    await assert.rejects(
        harness.call("dcp_oob_read", { startRef: "@9@" }),
        /is not mapped to a current message/,
    )

    const ghost = createHarness()
    ghost.registerRun()
    ghost.target.state.messageIds.byRef.set("@9@", "ghost-message")
    await assert.rejects(
        ghost.call("dcp_oob_read", { startRef: "@9@" }),
        /no longer in the target context/,
    )
})

test("read rejects invalid block and range boundaries", async () => {
    const harness = createHarness({ withBlock: true })
    harness.registerRun()

    await assert.rejects(
        harness.call("dcp_oob_read", { startRef: "@b1@", endRef: "@2@" }),
        /Block reads accept only one block ref/,
    )
    await assert.rejects(
        harness.call("dcp_oob_read", { startRef: "@b1@", endRef: "@b2@" }),
        /Block reads accept only one block ref/,
    )
    harness.target.block.deactivatedByUser = true
    await assert.rejects(harness.call("dcp_oob_read", { startRef: "@b1@" }), /is not active/)
    await assert.rejects(
        harness.call("dcp_oob_read", { startRef: "@1@", endRef: "@b1@" }),
        /endRef must be a message ref/,
    )
    await assert.rejects(
        harness.call("dcp_oob_read", { startRef: "@3@", endRef: "@1@" }),
        /endRef appears before startRef/,
    )
})

test("read rejects an empty source, an out-of-range cursor, and an exhausted budget", async () => {
    const empty = createHarness({ withBlock: true })
    empty.registerRun()
    empty.target.block.summary = ""
    await assert.rejects(
        empty.call("dcp_oob_read", { startRef: "@b1@" }),
        /has no readable content/,
    )

    const cursor = createHarness()
    cursor.registerRun()
    await assert.rejects(
        cursor.call("dcp_oob_read", { startRef: "@1@", cursor: 10_000_000 }),
        /cursor 10000000 is past the end/,
    )

    const budget = createHarness()
    budget.registerRun({ readTokens: 10, maxReadTokens: 10 })
    await assert.rejects(budget.call("dcp_oob_read", { startRef: "@1@" }), /read budget exhausted/)
})

test("overview falls back to the configured chunk size without a model limit", async () => {
    const harness = createHarness()
    harness.registerRun()
    harness.target.state.modelContextLimit = undefined
    const output = await harness.call("dcp_oob_overview", {})
    assert.match(output, /modelContextLimit: unknown/)
    assert.match(output, /rangeChunkTokens: 100000/)
})

test("tools reject a run whose status is terminal", async () => {
    const harness = createHarness()
    const run = harness.registerRun()
    run.status = "failed"
    await assert.rejects(harness.call("dcp_oob_overview", {}), /the run is failed/)
})

async function prepareWorkerWrite(harness: ReturnType<typeof createHarness>) {
    const run = harness.registerRun()
    await harness.call("dcp_oob_overview", {})
    await harness.call("dcp_oob_read", { startRef: "@4@", endRef: "@4@" })
    const baseLoad = harness.host.loadTarget
    return { run, baseLoad }
}

test("a worker write revoked during its load stops before mutating", async () => {
    const harness = createHarness({ maxWrites: 3 })
    const { run, baseLoad } = await prepareWorkerWrite(harness)
    harness.host.loadTarget = async (id, options) => {
        harness.runtime.revoke(run.childSessionID)
        return baseLoad(id, options)
    }
    await assert.rejects(
        harness.call("dcp_oob_compress", {
            topic: "Revoked",
            startId: "@4@",
            endId: "@4@",
            summary: "short",
        }),
        /revoked before the write/,
    )
})

test("a worker write that expires during its load stops", async () => {
    const harness = createHarness({ maxWrites: 3 })
    const { run, baseLoad } = await prepareWorkerWrite(harness)
    harness.host.loadTarget = async (id, options) => {
        run.expiresAt = Date.now() - 1
        return baseLoad(id, options)
    }
    await assert.rejects(
        harness.call("dcp_oob_compress", {
            topic: "Expired",
            startId: "@4@",
            endId: "@4@",
            summary: "short",
        }),
        /expired before the write/,
    )
})

test("a worker write that loses its round budget during its load stops", async () => {
    const harness = createHarness({ maxWrites: 3 })
    const { run, baseLoad } = await prepareWorkerWrite(harness)
    harness.host.loadTarget = async (id, options) => {
        run.status = "budget-exhausted"
        return baseLoad(id, options)
    }
    await assert.rejects(
        harness.call("dcp_oob_compress", {
            topic: "Budget",
            startId: "@4@",
            endId: "@4@",
            summary: "short",
        }),
        /round write budget is exhausted/,
    )
})

test("a worker write that becomes non-running during its load stops", async () => {
    const harness = createHarness({ maxWrites: 3 })
    const { run, baseLoad } = await prepareWorkerWrite(harness)
    harness.host.loadTarget = async (id, options) => {
        run.status = "no-progress"
        return baseLoad(id, options)
    }
    await assert.rejects(
        harness.call("dcp_oob_compress", {
            topic: "No progress",
            startId: "@4@",
            endId: "@4@",
            summary: "short",
        }),
        /no further writes are allowed/,
    )
})

test("a worker write with no remaining write slots stops", async () => {
    const harness = createHarness({ maxWrites: 1 })
    const { run, baseLoad } = await prepareWorkerWrite(harness)
    harness.host.loadTarget = async (id, options) => {
        run.writes = run.maxWrites
        return baseLoad(id, options)
    }
    await assert.rejects(
        harness.call("dcp_oob_compress", {
            topic: "No slots",
            startId: "@4@",
            endId: "@4@",
            summary: "short",
        }),
        /write budget exhausted \(1 writes\)/,
    )
})

test("a done worker that exhausted its budget without progress stops the loop", async () => {
    const harness = createHarness({ maxWrites: 1 })
    const session = {
        async create() {
            return { id: "child-done-no-progress" }
        },
        async prompt(input: any) {
            const childID = input.sessionID as string
            await harness.call("dcp_oob_overview", {}, childID)
            await harness.call("dcp_oob_read", { startRef: "@4@", endRef: "@4@" }, childID)
            await harness.call(
                "dcp_oob_compress",
                {
                    topic: "No gain",
                    startId: "@4@",
                    endId: "@4@",
                    summary: "an intentionally oversized summary ".repeat(200),
                },
                childID,
            )
        },
        async wait() {},
        async context() {
            return childEntries("That is all.\nDCP-OOB: DONE")
        },
        async get() {
            return {
                id: "child-done-no-progress",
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
        host: harness.host,
        state: harness.target.state,
        messages: harness.target.messages,
        sessionID: harness.target.sessionID,
        directory: "/tmp/project",
        instruction: "compress",
    })
    assert.equal(result.stopped, "no-progress")
    assert.equal(result.rounds, 1)
})

test("read rejects an endRef mapped to a missing message", async () => {
    const harness = createHarness()
    harness.registerRun()
    harness.target.state.messageIds.byRef.set("@9@", "ghost-end")
    await assert.rejects(
        harness.call("dcp_oob_read", { startRef: "@1@", endRef: "@9@" }),
        /endRef @9@ is no longer in the target context/,
    )
})

test("tools fail closed when the loader returns a foreign session", async () => {
    const harness = createHarness()
    harness.registerRun()
    harness.host.loadTarget = async () => ({
        state: createSessionState("compact"),
        messages: [],
    })
    await assert.rejects(
        harness.call("dcp_oob_overview", {}),
        /loaded session does not match the bound target/,
    )
})

test("overview reports no cursor when the candidate scan finds nothing", async () => {
    const harness = createHarness()
    harness.registerRun()
    const output = await harness.call("dcp_oob_overview", { cursor: 100 })
    assert.match(output, /candidateRanges: none from this cursor/)
    assert.match(output, /nextCursor: none/)
})

test("overview paginates when the limit is reached and candidates remain", async () => {
    const harness = createHarness()
    for (let index = 5; index <= 16; index++) {
        harness.target.messages.push(
            message(
                `m${index}`,
                index % 2 === 0 ? "assistant" : "user",
                index,
                "word ".repeat(2000),
            ),
        )
    }
    harness.target.state.modelContextLimit = 2000
    harness.registerRun()
    const output = await harness.call("dcp_oob_overview", { limit: 8 })
    assert.match(output, /nextCursor: \d+/)
})

test("overview scans to the end when the target has no user message", async () => {
    const harness = createHarness()
    harness.registerRun()
    for (const message of harness.target.messages) {
        message.info.role = "assistant"
    }
    const output = await harness.call("dcp_oob_overview", {})
    assert.match(output, /candidateRanges:/)
})
