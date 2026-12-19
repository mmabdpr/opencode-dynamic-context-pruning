import { Buffer } from "node:buffer"
import { DCP_EVENTS, isDcpEventName, type DcpEventFields, type DcpEventName } from "./catalog"
import { isLogLevelEnabled, type EnabledLogLevel, type LogLevel } from "./levels"
import { buildRecordLine } from "./record"
import type { LogSink } from "./sink"
import type { LogClock, LogScheduler } from "./types"

/**
 * Bounded asynchronous writer. The public log methods are synchronous and
 * only enqueue an already-encoded metadata line; a single in-flight sink
 * operation drains batches of at most 64 KiB, or 100 ms after the first queued
 * record. The queue is capped at 4 MiB, warn/error keep a reserved tail, debug
 * is dropped first, and drops are coalesced into `dcp.logging.dropped`.
 * Logging failures never escape: they are counted and the writer fails open.
 */
export const DEFAULT_QUEUE_BYTES = 4 * 1024 * 1024
export const DEFAULT_BATCH_BYTES = 64 * 1024
export const DEFAULT_FLUSH_MS = 100
export const DEFAULT_WARN_RESERVE_BYTES = 512 * 1024

export interface LogLimits {
    queueBytes: number
    batchBytes: number
    flushMs: number
    warnReserveBytes: number
}

export const DEFAULT_LOG_LIMITS: LogLimits = {
    queueBytes: DEFAULT_QUEUE_BYTES,
    batchBytes: DEFAULT_BATCH_BYTES,
    flushMs: DEFAULT_FLUSH_MS,
    warnReserveBytes: DEFAULT_WARN_RESERVE_BYTES,
}

export interface StructuredLoggerOptions {
    level: LogLevel
    component: string
    role: string
    pid: number
    instanceId: string
    sink: LogSink
    clock: LogClock
    scheduler: LogScheduler
    limits?: Partial<LogLimits>
    dcpVersion?: string
    commit?: string
}

/** Context bound once and attached to every event from that logger view. */
export interface LoggerBindings {
    sessionId?: string
    opId?: string
    parentOpId?: string
    runId?: string
    round?: number
}

export interface StructuredLogger {
    readonly level: LogLevel
    isEnabled(level: EnabledLogLevel): boolean
    error<E extends DcpEventName>(event: E, fields?: DcpEventFields): void
    warn<E extends DcpEventName>(event: E, fields?: DcpEventFields): void
    info<E extends DcpEventName>(event: E, fields?: DcpEventFields): void
    debug<E extends DcpEventName>(event: E, fields?: DcpEventFields): void
    child(bindings: LoggerBindings): StructuredLogger
    close(): Promise<void>
}

interface QueueEntry {
    line: string
    bytes: number
    level: EnabledLogLevel
}

interface WriterShared {
    options: StructuredLoggerOptions
    limits: LogLimits
    queue: QueueEntry[]
    head: number
    bytes: number
    seq: number
    dropped: number
    timer: unknown
    timerPending: boolean
    timerDelay: number
    inFlight: Promise<void> | undefined
    closed: boolean
    failed: boolean
    closing: Promise<void> | undefined
}

interface Batch {
    data: string
    count: number
}

function noteDrop(shared: WriterShared): void {
    shared.dropped += 1
}

function evictQueuedDebug(shared: WriterShared, capacity: number, incoming: number): void {
    let remaining = shared.bytes + incoming
    if (remaining <= capacity) {
        return
    }
    const kept: QueueEntry[] = []
    let bytes = 0
    for (let index = shared.head; index < shared.queue.length; index += 1) {
        const entry = shared.queue[index] as QueueEntry
        if (entry.level === "debug" && remaining > capacity) {
            remaining -= entry.bytes
            noteDrop(shared)
            continue
        }
        kept.push(entry)
        bytes += entry.bytes
    }
    shared.queue = kept
    shared.head = 0
    shared.bytes = bytes
}

function enqueue(shared: WriterShared, level: EnabledLogLevel, line: string): boolean {
    if (shared.failed) {
        return false
    }
    const bytes = Buffer.byteLength(line)
    // Warn/error keep a reserved tail. Both info and debug must stay out of
    // it, and anything above debug may reclaim queued debug lines first.
    const capacity =
        level === "debug" || level === "info"
            ? shared.limits.queueBytes - shared.limits.warnReserveBytes
            : shared.limits.queueBytes
    if (bytes > capacity) {
        return false
    }
    if (level !== "debug") {
        evictQueuedDebug(shared, capacity, bytes)
    }
    if (shared.bytes + bytes > capacity) {
        return false
    }
    shared.queue.push({ line, bytes, level })
    shared.bytes += bytes
    scheduleDrain(shared)
    return true
}

function cancelTimer(shared: WriterShared): void {
    if (!shared.timerPending) {
        return
    }
    shared.timerPending = false
    shared.timerDelay = 0
    shared.options.scheduler.cancel(shared.timer)
    shared.timer = undefined
}

function scheduleDrain(shared: WriterShared): void {
    if (shared.closed || shared.failed || shared.inFlight) {
        return
    }
    // A full batch only schedules work. The producer must never call the
    // sink on its own stack, even when the queue just crossed the threshold.
    const delay = shared.bytes >= shared.limits.batchBytes ? 0 : shared.limits.flushMs
    if (shared.timerPending && shared.timerDelay <= delay) {
        return
    }
    if (shared.timerPending) {
        cancelTimer(shared)
    }
    shared.timerPending = true
    shared.timerDelay = delay
    try {
        shared.timer = shared.options.scheduler.schedule(() => {
            shared.timerPending = false
            shared.timerDelay = 0
            shared.timer = undefined
            startDrain(shared)
        }, delay)
    } catch (error) {
        shared.timerPending = false
        shared.timerDelay = 0
        shared.timer = undefined
        throw error
    }
}

