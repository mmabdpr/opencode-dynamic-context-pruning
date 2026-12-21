import { appendFileSync, readFileSync, existsSync } from "node:fs"
import { Plugin } from "@opencode/plugin"

const controlFile = process.env.DCP_E2E_CONTROL_FILE ?? ""
const ackFile = controlFile ? `${controlFile}.acks.ndjson` : ""
const manual = new Map()
let lastReset = null
let ackSequence = 0

const baseContext = {
    system: 2000,
    user: 5000,
    assistant: 12000,
    tools: 9000,
    summaries: 3000,
    toolCount: 42,
    toolsInContextCount: 17,
    prunedTokens: 5500,
    prunedToolCount: 6,
    prunedMessageCount: 3,
    total: 31000,
    reportedTotal: 30000,
    liveTotal: 31500,
    systemKnown: true,
    reportedFresh: true,
}
const emptyContext = {
    system: 0,
    user: 0,
    assistant: 0,
    tools: 0,
    summaries: 0,
    toolCount: 0,
    toolsInContextCount: 0,
    prunedTokens: 0,
    prunedToolCount: 0,
    prunedMessageCount: 0,
    total: 0,
    reportedTotal: 0,
    liveTotal: 0,
    systemKnown: true,
    reportedFresh: true,
}
const baseStats = {
    sessionTokens: 1200,
    sessionSummaryTokens: 300,
    sessionDurationMs: 3_725_000,
    sessionTools: 42,
    sessionMessages: 18,
    allTime: {
        totalTokens: 91000,
        totalTools: 140,
        totalMessages: 51,
        sessionCount: 7,
    },
}
const emptyStats = {
    sessionTokens: 0,
    sessionSummaryTokens: 0,
    sessionDurationMs: 0,
    sessionTools: 0,
    sessionMessages: 0,
    allTime: {
        totalTokens: 0,
        totalTools: 0,
        totalMessages: 0,
        sessionCount: 0,
    },
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms))
}

function readControl() {
    if (!controlFile || !existsSync(controlFile)) return {}
    try {
        const parsed = JSON.parse(readFileSync(controlFile, "utf8"))
        return parsed && typeof parsed === "object" ? parsed : {}
    } catch {
        return {}
    }
}

function applyReset(control) {
    if (control.reset !== undefined && control.reset !== lastReset) {
        lastReset = control.reset
        manual.clear()
    }
}

function recordAck(method, input) {
    if (!ackFile) return
    const control = readControl()
    const section = control[method] && typeof control[method] === "object" ? control[method] : {}
    const entry = {
        ts: new Date().toISOString(),
        pid: process.pid,
        seq: ++ackSequence,
        method,
        sessionID: typeof input?.sessionID === "string" ? input.sessionID : null,
        hold: section.hold === true,
        mode: typeof section.mode === "string" ? section.mode : "normal",
        enabled: typeof input?.enabled === "boolean" ? input.enabled : null,
        dryRun: typeof input?.dryRun === "boolean" ? input.dryRun : null,
        manualMode:
            typeof input?.sessionID === "string" ? manual.get(input.sessionID) === true : null,
        liveTotal: Number.isFinite(section.liveTotal) ? section.liveTotal : null,
    }
    appendFileSync(ackFile, `${JSON.stringify(entry)}\n`)
}

async function gate(sectionName) {
    for (;;) {
        const control = readControl()
        applyReset(control)
        const section =
            control[sectionName] && typeof control[sectionName] === "object"
                ? control[sectionName]
                : {}
        if (section.hold !== true) return section
        await sleep(50)
    }
}

const string = { type: "string" }
const number = { type: "number" }
const boolean = { type: "boolean" }
const object = (properties, required) => ({
    type: "object",
    properties,
    ...(required ? { required } : {}),
    additionalProperties: false,
})
const inputObject = (properties, required) => ({
    type: "object",
    properties,
    ...(required ? { required } : {}),
    additionalProperties: true,
})
const sessionID = inputObject({ sessionID: string }, ["sessionID"])
const errorSessionID = object({ sessionID: string }, ["sessionID"])

