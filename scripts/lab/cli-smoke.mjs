#!/usr/bin/env node
/**
 * Host orchestrator for the live CLI sandbox smoke.
 *
 * It prepares the packed plugin and either runs the in-container runner against
 * a real OpenCode 2 server, or (when DCP_SMOKE_OPENCODE_BIN is set) runs the
 * same runner directly on the host against that binary. The runner itself is
 * `tests/lab/cli-smoke.mjs`; it starts a real server in an isolated HOME/XDG
 * tree with a mock local provider and proves exit 0 + exit 5 lock behavior.
 *
 * Exact commands:
 *   # One-time V2 lab image (matches scripts/lab.mjs):
 *   docker build -t dcp-lab:2.0.4 tests/lab
 *
 *   # Real server inside Docker (recommended):
 *   node scripts/lab/cli-smoke.mjs
 *
 *   # Real server on the host, explicit binary (no Docker):
 *   DCP_SMOKE_OPENCODE_BIN=/absolute/path/to/opencode2 node scripts/lab/cli-smoke.mjs --host
 *
 *   # Reuse an existing build:
 *   node scripts/lab/cli-smoke.mjs --built
 *
 * Options:
 *   --built            Do not rebuild; require dist/cli/main.js
 *   --host             Run the runner directly on this machine
 *   --image <tag>      Docker image tag (default dcp-lab:2.0.4)
 *   --keep             Keep the temporary artifacts/root for inspection
 *   -h, --help         Show this help
 *
 * Exit codes: 0 proof passed, 1 harness failure, 2 prerequisites missing (SKIP).
 */

import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readdirSync, rmSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const runner = join(repo, "tests/lab/cli-smoke.mjs")

const args = process.argv.slice(2)
const help = args.includes("--help") || args.includes("-h")
const useHost = args.includes("--host")
const built = args.includes("--built")
const keep = args.includes("--keep")
const imageIndex = args.indexOf("--image")
const image = imageIndex === -1 ? "dcp-lab:2.0.4" : args[imageIndex + 1]

if (help) {
    console.log(
        [
            "Usage: node scripts/lab/cli-smoke.mjs [--host] [--built] [--image TAG] [--keep]",
            "",
            "Starts a real OpenCode server with the packed DCP plugin and proves:",
            "  - the thin CLI exits 0 and writes at least one compression block;",
            "  - a second CLI invocation while the per-session lock is held exits 5",
            "    with the generic already-running message and creates no second lock.",
            "",
            "Docker path (recommended):",
            "  docker build -t dcp-lab:2.0.4 tests/lab",
            "  node scripts/lab/cli-smoke.mjs",
            "",
            "Host path (no Docker):",
            "  DCP_SMOKE_OPENCODE_BIN=/absolute/path/to/opencode2 node scripts/lab/cli-smoke.mjs --host",
            "",
            "The offline deterministic fallback is:",
            "  npm run build && node --import tsx tests/lab/cli-fixture.mjs",
        ].join("\n"),
    )
    process.exit(0)
}

function skip(reason) {
    const error = new Error(reason)
    error.skip = true
    throw error
}

function run(command, commandArgs, options = {}) {
    try {
        return execFileSync(command, commandArgs, {
            cwd: repo,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
            ...options,
        })
    } catch (error) {
        const output = `${error.stdout || ""}${error.stderr || ""}`.trim()
        throw new Error(`${command} ${commandArgs.join(" ")} failed\n${output}`, { cause: error })
    }
}

function dockerAvailable() {
    try {
        run("docker", ["info", "--format", "{{.ServerVersion}}"])
        return true
    } catch {
        return false
    }
}

const root = mkdtempSync(join(tmpdir(), "dcp-cli-smoke-"))
const artifacts = join(root, "artifacts")
const isolated = join(root, "isolated")
mkdirSync(artifacts, { recursive: true })
mkdirSync(isolated, { recursive: true })

try {
    if (!built) {
        console.log("Building DCP and the thin CLI…")
        run("npm", ["run", "build"], { stdio: "inherit" })
    }
    if (!existsSync(join(repo, "dist/cli/main.js")))
        throw new Error("dist/cli/main.js is missing; run npm run build or omit --built")

    if (useHost || process.env.DCP_SMOKE_OPENCODE_BIN) {
        const binary = process.env.DCP_SMOKE_OPENCODE_BIN
        if (!binary)
            skip(
                "--host requires DCP_SMOKE_OPENCODE_BIN=/absolute/path/to/opencode2; refusing to guess a binary",
            )
        const result = spawnSync(process.execPath, [runner], {
            cwd: repo,
            stdio: "inherit",
            env: {
                ...process.env,
                DCP_SMOKE_OPENCODE_BIN: binary,
                DCP_SMOKE_CLI: join(repo, "dist/cli/main.js"),
                DCP_SMOKE_PLUGIN: repo,
                DCP_SMOKE_ROOT: isolated,
                DCP_SMOKE_KEEP: keep ? "1" : process.env.DCP_SMOKE_KEEP || "",
            },
        })
        process.exitCode = result.status ?? 1
    } else {
        if (!dockerAvailable())
            skip(
                "docker is not installed/running and DCP_SMOKE_OPENCODE_BIN is not set. " +
                    "The existing sandbox harness is Docker-based; install Docker or run the explicit host path.",
            )
        try {
            run("docker", ["image", "inspect", image])
        } catch {
            skip(
                `Docker image ${image} is missing. Build it with: docker build -t ${image} tests/lab`,
            )
        }

        console.log("Packing DCP for the lab container…")
        run("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", artifacts])
        const tarball = readdirSync(artifacts).find((name) => name.endsWith(".tgz"))
        if (!tarball) throw new Error("npm pack produced no tarball")

        const dockerArgs = [
            "run",
            "--rm",
            "--init",
            "--user",
            `${process.getuid()}:${process.getgid()}`,
            "--mount",
            `type=bind,source=${artifacts},target=/artifacts,readonly`,
            "--mount",
            `type=bind,source=${join(repo, "tests/lab")},target=/test,readonly`,
            "--mount",
            `type=bind,source=${isolated},target=/lab`,
            image,
            "sh",
            "-c",
            [
                "npm install --prefix /lab/plugins --omit=dev --ignore-scripts --no-audit --no-fund",
                `/artifacts/${tarball}`,
                "&& DCP_SMOKE_OPENCODE_BIN=/opt/v2/node_modules/.bin/opencode2",
                "DCP_SMOKE_CLI=/lab/plugins/node_modules/@tarquinen/opencode-dcp/dist/cli/main.js",
                "DCP_SMOKE_PLUGIN=/lab/plugins/node_modules/@tarquinen/opencode-dcp",
                "DCP_SMOKE_ROOT=/lab/run",
                `DCP_SMOKE_KEEP=${keep ? "1" : process.env.DCP_SMOKE_KEEP || ""}`,
                "node /test/cli-smoke.mjs",
            ].join(" "),
        ]
        const result = spawnSync("docker", dockerArgs, {
            cwd: repo,
            stdio: "inherit",
            env: { ...process.env },
        })
        process.exitCode = result.status ?? 1
    }
} catch (error) {
    if (error.skip) {
        console.error(`SKIPPED: ${error.message}`)
        process.exitCode = 2
    } else {
        console.error(`cli-smoke: ${error.message}`)
        process.exitCode = 1
    }
} finally {
    if (keep || process.env.DCP_SMOKE_KEEP === "1") console.error(`kept temporary root: ${root}`)
    else rmSync(root, { recursive: true, force: true })
}
