import { homedir as osHomedir } from "node:os"
import { join } from "node:path"

/**
 * Temporary non-persisting compatibility facade for legacy call sites that
 * still expect a `Logger`. The production context/transcript snapshot writer
 * has been removed from this module: legacy free text (report text, summaries,
 * tool I/O) is never written to disk and never forwarded to the structured
 * metadata-only sink. Call sites migrate to `lib/logging` in later slices, at
 * which point this facade is deleted.
 *
 * Compatibility retained: the constructor resolves the configured home once
 * and every level makes one synchronous stack-capture attempt (the legacy
 * call-observation point) before resolving. No filesystem effect remains.
 */
export interface LoggerDependencies {
    env?: NodeJS.ProcessEnv
    homedir?: () => string
    existsSync?: (path: string) => boolean
    mkdir?: (path: string, options: { recursive: true }) => Promise<unknown>
    writeFile?: (path: string, data: string, options?: { flag: string }) => Promise<unknown>
    now?: () => Date
    captureStack?: () => unknown[]
}

function defaultCaptureStack(): unknown[] {
    return []
}

export class Logger {
    public readonly enabled: boolean
    /** Legacy path retained for source compatibility only; never written. */
    private readonly logDir: string
    private readonly captureStack: () => unknown[]

    /**
     * `enabled` is retained only so existing call sites can gate expensive
     * debug work. No dependency performs an effect: this facade writes
     * nothing.
     */
    constructor(enabled: boolean, dependencies: LoggerDependencies = {}) {
        this.enabled = enabled
        const env = dependencies.env ?? process.env
        const homedir = dependencies.homedir ?? osHomedir
        this.captureStack = dependencies.captureStack ?? defaultCaptureStack
        try {
            const configHome = env.XDG_CONFIG_HOME || join(homedir(), ".config")
            this.logDir = join(configHome, "opencode", "logs", "dcp")
        } catch {
            // Historical call observation must never fail plugin setup.
            this.logDir = ""
        }
    }

    private noteAttempt(): void {
        try {
            this.captureStack()
        } catch {
            // The compatibility observer is best effort; logging promises
            // always resolve and legacy free text is never persisted.
        }
    }

    async info(_message: string, _data?: unknown): Promise<void> {
        this.noteAttempt()
    }

    async debug(_message: string, _data?: unknown): Promise<void> {
        this.noteAttempt()
    }

    async warn(_message: string, _data?: unknown): Promise<void> {
        this.noteAttempt()
    }

    async error(_message: string, _data?: unknown): Promise<void> {
        this.noteAttempt()
    }
}
