#!/usr/bin/env node
/**
 * Local plugin install for OpenCode Desktop.
 *
 * OpenCode resolves the experimental Desktop GUI as
 * `<package.json name>/gui-experimental` from the plugin directory. A local
 * directory install therefore only loads the GUI when the installed folder is
 * a complete package: `package.json` with the undisturbed scoped name, `dist/`,
 * and `gui/plugin.toml`. When the export target is missing, Bun reports
 * `Cannot find package '<name>'` and caches that negative result for the
 * lifetime of the server process, so a partial install keeps the GUI hidden
 * until OpenCode is fully restarted.
 *
 * This script copies the complete package into the plugin directory, installs
 * the runtime dependencies, writes the scoped self-link
 * `node_modules/@scope/name -> ../..`, checks that the link points at the
 * package root, and verifies that `<name>/gui-experimental` resolves to the
 * installed `gui/plugin.toml`. It never renames the package and refuses to
 * install over the source checkout.
 *
 * Usage:
 *   node scripts/install-local.mjs [--source <repo>] [--target <dir>] [--no-deps]
 *   node scripts/install-local.mjs --verify-only [--target <dir>]
 */

import { execFileSync } from "node:child_process"
import {
    cpSync,
    existsSync,
    lstatSync,
    mkdirSync,
    readFileSync,
    readlinkSync,
    realpathSync,
    rmSync,
    symlinkSync,
    unlinkSync,
} from "node:fs"
import { createRequire } from "node:module"
import { homedir } from "node:os"
import path from "node:path"
import process from "node:process"
import { fileURLToPath } from "node:url"

export const GUI_EXPORT_SUBPATH = "./gui-experimental"
export const GUI_MANIFEST_PATH = "gui/plugin.toml"
export const GUI_ENTRY_PATH = "gui/init.ts"

/** Package files a local install must contain. `node_modules` is not copied. */
export const LOCAL_INSTALL_FILES = ["package.json", "README.md", "LICENSE", "dist", "gui"]

/** Package-owned directories replaced on every install. */
const REPLACED_DIRECTORIES = ["dist", "gui"]

const modulePath = fileURLToPath(import.meta.url)
const repoRoot = path.dirname(path.dirname(modulePath))

/** Default filesystem adapter. Tests may inject a recording or in-memory one. */
const nodeFs = Object.freeze({
    cpSync,
    existsSync,
    lstatSync,
    mkdirSync,
    readFileSync,
    readlinkSync,
    realpathSync,
    rmSync,
    symlinkSync,
    unlinkSync,
})

/**
 * Relative target for a package self-link inside `<install>/node_modules`.
 * A scoped name sits two levels deep (`@scope/name`), so it needs `../..`;
 * an unscoped name needs `..`.
 */
export function selfLinkTarget(packageName) {
    const segments = packageName.split("/").filter((segment) => segment.length > 0)
    if (segments.length === 0) {
        throw new Error("package name must not be empty")
    }
    return segments.map(() => "..").join("/")
}

/**
 * Read and validate the package.json that describes the install.
 */
export function readPackageManifest(directory, readFile = readFileSync) {
    const manifestPath = path.join(directory, "package.json")
    let manifest
    try {
        manifest = JSON.parse(readFile(manifestPath, "utf8"))
    } catch (error) {
        throw new Error(
            `cannot read ${manifestPath}: ${error instanceof Error ? error.message : error}`,
        )
    }
    if (typeof manifest.name !== "string" || manifest.name.length === 0) {
        throw new Error(`${manifestPath} does not declare a package name`)
    }
    const exportTarget = manifest.exports?.[GUI_EXPORT_SUBPATH]
    if (exportTarget !== `./${GUI_MANIFEST_PATH}`) {
        throw new Error(
            `${manifestPath} must export ${GUI_EXPORT_SUBPATH} as ./${GUI_MANIFEST_PATH}, found ${JSON.stringify(exportTarget)}`,
        )
    }
    return { manifest, manifestPath }
}

/**
 * Fail before touching the target when the source tree cannot produce a
 * complete install. The GUI target is checked explicitly: a build that omits
 * `gui/plugin.toml` is the exact shape that breaks Desktop resolution.
 */
export function assertInstallSource(sourceDir, exists = existsSync, readFile = readFileSync) {
    for (const relativePath of [...LOCAL_INSTALL_FILES, GUI_MANIFEST_PATH, GUI_ENTRY_PATH]) {
        if (!exists(path.join(sourceDir, relativePath))) {
            throw new Error(
                `install source ${sourceDir} is missing ${relativePath}; build the package and keep gui/ in place before installing`,
            )
        }
    }
    const { manifest } = readPackageManifest(sourceDir, readFile)
    return manifest
}

/**
 * Create `<install>/node_modules/<name> -> ../..` (or `..` for an unscoped
 * name). The link makes the package resolvable by its own name from the
 * install directory even for resolvers that do not implement package
 * self-reference.
 */
