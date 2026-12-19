/**
 * Small injected clock/scheduler contracts. Every timing effect in the logging
 * path is scheduled through these seams so unit tests can run without real
 * timers; the producer never awaits a scheduler.
 */
export interface LogClock {
    now(): number
}

export interface LogScheduler {
    schedule(callback: () => void, delayMs: number): unknown
    cancel(handle: unknown): void
}

/** Real wall clock used by the composition root. */
export const systemLogClock: LogClock = {
    now: () => Date.now(),
}

export interface TimerGlobals {
    setTimeout(callback: () => void, delayMs: number): unknown
    clearTimeout(handle: unknown): void
}

/**
 * Adapt the Node timer globals to the scheduler seam. Timers stay referenced:
 * a flush deadline may still be awaited by close(), so it must never be
 * unref'd (R-0008).
 */
export function createNodeLogScheduler(
    timers: TimerGlobals = {
        setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
        clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    },
): LogScheduler {
    return {
        schedule: (callback, delayMs) => timers.setTimeout(callback, delayMs),
        cancel: (handle) => timers.clearTimeout(handle),
    }
}
