import { Buffer } from "node:buffer"
import type { LogFileStat, LogFs } from "../../lib/logging/fs"
import type { LogSink } from "../../lib/logging/sink"
import type { LogClock, LogScheduler } from "../../lib/logging/types"
import type { StructuredLogger } from "../../lib/logging/logger"
import { createStructuredLogger } from "../../lib/logging/logger"

/**
 * Shared in-memory test fakes for the logging contracts. Every effect the
 * production logger performs is injected here: no test reaches a real file,
 * timer, or process clock.
 */

export const FIXED_NOW = 1_750_000_000_000

export function fixedClock(now: number = FIXED_NOW): LogClock {
    return { now: () => now }
}

export function mutableClock(start: number = FIXED_NOW): {
    clock: LogClock
    set(now: number): void
} {
    let now = start
    return {
        clock: { now: () => now },
        set(next: number) {
            now = next
        },
    }
}

export interface ManualScheduler {
    scheduler: LogScheduler
    pending(): number
    delays(): number[]
    runAll(): void
    runNext(): void
}

export function manualScheduler(): ManualScheduler {
    let nextHandle = 1
    const callbacks = new Map<number, { callback: () => void; delayMs: number }>()
    const scheduler: LogScheduler = {
        schedule(callback, delayMs) {
            const handle = nextHandle
            nextHandle += 1
            callbacks.set(handle, { callback, delayMs })
            return handle
        },
        cancel(handle) {
            callbacks.delete(handle as number)
        },
    }
    function takeNext(): { callback: () => void; delayMs: number } | undefined {
        const entry = callbacks.entries().next()
        if (entry.done) return undefined
        callbacks.delete(entry.value[0])
        return entry.value[1]
    }
    return {
        scheduler,
        pending: () => callbacks.size,
        delays: () => [...callbacks.values()].map((entry) => entry.delayMs),
        runAll() {
            for (let entry = takeNext(); entry; entry = takeNext()) {
                entry.callback()
            }
        },
        runNext() {
            takeNext()?.callback()
        },
    }
}

export interface MemoryLogSink {
    sink: LogSink
    batches: string[]
    appendCalls(): number
    closeCalls(): number
    lines(): string[]
    records(): Array<Record<string, unknown>>
    hold(): void
    releaseNext(): void
    heldCount(): number
    failAppends(): void
    failClose(error: Error): void
    closed(): boolean
}

export function memoryLogSink(): MemoryLogSink {
    const batches: string[] = []
    const held: Array<{ resolve(): void }> = []
    let holding = false
    let failing = false
    let closeError: Error | undefined
    let appendCalls = 0
    let closeCalls = 0
    let closed = false
    const sink: LogSink = {
        async append(batch) {
            appendCalls += 1
            if (failing) {
                throw new Error("append failed")
            }
            if (holding) {
                await new Promise<void>((resolve) => {
                    held.push({ resolve })
                })
            }
            batches.push(batch)
        },
        async close() {
            closeCalls += 1
            if (closeError) {
                throw closeError
            }
            closed = true
        },
    }
    return {
        sink,
        batches,
        appendCalls: () => appendCalls,
        closeCalls: () => closeCalls,
        lines: () => {
            const data = batches.join("")
            if (data.length === 0) return []
            return data.slice(0, -1).split("\n")
        },
        records() {
            return this.lines().map((line) => JSON.parse(line) as Record<string, unknown>)
        },
        hold() {
            holding = true
        },
        releaseNext() {
            held.shift()?.resolve()
        },
        heldCount: () => held.length,
        failAppends() {
            failing = true
        },
        failClose(error) {
            closeError = error
        },
        closed: () => closed,
    }
}

export interface MemoryLogFsState {
    readdirError: boolean
    chmodError: boolean
    chmodNoop: boolean
    unlinkError: boolean
    statErrorFor: Set<string>
    realpaths: Map<string, string>
}

export interface MemoryLogFs {
    fs: LogFs
    files: Map<string, { content: string; mode: number; mtimeMs: number }>
    directories: Map<string, number>
    state: MemoryLogFsState
}

