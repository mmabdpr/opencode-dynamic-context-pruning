import { Buffer } from "node:buffer"
import { join, sep } from "node:path"
import { defaultLogFs, type LogFs } from "./fs"
import type { LogClock } from "./types"

/**
 * Append-only NDJSON segment sink. It owns every filesystem effect behind the
 * small `LogFs` port: private directories/files, unique per-runtime segment
 * names, atomic seal via rename, hourly/size rotation, and sealed-segment
 * retention. The writer above it serializes calls, so this adapter never has
 * more than one in-flight operation.
 */
export interface LogSink {
    append(batch: string): Promise<void>
    close(): Promise<void>
}

export const LOG_DIRECTORY_MODE = 0o700
export const LOG_FILE_MODE = 0o600
export const LOG_MAX_FILE_BYTES = 8 * 1024 * 1024
export const LOG_MAX_TOTAL_BYTES = 128 * 1024 * 1024
export const LOG_RETENTION_DAYS = 7
export const LOG_ROTATE_AFTER_MS = 60 * 60 * 1000

const SEALED_SUFFIX = ".ndjson"
const OPEN_SUFFIX = ".open"
const DAY_MS = 24 * 60 * 60 * 1000
const OWNED_SEALED_SEGMENT =
    /^(?:server|cli|tui|worker)-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-\d+-[A-Za-z0-9]{1,64}\.ndjson$/

/** True only for the sealed segment names this sink itself produces. */
export function isOwnedSealedSegmentName(name: string): boolean {
    return OWNED_SEALED_SEGMENT.test(name)
}

/** Default logs directory under the XDG state home, never the data home. */
export function defaultLogDirectory(
    env: Record<string, string | undefined>,
    homedir: string,
): string {
    const stateHome = env.XDG_STATE_HOME || join(homedir, ".local", "state")
    return join(stateHome, "opencode", "dcp", "logs")
}

/** DCP persisted state root; logs must never be written inside it. */
export function dcpStateDirectory(
    env: Record<string, string | undefined>,
    homedir: string,
): string {
    const dataHome = env.XDG_DATA_HOME || join(homedir, ".local", "share")
    return join(dataHome, "opencode", "storage", "plugin", "dcp")
}

/**
 * The log directory must be a dedicated directory outside the persisted DCP
 * state (locks live under that state too). A bare or state-relative directory
 * is refused so the sink can only ever write segments in its own tree.
 */
export function isDedicatedLogDirectory(
    directory: string,
    env: Record<string, string | undefined>,
    homedir: string,
): boolean {
    if (directory.length === 0) {
        return false
    }
    const stateDirectory = dcpStateDirectory(env, homedir)
    return directory !== stateDirectory && !directory.startsWith(stateDirectory + sep)
}

export interface NdjsonSinkOptions {
    clock: LogClock
    directory: string
    role: string
    pid: number
    random: () => string
    env: Record<string, string | undefined>
    homedir: string
    fs?: LogFs
    retentionDays?: number
    maxFileBytes?: number
    maxTotalBytes?: number
    rotateAfterMs?: number
}

interface SealedSegment {
    path: string
    mtimeMs: number
    size: number
}

export function createNdjsonSink(options: NdjsonSinkOptions): LogSink {
    const fs = options.fs ?? defaultLogFs
    const clock = options.clock
    const directory = options.directory
    const stateDirectory = dcpStateDirectory(options.env, options.homedir)
    const allowed = isDedicatedLogDirectory(directory, options.env, options.homedir)
    const retentionMs = (options.retentionDays ?? LOG_RETENTION_DAYS) * DAY_MS
    const maxFileBytes = options.maxFileBytes ?? LOG_MAX_FILE_BYTES
    const maxTotalBytes = options.maxTotalBytes ?? LOG_MAX_TOTAL_BYTES
    const rotateAfterMs = options.rotateAfterMs ?? LOG_ROTATE_AFTER_MS

    let segmentPath: string | undefined
    let segmentOpenedAt = 0
    let segmentBytes = 0
    let prepared = false
    let refused = false

    async function prune(): Promise<void> {
        let names: string[]
        try {
            names = await fs.readdir(directory)
        } catch {
            return
        }
        const now = clock.now()
        const sealed: SealedSegment[] = []
        for (const name of names) {
            if (!isOwnedSealedSegmentName(name)) {
                continue
            }
            const path = join(directory, name)
            let stat: { size: number; mtimeMs: number }
            try {
                stat = await fs.stat(path)
            } catch {
                continue
            }
            if (now - stat.mtimeMs > retentionMs) {
                try {
                    await fs.unlink(path)
                } catch {}
                continue
            }
            sealed.push({ path, mtimeMs: stat.mtimeMs, size: stat.size })
        }
        sealed.sort((left, right) => left.mtimeMs - right.mtimeMs)
        let total = sealed.reduce((sum, entry) => sum + entry.size, 0)
        for (const entry of sealed) {
            if (total <= maxTotalBytes) {
                break
            }
            try {
                await fs.unlink(entry.path)
            } catch {}
            total -= entry.size
        }
    }

    async function ensureDirectory(): Promise<boolean> {
        if (!allowed || refused) {
            return false
        }
        if (prepared) {
            return true
        }
        try {
            await fs.mkdir(directory, { recursive: true, mode: LOG_DIRECTORY_MODE })
            // Resolve through the async port so a symlinked or otherwise
            // equivalent path cannot write inside DCP's persisted state.
            const canonical = await fs.realpath(directory)
            let canonicalState: string | undefined
            try {
                canonicalState = await fs.realpath(stateDirectory)
            } catch {
                canonicalState = undefined
            }
            if (
                canonicalState !== undefined &&
                (canonical === canonicalState || canonical.startsWith(canonicalState + sep))
            ) {
                refused = true
                return false
            }
            await fs.chmod(directory, LOG_DIRECTORY_MODE)
            const stat = await fs.stat(directory)
            if ((stat.mode & 0o777) !== LOG_DIRECTORY_MODE) {
                refused = true
                return false
            }
            prepared = true
            return true
        } catch {
            refused = true
            return false
        }
    }

    async function openSegment(): Promise<string> {
        const stamp = new Date(clock.now()).toISOString().replace(/[:.]/g, "-")
        const name = `${options.role}-${stamp}-${String(options.pid)}-${options.random()}${SEALED_SUFFIX}${OPEN_SUFFIX}`
        segmentPath = join(directory, name)
        segmentOpenedAt = clock.now()
        segmentBytes = 0
        return segmentPath
    }

    async function seal(): Promise<void> {
        const openPath = segmentPath
        if (!openPath) {
            return
        }
        await fs.rename(openPath, openPath.slice(0, -OPEN_SUFFIX.length))
        segmentPath = undefined
        segmentBytes = 0
    }

    return {
        async append(batch: string): Promise<void> {
            if (!(await ensureDirectory())) {
                return
            }
            const bytes = Buffer.byteLength(batch)
            if (
                segmentPath !== undefined &&
                (segmentBytes + bytes > maxFileBytes ||
                    clock.now() - segmentOpenedAt >= rotateAfterMs)
            ) {
                await seal()
            }
            if (segmentPath === undefined) {
                await prune()
                await openSegment()
            }
            await fs.appendFile(segmentPath as string, batch, {
                mode: LOG_FILE_MODE,
                flag: "a",
            })
            segmentBytes += bytes
        },
        async close(): Promise<void> {
            if (!allowed) {
                return
            }
            await seal()
        },
    }
}
