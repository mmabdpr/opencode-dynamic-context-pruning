/**
 * OFFLINE FIXTURE — not a real OpenCode server.
 *
 * This runner is the deterministic fallback for the live sandbox smoke in
 * `tests/lab/cli-smoke.mjs`. It exercises the built thin CLI
 * (`dist/cli/main.js`) over real HTTP and uses the real out-of-band lock and
 * `createCompressRpcHandler` from this checkout. The only simulated pieces are
 * the OpenCode REST session endpoints that the CLI's read-only preflight needs
 * and the compression worker itself (`run` returns a fixed result after a
 * controlled delay).
 *
 * What it proves:
 *   1. one CLI run exits 0 and prints a completed result with blocks > 0;
 *   2. while that run holds the plugin's per-session lock file, a second CLI
 *      invocation exits 5 with the generic already-running message;
 *   3. the contender creates no second lock file, does not queue, and the
 *      winner removes its lock when it finishes.
 *
 * What it does NOT prove: that a real OpenCode server + packed plugin can
 * actually compress a live session. Use `scripts/lab/cli-smoke.mjs` for that.
 *
 * Exact command (after `npm run build`):
 *   node --import tsx tests/lab/cli-fixture.mjs
 *
 * Environment:
 *   DCP_FIXTURE_HOLD_MS   optional minimum lock hold in ms (default 0). The
 *                         winner always waits for the contender to finish, so
 *                         this only adds a lower bound for manual inspection.
 *   DCP_FIXTURE_CONTENDER_TIMEOUT_MS
 *                         diagnostic bound on the contender (default 20000).
 *                         A healthy run never reaches it; a queuing regression
 *                         fails with a message instead of hanging.
 *   DCP_FIXTURE_KEEP=1    keep the temporary directory for inspection
 */

import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createServer } from "node:http"
import { mkdtemp, mkdir, readdir, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { createOobSessionLock } from "../../lib/compress/oob-lock.ts"
import { createCompressRpcHandler } from "../../lib/v2/compress-rpc.ts"
import { createSessionState } from "../../lib/state/state.ts"

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const cli = join(repo, "dist/cli/main.js")
const sessionID = "ses_fixture"
const holdMs = Number(process.env.DCP_FIXTURE_HOLD_MS ?? 0)
const keep = process.env.DCP_FIXTURE_KEEP === "1"
// Diagnostic only: the winner waits on the contender, so a queuing regression
// must fail loudly instead of hanging. This never shortens a healthy run.
const contenderTimeoutMs = Number(process.env.DCP_FIXTURE_CONTENDER_TIMEOUT_MS ?? 20000)

// The worker holds the lock until the test has driven the contender, so the
// "one lock during, none after" assertions cannot race a fixed timeout.
let releaseWinner
const contenderDriven = new Promise((resolve) => {
    releaseWinner = resolve
})

const entries = [
    {
        id: "m1",
        type: "user",
        sessionID,
        time: { created: 1 },
        text: `OLD_PAYLOAD: disposable fixture content. ${"context ".repeat(200)}`,
    },
    {
        id: "m2",
        type: "assistant",
        sessionID,
        agent: "build",
        model: { providerID: "fixture", id: "model" },
        time: { created: 2 },
        content: [{ type: "text", id: "c1", text: "FIXTURE_SEED" }],
    },
    {
        id: "m3",
        type: "user",
        sessionID,
        time: { created: 3 },
        text: "Keep this latest exchange.",
    },
]

const targetState = () => {
    const state = createSessionState("compact")
    state.sessionId = sessionID
    state.compressPermission = "allow"
    return state
}
const target = async () => ({ state: targetState(), messages: [] })

function send(response, status, body, headers = {}) {
    const text = JSON.stringify(body)
    response.writeHead(status, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(text),
        ...headers,
    })
    response.end(text)
}

async function body(request) {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    return Buffer.concat(chunks).toString("utf8")
}

