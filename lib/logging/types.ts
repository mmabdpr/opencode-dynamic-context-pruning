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
