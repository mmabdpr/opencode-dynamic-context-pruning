/**
 * LIVE (real-server) CLI sandbox smoke.
 *
 * This runner starts a real OpenCode server with the built DCP plugin loaded
 * from an isolated HOME/XDG tree and a local server token, seeds a session with
 * prunable context through a local mock provider (no cloud credentials), then
 * proves two things with the built thin CLI:
 *
 *   1. `dist/cli/main.js <session>` exits 0 and reports a completed compression
 *      with at least one block written;
 *   2. while that run holds the plugin's per-session lock file, a second CLI
 *      invocation exits 5 with the generic already-running message, creates no
 *      second lock file, and does not queue.
 *
 * The mock provider exposes the OpenAI Responses SSE protocol locally; the
 * server still runs the real plugin, the real out-of-band RPC handler, and the
 * real per-session lock. No credentials beyond DCP_SMOKE_TOKEN are used.
 *
 * Exact command (inside the lab image, after installing the packed plugin):
 *   DCP_SMOKE_OPENCODE_BIN=/opt/v2/node_modules/.bin/opencode2 \
 *   DCP_SMOKE_CLI=/lab/plugins/node_modules/@tarquinen/opencode-dcp/dist/cli/main.js \
 *   DCP_SMOKE_PLUGIN=/lab/plugins/node_modules/@tarquinen/opencode-dcp \
 *   node /test/cli-smoke.mjs
 *
 * The host orchestrator `scripts/lab/cli-smoke.mjs` prepares and runs this
 * file. Environment variables:
 *   DCP_SMOKE_OPENCODE_BIN  OpenCode V2 binary (default: opencode2)
 *   DCP_SMOKE_CLI           built thin CLI entry (required)
 *   DCP_SMOKE_PLUGIN        installed plugin package directory (required)
 *   DCP_SMOKE_ROOT          isolated root (default: /lab/cli-smoke)
 *   DCP_SMOKE_TOKEN         local server Basic-auth password
 *   DCP_SMOKE_HOLD_MS       first OOB response delay / lock hold (default 15000)
 *   DCP_SMOKE_SELFTEST=1    run only the mock-provider response self-test and exit
 *                           (no server, CLI, or plugin requirement; no hold sleep)
 *   DCP_SMOKE_KEEP=1        keep the isolated root for inspection
 *
 * All inherited OPENCODE_* variables are scrubbed from the server and CLI
 * environment so a developer's real OpenCode config cannot change the outcome.
 */

import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { createServer } from "node:http"
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"

const selftest = process.env.DCP_SMOKE_SELFTEST === "1"
const binary = process.env.DCP_SMOKE_OPENCODE_BIN || "opencode2"
const cli = process.env.DCP_SMOKE_CLI
const plugin = process.env.DCP_SMOKE_PLUGIN
const root = process.env.DCP_SMOKE_ROOT || "/lab/cli-smoke"
const token = process.env.DCP_SMOKE_TOKEN || "dcp-cli-smoke"
const holdMs = Number(process.env.DCP_SMOKE_HOLD_MS ?? 15000)
const keep = process.env.DCP_SMOKE_KEEP === "1"
if (!selftest) {
    assert.ok(cli, "DCP_SMOKE_CLI must point at dist/cli/main.js")
    assert.ok(plugin, "DCP_SMOKE_PLUGIN must point at the installed DCP package")
}

const project = join(root, "project")
const home = join(root, "home")
const logs = join(root, "logs")
const data = join(home, "data")
const configDir = join(home, "config/opencode")
const lockDir = join(data, "opencode/storage/plugin/dcp/locks")

// --- Local OpenAI Responses mock provider ---------------------------------
function sleep(ms) {
    return new Promise((done) => setTimeout(done, ms))
}