export function ensureSelfLink({
    directory,
    packageName,
    mkdir = mkdirSync,
    symlink = symlinkSync,
    lstat = lstatSync,
    unlink = unlinkSync,
    readlink = readlinkSync,
}) {
    const linkPath = path.join(directory, "node_modules", ...packageName.split("/"))
    const target = selfLinkTarget(packageName)
    const stats = lstat(linkPath, { throwIfNoEntry: false })
    if (stats) {
        if (stats.isSymbolicLink() && readlink(linkPath) === target) {
            return linkPath
        }
        if (!stats.isSymbolicLink()) {
            throw new Error(
                `${linkPath} already exists and is not a symlink; remove it and rerun the installer`,
            )
        }
        unlink(linkPath)
    }
    mkdir(path.dirname(linkPath), { recursive: true })
    symlink(target, linkPath, "dir")
    return linkPath
}

/**
 * Require the installed `node_modules/<name> -> selfLinkTarget(name)` link to
 * exist and point at the package root. Resolution through `createRequire` can
 * fall back to package self-reference and succeed even when that link is
 * missing or wrong, so the link itself has to be verified.
 */
export function assertSelfLink({
    directory,
    packageName,
    lstat = lstatSync,
    readlink = readlinkSync,
}) {
    const linkPath = path.join(directory, "node_modules", ...packageName.split("/"))
    const target = selfLinkTarget(packageName)
    const stats = lstat(linkPath, { throwIfNoEntry: false })
    if (!stats) {
        throw new Error(
            `installed package is missing the self-link ${linkPath} -> ${target}; run node scripts/install-local.mjs instead of copying files`,
        )
    }
    if (!stats.isSymbolicLink()) {
        throw new Error(
            `${linkPath} exists but is not a symlink; remove it and run node scripts/install-local.mjs`,
        )
    }
    const actual = readlink(linkPath)
    if (actual !== target) {
        throw new Error(
            `${linkPath} points at ${actual}, expected ${target}; the package self-reference can resolve without the link, so a wrong link is not a valid install`,
        )
    }
}

/**
 * Resolve the GUI export from the installed directory exactly as the host
 * does, then confirm the manifest stays inside the installed package.
 *
 * @param {{
 *   directory: string,
 *   expectedName?: string,
 *   resolve?: (specifier: string) => string,
 *   readFile?: (filePath: string, encoding: "utf8") => string,
 *   realpath?: (value: string) => string,
 *   lstat?: (value: string, options: { throwIfNoEntry: boolean }) => import("node:fs").Stats | undefined,
 *   readlink?: (value: string) => string,
 * }} options
 */
export function verifyLocalInstall({
    directory,
    expectedName = undefined,
    resolve = undefined,
    readFile = readFileSync,
    realpath = realpathSync,
    lstat = lstatSync,
    readlink = readlinkSync,
}) {
    const { manifest } = readPackageManifest(directory, readFile)
    if (expectedName !== undefined && manifest.name !== expectedName) {
        throw new Error(
            `installed package name is ${manifest.name}, expected ${expectedName}; reinstall from the source package instead of renaming package.json`,
        )
    }
    assertSelfLink({ directory, packageName: manifest.name, lstat, readlink })
    const resolver = resolve ?? createRequire(path.join(directory, "package.json")).resolve
    let resolved
    try {
        resolved = resolver(`${manifest.name}/gui-experimental`)
    } catch (error) {
        throw new Error(
            `${manifest.name}/gui-experimental does not resolve from ${directory}: ${error instanceof Error ? error.message : error}. Desktop reports this as "Cannot find package '${manifest.name}'" and ignores the GUI.`,
        )
    }
    const realDirectory = realpath(directory)
    const realManifest = realpath(resolved)
    const relative = path.relative(realDirectory, realManifest)
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
        throw new Error(`${resolved} resolves outside the installed package ${realDirectory}`)
    }
    if (path.basename(realManifest) !== "plugin.toml") {
        throw new Error(
            `${GUI_EXPORT_SUBPATH} resolved to ${realManifest}, expected gui/plugin.toml`,
        )
    }
    return { packageName: manifest.name, manifestPath: realManifest }
}

/**
 * Resolve a path for comparison even when the leaf does not exist yet: resolve
 * the nearest existing ancestor through `realpath` and append the rest. This
 * keeps `/var` vs `/private/var` and symlinked parents comparable on macOS.
 */
function resolveComparablePath(value, realpath) {
    let current = path.resolve(value)
    const remainder = []
    while (true) {
        try {
            return path.join(realpath(current), ...remainder.reverse())
        } catch {
            const parent = path.dirname(current)
            if (parent === current) {
                return path.resolve(value)
            }
            remainder.push(path.basename(current))
            current = parent
        }
    }
}

function isPathWithin(parent, candidate) {
    const relative = path.relative(parent, candidate)
    return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))
}

/**
 * Reject a target that is the source itself, inside the source, or a parent of
 * the source. The installer replaces `dist` and `gui` in the target before it
 * verifies the copy, so touching the checkout's own build would destroy it.
 */
