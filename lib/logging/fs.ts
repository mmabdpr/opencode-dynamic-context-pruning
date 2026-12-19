import * as fsPromises from "node:fs/promises"

/**
 * Narrow, injectable filesystem port owned by the logging sink. Every method
 * is asynchronous: the producer path must never perform synchronous fs I/O.
 */
export interface LogFileStat {
    size: number
    mtimeMs: number
    mode: number
}

export interface LogFs {
    mkdir(path: string, options: { recursive: true; mode: number }): Promise<unknown>
    chmod(path: string, mode: number): Promise<unknown>
    appendFile(path: string, data: string, options: { mode: number; flag: "a" }): Promise<unknown>
    rename(from: string, to: string): Promise<unknown>
    realpath(path: string): Promise<string>
    stat(path: string): Promise<LogFileStat>
    readdir(path: string): Promise<string[]>
    unlink(path: string): Promise<unknown>
}

/** The subset of `node:fs/promises` the adapter delegates to. */
export interface NodeLogFsModule {
    mkdir(path: string, options: { recursive: true; mode: number }): Promise<unknown>
    chmod(path: string, mode: number): Promise<unknown>
    appendFile(path: string, data: string, options: { mode: number; flag: "a" }): Promise<unknown>
    rename(from: string, to: string): Promise<unknown>
    realpath(path: string): Promise<string>
    stat(path: string): Promise<{ size: number; mtimeMs: number; mode: number }>
    readdir(path: string): Promise<string[]>
    unlink(path: string): Promise<unknown>
}

/** Adapt the Node promise filesystem to the owned logging port. */
export function createNodeLogFs(io: NodeLogFsModule = fsPromises): LogFs {
    return {
        mkdir: (path, options) => io.mkdir(path, options),
        chmod: (path, mode) => io.chmod(path, mode),
        appendFile: (path, data, options) => io.appendFile(path, data, options),
        rename: (from, to) => io.rename(from, to),
        realpath: (path) => io.realpath(path),
        stat: async (path) => {
            const stat = await io.stat(path)
            return { size: stat.size, mtimeMs: stat.mtimeMs, mode: stat.mode }
        },
        readdir: (path) => io.readdir(path),
        unlink: (path) => io.unlink(path),
    }
}

/** Production filesystem used only at the composition root. */
export const defaultLogFs: LogFs = createNodeLogFs()