function events(text, call) {
    const id = `resp_${randomUUID()}`
    const message = {
        id: `msg_${randomUUID()}`,
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: text ?? "", annotations: [] }],
    }
    const response = {
        id,
        object: "response",
        created_at: Math.floor(Date.now() / 1000),
        model: "gpt-5.4",
        status: "completed",
        output: [message],
        usage: {
            input_tokens: 100,
            output_tokens: 5,
            total_tokens: 105,
            input_tokens_details: { cached_tokens: 0 },
            output_tokens_details: { reasoning_tokens: 0 },
        },
    }
    if (call) {
        const item = {
            id: `fc_${randomUUID()}`,
            type: "function_call",
            call_id: `call_${randomUUID()}`,
            name: call.name,
            arguments: JSON.stringify(call.arguments),
            status: "completed",
        }
        return [
            {
                type: "response.created",
                response: { ...response, status: "in_progress", output: [] },
            },
            {
                type: "response.output_item.added",
                output_index: 0,
                item: { ...item, status: "in_progress", arguments: "" },
            },
            {
                type: "response.function_call_arguments.delta",
                item_id: item.id,
                output_index: 0,
                delta: item.arguments,
            },
            {
                type: "response.function_call_arguments.done",
                item_id: item.id,
                output_index: 0,
                arguments: item.arguments,
            },
            { type: "response.output_item.done", output_index: 0, item },
            { type: "response.completed", response: { ...response, output: [item] } },
        ].map((event, sequence_number) => ({ ...event, sequence_number }))
    }
    return [
        { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
        {
            type: "response.output_item.added",
            output_index: 0,
            item: { ...message, status: "in_progress", content: [] },
        },
        {
            type: "response.content_part.added",
            item_id: message.id,
            output_index: 0,
            content_index: 0,
            part: { type: "output_text", text: "", annotations: [] },
        },
        {
            type: "response.output_text.delta",
            item_id: message.id,
            output_index: 0,
            content_index: 0,
            delta: text ?? "",
        },
        {
            type: "response.output_text.done",
            item_id: message.id,
            output_index: 0,
            content_index: 0,
            text: text ?? "",
        },
        {
            type: "response.content_part.done",
            item_id: message.id,
            output_index: 0,
            content_index: 0,
            part: message.content[0],
        },
        { type: "response.output_item.done", output_index: 0, item: message },
        { type: "response.completed", response },
    ].map((event, sequence_number) => ({ ...event, sequence_number }))
}

function textOf(output) {
    if (typeof output !== "string") return JSON.stringify(output)
    try {
        const parsed = JSON.parse(output)
        if (typeof parsed?.output === "string") return parsed.output
    } catch {
        // Plain tool text.
    }
    return output
}

function lastOutput(input, name) {
    const calls = new Map()
    for (const item of input ?? []) {
        if (item?.type === "function_call") calls.set(item.call_id, item.name)
    }
    let found
    for (const item of input ?? []) {
        if (item?.type === "function_call_output" && calls.get(item.call_id) === name) {
            found = textOf(item.output)
        }
    }
    return found
}

/** The most recent tool call arguments for a tool name in this request. */
function latestCall(input, name) {
    let found
    for (const item of input ?? []) {
        if (item?.type === "function_call" && item.name === name) {
            try {
                found = JSON.parse(item.arguments)
            } catch {
                found = undefined
            }
        }
    }
    return found
}

/** The most recent tool result in this request (delta- or full-history shaped). */
function latestOutput(input) {
    const calls = new Map()
    for (const item of input ?? []) {
        if (item?.type === "function_call") calls.set(item.call_id, item.name)
    }
    let found
    for (const item of input ?? []) {
        if (item?.type === "function_call_output") {
            found = { name: calls.get(item.call_id), output: textOf(item.output) }
        }
    }
    return found
}

const requests = []
let delayed = false
let reads = 0

