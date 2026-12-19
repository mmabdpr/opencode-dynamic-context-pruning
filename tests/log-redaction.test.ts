import assert from "node:assert/strict"
import test from "node:test"
import type { OutOfBandResult } from "../lib/compress/oob"
import { DCP_EVENTS } from "../lib/logging/catalog"
import { buildRecordLine } from "../lib/logging/record"
import { Logger } from "../lib/logger"
import { loadSessionStateResult, saveSessionState, type StorageIo } from "../lib/state/persistence"
import { createSessionState } from "../lib/state/state"
import {
    logCompressionSkipped,
    observeCompressionRun,
    observeOobRun,
    observeRpcCall,
} from "../lib/v2/observability"
import { FIXED_NOW, createLoggerHarness } from "./helpers/logging"

/**
 * Debug-level privacy proof. Every record must come from the fixed metadata
 * schema; prompts, message text, reasoning, tool I/O, summaries, topics,
 * reports, raw errors/stacks, headers, cookies, URLs, absolute paths, raw
 * config, and raw RPC bodies have no field to travel through.
 */

const SESSION_ID = "ses_log_redaction"
const STATE_DIR = "/mem/state-redaction"
const SECRETS = {
    prompt: "PROMPT_SECRET_91",
    message: "MESSAGE_SECRET_92",
    reasoning: "REASONING_SECRET_93",
    toolInput: "TOOL_INPUT_SECRET_94",
    toolOutput: "TOOL_OUTPUT_SECRET_95",
    summary: "SUMMARY_SECRET_96",
    topic: "TOPIC_SECRET_97",
    report: "REPORT_SECRET_98",
    error: "ERROR_SECRET_99",
    stack: "STACK_SECRET_A0",
    header: "HEADER_SECRET_A1",
    cookie: "COOKIE_SECRET_A2",
    url: "https://secret.example/A3?token=A4",
    path: "/Users/secret/project/A5",
    config: "CONFIG_SECRET_A6",
    rpcBody: "RPC_BODY_SECRET_A7",
} as const

const RECORD_KEYS = new Set([
    "v",
    "ts",
    "level",
    "event",
    "component",
    "role",
    "pid",
    "instanceId",
    "seq",
    "dcpVersion",
    "commit",
    "sessionId",
    "opId",
    "parentOpId",
    "runId",
    "round",
    "outcome",
    "reason",
    "durationMs",
    "counts",
])
const COUNT_KEYS = new Set([
    "messages",
    "parts",
    "tools",
    "tokens",
    "afterTokens",
    "characters",
    "dropped",
])
const FORBIDDEN = [
    ...Object.values(SECRETS),
    "https://",
    "/Users/",
    "authorization",
    "cookie",
    "Bearer",
] as const

function assertMetadataOnly(records: Array<Record<string, unknown>>): void {
    assert.ok(records.length > 0)
    const encoded = JSON.stringify(records)
    for (const forbidden of FORBIDDEN) {
        assert.equal(encoded.includes(forbidden), false, `record leaked ${forbidden}`)
    }
    for (const record of records) {
        for (const key of Object.keys(record)) {
            assert.equal(RECORD_KEYS.has(key), true, `unexpected record key ${key}`)
        }
        if (record.counts !== undefined) {
            for (const key of Object.keys(record.counts as object)) {
                assert.equal(COUNT_KEYS.has(key), true, `unexpected count key ${key}`)
            }
        }
    }
}

function boundaryContext(): Record<string, unknown> {
    return {
        prompt: SECRETS.prompt,
        message: SECRETS.message,
        messages: [{ role: "user", content: SECRETS.message }],
        reasoning: SECRETS.reasoning,
        tool: { input: SECRETS.toolInput, output: SECRETS.toolOutput },
        summary: SECRETS.summary,
        topic: SECRETS.topic,
        report: SECRETS.report,
        headers: { authorization: `Bearer ${SECRETS.header}` },
        cookies: { session: SECRETS.cookie },
        url: SECRETS.url,
        path: SECRETS.path,
        config: { raw: SECRETS.config },
        body: SECRETS.rpcBody,
    }
}

function oobResult(): OutOfBandResult {
    return {
        chunks: 1,
        rounds: 1,
        before: 120,
        after: 45,
        stopped: "completed",
        blocks: 1,
        runId: "run-log-redaction",
        ...boundaryContext(),
    } as OutOfBandResult
}

function memoryIo(options: { writeError?: unknown } = {}): {
    io: StorageIo
    files: Map<string, string>
} {
    const files = new Map<string, string>()
    const io: StorageIo = {
        existsSync: (path) => files.has(path),
        mkdir: async () => {},
        readFile: async (path) => {
            const content = files.get(path)
            if (content === undefined) {
                const error = new Error("ENOENT: missing") as NodeJS.ErrnoException
                error.code = "ENOENT"
                throw error
            }
            return content
        },
        writeFile: async (path, content) => {
            if (options.writeError !== undefined) {
                throw options.writeError
            }
            files.set(path, content)
        },
        readdir: async () => [],
    }
    return { io, files }
}

