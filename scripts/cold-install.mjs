#!/usr/bin/env node
/**
 * Cold-install smoke test for the published package.
 *
 * Packs the repository, installs the tarball into a fresh project with npm,
 * then resolves and loads the plugin and TUI exports and runs the CLI from the
 * installed package. Nothing is symlinked from the repository except the
 * `@opencode/plugin` peer, which the host supplies in production: the tarball
 * install resolves the package's own dependencies from npm, while the peer
 * comes from the lock-pinned repository install instead of floating to
 * whatever version the registry currently serves.
 */

import { execFileSync } from "node:child_process"
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import process from "node:process"
import { fileURLToPath } from "node:url"

const PACKAGE_NAME = "@mmabdpr/opencode-dcp"
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

// Declarations ship for the three public entries only. Any other `.d.ts` path
// with a directory component is a mirror of the internal source tree (for
// example `dist/lib/**`) leaking back into the package.
const publicDeclarationPaths = new Set(["dist/index.d.ts", "dist/tui.d.ts", "dist/cli/main.d.ts"])
const internalDeclarationPattern = /^dist\/(?!cli\/main\.d\.ts$)[^/]+\/.+\.d\.ts$/
const guiManifestPath = "gui/plugin.toml"
const guiEntryPath = "gui/init.ts"

function fail(message) {
    console.error(`cold-install smoke failed: ${message}`)
    process.exit(1)
}

function npm(args, options) {
    return execFileSync("npm", args, {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        ...options,
    })
}

function runNode(args, options) {
    return execFileSync(process.execPath, args, {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        ...options,
    })
}