async function respond(input, tools) {
    if (!tools.some((tool) => tool.name === "dcp_oob_overview")) {
        // Seed turns and any non-OOB request: a plain assistant reply leaves the
        // conversation uncompressed so the CLI has a real target.
        return events("SEED_OK")
    }
    const latest = latestOutput(input)
    if (!latest) {
        if (!delayed) {
            delayed = true
            // Hold the lock long enough for the contender CLI to reach the RPC.
            // The self-test only exercises the script and must not sleep.
            if (!selftest) await sleep(holdMs)
        }
        return events(undefined, { name: "dcp_oob_overview", arguments: {} })
    }
    if (latest.name === "dcp_oob_compress")
        return events("Compressed the disposable context.\nDCP-OOB: DONE")
    if (latest.name === "dcp_oob_overview") {
        const range = /- startRef: (\S+) \| endRef: (\S+)/.exec(latest.output)
        if (!range) return events("No candidate range.\nDCP-OOB: DONE")
        return events(undefined, {
            name: "dcp_oob_read",
            arguments: { startRef: range[1], endRef: range[2] },
        })
    }
    if (latest.name === "dcp_oob_read") {
        // Recover the range from this request: the full-history shape carries
        // the overview output, while the delta shape still carries the read
        // call arguments.
        const call = latestCall(input, "dcp_oob_read")
        const overview = lastOutput(input, "dcp_oob_overview")
        const range = overview && /- startRef: (\S+) \| endRef: (\S+)/.exec(overview)
        const startRef = range?.[1] ?? call?.startRef
        const endRef = range?.[2] ?? call?.endRef
        const cursor = /nextCursor: (\d+)/.exec(latest.output)?.[1]
        if (cursor !== undefined && reads < 10) {
            reads += 1
            return events(undefined, {
                name: "dcp_oob_read",
                arguments: { startRef, endRef, cursor: Number(cursor) },
            })
        }
        if (!startRef || !endRef) return events("No candidate range.\nDCP-OOB: DONE")
        return events(undefined, {
            name: "dcp_oob_compress",
            arguments: {
                topic: "Smoke",
                startId: startRef,
                endId: endRef,
                summary: "SMOKE_SUMMARY: replaced disposable smoke-test context.",
            },
        })
    }
    return events("DCP-OOB: DONE")
}

if (selftest) {
    const tools = [{ name: "dcp_oob_overview" }]
    const outputItem = (list) =>
        list.find(
            (event) =>
                event.type === "response.output_item.done" && event.item?.type === "function_call",
        )?.item
    const first = await respond([], tools)
    const overview = outputItem(first)
    assert.equal(overview.name, "dcp_oob_overview")
    const second = await respond(
        [
            {
                type: "function_call",
                call_id: overview.call_id,
                name: overview.name,
                arguments: overview.arguments,
            },
            {
                type: "function_call_output",
                call_id: overview.call_id,
                output: "- startRef: @1@ | endRef: @2@ | tokens: 10 | messages: 2\nnextCursor: none",
            },
        ],
        tools,
    )
    const read = outputItem(second)
    assert.equal(read.name, "dcp_oob_read")
    assert.equal(JSON.parse(read.arguments).startRef, "@1@")
    const third = await respond(
        [
            {
                type: "function_call",
                call_id: read.call_id,
                name: read.name,
                arguments: read.arguments,
            },
            {
                type: "function_call_output",
                call_id: read.call_id,
                output: "DCP out-of-band target\nnextCursor: none",
            },
        ],
        tools,
    )
    const write = outputItem(third)
    assert.equal(write.name, "dcp_oob_compress")
    assert.equal(JSON.parse(write.arguments).startId, "@1@")
    assert.equal(JSON.parse(write.arguments).endId, "@2@")
    const fourth = await respond(
        [
            {
                type: "function_call",
                call_id: write.call_id,
                name: write.name,
                arguments: write.arguments,
            },
            { type: "function_call_output", call_id: write.call_id, output: "ok" },
        ],
        tools,
    )
    const text = fourth.find((event) => event.type === "response.output_text.done")?.text
    assert.match(text, /DCP-OOB: DONE/)
    console.log(
        JSON.stringify({
            selfTest: true,
            tools: [overview.name, read.name, write.name],
            text,
        }),
    )
    process.exit(0)
}

const mock = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    let body
    try {
        body = JSON.parse(Buffer.concat(chunks).toString())
    } catch {
        response.writeHead(400).end()
        return
    }
    requests.push(body)
    response.writeHead(200, { "content-type": "text/event-stream" })
    try {
        for (const event of await respond(body.input, body.tools ?? [])) {
            response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
        }
    } catch (error) {
        response.write(`event: error\ndata: ${JSON.stringify({ message: String(error) })}\n\n`)
    }
    response.end()
})
await new Promise((done) => mock.listen(0, "127.0.0.1", done))
const mockUrl = `http://127.0.0.1:${mock.address().port}/v1`

