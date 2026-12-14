#!/usr/bin/env node
/**
 * Cold-install smoke test for the published package.
 *
 * Packs the repository, installs the tarball into a fresh project with npm,
 * then resolves and loads the plugin and TUI exports and runs the CLI from the
 * installed package. Unlike `verify-package.mjs`, nothing is symlinked from the
 * repository: this is the dependency graph an npm consumer receives.
 */

import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import process from "node:process"
import { fileURLToPath } from "node:url"

const PACKAGE_NAME = "@tarquinen/opencode-dcp"
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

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
    const [packed] = Object.values(JSON.parse(packOutput))
    if (!packed?.filename) {
        fail("npm pack --json did not report a tarball filename")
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

    npm(
        ["install", tarballPath, "--ignore-scripts", "--no-audit", "--no-fund", "--prefer-offline"],
        { cwd: appDir },
    )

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
if (!pluginUrl.endsWith("/dist/index.js")) {
    throw new Error(\`plugin entry resolved to \${pluginUrl}\`)
}
if (!tuiUrl.endsWith("/dist/tui.js")) {
    throw new Error(\`TUI entry resolved to \${tuiUrl}\`)
}
console.log(pluginUrl)
console.log(tuiUrl)
`
    let resolved
    try {
        resolved = runNode(["--input-type=module", "--eval", probe], { cwd: appDir })
    } catch (error) {
        const detail =
            typeof error?.stderr === "string" && error.stderr.trim().length > 0
                ? error.stderr.trim()
                : String(error?.message ?? error)
        fail(`packed plugin and TUI entries failed to load: ${detail}`)
    }
    const [pluginUrl, tuiUrl] = resolved.trim().split("\n")
    console.log(`plugin entry resolved: ${pluginUrl}`)
    console.log(`tui entry resolved: ${tuiUrl}`)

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
