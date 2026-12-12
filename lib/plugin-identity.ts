import { execFileSync as nodeExecFileSync } from "node:child_process"
import { existsSync as nodeExistsSync, readFileSync as nodeReadFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

export interface PluginIdentity {
    version: string
    commit: string
}

export interface PluginIdentityDependencies {
    existsSync?: (path: string) => boolean
    readFileSync?: (path: string, encoding: "utf8") => string
    execFileSync?: (
        file: string,
        args: string[],
        options: { cwd: string; encoding: "utf8"; timeout: number },
    ) => string
    moduleUrl?: string
    packageName?: string
    cache?: boolean
    cacheStore?: PluginIdentityCache
}

export interface PluginIdentityCache {
    value?: PluginIdentity
}

const DEFAULT_PACKAGE_NAME = "@tarquinen/opencode-dcp"
const UNKNOWN = "unknown"
const defaultCache: PluginIdentityCache = {}

type ResolvedDependencies = {
    existsSync: (path: string) => boolean
    readFileSync: (path: string, encoding: "utf8") => string
    execFileSync: (
        file: string,
        args: string[],
        options: { cwd: string; encoding: "utf8"; timeout: number },
    ) => string
    moduleUrl: string
    packageName: string
}

function resolveDependencies(dependencies: PluginIdentityDependencies): ResolvedDependencies {
    return {
        existsSync: dependencies.existsSync ?? nodeExistsSync,
        readFileSync: dependencies.readFileSync ?? nodeReadFileSync,
        execFileSync: dependencies.execFileSync ?? nodeExecFileSync,
        moduleUrl: dependencies.moduleUrl ?? import.meta.url,
        packageName: dependencies.packageName ?? DEFAULT_PACKAGE_NAME,
    }
}

function findPackageRoot(dependencies: ResolvedDependencies): string | undefined {
    let directory = dirname(fileURLToPath(dependencies.moduleUrl))
    while (true) {
        const packagePath = join(directory, "package.json")
        if (dependencies.existsSync(packagePath)) {
            try {
                const packageJson = JSON.parse(dependencies.readFileSync(packagePath, "utf8"))
                if (packageJson?.name === dependencies.packageName) {
                    return directory
                }
            } catch {
                // Keep walking; an unrelated or unreadable package.json is not authoritative.
            }
        }
        const parent = dirname(directory)
        if (parent === directory) {
            return undefined
        }
        directory = parent
    }
}

export function getPluginIdentity(dependencies: PluginIdentityDependencies = {}): PluginIdentity {
    const useCache = dependencies.cache !== false
    const cacheStore = dependencies.cacheStore ?? defaultCache
    if (useCache && cacheStore.value) {
        return cacheStore.value
    }

    const deps = resolveDependencies(dependencies)
    const root = findPackageRoot(deps)
    if (!root) {
        const identity = { version: UNKNOWN, commit: UNKNOWN }
        if (useCache) cacheStore.value = identity
        return identity
    }

    let version = UNKNOWN
    let commit = UNKNOWN
    try {
        const packageJson = JSON.parse(deps.readFileSync(join(root, "package.json"), "utf8"))
        if (typeof packageJson.version === "string" && packageJson.version.length > 0) {
            version = packageJson.version
        }
        if (typeof packageJson.gitHead === "string" && packageJson.gitHead.length > 0) {
            commit = packageJson.gitHead.slice(0, 7)
        }
    } catch {
        // Fall through to unknown/defaults.
    }

    if (commit === UNKNOWN) {
        try {
            const result = deps
                .execFileSync("git", ["rev-parse", "--short", "HEAD"], {
                    cwd: root,
                    encoding: "utf8",
                    timeout: 1000,
                })
                .trim()
            if (result.length > 0) {
                commit = result
            }
        } catch {
            // Published packages have no checkout; version alone is still useful.
        }
    }

    const identity = { version, commit }
    if (useCache) cacheStore.value = identity
    return identity
}