function directoryOf(path: string): string {
    const index = path.lastIndexOf("/")
    return index <= 0 ? "/" : path.slice(0, index)
}

function nameOf(path: string): string {
    return path.slice(path.lastIndexOf("/") + 1)
}

export function memoryLogFs(): MemoryLogFs {
    const files = new Map<string, { content: string; mode: number; mtimeMs: number }>()
    const directories = new Map<string, number>()
    const state: MemoryLogFsState = {
        readdirError: false,
        chmodError: false,
        chmodNoop: false,
        unlinkError: false,
        statErrorFor: new Set(),
        realpaths: new Map(),
    }
    const fs: LogFs = {
        async mkdir(path, options) {
            if (!directories.has(path)) {
                directories.set(path, options.mode)
            }
        },
        async chmod(path, mode) {
            if (state.chmodError) throw new Error("chmod failed")
            if (state.chmodNoop) return
            const file = files.get(path)
            if (file) {
                file.mode = mode
                return
            }
            directories.set(path, mode)
        },
        async appendFile(path, data, options) {
            const existing = files.get(path)
            if (existing) {
                existing.content += data
                return
            }
            files.set(path, { content: data, mode: options.mode, mtimeMs: FIXED_NOW })
        },
        async rename(from, to) {
            const file = files.get(from)
            if (!file) throw new Error(`ENOENT: ${from}`)
            files.delete(from)
            files.set(to, file)
        },
        async realpath(path) {
            const mapped = state.realpaths.get(path)
            if (mapped) return mapped
            if (files.has(path) || directories.has(path)) return path
            throw new Error(`ENOENT: ${path}`)
        },
        async stat(path): Promise<LogFileStat> {
            if (state.statErrorFor.has(path)) throw new Error(`ENOENT: ${path}`)
            const directoryMode = directories.get(path)
            if (directoryMode !== undefined) {
                return { size: 0, mtimeMs: FIXED_NOW, mode: directoryMode }
            }
            const file = files.get(path)
            if (!file) throw new Error(`ENOENT: ${path}`)
            return {
                size: Buffer.byteLength(file.content),
                mtimeMs: file.mtimeMs,
                mode: file.mode,
            }
        },
        async readdir(path) {
            if (state.readdirError) throw new Error("readdir failed")
            return [...files.keys()]
                .filter((file) => directoryOf(file) === path)
                .map((file) => nameOf(file))
        },
        async unlink(path) {
            if (state.unlinkError) throw new Error("unlink failed")
            files.delete(path)
        },
    }
    return { fs, files, directories, state }
}

export interface LoggerHarness {
    logger: StructuredLogger
    sink: MemoryLogSink
    scheduler: ManualScheduler
    clock: ReturnType<typeof mutableClock>
    records(): Array<Record<string, unknown>>
    flush(): Promise<void>
}

export function flushMicrotasks(): Promise<void> {
    return new Promise((resolve) => setImmediate(resolve))
}

export function createLoggerHarness(
    options: {
        level?: "debug" | "info" | "warn" | "error" | "off"
        component?: string
        role?: string
        pid?: number
        instanceId?: string
        dcpVersion?: string
        commit?: string
        limits?: Parameters<typeof createStructuredLogger>[0]["limits"]
        hold?: boolean
    } = {},
): LoggerHarness {
    const sink = memoryLogSink()
    if (options.hold) sink.hold()
    const scheduler = manualScheduler()
    const clock = mutableClock()
    const logger = createStructuredLogger({
        level: options.level ?? "debug",
        component: options.component ?? "plugin",
        role: options.role ?? "server",
        pid: options.pid ?? 7,
        instanceId: options.instanceId ?? "server-7-abc123",
        sink: sink.sink,
        clock: clock.clock,
        scheduler: scheduler.scheduler,
        limits: options.limits,
        dcpVersion: options.dcpVersion,
        commit: options.commit,
    })
    return {
        logger,
        sink,
        scheduler,
        clock,
        records: () => sink.records(),
        async flush() {
            for (let attempt = 0; attempt < 5; attempt += 1) {
                scheduler.runAll()
                await flushMicrotasks()
                if (scheduler.pending() === 0) return
            }
        },
    }
}
