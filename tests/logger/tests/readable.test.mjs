import assert from "node:assert/strict"
import { test } from "node:test"
import {
    mkdtemp,
    mkdir,
    readFile,
    readdir,
    writeFile,
    appendFile,
    rename,
    rm,
} from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { StringDecoder } from "node:string_decoder"
import { setTimeout as delay } from "node:timers/promises"
import { drainTail, watch } from "../readable.mjs"

async function waitJson(file, ready = () => true, timeout = 5000) {
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
        try {
            const value = JSON.parse(await readFile(file, "utf8"))
            if (ready(value)) return value
        } catch (error) {
            if (error.code !== "ENOENT") throw error
        }
        await delay(10)
    }
    assert.fail(`Readable file was not published automatically: ${file}`)
}

async function fixture(t) {
    const root = await mkdtemp(join(tmpdir(), "readable-"))
    const raw = join(root, "raw")
    const output = join(root, "readable")
    const folder = join(raw, "ses_test")
    const live = await watch(raw, output)
    t.after(async () => {
        await live.close()
        await rm(root, { recursive: true, force: true })
    })
    await mkdir(folder, { recursive: true })
    const save = async (name, value) => {
        await writeFile(join(folder, name + ".tmp"), JSON.stringify(value))
        await rename(join(folder, name + ".tmp"), join(folder, name))
    }
    return { root, raw, output, folder, save }
}

