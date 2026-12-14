/**
 * Legacy auto-update check retained only for the `createServer` compatibility
 * factory in `index.ts`. The V2 plugin entry never calls `startAutoUpdate`, so
 * auto-update is unsupported on the V2 host. This module and its test stay
 * until the legacy factory and the rest of the V1 surface are removed; do not
 * wire new hosts to it.
 */
import { readFile as fsReadFile, rm as fsRm } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

export interface AutoUpdateContext {
    directory: string
    client: {
        tui: {
            showToast(input: {
                body: { title: string; message: string; variant: "info"; duration: number }
            }): unknown
        }
    }
}

export interface UpdateDependencies {
    readFile?: (path: string, encoding: "utf-8") => Promise<string>
    rm?: (path: string, options: { recursive: true; force: true }) => Promise<void>
    fetch?: typeof fetch
    moduleUrl?: string
    packageName?: string
    setTimeout?: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>
    clearTimeout?: (handle: ReturnType<typeof setTimeout>) => void
    check?: (signal: AbortSignal) => Promise<UpdateResult>
}

type PackageJson = {
    name?: string
    version?: string
    dependencies?: Record<string, string>
}

export type UpdateResult =
    | { updated: true; name: string; current: string; latest: string }
    | { updated: false; error: "remove_failed"; name: string; current: string; latest: string }
    | { updated: false }

const PACKAGE_NAME = "@tarquinen/opencode-dcp"

export function startAutoUpdate(
    ctx: AutoUpdateContext,
    enabled: boolean,
    dependencies: UpdateDependencies = {},
): void {
    if (!enabled) return

    const setTimeoutFn = dependencies.setTimeout ?? setTimeout
    const clearTimeoutFn = dependencies.clearTimeout ?? clearTimeout
    const controller = new AbortController()
    const timeout = setTimeoutFn(() => controller.abort(), 10_000)
    const check =
        dependencies.check ?? ((signal: AbortSignal) => checkAutoUpdate(signal, dependencies))
    void check(controller.signal)
        .then((result) => {
            if (!result.updated) return
            setTimeoutFn(() => {
                ctx.client.tui.showToast({
                    body: {
                        title: "DCP update ready",
                        message: `Updated ${result.name} from ${result.current} to ${result.latest}. Restart OpenCode to finish.`,
                        variant: "info",
                        duration: 7000,
                    },
                })
            }, 5000)
        })
        .catch(() => {})
        .finally(() => clearTimeoutFn(timeout))
}

export async function checkAutoUpdate(
    signal: AbortSignal,
    dependencies: UpdateDependencies = {},
): Promise<UpdateResult> {
    const packageDir = await findPackageDir(dependencies)
    if (!packageDir) return { updated: false }

    const pkg = await readPackageJson(join(packageDir, "package.json"), dependencies)
    if (!pkg?.name || !pkg.version) return { updated: false }

    const latest = await fetchLatestVersion(pkg.name, signal, dependencies)
    if (!latest || !isVersionNewer(latest, pkg.version)) return { updated: false }

    const removeDir = await updateRemoveDir(packageDir, pkg.name, dependencies)
    if (!removeDir) return { updated: false }

    try {
        const remove = dependencies.rm ?? fsRm
        await remove(removeDir, { recursive: true, force: true })
    } catch {
        return {
            updated: false,
            error: "remove_failed",
            name: pkg.name,
            current: pkg.version,
            latest,
        }
    }

    return { updated: true, name: pkg.name, current: pkg.version, latest }
}

async function findPackageDir(dependencies: UpdateDependencies) {
    const packageName = dependencies.packageName ?? PACKAGE_NAME
    let dir = dirname(fileURLToPath(dependencies.moduleUrl ?? import.meta.url))
    for (;;) {
        const pkg = await readPackageJson(join(dir, "package.json"), dependencies)
        if (pkg?.name === packageName) return dir

        const parent = dirname(dir)
        if (parent === dir) return undefined
        dir = parent
    }
}

