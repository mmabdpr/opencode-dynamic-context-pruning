import assert from "node:assert/strict"
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readlinkSync,
    realpathSync,
    rmSync,
    symlinkSync,
    unlinkSync,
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
    runCli,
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

/**
 * Every test that touches the filesystem runs inside this helper so a failure
 * during setup, install, or assertions still removes its /tmp fixture.
 */
function withTempRoot(run: (tempRoot: string) => void): void {
    const tempRoot = mkdtempSync(path.join(tmpdir(), "dcp-local-install-"))
    try {
        run(tempRoot)
    } finally {
        rmSync(tempRoot, { recursive: true, force: true })
    }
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
    withTempRoot((tempRoot) => {
        // Arrange
        const sourceDir = path.join(tempRoot, "source")
        const targetDir = path.join(tempRoot, "installed")
        mkdirSync(sourceDir)
        writeFixturePackage(sourceDir)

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
    })
})

test("a partial install without gui/plugin.toml cannot resolve the GUI export", () => {
    withTempRoot((tempRoot) => {
        // Arrange: this is the genuine reproduction of the live failure. When
        // the first Desktop GUI load failed, package.json and dist/ were
        // present but gui/plugin.toml was not.
        const sourceDir = path.join(tempRoot, "source")
        const targetDir = path.join(tempRoot, "installed")
        mkdirSync(sourceDir)
        writeFixturePackage(sourceDir)
        installLocal({ sourceDir, targetDir, installDependencies: false, log: () => {} })
        rmSync(path.join(targetDir, "gui", "plugin.toml"))

        // Act
        const resolve = () =>
            createRequire(path.join(targetDir, "package.json")).resolve(GUI_EXPORT)

        // Assert
        assert.throws(resolve, (error: NodeJS.ErrnoException) => {
            assert.equal(error.code, "MODULE_NOT_FOUND")
            assert.match(error.message, /gui[\\/]plugin\.toml/)
            return true
        })
    })
})

test("verification rejects a missing self-link even though self-reference resolves", () => {
    withTempRoot((tempRoot) => {
        // Arrange: createRequire falls back to package self-reference, so
        // removing the node_modules link does not stop the GUI export from
        // resolving.
        const sourceDir = path.join(tempRoot, "source")
        const targetDir = path.join(tempRoot, "installed")
        mkdirSync(sourceDir)
        writeFixturePackage(sourceDir)
        installLocal({ sourceDir, targetDir, installDependencies: false, log: () => {} })
        rmSync(path.join(targetDir, "node_modules"), { recursive: true, force: true })
        const selfReference = createRequire(path.join(targetDir, "package.json")).resolve(
            GUI_EXPORT,
        )
        assert.equal(
            realpathSync(selfReference),
            realpathSync(path.join(targetDir, "gui", "plugin.toml")),
        )

        // Act
        const verify = () => verifyLocalInstall({ directory: targetDir })

        // Assert
        assert.throws(verify, /missing the self-link/)
    })
})

test("verification rejects a self-link that points at the wrong directory", () => {
    withTempRoot((tempRoot) => {
        // Arrange: the live workaround had node_modules/@mmabdpr/opencode-dcp -> ../../..
        const sourceDir = path.join(tempRoot, "source")
        const targetDir = path.join(tempRoot, "installed")
        mkdirSync(sourceDir)
        writeFixturePackage(sourceDir)
        installLocal({ sourceDir, targetDir, installDependencies: false, log: () => {} })
        const linkPath = path.join(targetDir, "node_modules", "@mmabdpr", "opencode-dcp")
        unlinkSync(linkPath)
        symlinkSync("../../..", linkPath, "dir")

        // Act
        const verify = () => verifyLocalInstall({ directory: targetDir })

        // Assert
        assert.throws(verify, /points at \.\.\/\.\.\/\.\., expected \.\.\/\.\./)
    })
})