test("readable HTTP/WS requests appear immediately and responses publish before streams close", async (t) => {
    const { raw, output, folder, save } = await fixture(t)
    const original = {
        model: "test",
        input: [{ role: "user", content: "one\ntwo" }],
    }
    const final = {
        id: "resp_http",
        status: "completed",
        instructions: "Echoed instructions belong in raw logs",
        tools: [{ type: "function", name: "irrelevant_schema" }],
        output: [
            {
                type: "reasoning",
                id: "rs_opaque",
                encrypted_content: "OPAQUE_REASONING",
                summary: [{ type: "summary_text", text: "Readable thought" }],
            },
            {
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: "héllo 🦊\nnext" }],
            },
        ],
        usage: {
            input_tokens: 20,
            output_tokens: 3,
            input_tokens_details: { cached_tokens: 12 },
            output_tokens_details: { reasoning_tokens: 1 },
            attribution: { items: { huge_internal_breakdown: { input_tokens: 20 } } },
        },
    }
    await save("http.request.json", {
        timestamp: "2026-09-16T10:00:00Z",
        type: "http.request",
        requestID: "http",
        sessionID: "ses_test",
        kind: "title",
        body: original,
    })
    const title = join(output, "ses_test/0001_title_http")
    assert.deepEqual(await waitJson(join(title, "request.json")), original)
    await assert.rejects(readFile(join(title, "response.json")), {
        code: "ENOENT",
    })
    // Real V1/Codex captures may omit this header; the stream still needs assembly.
    await save("http.response.json", { status: 200, contentType: null })
    const sse = [
        { type: "response.created", response: { id: "resp_http", output: [] } },
        { type: "response.completed", response: final },
    ]
        .map((event) => `data: ${JSON.stringify(event)}\r\n\r\n`)
        .join("")
    const bytes = Buffer.from(sse)
    const split = bytes.indexOf(Buffer.from("🦊")) + 1
    await writeFile(join(folder, "http.response.body"), bytes.subarray(0, split))
    await waitJson(join(title, "meta.json"), (meta) => meta.httpStatus === 200)
    await assert.rejects(readFile(join(title, "response.json")), {
        code: "ENOENT",
    })
    await appendFile(join(folder, "http.response.body"), bytes.subarray(split))
    await waitJson(join(title, "response.json"))
    await save("http.end.json", { status: "cancelled" })
    await waitJson(join(title, "meta.json"), (meta) => meta.transportEnd === "cancelled")
    const bodies = [
        {
            type: "response.create",
            model: "test",
            input: [{ role: "user", content: "WS_FULL" }],
        },
        {
            type: "response.create",
            model: "test",
            previous_response_id: "resp_ws",
            input: [{ type: "function_call_output", call_id: "call_1", output: "DONE" }],
        },
    ]
    const call = {
        type: "function_call",
        call_id: "call_1",
        name: "compress",
        arguments: '{"summary":"WS_SUMMARY"}',
    }
    const frames = [
        { type: "ws.open", timestamp: "2026-09-16T10:00:01Z" },
        {
            type: "ws.frame",
            timestamp: "2026-09-16T10:00:01Z",
            direction: "request",
            body: bodies[0],
        },
        {
            type: "ws.frame",
            direction: "response",
            body: { type: "response.output_item.done", output_index: 0, item: call },
        },
        {
            type: "ws.frame",
            direction: "response",
            body: {
                type: "response.completed",
                response: { id: "resp_ws", status: "completed", output: [] },
            },
        },
        {
            type: "ws.frame",
            timestamp: "2026-09-16T10:00:02Z",
            direction: "request",
            body: bodies[1],
        },
        {
            type: "ws.frame",
            direction: "response",
            body: {
                type: "response.completed",
                response: { id: "resp_last", status: "completed", output: [] },
            },
        },
    ].map((event, sequence) => ({
        sessionID: "ses_test",
        connectionID: "socket",
        kind: "primary",
        sequence,
        ...event,
    }))
    const transcript = frames.map((frame) => JSON.stringify(frame) + "\n").join("")
    await writeFile(
        join(folder, "socket.ws.jsonl"),
        frames
            .slice(0, 2)
            .map((frame) => JSON.stringify(frame) + "\n")
            .join(""),
    )
    const first = join(output, "ses_test/0002_primary_websocket")
    assert.deepEqual(await waitJson(join(first, "request.json")), bodies[0])
    await assert.rejects(readFile(join(first, "response.json")), {
        code: "ENOENT",
    })
    await appendFile(
        join(folder, "socket.ws.jsonl"),
        frames
            .slice(2, 4)
            .map((frame) => JSON.stringify(frame) + "\n")
            .join(""),
    )
    await waitJson(join(first, "response.json"))
    await appendFile(
        join(folder, "socket.ws.jsonl"),
        frames
            .slice(4)
            .map((frame) => JSON.stringify(frame) + "\n")
            .join(""),
    )
    await save("context.context.json", {
        timestamp: "2026-09-16T10:00:00Z",
        type: "context",
        kind: "primary",
        messages: [{ role: "user", content: "FULL_CONTEXT" }],
    })
    const { summary, warnings } = await waitJson(
        join(output, "index.json"),
        (index) =>
            index.summary.requests === 3 &&
            index.summary.pending === 0 &&
            index.summary.contexts === 1,
    )
    assert.deepEqual(warnings, [])
    assert.deepEqual(summary, {
        sessions: 1,
        requests: 3,
        http: 1,
        websocket: 2,
        contexts: 1,
        pending: 0,
    })
    const session = join(output, "ses_test")
    const entries = JSON.parse(await readFile(join(session, "index.json")))
    assert.deepEqual(
        entries.map((entry) => entry.directory),
        ["0001_title_http", "0002_primary_websocket", "0003_primary_websocket"],
    )
    assert.equal(entries[0].transportEnd, "cancelled")
    assert.equal(entries[0].protocolComplete, true)
    assert.equal(entries[2].continuation, "incremental")
    assert.equal(entries[2].previous_response_id, "resp_ws")
    assert.deepEqual(
        JSON.parse(await readFile(join(session, entries[0].directory, "response.json"))),
        {
            message: {
                role: "assistant",
                content: [
                    { type: "thinking", thinking: "Readable thought" },
                    { type: "text", text: "héllo 🦊\nnext" },
                ],
            },
            usage: {
                input_tokens: 20,
                output_tokens: 3,
                cached_tokens: 12,
                reasoning_tokens: 1,
            },
        },
    )
    for (const [i, body] of [original, ...bodies].entries()) {
        const text = await readFile(join(session, entries[i].directory, "request.json"), "utf8")
        assert.deepEqual(JSON.parse(text), body)
        assert.ok(text.includes('\n  "'))
    }
    assert.deepEqual(
        JSON.parse(await readFile(join(session, entries[1].directory, "response.json"))).message
            .content,
        [
            {
                type: "tool_use",
                id: "call_1",
                name: "compress",
                input: { summary: "WS_SUMMARY" },
            },
        ],
    )
    assert.equal(await readFile(join(folder, "socket.ws.jsonl"), "utf8"), transcript)
    assert.equal(await readFile(join(folder, "http.response.body"), "utf8"), sse)
    assert.equal((await readdir(session)).filter((name) => /^\d/.test(name)).length, 3)
})