function isolatedEnv(overrides) {
    const env = {}
    for (const [key, value] of Object.entries(process.env)) {
        if (!key.startsWith("OPENCODE_")) env[key] = value
    }
    return { ...env, ...overrides }
}

function runCli(args) {
    const child = spawn(process.execPath, [cli, ...args], {
        cwd: project,
        env: isolatedEnv({
            HOME: root,
            PWD: project,
            XDG_CONFIG_HOME: join(root, "config"),
            XDG_DATA_HOME: data,
            XDG_STATE_HOME: join(root, "state"),
            XDG_CACHE_HOME: join(root, "cache"),
            OPENCODE_CONFIG_DIR: configDir,
        }),
        stdio: ["ignore", "pipe", "pipe"],
    })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (chunk) => (stdout += chunk))
    child.stderr.on("data", (chunk) => (stderr += chunk))
    const done = new Promise((resolvePromise, reject) => {
        child.once("error", reject)
        child.once("close", (code) => resolvePromise({ code, stdout, stderr }))
    })
    return { child, done }
}

async function waitFor(path, predicate, timeoutMs = 20000) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
        if (await predicate()) return
        await new Promise((done) => setTimeout(done, 25))
    }
    throw new Error(`Timed out waiting for ${path}`)
}

/**
 * Race an awaited promise against a diagnostic timer. The timer stays
 * referenced (R-0008) and is cleared on every exit path, including the throw.
 */
async function withDeadline(promise, ms, message) {
    let timer
    const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms)
    })
    try {
        return await Promise.race([promise, deadline])
    } finally {
        clearTimeout(timer)
    }
}

let root
let project
let data
let configDir
let locks
function listing() {
    return readdir(locks).catch((error) => {
        if (error.code === "ENOENT") return []
        throw error
    })
}

