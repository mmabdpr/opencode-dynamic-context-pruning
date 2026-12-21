import { createHash } from "node:crypto"
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises"
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path"

export type ArtifactBytes = string | Uint8Array

export interface ArtifactSink {
    write(path: string, bytes: ArtifactBytes): Promise<void>
    read(path: string): Promise<Uint8Array>
    has(path: string): Promise<boolean>
    list(): Promise<string[]>
}

export function utf8Bytes(value: ArtifactBytes): Uint8Array {
    return typeof value === "string" ? Buffer.from(value, "utf8") : value
}

export function sha256Hex(bytes: ArtifactBytes): string {
    return createHash("sha256").update(utf8Bytes(bytes)).digest("hex")
}

export function byteLength(bytes: ArtifactBytes): number {
    return utf8Bytes(bytes).byteLength
}

export function assertSafeArtifactPath(path: string): void {
    if (path.length === 0 || path.startsWith("/") || path.includes("\\") || isAbsolute(path)) {
        throw new Error(`unsafe artifact path: ${JSON.stringify(path)}`)
    }
    const normalized = posix.normalize(path)
    if (normalized === "." || normalized === ".." || normalized.startsWith("../")) {
        throw new Error(`unsafe artifact path: ${JSON.stringify(path)}`)
    }
}

export class MemoryArtifactSink implements ArtifactSink {
    private readonly entries = new Map<string, Uint8Array>()

    async write(path: string, bytes: ArtifactBytes): Promise<void> {
        assertSafeArtifactPath(path)
        this.entries.set(path, Buffer.from(utf8Bytes(bytes)))
    }

    async read(path: string): Promise<Uint8Array> {
        assertSafeArtifactPath(path)
        const bytes = this.entries.get(path)
        if (bytes === undefined) throw new Error(`missing artifact ${path}`)
        return Buffer.from(bytes)
    }

    async has(path: string): Promise<boolean> {
        assertSafeArtifactPath(path)
        return this.entries.has(path)
    }

    async list(): Promise<string[]> {
        return [...this.entries.keys()].sort()
    }

    copy(): MemoryArtifactSink {
        const copy = new MemoryArtifactSink()
        for (const [path, bytes] of this.entries) copy.entries.set(path, Buffer.from(bytes))
        return copy
    }
}

export class NodeFsArtifactSink implements ArtifactSink {
    private readonly root: string

    constructor(root: string) {
        this.root = root
    }

    private resolvePath(path: string): string {
        assertSafeArtifactPath(path)
        const target = resolve(this.root, path)
        const rel = relative(this.root, target)
        if (rel.startsWith("..") || isAbsolute(rel) || rel.split(sep).includes("..")) {
            throw new Error(`artifact path escapes root: ${JSON.stringify(path)}`)
        }
        return target
    }

    async write(path: string, bytes: ArtifactBytes): Promise<void> {
        const target = this.resolvePath(path)
        await mkdir(dirname(target), { recursive: true })
        await writeFile(target, utf8Bytes(bytes))
    }

    async read(path: string): Promise<Uint8Array> {
        return new Uint8Array(await readFile(this.resolvePath(path)))
    }

    async has(path: string): Promise<boolean> {
        try {
            await readFile(this.resolvePath(path))
            return true
        } catch {
            return false
        }
    }

    async list(): Promise<string[]> {
        const found: string[] = []
        const walk = async (directory: string, prefix: string): Promise<void> => {
            const entries = await readdir(directory, { withFileTypes: true })
            for (const entry of entries) {
                const path = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`
                if (entry.isDirectory()) {
                    await walk(join(directory, entry.name), path)
                } else if (entry.isFile()) {
                    found.push(path)
                }
            }
        }
        try {
            await walk(this.root, "")
        } catch (error) {
            if (
                typeof error === "object" &&
                error !== null &&
                "code" in error &&
                (error as { code?: unknown }).code === "ENOENT"
            ) {
                return []
            }
            throw error
        }
        return found.sort()
    }
}