function takeBatch(shared: WriterShared): Batch | undefined {
    if (shared.queue.length === 0) {
        return undefined
    }
    const parts: string[] = []
    let size = 0
    let count = 0
    while (shared.head < shared.queue.length) {
        const entry = shared.queue[shared.head] as QueueEntry
        if (count > 0 && size + entry.bytes > shared.limits.batchBytes) {
            break
        }
        parts.push(entry.line)
        size += entry.bytes
        count += 1
        shared.head += 1
    }
    shared.queue = shared.queue.slice(shared.head)
    shared.head = 0
    shared.bytes -= size
    return { data: parts.join(""), count }
}

function emitDroppedRecord(shared: WriterShared): boolean {
    const dropped = shared.dropped
    if (shared.failed || dropped <= 0) {
        return false
    }
    const seq = shared.seq + 1
    const line = buildRecordLine({
        ts: shared.options.clock.now(),
        level: "warn",
        event: DCP_EVENTS.loggingDropped,
        component: shared.options.component,
        role: shared.options.role,
        pid: shared.options.pid,
        instanceId: shared.options.instanceId,
        seq,
        dcpVersion: shared.options.dcpVersion,
        commit: shared.options.commit,
        fields: { counts: { dropped } },
    })
    if (line === undefined || !enqueue(shared, "warn", line)) {
        return false
    }
    shared.seq = seq
    shared.dropped = 0
    return true
}

function afterDrain(shared: WriterShared): void {
    try {
        if (!shared.closed && shared.dropped > 0 && shared.bytes < shared.limits.queueBytes) {
            emitDroppedRecord(shared)
        }
        if (!shared.closed && shared.bytes > 0) {
            scheduleDrain(shared)
        }
    } catch {}
}

async function drain(shared: WriterShared, batch: Batch): Promise<void> {
    try {
        await shared.options.sink.append(batch.data)
    } catch {
        shared.dropped += batch.count
        shared.failed = true
        shared.queue = []
        shared.head = 0
        shared.bytes = 0
    } finally {
        shared.inFlight = undefined
    }
    afterDrain(shared)
}

function startDrain(shared: WriterShared): void {
    if (shared.inFlight) {
        return
    }
    const batch = takeBatch(shared)
    if (!batch) {
        return
    }
    shared.inFlight = drain(shared, batch)
}

async function finishClose(shared: WriterShared): Promise<void> {
    if (!shared.failed) {
        try {
            for (;;) {
                if (shared.dropped > 0) {
                    emitDroppedRecord(shared)
                }
                if (shared.inFlight) {
                    await shared.inFlight
                    continue
                }
                if (shared.bytes > 0) {
                    startDrain(shared)
                    continue
                }
                // The coalesced summary itself cannot be encoded or fit in an
                // empty queue (for example a deliberately tiny test limit);
                // clear it instead of spinning forever.
                shared.dropped = 0
                break
            }
        } catch {
            shared.dropped = 0
            shared.queue = []
            shared.head = 0
            shared.bytes = 0
        }
    }
    try {
        await shared.options.sink.close()
    } catch {}
}

function closeWriter(shared: WriterShared): Promise<void> {
    if (!shared.closing) {
        shared.closed = true
        try {
            cancelTimer(shared)
        } catch {}
        shared.closing = finishClose(shared)
    }
    return shared.closing
}

function createLoggerView(shared: WriterShared, bindings: LoggerBindings): StructuredLogger {
    const emit = (level: EnabledLogLevel, event: DcpEventName, fields?: DcpEventFields): void => {
        try {
            if (shared.closed || !isLogLevelEnabled(shared.options.level, level)) {
                return
            }
            shared.seq += 1
            if (!isDcpEventName(event)) {
                noteDrop(shared)
                return
            }
            const line = buildRecordLine({
                ts: shared.options.clock.now(),
                level,
                event,
                component: shared.options.component,
                role: shared.options.role,
                pid: shared.options.pid,
                instanceId: shared.options.instanceId,
                seq: shared.seq,
                dcpVersion: shared.options.dcpVersion,
                commit: shared.options.commit,
                fields: { ...bindings, ...(fields ?? {}) },
            })
            if (line === undefined) {
                noteDrop(shared)
                return
            }
            if (!enqueue(shared, level, line)) {
                noteDrop(shared)
            }
        } catch {
            noteDrop(shared)
        }
    }

    return {
        level: shared.options.level,
        isEnabled: (level) => !shared.closed && isLogLevelEnabled(shared.options.level, level),
        error: (event, fields) => emit("error", event, fields),
        warn: (event, fields) => emit("warn", event, fields),
        info: (event, fields) => emit("info", event, fields),
        debug: (event, fields) => emit("debug", event, fields),
        child: (nextBindings) => createLoggerView(shared, { ...bindings, ...nextBindings }),
        close: () => closeWriter(shared),
    }
}

/** Create the root structured logger and its shared async writer state. */
export function createStructuredLogger(options: StructuredLoggerOptions): StructuredLogger {
    const shared: WriterShared = {
        options,
        limits: { ...DEFAULT_LOG_LIMITS, ...options.limits },
        queue: [],
        head: 0,
        bytes: 0,
        seq: 0,
        dropped: 0,
        timer: undefined,
        timerPending: false,
        timerDelay: 0,
        inFlight: undefined,
        closed: false,
        failed: false,
        closing: undefined,
    }
    return createLoggerView(shared, {})
}
