import type { LogClock, LogScheduler } from "./types"

/**
 * Covered runtime adapters. The production composition root constructs these
 * once; unit tests inject fake globals so no real wall clock or timer is used
 * to obtain coverage.
 */
export interface ClockGlobals {
    now(): number
}

export function createSystemLogClock(globals: ClockGlobals = { now: Date.now }): LogClock {
    return { now: () => globals.now() }
}

export interface TimerGlobals {
    setTimeout(callback: () => void, delayMs: number): unknown
    clearTimeout(handle: unknown): void
}

const nodeTimerGlobals: TimerGlobals = {
    setTimeout: globalThis.setTimeout as TimerGlobals["setTimeout"],
    clearTimeout: globalThis.clearTimeout as TimerGlobals["clearTimeout"],
}

/**
 * Adapt the Node timer globals to the scheduler seam. Timers stay referenced:
 * a flush deadline may still be awaited by close(), so it must never be
 * unref'd (R-0008).
 */
export function createNodeLogScheduler(timers: TimerGlobals = nodeTimerGlobals): LogScheduler {
    return {
        schedule: (callback, delayMs) => timers.setTimeout(callback, delayMs),
        cancel: (handle) => timers.clearTimeout(handle),
    }
}