export function assertDistinctInstallTargets({ sourceDir, targetDir, realpath = realpathSync }) {
    const source = resolveComparablePath(sourceDir, realpath)
    const target = resolveComparablePath(targetDir, realpath)
    if (source === target) {
        throw new Error(
            `install source and target are the same directory (${source}); point --target at a separate plugin directory`,
        )
    }
    if (isPathWithin(source, target)) {
        throw new Error(
            `install target ${target} is inside the source package ${source}; point --target at a separate plugin directory`,
        )
    }
    if (isPathWithin(target, source)) {
        throw new Error(
            `install target ${target} contains the source package ${source}; point --target at a separate plugin directory`,
        )
    }
}

/**
 * Copy the complete package, install runtime dependencies, and verify the GUI
 * export. The target never has to be edited by hand.
 */
export function installLocal({
    sourceDir,
    targetDir,
    installDependencies = true,
    exec = execFileSync,
    log = console.log,
    fs = nodeFs,
}) {
    assertDistinctInstallTargets({ sourceDir, targetDir, realpath: fs.realpathSync })
    const sourceManifest = assertInstallSource(sourceDir, fs.existsSync, fs.readFileSync)
    fs.mkdirSync(targetDir, { recursive: true })
    for (const relativePath of REPLACED_DIRECTORIES) {
        fs.rmSync(path.join(targetDir, relativePath), { recursive: true, force: true })
    }
    for (const relativePath of LOCAL_INSTALL_FILES) {
        fs.cpSync(path.join(sourceDir, relativePath), path.join(targetDir, relativePath), {
            recursive: true,
        })
    }
    if (installDependencies) {
        exec("npm", ["install", "--omit=dev", "--legacy-peer-deps"], {
            cwd: targetDir,
            stdio: "inherit",
        })
    }
    ensureSelfLink({
        directory: targetDir,
        packageName: sourceManifest.name,
        mkdir: fs.mkdirSync,
        symlink: fs.symlinkSync,
        lstat: fs.lstatSync,
        unlink: fs.unlinkSync,
        readlink: fs.readlinkSync,
    })
    const verified = verifyLocalInstall({
        directory: targetDir,
        expectedName: sourceManifest.name,
        readFile: fs.readFileSync,
        realpath: fs.realpathSync,
        lstat: fs.lstatSync,
        readlink: fs.readlinkSync,
    })
    log(`installed ${verified.packageName} into ${targetDir}`)
    log(`verified ${verified.packageName}/gui-experimental -> ${verified.manifestPath}`)
    log("Quit OpenCode Desktop completely and reopen it; /reload is not enough after an install.")
    return verified
}

export function defaultTargetDir(env = process.env, home = homedir()) {
    if (env.OPENCODE_PLUGIN_DIR) {
        return path.resolve(env.OPENCODE_PLUGIN_DIR)
    }
    const configHome = env.XDG_CONFIG_HOME || path.join(home, ".config")
    return path.join(configHome, "opencode", "plugins", "opencode-dcp")
}

export function parseArgs(argv) {
    const options = {
        sourceDir: repoRoot,
        targetDir: defaultTargetDir(),
        installDependencies: true,
        verifyOnly: false,
    }
    for (let index = 0; index < argv.length; index++) {
        const argument = argv[index]
        if (argument === "--verify-only") {
            options.verifyOnly = true
            continue
        }
        if (argument === "--no-deps") {
            options.installDependencies = false
            continue
        }
        if (argument === "--source" || argument === "--target") {
            const value = argv[index + 1]
            if (!value) {
                throw new Error(`${argument} requires a directory`)
            }
            options[argument === "--source" ? "sourceDir" : "targetDir"] = path.resolve(value)
            index++
            continue
        }
        throw new Error(`unknown argument: ${argument}`)
    }
    return options
}

export function isEntryPoint(argv1, moduleUrl = import.meta.url) {
    if (!argv1) {
        return false
    }
    return path.resolve(argv1) === path.resolve(fileURLToPath(moduleUrl))
}

/**
 * CLI entry point. Dependencies are injectable so the verify-only path can be
 * tested without a real install.
 */
export function runCli(argv, deps = {}) {
    const parse = deps.parseArgs ?? parseArgs
    const readManifest = deps.readPackageManifest ?? readPackageManifest
    const verify = deps.verifyLocalInstall ?? verifyLocalInstall
    const install = deps.installLocal ?? installLocal
    const log = deps.log ?? console.log
    const options = parse(argv)
    if (options.verifyOnly) {
        const { manifest } = readManifest(options.sourceDir)
        const verified = verify({
            directory: options.targetDir,
            expectedName: manifest.name,
        })
        log(`verified ${verified.packageName}/gui-experimental -> ${verified.manifestPath}`)
        return verified
    }
    return install(options)
}

if (isEntryPoint(process.argv[1])) {
    try {
        runCli(process.argv.slice(2))
    } catch (error) {
        console.error(`local install failed: ${error instanceof Error ? error.message : error}`)
        process.exitCode = 1
    }
}
