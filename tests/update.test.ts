import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import test from "node:test"
import assert from "node:assert/strict"
import {
    checkAutoUpdate,
    isAutoUpdatableSpec,
    isVersionNewer,
    resolveFetch,
    startAutoUpdate,
    updateRemoveDir,
    type UpdateDependencies,
} from "../lib/update"

const PACKAGE = "@tarquinen/opencode-dcp"

function json(data: unknown) {
    return `${JSON.stringify(data)}\n`
}

function response(data: unknown, ok = true) {
    return {
        ok,
        json: async () => data,
    } as unknown as Response
}

function abortSignal() {
    return new AbortController().signal
}

function checkDependencies(overrides: Partial<UpdateDependencies> = {}) {
    const packageDir = "/virtual/root/node_modules/@tarquinen/opencode-dcp"
    const files: Record<string, string> = {
        [`${packageDir}/package.json`]: json({ name: PACKAGE, version: "1.0.0" }),
        "/virtual/root/package.json": json({ dependencies: { [PACKAGE]: "latest" } }),
    }
    return {
        moduleUrl: `file://${packageDir}/lib/update.ts`,
        readFile: async (path: string) => {
            const value = files[path]
            if (value === undefined) throw new Error(`missing file: ${path}`)
            return value
        },
        fetch: async () => response({ version: "2.0.0" }),
        ...overrides,
    } satisfies UpdateDependencies
}

function createTimers() {
    const scheduled: Array<{ id: number; callback: () => void; ms: number }> = []
    const cleared: unknown[] = []
    let nextId = 1
    return {
        setTimeout: (callback: () => void, ms: number) => {
            const id = nextId++
            scheduled.push({ id, callback, ms })
            return id as unknown as ReturnType<typeof setTimeout>
        },
        clearTimeout: (handle: ReturnType<typeof setTimeout>) => {
            cleared.push(handle)
        },
        scheduled,
        cleared,
    }
}

async function flush() {
    await new Promise((resolve) => setTimeout(resolve, 0))
    await new Promise((resolve) => setTimeout(resolve, 0))
}

test("resolveFetch selects injected and global fetch", () => {
    const injected = async () => response({})
    assert.equal(resolveFetch({ fetch: injected as unknown as typeof globalThis.fetch }), injected)
    assert.equal(resolveFetch({}), globalThis.fetch)
})

test("isVersionNewer compares semver versions", () => {
    assert.equal(isVersionNewer("3.2.0", "3.1.9"), true)
    assert.equal(isVersionNewer("3.1.9", "3.1.9"), false)
    assert.equal(isVersionNewer("3.1.9", "3.2.0"), false)
    assert.equal(isVersionNewer("3.1.9", "3.1.9-beta.1"), true)
})

test("isVersionNewer handles every component and prerelease comparison", () => {
    assert.equal(isVersionNewer("not-a-version", "1.0.0"), false)
    assert.equal(isVersionNewer("1.0.0", "not-a-version"), false)
    assert.equal(isVersionNewer("2.0.0", "1.9.9"), true)
    assert.equal(isVersionNewer("1.1.0", "1.0.9"), true)
    assert.equal(isVersionNewer("1.0.1", "1.0.0"), true)

    assert.equal(isVersionNewer("1.0.0", "1.0.0-alpha"), true)
    assert.equal(isVersionNewer("1.0.0-alpha", "1.0.0"), false)
    assert.equal(isVersionNewer("1.0.0-alpha.1", "1.0.0-alpha"), true)
    assert.equal(isVersionNewer("1.0.0-alpha", "1.0.0-alpha.1"), false)
    assert.equal(isVersionNewer("1.0.0-alpha.2", "1.0.0-alpha.1"), true)
    assert.equal(isVersionNewer("1.0.0-alpha.1", "1.0.0-alpha.2"), false)
    assert.equal(isVersionNewer("1.0.0-alpha.beta", "1.0.0-alpha.1"), true)
    assert.equal(isVersionNewer("1.0.0-alpha.1", "1.0.0-alpha.beta"), false)
    assert.equal(isVersionNewer("1.0.0-beta", "1.0.0-alpha"), true)
    assert.equal(isVersionNewer("1.0.0-alpha", "1.0.0-alpha"), false)
    assert.equal(isVersionNewer("v1.0.1", "1.0.0"), true)
    assert.equal(isVersionNewer("1.0.0+build", "1.0.0"), false)
})