let server
let first
let second
let success = false
try {
    root = await mkdtemp(join(tmpdir(), "dcp-cli-fixture-"))
    project = join(root, "project")
    data = join(root, "data")
    configDir = join(root, "config/opencode")
    locks = join(data, "opencode/storage/plugin/dcp/locks")
    const lockName = `${encodeURIComponent(sessionID)}.lock`
    const lockPath = join(locks, lockName)
    const session = {
        id: sessionID,
        projectID: "prj_fixture",
        agent: "build",
        model: { providerID: "fixture", id: "model" },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: 1, updated: 4 },
        title: "CLI fixture session",
        location: { directory: project },
    }

    const lock = createOobSessionLock({ directory: locks })
    const handler = createCompressRpcHandler({
        config: {
            compress: { permission: "allow" },
            experimental: { allowSubAgents: false },
        },
        verifyTarget: async () => ({}),
        loadPlan: target,
        load: target,
        lock,
        run: async () => {
            const started = Date.now()
            await contenderDriven
            const remaining = holdMs - (Date.now() - started)
            if (remaining > 0) await new Promise((done) => setTimeout(done, remaining))
            return {
                chunks: 1,
                rounds: 1,
                before: 1000,
                after: 200,
                stopped: "completed",
                blocks: 1,
                blocksBefore: 0,
                runId: "fixture-run",
                childSessionID: "ses_fixture_child",
            }
        },
        emit: async () => {},
        onChildSessionCreated() {},
        onChildSessionRemoved() {},
    })

    server = createServer(async (request, response) => {
        try {
            const url = new URL(request.url, "http://127.0.0.1")
            if (url.pathname === "/global/health") return send(response, 200, { healthy: true })
            // Real V2 success bodies are enveloped; keep the mock on the SDK
            // contract so the fixture cannot pass by mirroring a CLI bug.
            if (url.pathname === `/api/session/${sessionID}`)
                return send(response, 200, { data: session })
            if (url.pathname === `/api/session/${sessionID}/context`)
                return send(response, 200, { data: entries })
            if (url.pathname === "/api/agent")
                return send(response, 200, {
                    location: {
                        directory: project,
                        project: { id: "prj_fixture", directory: project },
                    },
                    data: [
                        {
                            id: "build",
                            mode: "primary",
                            hidden: false,
                            request: { headers: {}, body: {} },
                            permissions: [{ action: "compress", resource: "*", effect: "allow" }],
                        },
                    ],
                })
            if (url.pathname === "/api/rpc/dcp/compress") {
                const payload = JSON.parse((await body(request)) || "{}")
                const fail = (type, message, data) => ({
                    _tag: "RpcError",
                    type,
                    message,
                    ...data,
                })
                const output = await handler(payload.input ?? {}, fail)
                if (output && output._tag === "RpcError")
                    return send(response, output.type === "alreadyRunning" ? 409 : 500, output)
                return send(response, 200, { output })
            }
            if (url.pathname === "/api/event") {
                response.writeHead(200, { "content-type": "text/event-stream" })
                request.on("close", () => response.end())
                return
            }
            send(response, 404, { error: "not found" })
        } catch (error) {
            if (!response.headersSent) send(response, 500, { error: String(error) })
            else response.end()
        }
    })

    assert.ok(
        await stat(cli).then(
            () => true,
            () => false,
        ),
        `missing built CLI at ${cli}; run npm run build first`,
    )
    await mkdir(project, { recursive: true })
    await mkdir(data, { recursive: true })
    await mkdir(configDir, { recursive: true })
    await new Promise((done) => server.listen(0, "127.0.0.1", done))
    const url = `http://127.0.0.1:${server.address().port}`

    first = runCli([sessionID, "--server", url, "--json"])
    await waitFor(lockPath, () =>
        stat(lockPath).then(
            () => true,
            () => false,
        ),
    )

    const during = await listing()
    assert.deepEqual(during, [lockName], "the running CLI must own exactly one lock file")
    const winnerInode = (await stat(lockPath)).ino

    second = runCli([sessionID, "--server", url])
    const contender = await withDeadline(
        second.done,
        contenderTimeoutMs,
        `contender CLI did not exit within ${contenderTimeoutMs}ms while the winner held ${lockPath}; ` +
            "expected exit 5 with the already-running message — a queuing regression must fail here, not hang",
    )
    assert.equal(contender.code, 5, `contender exit code was ${contender.code}`)
    assert.match(
        contender.stderr,
        /An out-of-band compression is already running for session ses_fixture\./,
        `unexpected contender stderr: ${contender.stderr}`,
    )

    const afterContender = await listing()
    assert.deepEqual(
        afterContender,
        [lockName],
        "the contender must not create a second lock file or remove the winner's lock",
    )
    assert.equal((await stat(lockPath)).ino, winnerInode, "the winner's lock inode changed")

    // All contender assertions are done; only now may the winner finish.
    releaseWinner()

    const winner = await first.done
    assert.equal(winner.code, 0, `winner exit code was ${winner.code}: ${winner.stderr}`)
    const result = JSON.parse(winner.stdout)
    assert.equal(result.stopped, "completed")
    assert.equal(result.blocks, 1)
    assert.equal(result.before, 1000)
    assert.equal(result.after, 200)

    await waitFor(lockPath, async () => (await listing()).length === 0)
    console.log(
        JSON.stringify(
            {
                mode: "fixture",
                fixture: true,
                note: "Not a real OpenCode server. Use scripts/lab/cli-smoke.mjs for the live proof.",
                winner: { exitCode: winner.code, result },
                contender: { exitCode: contender.code, stderr: contender.stderr.trim() },
                lock: { filesDuring: during, filesAfter: await listing() },
            },
            null,
            2,
        ),
    )
    success = true
} finally {
    releaseWinner()
    for (const run of [first, second]) {
        if (run) {
            try {
                run.child.kill("SIGKILL")
            } catch {
                // Already gone.
            }
        }
    }
    if (server) await new Promise((done) => server.close(done))
    if (!root) {
        // mkdtemp itself failed: there is nothing on disk to retain.
    } else if (success && !keep) {
        await rm(root, { recursive: true, force: true })
    } else {
        console.error(`fixture kept for inspection: ${root}`)
    }
}