function persistedState(): string {
    return JSON.stringify({
        sessionName: SECRETS.summary,
        prune: {
            tools: {},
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
        stats: { pruneTokenCounter: 0, totalPruneTokens: 0 },
        lastUpdated: "2026-01-01T00:00:00.000Z",
    })
}

function legacyLogger(): Logger {
    return new Logger(false, {
        env: { XDG_CONFIG_HOME: "/virtual/config" },
        homedir: () => {
            throw new Error("the real home directory must not be read")
        },
        captureStack: () => [],
    })
}

test("debug-level RPC, compression, and OOB boundaries are metadata-only", async () => {
    const harness = createLoggerHarness({ level: "debug" })
    const now = () => FIXED_NOW
    const rpcBody = boundaryContext()

    const rpcResult = await observeRpcCall(
        harness.logger,
        "compress",
        now,
        async () => rpcBody,
        SESSION_ID,
    )
    assert.equal(rpcResult, rpcBody, "the RPC result is returned unchanged")

    const rpcFailure = new Error(SECRETS.error)
    rpcFailure.stack = SECRETS.stack
    await assert.rejects(
        observeRpcCall(
            harness.logger,
            "snapshot",
            now,
            async () => {
                throw rpcFailure
            },
            SESSION_ID,
        ),
        (error) => error === rpcFailure,
        "the raw RPC error passes through unchanged",
    )

    const compressionResult = await observeCompressionRun(
        harness.logger,
        SESSION_ID,
        now,
        async () => rpcBody,
    )
    assert.equal(compressionResult, rpcBody)

    const oob = oobResult()
    const oobOutput = await observeOobRun(harness.logger, SESSION_ID, now, async () => oob)
    assert.equal(oobOutput, oob, "the OOB result, including its report, is unchanged")

    logCompressionSkipped(harness.logger, SESSION_ID, "conflict")
    harness.logger.info(DCP_EVENTS.contextSummary, {
        sessionId: SESSION_ID,
        counts: { messages: 2, parts: 5 },
        prompt: SECRETS.prompt,
    } as never)

    // Debug-level records also pass through the same allowlist; arbitrary
    // unknown fields and identifier-shaped content are omitted.
    harness.logger.debug(DCP_EVENTS.pluginStart, {
        sessionId: SECRETS.prompt,
        opId: SECRETS.url,
        parentOpId: SECRETS.path,
        runId: SECRETS.header,
        counts: { "message text": 1 } as never,
    })
    await harness.flush()

    const records = harness.records()
    assert.ok(
        records.some((record) => record.level === "debug"),
        "a debug-level record was written",
    )
    assert.ok(records.some((record) => record.event === DCP_EVENTS.rpcComplete))
    assert.ok(records.some((record) => record.event === DCP_EVENTS.oobEnd))
    assertMetadataOnly(records)
})

test("state persistence records at debug level carry ids and counts only", async () => {
    const harness = createLoggerHarness({ level: "debug" })
    const logger = legacyLogger()
    const { io, files } = memoryIo()
    const storage = {
        baseDir: STATE_DIR,
        io,
        log: harness.logger,
        now: () => FIXED_NOW,
    }

    files.set(`${STATE_DIR}/${SESSION_ID}.json`, persistedState())
    const loaded = await loadSessionStateResult(SESSION_ID, logger, storage)
    assert.equal(loaded.kind, "loaded")

    const state = createSessionState()
    state.sessionId = SESSION_ID
    state.stats = { pruneTokenCounter: 7, totalPruneTokens: 42 }
    await saveSessionState(state, logger, SECRETS.summary, storage)

    const writeError = new Error(`SECRET_WRITE ${SECRETS.error}`)
    await assert.rejects(
        saveSessionState(state, logger, undefined, {
            ...storage,
            io: memoryIo({ writeError }).io,
            throwOnError: true,
        }),
        (error) => error === writeError,
        "the raw persistence error passes through unchanged",
    )

    await harness.flush()
    const records = harness.records()
    const events = records.map((record) => record.event)
    assert.ok(events.includes(DCP_EVENTS.stateLoad))
    assert.ok(events.includes(DCP_EVENTS.stateSave))
    assert.equal(events.includes(DCP_EVENTS.stateMigrated), false)
    assertMetadataOnly(records)
    assert.equal(JSON.stringify(records).includes(STATE_DIR), false)
})

test("the serializer discards unknown free-text envelope keys and values", () => {
    const line = buildRecordLine({
        ts: FIXED_NOW,
        level: "debug",
        event: DCP_EVENTS.contextSummary,
        component: "plugin",
        role: "server",
        pid: 7,
        instanceId: "server-7-redaction",
        seq: 1,
        fields: {
            sessionId: "ses_redaction_ok",
            prompt: SECRETS.prompt,
            message: SECRETS.message,
            reasoning: SECRETS.reasoning,
            toolInput: SECRETS.toolInput,
            toolOutput: SECRETS.toolOutput,
            summary: SECRETS.summary,
            topic: SECRETS.topic,
            report: SECRETS.report,
            headers: { authorization: `Bearer ${SECRETS.header}` },
            cookies: { session: SECRETS.cookie },
            url: SECRETS.url,
            path: SECRETS.path,
            config: { raw: SECRETS.config },
            body: SECRETS.rpcBody,
            error: SECRETS.error,
            stack: SECRETS.stack,
        } as never,
    })

    assert.ok(line)
    for (const forbidden of FORBIDDEN) {
        assert.equal(line.includes(forbidden), false, `serializer leaked ${forbidden}`)
    }
    const record = JSON.parse(line) as Record<string, unknown>
    assert.equal(record.level, "debug")
    assert.equal(record.sessionId, "ses_redaction_ok")
    for (const key of Object.keys(record)) {
        assert.equal(RECORD_KEYS.has(key), true, `unexpected record key ${key}`)
    }
})