test("partial SSE responses retain text, arguments, and reasoning without claiming completion", async (t) => {
    const { raw, output, folder, save } = await fixture(t)
    await save("a.request.json", {
        timestamp: "2026-09-16",
        requestID: "a",
        body: { input: "test" },
    })
    await save("a.response.json", {
        status: 200,
        contentType: "text/event-stream",
    })
    const events = [
        {
            type: "response.created",
            response: { id: "partial", status: "in_progress", output: [] },
        },
        {
            type: "response.output_item.added",
            output_index: 0,
            item: { type: "reasoning", summary: [] },
        },
        {
            type: "response.reasoning_summary_text.delta",
            output_index: 0,
            summary_index: 0,
            delta: "Thinking",
        },
        {
            type: "response.output_item.added",
            output_index: 1,
            item: { type: "function_call", name: "compress", arguments: "" },
        },
        {
            type: "response.function_call_arguments.delta",
            output_index: 1,
            delta: '{"summary":',
        },
        {
            type: "response.output_item.added",
            output_index: 2,
            item: { type: "message", role: "assistant", content: [] },
        },
        {
            type: "response.output_text.delta",
            output_index: 2,
            content_index: 0,
            delta: "Partial 🦊",
        },
    ]
    await writeFile(
        join(folder, "a.response.body"),
        events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") +
            'data: {"type":"response.out',
    )
    await save("a.end.json", { status: "cancelled" })
    const body = await waitJson(join(output, "ses_test/0001_request_http/response.json"))
    const meta = await waitJson(
        join(output, "ses_test/0001_request_http/meta.json"),
        (meta) => meta.transportEnd === "cancelled",
    )
    assert.equal(meta.protocolComplete, false)
    assert.equal(body.message.content[0].thinking, "Thinking")
    assert.equal(body.message.content[1].input, '{"summary":')
    assert.equal(body.message.content[2].text, "Partial 🦊")
})

test("live WS capture tolerates an incomplete final frame and retains provider errors", async (t) => {
    const { output, folder } = await fixture(t)
    const records = [
        {
            type: "ws.frame",
            direction: "request",
            timestamp: "2026-09-16",
            sequence: 1,
            body: { type: "response.create", input: [] },
        },
        {
            type: "ws.frame",
            direction: "response",
            sequence: 2,
            body: { type: "error", error: { code: "previous_response_not_found" } },
        },
        { type: "ws.error", message: "socket closed" },
    ]
    await writeFile(
        join(folder, "a.ws.jsonl"),
        records.map((event) => JSON.stringify(event) + "\n").join("") + '{"type":"ws.',
    )
    const body = await waitJson(join(output, "ses_test/0001_request_websocket/response.json"))
    const meta = await waitJson(
        join(output, "ses_test/0001_request_websocket/meta.json"),
        (meta) => meta.protocolComplete,
    )
    assert.equal(meta.status, "failed")
    assert.equal(body.errors[0].code, "previous_response_not_found")
})

test("a closed socket publishes partial output without waiting for watcher shutdown", async (t) => {
    const { output, folder } = await fixture(t)
    const records = [
        {
            type: "ws.frame",
            direction: "request",
            sequence: 1,
            body: { type: "response.create", input: [] },
        },
        {
            type: "ws.frame",
            direction: "response",
            body: {
                type: "response.output_item.added",
                output_index: 0,
                item: { type: "message", role: "assistant", content: [] },
            },
        },
        {
            type: "ws.frame",
            direction: "response",
            body: {
                type: "response.output_text.delta",
                output_index: 0,
                delta: "Partial reply",
            },
        },
        { type: "ws.close", code: 1006 },
    ]
    await writeFile(
        join(folder, "a.ws.jsonl"),
        records.map((frame) => JSON.stringify(frame) + "\n").join(""),
    )
    const body = await waitJson(join(output, "ses_test/0001_request_websocket/response.json"))
    assert.equal(body.message.content[0].text, "Partial reply")
    const meta = await waitJson(
        join(output, "ses_test/0001_request_websocket/meta.json"),
        (meta) => meta.transportEnd === "closed",
    )
    assert.equal(meta.protocolComplete, false)
})