test("isAutoUpdatableSpec allows latest and ranges", () => {
    assert.equal(isAutoUpdatableSpec("latest"), true)
    assert.equal(isAutoUpdatableSpec("*"), true)
    assert.equal(isAutoUpdatableSpec("^3.1.9"), true)
    assert.equal(isAutoUpdatableSpec("~3.1.9"), true)
    assert.equal(isAutoUpdatableSpec(">=3.1.9"), true)
    assert.equal(isAutoUpdatableSpec(">3.1.9"), true)
    assert.equal(isAutoUpdatableSpec("<=3.1.9"), true)
    assert.equal(isAutoUpdatableSpec("<3.1.9"), true)
    assert.equal(isAutoUpdatableSpec("1.0.0 || 2.0.0"), true)
    assert.equal(isAutoUpdatableSpec("1.0.0 - 2.0.0"), true)
    assert.equal(isAutoUpdatableSpec("1.0.0 < 2.0.0"), true)
    assert.equal(isAutoUpdatableSpec("  ^3.1.9  "), true)
})

test("isAutoUpdatableSpec rejects pinned and non-registry specs", () => {
    assert.equal(isAutoUpdatableSpec("3.1.9"), false)
    assert.equal(isAutoUpdatableSpec("file:../opencode-dcp"), false)
    assert.equal(isAutoUpdatableSpec("github:user/repo"), false)
    assert.equal(isAutoUpdatableSpec(""), false)
    assert.equal(isAutoUpdatableSpec("   "), false)
})

test("updateRemoveDir removes opencode npm wrapper for latest installs", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "dcp-update-"))
    const wrapperDir = join(rootDir, "@tarquinen", "opencode-dcp@latest")
    const packageDir = join(wrapperDir, "node_modules", "@tarquinen", "opencode-dcp")
    await writePackageJson(wrapperDir, {
        dependencies: { "@tarquinen/opencode-dcp": "3.1.10" },
    })
    await writePackageJson(packageDir, {
        name: "@tarquinen/opencode-dcp",
        version: "3.1.9",
    })

    assert.equal(await updateRemoveDir(packageDir, "@tarquinen/opencode-dcp"), wrapperDir)
})

test("updateRemoveDir skips version-locked opencode installs", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "dcp-update-"))
    const wrapperDir = join(rootDir, "@tarquinen", "opencode-dcp@3.1.9")
    const packageDir = join(wrapperDir, "node_modules", "@tarquinen", "opencode-dcp")
    await writePackageJson(wrapperDir, {
        dependencies: { "@tarquinen/opencode-dcp": "3.1.9" },
    })
    await writePackageJson(packageDir, {
        name: "@tarquinen/opencode-dcp",
        version: "3.1.9",
    })

    assert.equal(await updateRemoveDir(packageDir, "@tarquinen/opencode-dcp"), undefined)
})

test("updateRemoveDir resolves unscoped and dependency-fallback wrappers", async () => {
    const unscoped = await updateRemoveDir("/virtual/root/pkg@latest/node_modules/pkg", "pkg", {
        readFile: async () => json({ dependencies: { pkg: "1.0.0" } }),
    })
    assert.equal(unscoped, "/virtual/root/pkg@latest")

    const fallback = await updateRemoveDir("/virtual/root/wrapper/node_modules/pkg", "pkg", {
        readFile: async () => json({ dependencies: { pkg: "^1.0.0" } }),
    })
    assert.equal(fallback, "/virtual/root/wrapper")

    const missing = await updateRemoveDir("/virtual/root/pkg", "pkg", {
        readFile: async () => json({ dependencies: { pkg: "latest" } }),
    })
    assert.equal(missing, undefined)

    const noSpec = await updateRemoveDir("/virtual/root/wrapper/node_modules/pkg", "pkg", {
        readFile: async () => json({}),
    })
    assert.equal(noSpec, undefined)
})

test("updateRemoveDir handles scoped wrapper directories", async () => {
    const scanner = async () => json({})
    const scoped = await updateRemoveDir(
        "/virtual/root/@scope/pkg@latest/node_modules/@scope/pkg",
        "@scope/pkg",
        { readFile: scanner },
    )
    assert.equal(scoped, "/virtual/root/@scope/pkg@latest")

    const wrongScope = await updateRemoveDir(
        "/virtual/root/@other/pkg@latest/node_modules/@scope/pkg",
        "@scope/pkg",
        { readFile: scanner },
    )
    assert.equal(wrongScope, undefined)

    const prefixMismatch = await updateRemoveDir(
        "/virtual/root/@scope/other@latest/node_modules/@scope/pkg",
        "@scope/pkg",
        { readFile: scanner },
    )
    assert.equal(prefixMismatch, undefined)

    const malformed = await updateRemoveDir(
        "/virtual/root/@scope/pkg@latest/node_modules/@scope/pkg",
        "@scope",
        { readFile: scanner },
    )
    assert.equal(malformed, undefined)
})

