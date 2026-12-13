/**
 * Thin HTTP client for the plugin's `dcp.compress` RPC.
 *
 * The standalone CLI does not run the out-of-band agent itself. It asks the
 * OpenCode server to invoke the DCP plugin's RPC method, so the worker runs in
 * the plugin process with the same runtime and per-session lock as the plugin
 * tools. Everything here is injectable: unit tests pass a fake `fetch` and
 * never open a socket.
 *
 * The server route is the portable RPC transport used by the V2 client:
 *   POST /api/rpc/dcp/compress?location[directory]=<dir>
 *   body: { "input": { "sessionID": "...", ... } }
 *   ok:   { "output": <compress result> }
 *   fail: { "_tag": "RpcError", "type": "alreadyRunning", ... }
 *
 * Progress arrives on the shared event stream (`GET /api/event`) as
 * `rpc.dcp.compressProgress` / `rpc.dcp.compressRound` events. Delivery is
 * advisory; the direct result is authoritative.
 */

import { authHeaders } from "./client"
import type {
    CompressEvent,
    CompressFailureCode,
    CompressOutcome,
    CompressRpcRequest,
    CompressRpcResult,
    CompressTransport,
    ServerInfo,
} from "./types"

const RPC_ID = "dcp"
const COMPRESS_METHOD = "compress"
const PROGRESS_EVENT = `rpc.${RPC_ID}.compressProgress`
const ROUND_EVENT = `rpc.${RPC_ID}.compressRound`

export interface HttpCompressTransportOptions {
    fetchImpl: typeof fetch
    /** Plugin directory used to route the RPC to the right instance. */
    directory: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value)
}

function runFailed(): CompressOutcome {
    return { kind: "error", code: "run-failed" }
}

function failure(code: CompressFailureCode): CompressOutcome {
    return { kind: "error", code }
}

/**
 * Build the portable RPC URL. The directory query is required to select the
 * plugin registration for the target workspace.
 */
export function compressRpcUrl(baseUrl: string, directory: string): string {
    const url = new URL(`${baseUrl}/api/rpc/${RPC_ID}/${COMPRESS_METHOD}`)
    url.searchParams.set("location[directory]", directory)
    return url.toString()
}

export function serverEventsUrl(baseUrl: string): string {
    return `${baseUrl}/api/event`
}

async function readJson(response: Response): Promise<unknown> {
    try {
        return (await response.json()) as unknown
    } catch {
        return undefined
    }
}

/**
 * Map the server's typed RPC failure envelope. Raw message text is deliberately
 * discarded: it can carry upstream URLs or credentials, and the CLI has a
 * stable, safe message for every code.
 */
export function mapRpcFailure(payload: unknown): CompressOutcome {
    if (isRecord(payload) && payload._tag === "RpcError" && typeof payload.type === "string") {
        if (payload.type === "alreadyRunning") {
            return failure("already-running")
        }
        if (payload.type === "permissionDenied") {
            return failure("permission-denied")
        }
        return runFailed()
    }
    return runFailed()
}

/**
 * Unwrap the SDK/RPC result envelope. `{ error }` responses and missing output
 * are failures, never success.
 */
export function readRpcResult(payload: unknown): CompressOutcome {
    if (!isRecord(payload)) {
        return runFailed()
    }
    if ("error" in payload && payload.error !== undefined) {
        return runFailed()
    }
    const output = payload.output
    if (!isRecord(output) || typeof output.sessionID !== "string") {
        return runFailed()
    }
    if (typeof output.dryRun !== "boolean") {
        return runFailed()
    }
    return { kind: "result", result: output as unknown as CompressRpcResult }
}

interface SseEnvelope {
    type?: unknown
    data?: unknown
}

/**
 * Convert one SSE data payload into a progress event. Events for other
 * sessions, other RPC domains, or malformed data are ignored.
 */