test("installLocal rejects targets that overlap the source package", () => {
    withTempRoot((tempRoot) => {
        // Arrange
        const sourceDir = path.join(tempRoot, "source")
        mkdirSync(sourceDir)
        writeFixturePackage(sourceDir)
        const install = (targetDir: string) =>
            installLocal({ sourceDir, targetDir, installDependencies: false, log: () => {} })

        // Act and assert: the checkout's own dist/ must survive every rejection.
        assert.throws(() => install(sourceDir), /source and target are the same directory/)
        assert.ok(existsSync(path.join(sourceDir, "dist", "index.js")))

        const alias = path.join(tempRoot, "alias")
        symlinkSync(sourceDir, alias, "dir")
        assert.throws(() => install(alias), /source and target are the same directory/)
        assert.ok(existsSync(path.join(sourceDir, "dist", "index.js")))

        assert.throws(() => install(path.join(sourceDir, "installed")), /inside the source package/)
        assert.ok(existsSync(path.join(sourceDir, "dist", "index.js")))

        assert.throws(() => install(tempRoot), /contains the source package/)
        assert.ok(existsSync(path.join(sourceDir, "gui", "plugin.toml")))
    })
})

test("installLocal rejects an unsafe target before any filesystem write", () => {
    // Arrange: a recording adapter stands in for fs; only realpath is used by
    // the target guard.
    const calls: string[] = []
    const fs = {
        realpathSync: (value: string) => path.resolve(value),
        existsSync: () => {
            calls.push("exists")
            return true
        },
        readFileSync: () => {
            calls.push("read")
            return "{}"
        },
        mkdirSync: () => {
            calls.push("mkdir")
        },
        rmSync: () => {
            calls.push("rm")
        },
        cpSync: () => {
            calls.push("cp")
        },
        lstatSync: () => {
            calls.push("lstat")
        },
        symlinkSync: () => {
            calls.push("symlink")
        },
        unlinkSync: () => {
            calls.push("unlink")
        },
        readlinkSync: () => {
            calls.push("readlink")
        },
    }

    // Act
    const install = () =>
        installLocal({
            sourceDir: "/work/repo",
            targetDir: "/work/repo",
            installDependencies: false,
            log: () => {},
            // The fake only implements the realpath probe the guard uses; the
            // cast is confined to this test double.
            fs: fs as never,
        })

    // Assert
    assert.throws(install, /source and target are the same directory/)
    assert.deepEqual(calls, [])
})

test("verification summarizes a partial install with the installer's missing-package hint", () => {
    withTempRoot((tempRoot) => {
        // Arrange: the quoted "Cannot find package" text below is the
        // installer's own diagnostic, not a captured OpenCode Desktop log. The
        // genuine resolver MODULE_NOT_FOUND reproduction is the test above.
        const sourceDir = path.join(tempRoot, "source")
        const targetDir = path.join(tempRoot, "installed")
        mkdirSync(sourceDir)
        writeFixturePackage(sourceDir)
        installLocal({ sourceDir, targetDir, installDependencies: false, log: () => {} })
        rmSync(path.join(targetDir, "gui", "plugin.toml"))

        // Act
        let thrown: unknown
        try {
            verifyLocalInstall({ directory: targetDir })
        } catch (error) {
            thrown = error
        }

        // Assert
        assert.ok(thrown instanceof Error)
        assert.match(
            thrown.message,
            /Desktop reports this as "Cannot find package '@mmabdpr\/opencode-dcp'"/,
        )
        assert.match(thrown.message, /gui-experimental does not resolve/)
    })
})

test("the installer refuses a source tree without gui/plugin.toml", () => {
    withTempRoot((tempRoot) => {
        // Arrange
        const sourceDir = path.join(tempRoot, "source")
        mkdirSync(sourceDir)
        writeFixturePackage(sourceDir)
        rmSync(path.join(sourceDir, "gui", "plugin.toml"))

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
    })
})