// --- Isolated server + config ---------------------------------------------
function run(file, args, options) {
    const child = spawn(file, args, {
        stdio: ["ignore", "pipe", "pipe"],
        ...options,
    })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (chunk) => (stdout += chunk))
    child.stderr.on("data", (chunk) => (stderr += chunk))
    const done = new Promise((resolvePromise, reject) => {
        child.once("error", reject)
        child.once("close", (code) => resolvePromise({ code, stdout, stderr }))
    })
    return {
        child,
        done,
        get stdout() {
            return stdout
        },
        get stderr() {
            return stderr
        },
    }
}

function isolatedEnv(overrides) {
    const env = {}
    for (const [key, value] of Object.entries(process.env)) {
        if (!key.startsWith("OPENCODE_")) env[key] = value
    }
    return { ...env, ...overrides }
}

let serverProcess
let first
let second
let success = false
try {
    await Promise.all(
        [project, home, logs, data, configDir].map((path) => mkdir(path, { recursive: true })),
    )
    await writeJson(join(configDir, "opencode.json"), {
        update: "disable",
        model: "lab/gpt-5.4",
        plugins: [{ package: plugin }],
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
        providers: {
            lab: {
                package: "@opencode/ai/providers/openai/responses",
                env: ["LAB_API_KEY"],
                settings: { baseURL: mockUrl },
                models: {
                    "gpt-5.4": {
                        transport: "http",
                        compaction: { mode: "local" },
                        limit: { context: 200000, output: 32000 },
                    },
                },
            },
        },
    })
    await writeJson(join(configDir, "dcp.json"), {
        autoUpdate: false,
        debug: true,
        pruneNotification: "off",
    })

    const env = isolatedEnv({
        HOME: home,
        PWD: project,
        XDG_CONFIG_HOME: join(home, "config"),
        XDG_DATA_HOME: data,
        XDG_STATE_HOME: join(home, "state"),
        XDG_CACHE_HOME: join(home, "cache"),
        OPENCODE_CONFIG_DIR: configDir,
        OPENCODE_SERVER_PASSWORD: token,
        OPENCODE_SERVER_USERNAME: "opencode",
        OPENCODE_LOG_LEVEL: "INFO",
        LAB_API_KEY: "lab",
    })

    serverProcess = run(binary, ["serve", "--hostname", "127.0.0.1", "--port", "0"], {
        cwd: project,
        env,
    })
    let output = ""
    const url = await new Promise((resolvePromise, reject) => {
        const timer = setTimeout(
            () => reject(new Error(`server startup timed out: ${output}`)),
            60000,
        )
        const inspect = (chunk) => {
            output += chunk
            const match = output.match(/server listening on (http:\/\/\S+)/)
            if (match) {
                clearTimeout(timer)
                resolvePromise(match[1])
            }
        }
        serverProcess.child.stdout.on("data", inspect)
        serverProcess.child.stderr.on("data", inspect)
        serverProcess.done.then(({ code }) => {
            clearTimeout(timer)
            reject(new Error(`server exited ${code}: ${output}`))
        })
    })

    const authorization = `Basic ${Buffer.from(`opencode:${token}`).toString("base64")}`
    async function api(path, payload) {
        const response = await fetch(`${url}${path}`, {
            method: payload === undefined ? "GET" : "POST",
            headers: { "content-type": "application/json", authorization },
            body: payload === undefined ? undefined : JSON.stringify(payload),
            signal: AbortSignal.timeout(60000),
        })
        const text = await response.text()
        assert.ok(response.ok, `${path}: ${response.status} ${text}`)
        return text ? JSON.parse(text) : undefined
    }

    const created = await api("/api/session", {
        title: "DCP CLI smoke",
        agent: "build",
        model: { providerID: "lab", id: "gpt-5.4" },
        location: { directory: project },
        permissions: [{ action: "compress", resource: "*", effect: "allow" }],
    })
    const sessionID = created.data.id
    for (const text of [
        `OLD_PAYLOAD: disposable smoke context. ${"context ".repeat(200)}`,
        "KEEP_LATEST: keep this latest exchange.",
    ]) {
        await api(`/api/session/${sessionID}/prompt`, { text })
        await api(`/api/experimental/session/${sessionID}/wait`, {})
    }
    const context = await api(`/api/session/${sessionID}/context`)
    assert.ok(context.data.length >= 4, "seed session did not retain prunable context")

    const lockPath = join(lockDir, `${encodeURIComponent(sessionID)}.lock`)
    const cliEnv = { ...env }
    first = run(process.execPath, [cli, sessionID, "--server", url, "--json"], {
        cwd: project,
        env: cliEnv,
    })

    const deadline = Date.now() + 60000
    const firstExit = first.done.then((result) => ({ result }))
    while (
        !(await stat(lockPath).then(
            () => true,
            () => false,
        ))
    ) {
        const exited = await Promise.race([sleep(25).then(() => undefined), firstExit])
        if (exited)
            throw new Error(
                `CLI exited ${exited.result.code} before acquiring the lock: ${exited.result.stderr}`,
            )
        if (Date.now() > deadline) {
            throw new Error(`lock was not acquired; CLI stderr: ${first.stderr}`)
        }
    }

    const during = await readdir(lockDir)
    assert.deepEqual(during, [`${encodeURIComponent(sessionID)}.lock`])
    const winnerInode = (await stat(lockPath)).ino

    second = run(process.execPath, [cli, sessionID, "--server", url], { cwd: project, env: cliEnv })
    const contender = await second.done
    assert.equal(contender.code, 5, `contender exit code was ${contender.code}`)
    assert.match(
        contender.stderr,
        new RegExp(`An out-of-band compression is already running for session ${sessionID}\\.`),
        `unexpected contender stderr: ${contender.stderr}`,
    )
    const afterContender = await readdir(lockDir)
    assert.deepEqual(
        afterContender,
        [`${encodeURIComponent(sessionID)}.lock`],
        "the contender must not create a second lock file or remove the winner's lock",
    )
    assert.equal((await stat(lockPath)).ino, winnerInode, "the winner's lock inode changed")

    const winner = await first.done
    assert.equal(winner.code, 0, `winner exit code was ${winner.code}: ${winner.stderr}`)
    const result = JSON.parse(winner.stdout)
    assert.equal(result.stopped, "completed")
    assert.ok(result.blocks >= 1, `expected at least one block, got ${result.blocks}`)
    assert.ok(result.before > result.after, "compression did not reduce projected context")

    const remaining = Date.now() + 10000
    while ((await readdir(lockDir)).length > 0 && Date.now() < remaining) await sleep(25)
    assert.deepEqual(await readdir(lockDir), [], "the winner did not release its lock")

    const statePath = join(data, "opencode/storage/plugin/dcp", `${sessionID}.json`)
    const state = JSON.parse(await readFile(statePath, "utf8"))
    assert.ok(
        state.prune.messages.activeBlockIds.length >= 1,
        "plugin state did not record an active compression block",
    )

    console.log(
        JSON.stringify(
            {
                mode: "live",
                sessionID,
                server: url.replace(/:\d+$/, ":<port>"),
                seedMessages: context.data.length,
                mockRequests: requests.length,
                winner: { exitCode: winner.code, result },
                contender: { exitCode: contender.code, stderr: contender.stderr.trim() },
                lock: { filesDuring: during, filesAfter: await readdir(lockDir) },
                blocks: state.prune.messages.activeBlockIds.length,
            },
            null,
            2,
        ),
    )
    success = true
} finally {
    for (const runProcess of [first, second]) {
        if (runProcess) {
            try {
                runProcess.child.kill("SIGKILL")
            } catch {
                // Already gone.
            }
        }
    }
    if (serverProcess) {
        serverProcess.child.kill("SIGINT")
        await Promise.race([serverProcess.done, sleep(10000)])
        try {
            serverProcess.child.kill("SIGKILL")
        } catch {
            // Already gone.
        }
    }
    await new Promise((done) => mock.close(done))
    if (success && !keep) await rm(root, { recursive: true, force: true })
    else if (!success) console.error(`cli smoke kept for inspection: ${root}`)
}

async function writeJson(path, value) {
    await writeFile(path, JSON.stringify(value, null, 2) + "\n")
}
