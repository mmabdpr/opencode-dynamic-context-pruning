import assert from "node:assert/strict"
import {
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readlinkSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"

import {
    GUI_EXPORT_SUBPATH,
    ensureSelfLink,
    installLocal,
    parseArgs,
    selfLinkTarget,
    verifyLocalInstall,
} from "../scripts/install-local.mjs"

const PACKAGE_NAME = "@mmabdpr/opencode-dcp"
const GUI_EXPORT = `${PACKAGE_NAME}/gui-experimental`

function writeFixturePackage(root: string): void {
    mkdirSync(path.join(root, "dist"), { recursive: true })
    mkdirSync(path.join(root, "gui"), { recursive: true })
    writeFileSync(
        path.join(root, "package.json"),
        `${JSON.stringify(
            {
                name: PACKAGE_NAME,
                version: "4.0.0",
                type: "module",
                exports: {
                    ".": { import: "./dist/index.js" },
                    "./gui-experimental": "./gui/plugin.toml",
                },
            },
            null,
            4,
        )}\n`,
    )
    writeFileSync(path.join(root, "dist", "index.js"), "export default {}\n")
    writeFileSync(path.join(root, "gui", "init.ts"), "export default {}\n")
    writeFileSync(
        path.join(root, "gui", "plugin.toml"),
        [
            'id = "dcp"',
            'name = "DCP"',
            'version = "4.0.0"',
            'contract = "1.22"',
            'entry = "init.ts"',
            'capabilities = ["server-rpc"]',
            "",
        ].join("\n"),
    )
    writeFileSync(path.join(root, "README.md"), "# fixture\n")
    writeFileSync(path.join(root, "LICENSE"), "AGPL-3.0-or-later\n")
}

function makeTempDir(): string {
    return mkdtempSync(path.join(tmpdir(), "dcp-local-install-"))
}

test("selfLinkTarget points the scoped install link at the package root", () => {
    // Arrange: a scoped name lives two levels under node_modules; the live
    // defect used ../../.. and pointed at the plugins directory instead.
    const root = "/config/opencode/plugins/opencode-dcp"

    // Act
    const target = selfLinkTarget(PACKAGE_NAME)

    // Assert
    assert.equal(target, "../..")
    assert.equal(path.resolve(root, "node_modules", "@mmabdpr", target), root)
    assert.notEqual(path.resolve(root, "node_modules", "@mmabdpr", "../../.."), root)
    assert.equal(selfLinkTarget("opencode-dcp"), "..")
})

test("a prepared local install resolves the scoped gui-experimental export", () => {
    // Arrange
    const tempRoot = makeTempDir()
    const sourceDir = path.join(tempRoot, "source")
    const targetDir = path.join(tempRoot, "installed")
    mkdirSync(sourceDir)
    writeFixturePackage(sourceDir)

    try {
        // Act
        const result = installLocal({
            sourceDir,
            targetDir,
            installDependencies: false,
            log: () => {},
        })

        // Assert
        assert.equal(result.packageName, PACKAGE_NAME)
        assert.equal(
            realpathSync(result.manifestPath),
            realpathSync(path.join(targetDir, "gui", "plugin.toml")),
        )
        const installed = JSON.parse(readFileSync(path.join(targetDir, "package.json"), "utf8"))
        assert.equal(installed.name, PACKAGE_NAME)
        assert.equal(installed.exports[GUI_EXPORT_SUBPATH], "./gui/plugin.toml")
        assert.equal(
            realpathSync(createRequire(path.join(targetDir, "package.json")).resolve(GUI_EXPORT)),
            realpathSync(path.join(targetDir, "gui", "plugin.toml")),
        )
        assert.equal(
            readlinkSync(path.join(targetDir, "node_modules", "@mmabdpr", "opencode-dcp")),
            "../..",
        )
    } finally {
        rmSync(tempRoot, { recursive: true, force: true })
    }
})

test("a partial install without gui/plugin.toml cannot resolve the GUI export", () => {
    // Arrange: this is the state of the live install when the first Desktop GUI
    // load failed: package.json and dist/ were present, gui/plugin.toml was not.
    const tempRoot = makeTempDir()
    const sourceDir = path.join(tempRoot, "source")
    const targetDir = path.join(tempRoot, "installed")
    mkdirSync(sourceDir)
    writeFixturePackage(sourceDir)
    installLocal({ sourceDir, targetDir, installDependencies: false, log: () => {} })
    rmSync(path.join(targetDir, "gui", "plugin.toml"))

    try {
        // Act
        const resolve = () =>
            createRequire(path.join(targetDir, "package.json")).resolve(GUI_EXPORT)

        // Assert
        assert.throws(resolve, (error: NodeJS.ErrnoException) => {
            assert.equal(error.code, "MODULE_NOT_FOUND")
            assert.match(error.message, /gui[\\/]plugin\.toml/)
            return true
        })
    } finally {
        rmSync(tempRoot, { recursive: true, force: true })
    }
})

test("verification reports a partial install as the Desktop missing-package failure", () => {
    // Arrange
    const tempRoot = makeTempDir()
    const sourceDir = path.join(tempRoot, "source")
    const targetDir = path.join(tempRoot, "installed")
    mkdirSync(sourceDir)
    writeFixturePackage(sourceDir)
    installLocal({ sourceDir, targetDir, installDependencies: false, log: () => {} })
    rmSync(path.join(targetDir, "gui", "plugin.toml"))

    try {
        // Act
        let thrown: unknown
        try {
            verifyLocalInstall({ directory: targetDir })
        } catch (error) {
            thrown = error
        }

        // Assert
        assert.ok(thrown instanceof Error)
        assert.match(thrown.message, /Cannot find package '@mmabdpr\/opencode-dcp'/)
        assert.match(thrown.message, /gui-experimental does not resolve/)
    } finally {
        rmSync(tempRoot, { recursive: true, force: true })
    }
})

test("the installer refuses a source tree without gui/plugin.toml", () => {
    // Arrange
    const tempRoot = makeTempDir()
    const sourceDir = path.join(tempRoot, "source")
    mkdirSync(sourceDir)
    writeFixturePackage(sourceDir)
    rmSync(path.join(sourceDir, "gui", "plugin.toml"))

    try {
        // Act
        const install = () =>
            installLocal({
                sourceDir,
                targetDir: path.join(tempRoot, "installed"),
                installDependencies: false,
                log: () => {},
            })

        // Assert
        assert.throws(install, /missing gui\/plugin\.toml/)
    } finally {
        rmSync(tempRoot, { recursive: true, force: true })
    }
})

test("verification rejects a hand-renamed installed package name", () => {
    // Arrange: the local workaround renamed the installed package to unscoped.
    const tempRoot = makeTempDir()
    const sourceDir = path.join(tempRoot, "source")
    const targetDir = path.join(tempRoot, "installed")
    mkdirSync(sourceDir)
    writeFixturePackage(sourceDir)
    installLocal({ sourceDir, targetDir, installDependencies: false, log: () => {} })
    const manifestPath = path.join(targetDir, "package.json")
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
    manifest.name = "opencode-dcp"
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 4)}\n`)

    try {
        // Act
        const verify = () =>
            verifyLocalInstall({ directory: targetDir, expectedName: PACKAGE_NAME })

        // Assert
        assert.throws(
            verify,
            /installed package name is opencode-dcp, expected @mmabdpr\/opencode-dcp/,
        )
    } finally {
        rmSync(tempRoot, { recursive: true, force: true })
    }
})

test("verification rejects a GUI manifest that escapes the package", () => {
    // Arrange: an injected resolver stands in for a resolver that follows an
    // export outside the installed directory.
    const tempRoot = makeTempDir()
    const sourceDir = path.join(tempRoot, "source")
    const targetDir = path.join(tempRoot, "installed")
    mkdirSync(sourceDir)
    writeFixturePackage(sourceDir)
    installLocal({ sourceDir, targetDir, installDependencies: false, log: () => {} })
    const outside = path.join(tempRoot, "elsewhere", "plugin.toml")
    mkdirSync(path.dirname(outside), { recursive: true })
    writeFileSync(outside, 'id = "dcp"\n')

    try {
        // Act
        const verify = () => verifyLocalInstall({ directory: targetDir, resolve: () => outside })

        // Assert
        assert.throws(verify, /resolves outside the installed package/)
    } finally {
        rmSync(tempRoot, { recursive: true, force: true })
    }
})

test("ensureSelfLink replaces a mis-targeted scoped link", () => {
    // Arrange: the live install had node_modules/@mmabdpr/opencode-dcp -> ../../..
    const tempRoot = makeTempDir()
    const targetDir = path.join(tempRoot, "installed")
    mkdirSync(path.join(targetDir, "node_modules", "@mmabdpr"), { recursive: true })
    const linkPath = path.join(targetDir, "node_modules", "@mmabdpr", "opencode-dcp")
    writeFileSync(
        path.join(targetDir, "package.json"),
        `${JSON.stringify({ name: PACKAGE_NAME })}\n`,
    )
    symlinkSync("../../..", linkPath, "dir")

    try {
        // Act
        ensureSelfLink({ directory: targetDir, packageName: PACKAGE_NAME })

        // Assert
        assert.equal(readlinkSync(linkPath), "../..")
    } finally {
        rmSync(tempRoot, { recursive: true, force: true })
    }
})

test("parseArgs selects verify-only and no-deps modes", () => {
    // Arrange
    const argv = ["--verify-only", "--target", "/tmp/dcp-install", "--no-deps"]

    // Act
    const options = parseArgs(argv)

    // Assert
    assert.equal(options.verifyOnly, true)
    assert.equal(options.installDependencies, false)
    assert.equal(options.targetDir, path.resolve("/tmp/dcp-install"))
})