test("checkAutoUpdate updates an auto-updatable install", async () => {
    const removed: Array<{ path: string; options: { recursive: true; force: true } }> = []
    const result = await checkAutoUpdate(abortSignal(), {
        ...checkDependencies(),
        rm: async (path, options) => {
            removed.push({ path, options })
        },
    })

    assert.deepEqual(result, {
        updated: true,
        name: PACKAGE,
        current: "1.0.0",
        latest: "2.0.0",
    })
    assert.deepEqual(removed, [
        { path: "/virtual/root", options: { recursive: true, force: true } },
    ])
})

test("checkAutoUpdate declines when no package directory is found", async () => {
    const result = await checkAutoUpdate(abortSignal(), {
        moduleUrl: "file:///virtual/missing/lib/update.ts",
        readFile: async () => {
            throw new Error("missing")
        },
        fetch: async () => response({ version: "2.0.0" }),
    })
    assert.deepEqual(result, { updated: false })
})

test("checkAutoUpdate requires a package name and version", async () => {
    const noVersion = await checkAutoUpdate(abortSignal(), {
        moduleUrl: "file:///virtual/pkg/lib/update.ts",
        readFile: async (path) => {
            if (path === "/virtual/pkg/package.json") {
                return json({ name: PACKAGE })
            }
            throw new Error("missing")
        },
        fetch: async () => response({ version: "2.0.0" }),
    })
    assert.deepEqual(noVersion, { updated: false })

    const noName = await checkAutoUpdate(abortSignal(), {
        moduleUrl: "file:///virtual/pkg/lib/update.ts",
        readFile: async (path) => {
            if (path === "/virtual/pkg/package.json") {
                return json({ version: "1.0.0" })
            }
            throw new Error("missing")
        },
        fetch: async () => response({ version: "2.0.0" }),
    })
    assert.deepEqual(noName, { updated: false })
})

test("checkAutoUpdate tolerates registry failures and older versions", async () => {
    const failures: Array<() => Promise<Response>> = [
        async () => response({ version: "2.0.0" }, false),
        async () => response(null),
        async () => response({ version: 42 }),
        async () => {
            throw new Error("network down")
        },
    ]

    for (const fetchImpl of failures) {
        const result = await checkAutoUpdate(abortSignal(), {
            ...checkDependencies(),
            fetch: fetchImpl as unknown as typeof globalThis.fetch,
        })
        assert.deepEqual(result, { updated: false })
    }

    const older = await checkAutoUpdate(abortSignal(), {
        ...checkDependencies(),
        fetch: async () => response({ version: "1.0.0" }),
    })
    assert.deepEqual(older, { updated: false })
})

test("checkAutoUpdate declines when the wrapper is pinned", async () => {
    const result = await checkAutoUpdate(abortSignal(), {
        moduleUrl: "file:///virtual/root/node_modules/@tarquinen/opencode-dcp/lib/update.ts",
        readFile: async (path) => {
            if (path === "/virtual/root/node_modules/@tarquinen/opencode-dcp/package.json") {
                return json({ name: PACKAGE, version: "1.0.0" })
            }
            if (path === "/virtual/root/package.json") {
                return json({ dependencies: { [PACKAGE]: "1.0.0" } })
            }
            throw new Error("missing")
        },
        fetch: async () => response({ version: "2.0.0" }),
    })
    assert.deepEqual(result, { updated: false })
})

test("checkAutoUpdate reports remove failures", async () => {
    const result = await checkAutoUpdate(abortSignal(), {
        ...checkDependencies(),
        rm: async () => {
            throw new Error("locked")
        },
    })

    assert.deepEqual(result, {
        updated: false,
        error: "remove_failed",
        name: PACKAGE,
        current: "1.0.0",
        latest: "2.0.0",
    })
})

test("checkAutoUpdate uses the default module URL and package name", async () => {
    const result = await checkAutoUpdate(abortSignal(), {
        readFile: async () => {
            throw new Error("missing")
        },
        fetch: async () => response({ version: "2.0.0" }),
    })
    assert.deepEqual(result, { updated: false })

    const custom = await checkAutoUpdate(abortSignal(), {
        moduleUrl: "file:///virtual/node_modules/custom-package/lib/update.ts",
        packageName: "custom-package",
        readFile: async (path) => {
            if (path === "/virtual/node_modules/custom-package/package.json") {
                return json({ name: "custom-package", version: "1.0.0" })
            }
            if (path === "/virtual/package.json") {
                return json({ dependencies: { "custom-package": "latest" } })
            }
            throw new Error("missing")
        },
        fetch: async () => response({ version: "2.0.0" }),
        rm: async () => undefined,
    })
    assert.equal(custom.updated, true)
})

test("checkAutoUpdate falls back to the filesystem remover", async () => {
    const result = await checkAutoUpdate(abortSignal(), checkDependencies())
    assert.deepEqual(result, {
        updated: true,
        name: PACKAGE,
        current: "1.0.0",
        latest: "2.0.0",
    })
})