export function toCompressEvent(raw: string, sessionID: string): CompressEvent | undefined {
    let value: unknown
    try {
        value = JSON.parse(raw)
    } catch {
        return undefined
    }
    if (!isRecord(value)) {
        return undefined
    }
    const envelope = value as SseEnvelope
    const data = envelope.data
    if (!isRecord(data) || data.sessionID !== sessionID) {
        return undefined
    }
    if (envelope.type === PROGRESS_EVENT) {
        const phase = data.phase
        const message = data.message
        if ((phase === "preparing" || phase === "locked") && typeof message === "string") {
            return { kind: "progress", phase, message }
        }
        return undefined
    }
    if (envelope.type === ROUND_EVENT) {
        const round = data.round
        const runId = data.runId
        const childSessionID = data.childSessionID
        if (
            typeof round === "number" &&
            typeof runId === "string" &&
            typeof childSessionID === "string"
        ) {
            return { kind: "round", round, runId, childSessionID }
        }
        return undefined
    }
    return undefined
}

/**
 * Read an SSE response and forward matching events. The stream is best-effort:
 * transport errors, malformed blocks, and non-SSE responses are ignored so a
 * progress failure never fails the compression request.
 */
async function readCompressEvents(
    response: Response,
    sessionID: string,
    onEvent: (event: CompressEvent) => void,
): Promise<void> {
    if (!response.ok) {
        return
    }
    const contentType = response.headers.get("content-type")
    if (contentType === null || !contentType.includes("text/event-stream")) {
        return
    }
    const body = response.body
    if (body === null) {
        return
    }

    const reader = body.getReader()
    const decoder = new TextDecoder()
    let buffer = ""
    try {
        while (true) {
            const next = await reader.read()
            buffer += decoder.decode(next.value, { stream: !next.done })
            if (next.done) {
                buffer += "\n\n"
            }
            let boundary = buffer.indexOf("\n\n")
            while (boundary >= 0) {
                const block = buffer.slice(0, boundary)
                buffer = buffer.slice(boundary + 2)
                const data = block
                    .split("\n")
                    .filter((line) => line.startsWith("data:"))
                    .map((line) => line.slice("data:".length).trimStart())
                    .join("\n")
                if (data !== "") {
                    const event = toCompressEvent(data, sessionID)
                    if (event !== undefined) {
                        onEvent(event)
                    }
                }
                boundary = buffer.indexOf("\n\n")
            }
            if (next.done) {
                return
            }
        }
    } catch {
        // Progress is advisory; a broken stream must not fail the run.
    } finally {
        try {
            await reader.cancel()
        } catch {
            // The stream may already be closed.
        }
    }
}

async function subscribeToEvents(
    server: ServerInfo,
    options: HttpCompressTransportOptions,
    sessionID: string,
    onEvent: (event: CompressEvent) => void,
    signal: AbortSignal,
): Promise<void> {
    let response: Response
    try {
        response = await options.fetchImpl(serverEventsUrl(server.url), {
            headers: authHeaders(server),
            signal,
        })
    } catch {
        return
    }
    await readCompressEvents(response, sessionID, onEvent)
}

async function callCompress(
    server: ServerInfo,
    request: CompressRpcRequest,
    options: HttpCompressTransportOptions,
): Promise<CompressOutcome> {
    const headers: Record<string, string> = {
        "content-type": "application/json",
        ...authHeaders(server),
    }
    let response: Response
    try {
        response = await options.fetchImpl(compressRpcUrl(server.url, options.directory), {
            method: "POST",
            headers,
            body: JSON.stringify({ input: request }),
        })
    } catch {
        return runFailed()
    }
    const payload = await readJson(response)
    if (!response.ok) {
        return mapRpcFailure(payload)
    }
    return readRpcResult(payload)
}

export function createHttpCompressTransport(
    server: ServerInfo,
    options: HttpCompressTransportOptions,
): CompressTransport {
    return {
        async compress(request, onEvent) {
            const controller = new AbortController()
            let events: Promise<void> | undefined
            if (onEvent !== undefined) {
                events = subscribeToEvents(
                    server,
                    options,
                    request.sessionID,
                    onEvent,
                    controller.signal,
                )
            }
            try {
                return await callCompress(server, request, options)
            } finally {
                controller.abort()
                if (events !== undefined) {
                    await events
                }
            }
        },
    }
}

/** Composition-root factory: the only place that binds the real `fetch`. */
export function createDefaultTransport(server: ServerInfo, directory: string): CompressTransport {
    return createHttpCompressTransport(server, { fetchImpl: fetch, directory })
}
