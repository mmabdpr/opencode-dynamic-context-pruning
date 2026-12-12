import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import { getPluginIdentity, type PluginIdentityDependencies } from "../lib/plugin-identity"

const PACKAGE = "@tarquinen/opencode-dcp"

function jsonFile(data: unknown): string {
    return `${JSON.stringify(data)}\n`
}

function createDeps(options: {
    moduleUrl?: string
    files?: Record<string, string | (() => string)>
    exec?: () => string
    packageName?: string
    cache?: boolean
}): PluginIdentityDependencies & { execCalls: number; reads: string[] } {
    const reads: string[] = []
    const state = { execCalls: 0 }
    return {
        moduleUrl: options.moduleUrl ?? "file:///virtual/repo/lib/plugin-identity.ts",
        packageName: options.packageName ?? PACKAGE,
        cache: options.cache ?? false,
        existsSync: (path) => Object.hasOwn(options.files ?? {}, path),
        readFileSync: (path) => {
            reads.push(path)
            const entry = options.files?.[path]
            if (typeof entry === "function") return entry()
            if (typeof entry === "string") return entry
            throw new Error(`missing file: ${path}`)
        },
        execFileSync: () => {
            state.execCalls++
            return options.exec ? options.exec() : "abcdef1234\n"
        },
        get reads() {
            return reads
        },
        get execCalls() {
            return state.execCalls
        },
    } as PluginIdentityDependencies & { execCalls: number; reads: string[] }
}

test("reports the package version and a commit identity", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
    const identity = getPluginIdentity()

    assert.equal(identity.version, pkg.version)
    assert.match(identity.commit, /^[0-9a-f]{7,}$|^unknown$/)

    assert.deepEqual(getPluginIdentity(), identity)
})

test("reads version and gitHead from the nearest package", () => {
    const deps = createDeps({
        files: {
            "/virtual/repo/lib/package.json": jsonFile({
                name: PACKAGE,
                version: "1.2.3",
                gitHead: "0123456789abcdef",
            }),
        },
    })

    assert.deepEqual(getPluginIdentity(deps), {
        version: "1.2.3",
        commit: "0123456",
    })
    assert.equal(deps.execCalls, 0)
})

test("walks up past unrelated or unreadable package files", () => {
    const unrelated = createDeps({
        files: {
            "/virtual/repo/lib/package.json": jsonFile({ name: "other", version: "9.9.9" }),
            "/virtual/repo/package.json": jsonFile({ name: PACKAGE, version: "2.0.0" }),
        },
        exec: () => "fedcba9876\n",
    })

    assert.deepEqual(getPluginIdentity(unrelated), {
        version: "2.0.0",
        commit: "fedcba9876",
    })

    const unreadable = createDeps({
        files: {
            "/virtual/repo/lib/package.json": () => {
                throw new Error("permission denied")
            },
            "/virtual/repo/package.json": jsonFile({ name: PACKAGE, version: "2.0.1" }),
        },
        exec: () => "1234567890\n",
    })

    assert.deepEqual(getPluginIdentity(unreadable), {
        version: "2.0.1",
        commit: "1234567890",
    })
})

test("returns unknown when no package can be found", () => {
    const deps = createDeps({
        moduleUrl: "file:///",
        files: {},
    })

    assert.deepEqual(getPluginIdentity(deps), {
        version: "unknown",
        commit: "unknown",
    })

    assert.deepEqual(
        getPluginIdentity({
            moduleUrl: "file:///",
            cache: true,
            cacheStore: {},
            existsSync: () => false,
        }),
        {
            version: "unknown",
            commit: "unknown",
        },
    )
})

test("falls back to git and tolerates every identity shape", () => {
    const deps = createDeps({
        files: {
            "/virtual/repo/lib/package.json": jsonFile({ name: PACKAGE }),
            "/virtual/repo/package.json": jsonFile({ name: "not-this-package" }),
        },
        exec: () => "  abcdef1  \n",
    })

    assert.deepEqual(getPluginIdentity(deps), {
        version: "unknown",
        commit: "abcdef1",
    })
})

test("uses git when gitHead is absent and tolerates git failures", () => {
    const gitSuccess = createDeps({
        files: {
            "/virtual/repo/lib/package.json": jsonFile({ name: PACKAGE, version: "3.0.0" }),
        },
        exec: () => "abcdef12\n",
    })
    assert.deepEqual(getPluginIdentity(gitSuccess), {
        version: "3.0.0",
        commit: "abcdef12",
    })

    const gitThrows = createDeps({
        files: {
            "/virtual/repo/lib/package.json": jsonFile({ name: PACKAGE, version: "3.0.1" }),
        },
        exec: () => {
            throw new Error("no git")
        },
    })
    assert.deepEqual(getPluginIdentity(gitThrows), {
        version: "3.0.1",
        commit: "unknown",
    })

    const gitEmpty = createDeps({
        files: {
            "/virtual/repo/lib/package.json": jsonFile({ name: PACKAGE, version: "3.0.2" }),
        },
        exec: () => "   \n",
    })
    assert.deepEqual(getPluginIdentity(gitEmpty), {
        version: "3.0.2",
        commit: "unknown",
    })
})

test("returns unknown values when the package json is unreadable after discovery", () => {
    let reads = 0
    const deps = createDeps({
        files: {
            "/virtual/repo/lib/package.json": () => {
                reads++
                if (reads === 1) {
                    return jsonFile({ name: PACKAGE, version: "4.0.0" })
                }
                throw new Error("read failed")
            },
        },
        exec: () => "",
    })

    assert.deepEqual(getPluginIdentity(deps), {
        version: "unknown",
        commit: "unknown",
    })
})

test("rejects non-string and empty identity fields", () => {
    const deps = createDeps({
        files: {
            "/virtual/repo/lib/package.json": jsonFile({
                name: PACKAGE,
                version: 42,
                gitHead: 123,
            }),
        },
        exec: () => "9876543\n",
    })
    assert.deepEqual(getPluginIdentity(deps), {
        version: "unknown",
        commit: "9876543",
    })

    const empty = createDeps({
        files: {
            "/virtual/repo/lib/package.json": jsonFile({
                name: PACKAGE,
                version: "",
                gitHead: "",
            }),
        },
        exec: () => "5555555\n",
    })
    assert.deepEqual(getPluginIdentity(empty), {
        version: "unknown",
        commit: "5555555",
    })
})

test("respects the cache toggle", () => {
    let reads = 0
    const files = {
        "/virtual/repo/lib/package.json": jsonFile({ name: PACKAGE, version: "5.0.0" }),
    }
    const dependencies: PluginIdentityDependencies = {
        moduleUrl: "file:///virtual/repo/lib/plugin-identity.ts",
        packageName: PACKAGE,
        cacheStore: {},
        existsSync: (path) => Object.hasOwn(files, path),
        readFileSync: (path) => {
            reads++
            return files[path as keyof typeof files]
        },
        execFileSync: () => "aaaaaaa\n",
    }

    assert.deepEqual(getPluginIdentity(dependencies), {
        version: "5.0.0",
        commit: "aaaaaaa",
    })
    assert.equal(reads, 2)

    assert.deepEqual(getPluginIdentity({ ...dependencies, cache: true }), {
        version: "5.0.0",
        commit: "aaaaaaa",
    })
    assert.equal(reads, 2)

    assert.deepEqual(getPluginIdentity({ ...dependencies, cache: false }), {
        version: "5.0.0",
        commit: "aaaaaaa",
    })
    assert.equal(reads, 4)
})