test("verification rejects a hand-renamed installed package name", () => {
    withTempRoot((tempRoot) => {
        // Arrange: the local workaround renamed the installed package to unscoped.
        const sourceDir = path.join(tempRoot, "source")
        const targetDir = path.join(tempRoot, "installed")
        mkdirSync(sourceDir)
        writeFixturePackage(sourceDir)
        installLocal({ sourceDir, targetDir, installDependencies: false, log: () => {} })
        const manifestPath = path.join(targetDir, "package.json")
        const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
        manifest.name = "opencode-dcp"
        writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 4)}\n`)

        // Act
        const verify = () =>
            verifyLocalInstall({ directory: targetDir, expectedName: PACKAGE_NAME })

        // Assert
        assert.throws(
            verify,
            /installed package name is opencode-dcp, expected @mmabdpr\/opencode-dcp/,
        )
    })
})

test("verification rejects a GUI manifest that escapes the package", () => {
    withTempRoot((tempRoot) => {
        // Arrange: an injected resolver stands in for a resolver that follows
        // an export outside the installed directory.
        const sourceDir = path.join(tempRoot, "source")
        const targetDir = path.join(tempRoot, "installed")
        mkdirSync(sourceDir)
        writeFixturePackage(sourceDir)
        installLocal({ sourceDir, targetDir, installDependencies: false, log: () => {} })
        const outside = path.join(tempRoot, "elsewhere", "plugin.toml")
        mkdirSync(path.dirname(outside), { recursive: true })
        writeFileSync(outside, 'id = "dcp"\n')

        // Act
        const verify = () => verifyLocalInstall({ directory: targetDir, resolve: () => outside })

        // Assert
        assert.throws(verify, /resolves outside the installed package/)
    })
})

test("ensureSelfLink replaces a mis-targeted scoped link", () => {
    withTempRoot((tempRoot) => {
        // Arrange: the live install had node_modules/@mmabdpr/opencode-dcp -> ../../..
        const targetDir = path.join(tempRoot, "installed")
        mkdirSync(path.join(targetDir, "node_modules", "@mmabdpr"), { recursive: true })
        const linkPath = path.join(targetDir, "node_modules", "@mmabdpr", "opencode-dcp")
        writeFileSync(
            path.join(targetDir, "package.json"),
            `${JSON.stringify({ name: PACKAGE_NAME })}\n`,
        )
        symlinkSync("../../..", linkPath, "dir")

        // Act
        ensureSelfLink({ directory: targetDir, packageName: PACKAGE_NAME })

        // Assert
        assert.equal(readlinkSync(linkPath), "../..")
    })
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

test("runCli verify-only checks the target without installing", () => {
    // Arrange: every dependency is injected; no real install or verification
    // runs, so the CLI wiring is exercised in-process.
    const verified: Array<{ directory: string; expectedName?: string }> = []
    const messages: string[] = []
    const deps = {
        readPackageManifest: (directory: string) => ({
            manifest: { name: PACKAGE_NAME },
            manifestPath: path.join(directory, "package.json"),
        }),
        verifyLocalInstall: (options: { directory: string; expectedName?: string }) => {
            verified.push(options)
            return {
                packageName: PACKAGE_NAME,
                manifestPath: path.join(options.directory, "gui", "plugin.toml"),
            }
        },
        installLocal: () => {
            throw new Error("installLocal must not run in verify-only mode")
        },
        log: (message: string) => {
            messages.push(message)
        },
    }

    // Act
    const result = runCli(["--verify-only", "--target", "/tmp/dcp-verify-target"], deps)

    // Assert
    assert.equal(verified.length, 1)
    assert.equal(verified[0].directory, path.resolve("/tmp/dcp-verify-target"))
    assert.equal(verified[0].expectedName, PACKAGE_NAME)
    assert.equal(result?.packageName, PACKAGE_NAME)
    assert.deepEqual(messages, [
        `verified ${PACKAGE_NAME}/gui-experimental -> /tmp/dcp-verify-target/gui/plugin.toml`,
    ])
})