test("overlapping HTTP requests retain their own responses when completion order reverses", async (t) => {
    const { output, folder, save } = await fixture(t)
    for (const id of ["first", "second"]) {
        await save(`${id}.request.json`, { requestID: id, body: { input: id } })
        await save(`${id}.response.json`, {
            status: 200,
            contentType: "application/json",
        })
    }
    const session = join(output, "ses_test")
    const entries = await waitJson(join(session, "index.json"), (entries) => entries.length === 2)
    for (const id of ["second", "first"]) {
        const body = {
            output: [{ type: "message", content: [{ type: "output_text", text: id }] }],
        }
        await writeFile(join(folder, `${id}.response.body`), JSON.stringify(body))
        await save(`${id}.end.json`, { status: "completed" })
        const entry = entries.find((entry) => entry.requestID === id)
        const result = await waitJson(join(session, entry.directory, "response.json"))
        assert.equal(result.message.content[0].text, id)
        assert.deepEqual(await waitJson(join(session, entry.directory, "request.json")), {
            input: id,
        })
    }
    const index = await waitJson(join(output, "index.json"), (index) => index.summary.pending === 0)
    assert.deepEqual(index.warnings, [])
})

function fakeCapture(initial) {
    const file = { content: initial }
    const handle = {
        async read(buffer, _offset, length, position) {
            const bytes = Buffer.from(file.content).subarray(position, position + length)
            bytes.copy(buffer)
            return { bytesRead: bytes.length }
        },
    }
    return { file, handle }
}

test("drain yields across the zero-byte window so an append landing at EOF is delivered", async () => {
    const { file, handle } = fakeCapture("pre-append line\n")
    const state = { offset: 0, decoder: new StringDecoder("utf8") }
    const delivered = []
    let appended = false
    await drainTail(
        "capture.ws.jsonl",
        handle,
        state,
        async (text) => delivered.push(...text.split("\n").filter(Boolean)),
        {
            statFile: async () => ({ size: Buffer.byteLength(file.content) }),
            // The append lands after a zero-byte read but before the drain
            // decides the file is finished: exactly the coalesced-event window.
            yieldToWrites: async () => {
                if (appended) return
                appended = true
                file.content += "post-append line\n"
            },
        },
    )
    assert.deepEqual(delivered, ["pre-append line", "post-append line"])
    assert.equal(state.offset, Buffer.byteLength(file.content))
})

test("drain ends cleanly when a capture is unlinked mid-drain without inventing output", async () => {
    const gone = () => {
        const error = new Error("capture removed")
        error.code = "ENOENT"
        throw error
    }
    const state = { offset: 0, decoder: new StringDecoder("utf8") }
    const delivered = []
    const { file, handle } = fakeCapture("pre-append line\n")
    await drainTail(
        "capture.ws.jsonl",
        handle,
        state,
        async (text) => delivered.push(...text.split("\n").filter(Boolean)),
        { statFile: gone, yieldToWrites: async () => (file.content = "") },
    )
    assert.deepEqual(delivered, ["pre-append line"])
    assert.equal(state.offset, Buffer.byteLength("pre-append line\n"))

    // A capture that vanishes before any bytes appear resolves without
    // fabricating a line, so callers still time out on genuinely absent output.
    const empty = fakeCapture("")
    const emptyState = { offset: 0, decoder: new StringDecoder("utf8") }
    const nothing = []
    await drainTail(
        "missing.ws.jsonl",
        empty.handle,
        emptyState,
        async (text) => nothing.push(text),
        { statFile: gone, yieldToWrites: async () => {} },
    )
    assert.deepEqual(nothing, [])
    assert.equal(emptyState.offset, 0)
})

// A capture whose writer appends from inside a read call, so delivery can only
// come from the drain's own re-read rather than from a test-controlled hook.
function racingCapture(initial, append) {
    let zeroByteReads = 0
    const file = { content: initial }
    const handle = {
        async read(buffer, _offset, length, position) {
            const bytes = Buffer.from(file.content).subarray(position, position + length)
            bytes.copy(buffer)
            // The writer posts the bytes into the very read that reports EOF.
            if (!bytes.length && zeroByteReads++ === 0) file.content += append
            return { bytesRead: bytes.length }
        },
    }
    return { file, handle }
}

