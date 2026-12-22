import test from "node:test"
import assert from "node:assert/strict"
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs"
import path from "node:path"
import process from "node:process"
import {
    collectManifestTargets,
    isAllowedGuiSource,
    parseGuiManifest,
} from "../scripts/verify-package.mjs"

const root = process.cwd()

function read(relativePath: string): string {
    return readFileSync(path.join(root, relativePath), "utf8")
}

function listFiles(relativeDir: string): string[] {
    const absolute = path.join(root, relativeDir)
    const entries = readdirSync(absolute, { recursive: true })
    const files: string[] = []
    for (const entry of entries) {
        const relative = path.join(relativeDir, String(entry)).split(path.sep).join("/")
        if (statSync(path.join(root, relative)).isFile()) {
            files.push(relative)
        }
    }
    return files
}

function runtimeGuiFiles(): string[] {
    return listFiles("gui").filter(
        (file) => (file.endsWith(".ts") || file.endsWith(".tsx")) && !file.endsWith(".d.ts"),
    )
}

function hostSpecifiers(source: string): string[] {
    const specifiers: string[] = []
    const patterns = [
        /(?:^|\n)\s*(?:import|export)[^\n]*?from\s*["'](@opencode\/[^"']+)["']/g,
        /(?:^|\n)\s*import\s*["'](@opencode\/[^"']+)["']/g,
        /\bimport\s*\(\s*["'](@opencode\/[^"']+)["']/g,
        /\brequire\s*\(\s*["'](@opencode\/[^"']+)["']/g,
    ]
    for (const pattern of patterns) {
        for (const match of source.matchAll(pattern)) {
            if (match[1]) specifiers.push(match[1])
        }
    }
    return specifiers
}

test("Desktop GUI manifest contract, export and package files are wired", () => {
    const toml = read("gui/plugin.toml")
    const manifest = parseGuiManifest(toml) as Record<string, unknown>
    assert.equal(manifest.id, "dcp")
    assert.equal(manifest.name, "DCP")
    assert.equal(manifest.version, "4.0.1")
    assert.equal(manifest.contract, "1.22")
    assert.equal(
        manifest.description,
        "Dynamic context pruning stats and controls for OpenCode Desktop.",
    )
    assert.equal(manifest.entry, "init.ts")
    assert.deepEqual(manifest.capabilities, ["server-rpc"])
    assert.deepEqual(Object.keys(manifest).sort(), [
        "capabilities",
        "contract",
        "description",
        "entry",
        "id",
        "name",
        "version",
    ])
    assert.equal(toml.includes("server-write"), false)
    assert.equal(existsSync(path.join(root, "gui", String(manifest.entry))), true)

    const pkg = JSON.parse(read("package.json")) as {
        exports: Record<string, unknown>
        files: string[]
    }
    assert.equal(pkg.exports["./gui-experimental"], "./gui/plugin.toml")
    assert.ok(pkg.files.includes("gui/"))
    assert.equal(pkg.files.includes("lib/"), false)
    const targets = collectManifestTargets(pkg as never)
    assert.ok(
        targets.some(
            (entry: { trail: string; target: string }) =>
                entry.trail === "exports../gui-experimental" &&
                entry.target === "./gui/plugin.toml",
        ),
    )
    assert.equal(existsSync(path.join(root, "gui/plugin.toml")), true)
})

test("GUI source exception is narrow and covers only gui TypeScript files", () => {
    assert.equal(isAllowedGuiSource("gui/init.ts"), true)
    assert.equal(isAllowedGuiSource("gui/nested/view.tsx"), true)
    assert.equal(isAllowedGuiSource("gui/host-plugin.d.ts"), false)
    assert.equal(isAllowedGuiSource("gui/plugin.toml"), false)
    assert.equal(isAllowedGuiSource("gui/init.js"), false)
    assert.equal(isAllowedGuiSource("lib/v2/index.ts"), false)
    assert.equal(isAllowedGuiSource("index.ts"), false)
    assert.equal(isAllowedGuiSource("gui/../lib/v2/index.ts"), false)
    assert.equal(isAllowedGuiSource("gui/./init.ts"), false)
    assert.equal(isAllowedGuiSource("gui//init.ts"), false)

    const isolated = parseGuiManifest(
        'id = "x"\ncapabilities = ["a", "b"]\nname = Unquoted\n# comment\n',
    ) as Record<string, unknown>
    assert.equal(isolated.id, "x")
    assert.deepEqual(isolated.capabilities, ["a", "b"])
    assert.equal(isolated.name, "Unquoted")
})

test("host imports live only in the GUI composition root", () => {
    const files = runtimeGuiFiles()
    assert.ok(files.includes("gui/init.ts"))
    let initSpecifiers: string[] = []
    for (const file of files) {
        const specifiers = hostSpecifiers(read(file))
        if (file === "gui/init.ts") {
            initSpecifiers = specifiers
            continue
        }
        assert.deepEqual(specifiers, [], `${file} imports a host GUI module`)
    }
    assert.deepEqual([...new Set(initSpecifiers)].sort(), ["@opencode/plugin", "@opencode/ui"])
    const init = read("gui/init.ts")
    assert.ok(init.includes("plugin.defineWindow"))
    assert.ok(init.includes("view.Memo"))
    assert.equal(
        hostSpecifiers(init).some((specifier) => specifier.includes("/gui")),
        false,
    )
})

test("tests never import host GUI modules at runtime", () => {
    const tests = listFiles("tests").filter((file) => /^tests\/gui.*\.test\.ts$/.test(file))
    assert.ok(tests.length > 0)
    for (const file of tests) {
        const source = read(file)
        assert.deepEqual(hostSpecifiers(source), [], `${file} imports a host module`)
    }
    assert.ok(read("tests/gui-init.test.ts").includes("registerHooks"))
})

test("GUI runtime avoids polling timers, server writes, host compaction and DCP aliases", () => {
    for (const file of runtimeGuiFiles()) {
        const source = read(file)
        assert.equal(
            /\b(?:setInterval|setTimeout|setImmediate|requestAnimationFrame)\s*\(/.test(source),
            false,
            file,
        )
        assert.equal(/\bTogglePanel\b/.test(source), false, file)
        assert.equal(/server-write/.test(source), false, file)
        assert.equal(/["']\/dcp["']/.test(source), false, file)
        assert.equal(/["']compact["']/.test(source), false, file)
    }
    const init = read("gui/init.ts")
    assert.ok(init.includes('slash: { name: "dcp-panel" }'))
    assert.ok(init.includes('layout.OpenPanel("main")'))
    assert.equal(init.includes("TogglePanel"), false)
    const rpc = read("gui/rpc.ts")
    assert.ok(rpc.includes('"status" | "snapshot" | "manual"'))
    assert.ok(rpc.includes("RpcAsync"))
})

test("changed runtime and test files contain no coverage ignore pragmas", () => {
    const files = [
        ...runtimeGuiFiles(),
        ...listFiles("tests").filter((file) => /^tests\/gui.*\.test\.ts$/.test(file)),
        "scripts/verify-package.mjs",
        "scripts/cold-install.mjs",
        "scripts/install-local.mjs",
    ]
    for (const file of files) {
        const source = read(file)
        const pragma = new RegExp(
            "(?:c8|istanbul|v8)\\s+ignore|@" + "preserve\\s+coverage|@" + "coverage",
            "i",
        )
        assert.equal(pragma.test(source), false, file)
    }
})

test("README documents Desktop GUI loading, capabilities and panel behavior", () => {
    const readme = read("README.md")
    const flattened = readme.replace(/\s+/g, " ")
    assert.match(readme, /## OpenCode Desktop GUI panel/)
    for (const expected of [
        "./gui-experimental",
        "gui/plugin.toml",
        "contract",
        "1.22",
        "server-rpc",
        "DCP: Open panel",
        "/dcp-panel",
        "OpenPanel",
        "All-time DCP stats",
        "Last updated",
        "Pauses automatic compression nudges for this session. Other automatic pruning may still run.",
        "marked stale",
        "Compress out of band",
        "Outcome unknown",
        "1 to 240",
        "300 seconds",
        "explicit Confirm run",
        "host's own session compact",
        "scripts/install-local.mjs",
        "Quit OpenCode Desktop completely",
        "Cannot find package",
    ]) {
        assert.ok(flattened.includes(expected), `README missing ${expected}`)
    }
    const coldInstall = read("scripts/cold-install.mjs")
    assert.ok(coldInstall.includes("gui/plugin.toml"))
    assert.ok(coldInstall.includes("./gui-experimental"))
    const installLocal = read("scripts/install-local.mjs")
    assert.ok(installLocal.includes("gui/plugin.toml"))
    assert.ok(installLocal.includes("./gui-experimental"))
    const verify = read("scripts/verify-package.mjs")
    assert.ok(verify.includes("isAllowedGuiSource"))
})