const tmpRoot = mkdtempSync(path.join(tmpdir(), "dcp-cold-install-"))
try {
    const packOutput = npm(["pack", "--json", "--pack-destination", tmpRoot], { cwd: root })
    const packed = Object.values(JSON.parse(packOutput))[0]
    if (!packed?.filename) {
        fail("npm pack --json did not report a tarball filename")
    }
    const packedPaths = (packed.files ?? []).map((file) => file.path)
    for (const required of publicDeclarationPaths) {
        if (!packedPaths.includes(required)) {
            fail(`packed tarball is missing the public declaration ${required}`)
        }
    }
    for (const required of [guiManifestPath, guiEntryPath]) {
        if (!packedPaths.includes(required)) {
            fail(`packed tarball is missing the experimental GUI file ${required}`)
        }
    }
    const leakedDeclaration = packedPaths.find((filePath) =>
        internalDeclarationPattern.test(filePath),
    )
    if (leakedDeclaration) {
        fail(`packed tarball ships an internal declaration tree entry: ${leakedDeclaration}`)
    }
    const tarballPath = path.join(tmpRoot, packed.filename)

    const appDir = path.join(tmpRoot, "app")
    mkdirSync(appDir)
    writeFileSync(
        path.join(appDir, "package.json"),
        `${JSON.stringify(
            {
                name: "dcp-cold-install-smoke",
                version: "0.0.0",
                private: true,
                type: "module",
            },
            null,
            4,
        )}\n`,
    )

    // `--legacy-peer-deps` skips peer auto-install, so npm never resolves the
    // `@opencode/plugin` peer from the registry: the version is whatever the
    // host supplies, the same policy the repository install uses. Below, the
    // peer is provided from the repository's lock-pinned install instead.
    npm(
        [
            "install",
            tarballPath,
            "--ignore-scripts",
            "--no-audit",
            "--no-fund",
            "--prefer-offline",
            "--legacy-peer-deps",
        ],
        { cwd: appDir },
    )

    const peerDir = path.join(appDir, "node_modules", "@opencode", "plugin")
    if (existsSync(peerDir)) {
        fail(
            "cold install auto-resolved the @opencode/plugin peer from the registry; the smoke must not depend on the peer floating",
        )
    }

    // The plugin host supplies the peer in production. Provide the exact copy
    // the repository lockfile installed so the smoke is deterministic and
    // needs no registry access for the peer.
    const peerSource = path.join(root, "node_modules", "@opencode", "plugin")
    if (!existsSync(peerSource)) {
        fail(`repository peer install is missing: ${peerSource}`)
    }
    mkdirSync(path.dirname(peerDir), { recursive: true })
    symlinkSync(peerSource, peerDir, "dir")

    const installedDir = path.join(appDir, "node_modules", ...PACKAGE_NAME.split("/"))
    const installedManifestPath = path.join(installedDir, "package.json")
    if (!existsSync(installedManifestPath)) {
        fail(`npm install did not create ${installedManifestPath}`)
    }

    const installed = JSON.parse(readFileSync(installedManifestPath, "utf8"))
    if (installed.name !== PACKAGE_NAME) {
        fail(`installed package name is ${installed.name}, expected ${PACKAGE_NAME}`)
    }
    if (installed.version !== packed.version) {
        fail(`installed version ${installed.version} does not match packed ${packed.version}`)
    }

    const installedGuiManifestPath = path.join(installedDir, guiManifestPath)
    const installedGuiEntryPath = path.join(installedDir, guiEntryPath)
    if (!existsSync(installedGuiManifestPath) || !existsSync(installedGuiEntryPath)) {
        fail("installed package is missing the experimental GUI manifest or entry")
    }
    if (installed.exports?.["./gui-experimental"] !== "./gui/plugin.toml") {
        fail(
            `installed package ./gui-experimental export is ${JSON.stringify(installed.exports?.["./gui-experimental"])}`,
        )
    }
    const installedGuiManifest = readFileSync(installedGuiManifestPath, "utf8")
    if (!/^\s*id\s*=\s*"dcp"\s*$/m.test(installedGuiManifest)) {
        fail("installed GUI manifest does not declare id dcp")
    }
    if (!/^\s*capabilities\s*=\s*\[\s*"server-rpc"\s*\]\s*$/m.test(installedGuiManifest)) {
        fail("installed GUI manifest does not declare server-rpc only")
    }

    const probe = `
const plugin = await import(${JSON.stringify(PACKAGE_NAME)})
if (!plugin.default || typeof plugin.default !== "object") {
    throw new Error("plugin entry has no default export object")
}
const tui = await import(${JSON.stringify(`${PACKAGE_NAME}/tui`)})
if (!tui.default || typeof tui.default !== "object") {
    throw new Error("TUI entry has no default export object")
}
if (tui.default.id !== "opencode-dcp") {
    throw new Error(\`TUI entry id is \${JSON.stringify(tui.default.id)}, expected "opencode-dcp"\`)
}
if (typeof tui.default.setup !== "function") {
    throw new Error("TUI entry default export has no setup function")
}
const pluginUrl = import.meta.resolve(${JSON.stringify(PACKAGE_NAME)})
const tuiUrl = import.meta.resolve(${JSON.stringify(`${PACKAGE_NAME}/tui`)})
const guiManifestUrl = import.meta.resolve(${JSON.stringify(`${PACKAGE_NAME}/gui-experimental`)})
if (!pluginUrl.endsWith("/dist/index.js")) {
    throw new Error(\`plugin entry resolved to \${pluginUrl}\`)
}
if (!tuiUrl.endsWith("/dist/tui.js")) {
    throw new Error(\`TUI entry resolved to \${tuiUrl}\`)
}
if (!guiManifestUrl.endsWith("/gui/plugin.toml")) {
    throw new Error(\`experimental GUI export resolved to \${guiManifestUrl}\`)
}
console.log(pluginUrl)
console.log(tuiUrl)
console.log(guiManifestUrl)
`
    let resolved
    try {
        resolved = runNode(["--input-type=module", "--eval", probe], { cwd: appDir })
    } catch (error) {
        const detail =
            typeof error?.stderr === "string" && error.stderr.trim().length > 0
                ? error.stderr.trim()
                : String(error?.message ?? error)
        fail(`packed plugin, TUI and GUI entries failed to load: ${detail}`)
    }
    const [pluginUrl, tuiUrl, guiManifestUrl] = resolved.trim().split("\n")
    console.log(`plugin entry resolved: ${pluginUrl}`)
    console.log(`tui entry resolved: ${tuiUrl}`)
    console.log(`experimental GUI export resolved: ${guiManifestUrl}`)

    const binTarget = installed.bin?.["dcp-compress"]
    if (typeof binTarget !== "string") {
        fail("installed package has no dcp-compress bin mapping")
    }
    const binPath = path.join(installedDir, binTarget)
    if (!existsSync(binPath)) {
        fail(`installed bin target is missing: ${binTarget}`)
    }

    const home = path.join(tmpRoot, "home")
    mkdirSync(home)
    const env = {
        ...process.env,
        HOME: home,
        XDG_CONFIG_HOME: path.join(home, ".config"),
        XDG_STATE_HOME: path.join(home, ".local", "state"),
    }
    for (const name of [
        "OPENCODE_CONFIG_DIR",
        "OPENCODE_SERVER_URL",
        "OPENCODE_SERVER_USERNAME",
        "OPENCODE_SERVER_PASSWORD",
    ]) {
        delete env[name]
    }

    const help = runNode([binPath, "--help"], { cwd: appDir, env })
    if (!help.includes("Usage: dcp <session-id>")) {
        fail("installed dcp-compress --help did not print the usage banner")
    }

    console.log(`cold install passed for ${PACKAGE_NAME}@${installed.version}`)
} finally {
    rmSync(tmpRoot, { recursive: true, force: true })
}