const contextSchema = object(
    {
        system: number,
        user: number,
        assistant: number,
        tools: number,
        summaries: number,
        toolCount: number,
        toolsInContextCount: number,
        prunedTokens: number,
        prunedToolCount: number,
        prunedMessageCount: number,
        total: number,
        reportedTotal: number,
        liveTotal: number,
        systemKnown: boolean,
        reportedFresh: boolean,
    },
    [
        "system",
        "user",
        "assistant",
        "tools",
        "summaries",
        "toolCount",
        "toolsInContextCount",
        "prunedTokens",
        "prunedToolCount",
        "prunedMessageCount",
        "total",
        "reportedTotal",
        "liveTotal",
        "systemKnown",
        "reportedFresh",
    ],
)
const statsSchema = object(
    {
        sessionTokens: number,
        sessionSummaryTokens: number,
        sessionDurationMs: number,
        sessionTools: number,
        sessionMessages: number,
        allTime: object(
            {
                totalTokens: number,
                totalTools: number,
                totalMessages: number,
                sessionCount: number,
            },
            ["totalTokens", "totalTools", "totalMessages", "sessionCount"],
        ),
    },
    [
        "sessionTokens",
        "sessionSummaryTokens",
        "sessionDurationMs",
        "sessionTools",
        "sessionMessages",
        "allTime",
    ],
)
const planSchema = object(
    {
        sessionID: string,
        instruction: string,
        timeoutMinutes: number,
        permission: string,
        before: number,
    },
    ["sessionID", "instruction", "timeoutMinutes", "permission", "before"],
)
const compressResultSchema = object(
    {
        sessionID: string,
        dryRun: boolean,
        plan: planSchema,
        stopped: string,
        chunks: number,
        rounds: number,
        before: number,
        after: number,
        blocks: number,
    },
    ["sessionID", "dryRun"],
)

const definition = {
    id: "dcp",
    methods: {
        status: {
            input: inputObject({}),
            output: object({ enabled: boolean, version: string, commit: string }, [
                "enabled",
                "version",
                "commit",
            ]),
        },
        snapshot: {
            input: sessionID,
            output: object(
                {
                    manualMode: boolean,
                    canCompress: boolean,
                    blockedReason: string,
                    context: contextSchema,
                    stats: statsSchema,
                },
                ["manualMode", "canCompress", "context", "stats"],
            ),
        },
        manual: {
            input: inputObject({ sessionID: string, enabled: boolean }, ["sessionID", "enabled"]),
            output: object({}, []),
        },
        compress: {
            input: inputObject(
                {
                    sessionID: string,
                    instruction: string,
                    timeoutMinutes: number,
                    dryRun: boolean,
                },
                ["sessionID"],
            ),
            output: compressResultSchema,
            errors: {
                alreadyRunning: errorSessionID,
                permissionDenied: errorSessionID,
                runFailed: errorSessionID,
            },
        },
    },
    events: {},
}

function typedFailure(rpcContext, type, message, data) {
    return rpcContext.error(type, message, data)
}

export default Plugin.define({
    id: "dcp-e2e-fixture",
    async setup(ctx) {
        await ctx.rpc.register(definition, {
            status: async (input) => {
                recordAck("status", input)
                const section = await gate("status")
                if (section.mode === "http-error") {
                    throw new Error("fixture status failure")
                }
                return {
                    enabled: section.mode !== "disabled",
                    version: "4.0.0",
                    commit: "8c2fff1",
                }
            },
            snapshot: async (input) => {
                recordAck("snapshot", input)
                const section = await gate("snapshot")
                if (section.mode === "http-error") {
                    throw new Error("fixture snapshot failure")
                }
                const empty = section.mode === "empty"
                const context = empty
                    ? emptyContext
                    : {
                          ...baseContext,
                          ...(Number.isFinite(section.liveTotal)
                              ? { liveTotal: section.liveTotal }
                              : {}),
                      }
                return {
                    manualMode: manual.get(input.sessionID) === true,
                    canCompress: true,
                    blockedReason: "",
                    context,
                    stats: empty ? emptyStats : baseStats,
                }
            },
            manual: async (input) => {
                recordAck("manual", input)
                const section = await gate("manual")
                if (section.mode === "http-error") {
                    throw new Error("fixture manual failure")
                }
                manual.set(input.sessionID, input.enabled === true)
                return {}
            },
            compress: async (input, rpcContext) => {
                recordAck("compress", input)
                const section = await gate("compress")
                if (section.mode === "http-error") {
                    throw new Error("fixture compress failure")
                }
                if (section.mode === "typed-run-failed") {
                    return typedFailure(rpcContext, "runFailed", "fixture run failed", {
                        sessionID: input.sessionID,
                    })
                }
                if (section.mode === "typed-already-running") {
                    return typedFailure(rpcContext, "alreadyRunning", "fixture already running", {
                        sessionID: input.sessionID,
                    })
                }
                if (section.mode === "typed-permission-denied") {
                    return typedFailure(
                        rpcContext,
                        "permissionDenied",
                        "fixture permission denied",
                        {
                            sessionID: input.sessionID,
                        },
                    )
                }
                if (input.dryRun === true) {
                    return {
                        sessionID: input.sessionID,
                        dryRun: true,
                        plan: {
                            sessionID: input.sessionID,
                            instruction: input.instruction ?? "",
                            timeoutMinutes: input.timeoutMinutes ?? 4,
                            permission: "allow",
                            before: baseContext.total,
                        },
                    }
                }
                return {
                    sessionID: input.sessionID,
                    dryRun: false,
                    stopped: "completed",
                    before: baseContext.total,
                    after: 24500,
                    chunks: 3,
                    rounds: 1,
                    blocks: 2,
                }
            },
        })
    },
})