test("drain re-reads an append that lands inside the zero-byte read at EOF", async () => {
    const { file, handle } = racingCapture("", "post-append line\n")
    const state = { offset: 0, decoder: new StringDecoder("utf8") }
    const delivered = []
    // No yieldToWrites hook: the append happens underneath handle.read, so the
    // only way these bytes arrive is the drain's own confirming re-read.
    await drainTail(
        join(tmpdir(), "readable-missing", "capture.ws.jsonl"),
        handle,
        state,
        async (text) => delivered.push(...text.split("\n").filter(Boolean)),
    )
    assert.deepEqual(delivered, ["post-append line"])
    assert.equal(state.offset, Buffer.byteLength(file.content))
})

test("drain loops when the first stat reports growth the confirming read missed", async () => {
    const { file, handle } = fakeCapture("pre-append line\n")
    const state = { offset: 0, decoder: new StringDecoder("utf8") }
    const delivered = []
    let stats = 0
    await drainTail(
        "capture.ws.jsonl",
        handle,
        state,
        async (text) => delivered.push(...text.split("\n").filter(Boolean)),
        {
            // The append lands inside the first stat, after the confirming read
            // already saw EOF; the reported size has grown, so the drain must
            // loop instead of trusting the read.
            statFile: async () => {
                if (stats++ === 0) file.content += "post-append line\n"
                return { size: Buffer.byteLength(file.content) }
            },
        },
    )
    assert.deepEqual(delivered, ["pre-append line", "post-append line"])
    assert.equal(state.offset, Buffer.byteLength(file.content))
    assert.equal(stats, 2)
})

test("the confirming read delivers an append that stat still reports as pre-append", async () => {
    const { file, handle } = fakeCapture("pre-append line\n")
    const before = Buffer.byteLength(file.content)
    const state = { offset: 0, decoder: new StringDecoder("utf8") }
    const delivered = []
    let appended = false
    let stats = 0
    await drainTail(
        "capture.ws.jsonl",
        handle,
        state,
        async (text) => delivered.push(...text.split("\n").filter(Boolean)),
        {
            statFile: async () => ({
                // The first stat lags the append, so a stat-only drain would
                // stop here and strand the line the confirming read saw.
                size: stats++ === 0 ? before : Buffer.byteLength(file.content),
            }),
            yieldToWrites: async () => {
                if (appended) return
                appended = true
                file.content += "post-append line\n"
            },
        },
    )
    assert.deepEqual(delivered, ["pre-append line", "post-append line"])
    assert.equal(state.offset, Buffer.byteLength(file.content))
    assert.equal(stats, 1)
})

test("drain rethrows a non-ENOENT stat failure instead of ending silently", async () => {
    const state = { offset: 0, decoder: new StringDecoder("utf8") }
    const denied = () => {
        const error = new Error("permission denied")
        error.code = "EACCES"
        throw error
    }
    await assert.rejects(
        drainTail("capture.ws.jsonl", fakeCapture("").handle, state, async () => {}, {
            statFile: denied,
        }),
        { code: "EACCES" },
    )
    assert.equal(state.offset, 0)
})

test("an unlinked capture ends its drain without a warning and an absent one stays silent", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "readable-"))
    const raw = join(root, "raw")
    const output = join(root, "readable")
    const folder = join(raw, "ses_test")
    const gone = () => {
        const error = new Error("capture removed")
        error.code = "ENOENT"
        throw error
    }
    const live = await watch(raw, output, { statFile: gone })
    t.after(async () => {
        await live.close()
        await rm(root, { recursive: true, force: true })
    })
    await mkdir(folder, { recursive: true })
    await writeFile(
        join(folder, "socket.ws.jsonl"),
        JSON.stringify({
            type: "ws.frame",
            direction: "request",
            sequence: 1,
            body: { type: "response.create", input: [] },
        }) + "\n",
    )
    const entry = join(output, "ses_test/0001_request_websocket")
    assert.deepEqual(await waitJson(join(entry, "request.json")), {
        type: "response.create",
        input: [],
    })
    // The drain ended on ENOENT: no fabricated completion and no warning.
    await assert.rejects(waitJson(join(entry, "response.json"), () => true, 50))
    const index = await waitJson(
        join(output, "index.json"),
        (index) => index.summary.requests === 1,
    )
    assert.deepEqual(index.warnings, [])
    assert.equal(index.summary.pending, 1)
    // A capture that never existed publishes nothing, so callers still time out.
    await assert.rejects(
        waitJson(join(output, "ses_absent/0001_request_websocket/response.json"), () => true, 50),
    )
})