export async function updateRemoveDir(
    packageDir: string,
    name: string,
    dependencies: UpdateDependencies = {},
) {
    const packageParent = dirname(packageDir)
    const nodeModulesDir = basename(packageParent).startsWith("@")
        ? dirname(packageParent)
        : packageParent
    if (basename(nodeModulesDir) !== "node_modules") return undefined

    const wrapperDir = dirname(nodeModulesDir)
    const wrapperPkg = await readPackageJson(join(wrapperDir, "package.json"), dependencies)
    const spec = wrapperSpec(wrapperDir, name) ?? wrapperPkg?.dependencies?.[name]
    if (!spec || !isAutoUpdatableSpec(spec)) return undefined

    return wrapperDir
}

function wrapperSpec(wrapperDir: string, name: string) {
    if (name.startsWith("@")) {
        const [scope, pkg] = name.split("/")
        if (!scope || !pkg || basename(dirname(wrapperDir)) !== scope) return undefined
        const prefix = `${pkg}@`
        const base = basename(wrapperDir)
        return base.startsWith(prefix) ? base.slice(prefix.length) : undefined
    }

    const prefix = `${name}@`
    const base = basename(wrapperDir)
    return base.startsWith(prefix) ? base.slice(prefix.length) : undefined
}

export function isAutoUpdatableSpec(spec: string) {
    const value = spec.trim()
    if (!value) return false
    if (value === "latest" || value === "*") return true
    if (/^[~^]/.test(value)) return true
    if (/^(?:>=|>|<=|<)/.test(value)) return true
    if (/\s+(?:\|\||-|[<>=])\s+/.test(value)) return true
    return false
}

async function readPackageJson(
    path: string,
    dependencies: UpdateDependencies,
): Promise<PackageJson | undefined> {
    try {
        const read = dependencies.readFile ?? fsReadFile
        const data = JSON.parse(await read(path, "utf-8"))
        return data && typeof data === "object" ? (data as PackageJson) : undefined
    } catch {
        return undefined
    }
}

export function resolveFetch(dependencies: UpdateDependencies = {}): typeof fetch {
    return dependencies.fetch ?? fetch
}

async function fetchLatestVersion(
    name: string,
    signal: AbortSignal,
    dependencies: UpdateDependencies,
) {
    try {
        const fetchFn = resolveFetch(dependencies)
        const response = await fetchFn(
            `https://registry.npmjs.org/${encodeURIComponent(name)}/latest`,
            {
                signal,
            },
        )
        if (!response.ok) return undefined
        const data: unknown = await response.json()
        if (!data || typeof data !== "object") return undefined
        const version = (data as { version?: unknown }).version
        return typeof version === "string" ? version : undefined
    } catch {
        return undefined
    }
}

export function isVersionNewer(latest: string, current: string) {
    const next = parseVersion(latest)
    const prev = parseVersion(current)
    if (!next || !prev) return false

    for (let i = 0; i < 3; i++) {
        if (next.parts[i] !== prev.parts[i]) return next.parts[i] > prev.parts[i]
    }

    if (!next.pre.length && prev.pre.length) return true
    if (next.pre.length && !prev.pre.length) return false

    for (let i = 0; i < Math.max(next.pre.length, prev.pre.length); i++) {
        const a = next.pre[i]
        const b = prev.pre[i]
        if (a === undefined) return false
        if (b === undefined) return true
        if (a === b) continue

        const aNumber = /^\d+$/.test(a) ? Number(a) : undefined
        const bNumber = /^\d+$/.test(b) ? Number(b) : undefined
        if (aNumber !== undefined && bNumber !== undefined) return aNumber > bNumber
        if (aNumber !== undefined) return false
        if (bNumber !== undefined) return true
        return a > b
    }

    return false
}

function parseVersion(version: string) {
    const match = version.match(/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.+)?$/)
    if (!match) return undefined
    return {
        parts: [Number(match[1]), Number(match[2]), Number(match[3])],
        pre: match[4]?.split(".") ?? [],
    }
}