test("checkAutoUpdate treats non-object package json as absent", async () => {
    for (const content of ["null", '"text"']) {
        const result = await checkAutoUpdate(abortSignal(), {
            moduleUrl: "file:///virtual/pkg/lib/update.ts",
            readFile: async (path) => {
                if (path === "/virtual/pkg/package.json") return content
                throw new Error("missing")
            },
            fetch: async () => response({ version: "2.0.0" }),
        })
        assert.deepEqual(result, { updated: false })
    }
})

test("startAutoUpdate accepts a structural context and skips when disabled", () => {
    const toasts: unknown[] = []
    startAutoUpdate(
        {
            directory: "/tmp/dcp-update-context",
            client: {
                tui: {
                    showToast(input) {
                        toasts.push(input)
                    },
                },
            },
        },
        false,
    )
    assert.deepEqual(toasts, [])
})

test("startAutoUpdate shows a toast only for completed updates", async () => {
    const toasts: unknown[] = []
    const timers = createTimers()
    const ctx = {
        directory: "/tmp/dcp-update-context",
        client: {
            tui: {
                showToast(input: unknown) {
                    toasts.push(input)
                },
            },
        },
    }

    startAutoUpdate(ctx, true, {
        ...timers,
        check: async () => ({
            updated: true,
            name: PACKAGE,
            current: "1.0.0",
            latest: "2.0.0",
        }),
    })
    await flush()

    assert.equal(timers.scheduled.length, 2)
    timers.scheduled.find((timer) => timer.ms === 5000)!.callback()
    assert.deepEqual(toasts, [
        {
            body: {
                title: "DCP update ready",
                message: `Updated ${PACKAGE} from 1.0.0 to 2.0.0. Restart OpenCode to finish.`,
                variant: "info",
                duration: 7000,
            },
        },
    ])
    assert.deepEqual(timers.cleared, [timers.scheduled[0].id])
})

test("startAutoUpdate stays quiet when no update is available", async () => {
    const toasts: unknown[] = []
    const timers = createTimers()

    startAutoUpdate(
        { directory: "/tmp", client: { tui: { showToast: (input) => toasts.push(input) } } },
        true,
        { ...timers, check: async () => ({ updated: false }) },
    )
    await flush()

    assert.equal(timers.scheduled.length, 1)
    assert.deepEqual(toasts, [])
    assert.deepEqual(timers.cleared, [timers.scheduled[0].id])
})

test("startAutoUpdate swallows check failures and aborts on timeout", async () => {
    const toasts: unknown[] = []
    const rejectingTimers = createTimers()

    startAutoUpdate(
        { directory: "/tmp", client: { tui: { showToast: (input) => toasts.push(input) } } },
        true,
        {
            ...rejectingTimers,
            check: async () => {
                throw new Error("check failed")
            },
        },
    )
    await flush()
    assert.deepEqual(toasts, [])
    assert.deepEqual(rejectingTimers.cleared, [rejectingTimers.scheduled[0].id])

    let signal: AbortSignal | undefined
    let resolveCheck: (result: { updated: false }) => void = () => {}
    const pendingTimers = createTimers()
    startAutoUpdate(
        { directory: "/tmp", client: { tui: { showToast: (input) => toasts.push(input) } } },
        true,
        {
            ...pendingTimers,
            check: (receivedSignal) => {
                signal = receivedSignal
                return new Promise((resolve) => {
                    resolveCheck = resolve
                })
            },
        },
    )

    assert.equal(signal?.aborted, false)
    pendingTimers.scheduled.find((timer) => timer.ms === 10_000)!.callback()
    assert.equal(signal?.aborted, true)

    resolveCheck({ updated: false })
    await flush()
})

test("startAutoUpdate uses production timers when none are injected", async () => {
    startAutoUpdate({ directory: "/tmp", client: { tui: { showToast: () => undefined } } }, true, {
        check: async () => ({ updated: false }),
    })
    await flush()
})

test("startAutoUpdate runs the default check when none is injected", async () => {
    const toasts: unknown[] = []
    const timers = createTimers()

    startAutoUpdate(
        { directory: "/tmp", client: { tui: { showToast: (input) => toasts.push(input) } } },
        true,
        {
            ...timers,
            moduleUrl: "file:///virtual/missing/lib/update.ts",
            readFile: async () => {
                throw new Error("missing")
            },
        },
    )
    await flush()

    assert.deepEqual(toasts, [])
    assert.deepEqual(timers.cleared, [timers.scheduled[0].id])
})

async function writePackageJson(dir: string, data: Record<string, unknown>) {
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, "package.json"), `${JSON.stringify(data)}\n`, "utf-8")
}
