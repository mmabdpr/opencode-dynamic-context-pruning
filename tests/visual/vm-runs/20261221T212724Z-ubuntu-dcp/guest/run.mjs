import { spawn, spawnSync } from "node:child_process"
import {
    appendFileSync,
    closeSync,
    existsSync,
    mkdirSync,
    openSync,
    readFileSync,
    writeFileSync,
} from "node:fs"
import path from "node:path"

const RUN_ID = process.env.RUN_ID
const TASK = process.env.TASK ?? "T-0142"
const COMMIT = process.env.COMMIT
const VM_NAME = process.env.VM_NAME ?? "Parallels Desktop TestVM-Ubuntu26Arm-Clone-dcp"
if (!RUN_ID || !COMMIT) {
    throw new Error("RUN_ID and COMMIT are required")
}

const HOME = "/home/parallels"
const SRC = `${HOME}/t0142-src-${RUN_ID}`
const ARTIFACTS = `${HOME}/t0142-artifacts/${COMMIT}/layer-b`
const PROVENANCE = `${ARTIFACTS}/provenance`
const TRACE_DIR = `${HOME}/t0142-guest-trace-${RUN_ID}`
const OUTPUT_DIR = path.join(TRACE_DIR, "output")
const LOG_PATH = path.join(TRACE_DIR, "commands.ndjson")
const APP = `${HOME}/opencode-app-run5/squashfs-root/usr/bin/opencode`
const NODE_MODULES = `${HOME}/t0140-src-7db4ce9/node_modules`
const TARBALL = `${HOME}/t0142-src-${RUN_ID}.tgz`
const DISPLAY_NAME = ":99"
const OS_LABEL = "Ubuntu 26.04 LTS aarch64 kernel 7.0.0-29-generic"
const DESKTOP_LABEL =
    "OpenCode Desktop 2.6.4 (opencode-rune 2.6.4 stable) Linux ARM64 AppImage"
const BUILT_FILES = [
    "package.json",
    "gui/plugin.toml",
    "gui/init.ts",
    "gui/controller.ts",
    "gui/model.ts",
    "gui/oob.ts",
    "gui/render.ts",
    "gui/rpc.ts",
    "gui/host-console.ts",
    "dist/index.js",
    "dist/index.d.ts",
    "dist/tui.js",
    "dist/tui.d.ts",
    "dist/cli/main.js",
    "dist/cli/main.d.ts",
]

mkdirSync(OUTPUT_DIR, { recursive: true })
mkdirSync(PROVENANCE, { recursive: true })

let sequence = 0

function shellQuote(value) {
    return /^[A-Za-z0-9_./:=,@%+-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`
}

function slug(argv) {
    return argv
        .slice(0, 3)
        .join("-")
        .replace(/[^A-Za-z0-9._-]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 80)
}

function wait(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms))
}

function execute(argv, options = {}) {
    sequence += 1
    const stem = `${String(sequence).padStart(3, "0")}-${slug(argv) || "command"}`
    const stdoutFile = `output/${stem}.stdout`
    const stderrFile = `output/${stem}.stderr`
    const cwd = options.cwd ?? SRC
    const childEnv = { ...process.env }
    const environment = {}
    for (const [key, value] of Object.entries(options.env ?? {})) {
        childEnv[key] = value
        environment[key] = value
    }
    const environmentUnset = options.envUnset ?? []
    for (const key of environmentUnset) delete childEnv[key]
    const startedAt = new Date()
    const result = spawnSync(argv[0], argv.slice(1), {
        cwd,
        env: childEnv,
        encoding: "utf8",
        timeout: options.timeoutMs || undefined,
        maxBuffer: 256 * 1024 * 1024,
    })
    const stdout = result.stdout ?? ""
    const stderr = result.stderr ?? ""
    const timedOut = result.error?.code === "ETIMEDOUT"
    const exitCode = timedOut ? 124 : typeof result.status === "number" ? result.status : 1
    writeFileSync(path.join(TRACE_DIR, stdoutFile), stdout, { flag: "wx" })
    writeFileSync(path.join(TRACE_DIR, stderrFile), stderr, { flag: "wx" })
    const record = {
        ts: startedAt.toISOString(),
        finishedAt: new Date().toISOString(),
        runId: RUN_ID,
        task: TASK,
        commit: COMMIT,
        vm: VM_NAME,
        seq: sequence,
        label: options.label ?? null,
        argv,
        command: argv.map(shellQuote).join(" "),
        cwd,
        environment,
        environmentUnset,
        exitCode,
        signal: result.signal ?? null,
        timedOut,
        durationMs: Date.now() - startedAt.getTime(),
        error: result.error ? String(result.error.message ?? result.error) : null,
        stdoutFile,
        stderrFile,
    }
    appendFileSync(LOG_PATH, `${JSON.stringify(record)}\n`)
    const allowed = options.allowExitCodes ?? [0]
    if (options.allowNonZero !== true && !allowed.includes(exitCode)) {
        throw new Error(
            `guest command failed (${exitCode}): ${record.command}\n` +
                `stdout tail:\n${stdout.slice(-4000)}\nstderr tail:\n${stderr.slice(-4000)}`,
        )
    }
    return { stdout, stderr, exitCode, record }
}

function launchBackground(argv, options = {}) {
    sequence += 1
    const stem = `${String(sequence).padStart(3, "0")}-${slug(argv) || "command"}`
    const stdoutFile = `output/${stem}.stdout`
    const stderrFile = `output/${stem}.stderr`
    const stdoutPath = path.join(TRACE_DIR, stdoutFile)
    const stderrPath = path.join(TRACE_DIR, stderrFile)
    const cwd = options.cwd ?? HOME
    const outFd = openSync(stdoutPath, "wx")
    const errFd = openSync(stderrPath, "wx")
    const startedAt = new Date()
    const child = spawn(argv[0], argv.slice(1), {
        cwd,
        env: { ...process.env, ...(options.env ?? {}) },
        detached: true,
        stdio: ["ignore", outFd, errFd],
    })
    child.unref()
    closeSync(outFd)
    closeSync(errFd)
    const record = {
        ts: startedAt.toISOString(),
        finishedAt: null,
        runId: RUN_ID,
        task: TASK,
        commit: COMMIT,
        vm: VM_NAME,
        seq: sequence,
        label: options.label ?? null,
        argv,
        command: argv.map(shellQuote).join(" "),
        cwd,
        environment: options.env ?? {},
        environmentUnset: [],
        background: true,
        pid: child.pid ?? null,
        exitCode: null,
        signal: null,
        timedOut: false,
        durationMs: null,
        error: null,
        stdoutFile,
        stderrFile,
    }
    appendFileSync(LOG_PATH, `${JSON.stringify(record)}\n`)
    return child
}

async function waitForPath(filePath, description, timeoutMs = 10_000) {
    const started = Date.now()
    while (!existsSync(filePath)) {
        if (Date.now() - started >= timeoutMs) {
            const stderr = existsSync(path.join(TRACE_DIR, "output"))
                ? "see guest trace output"
                : ""
            throw new Error(`timed out waiting for ${description}: ${filePath} ${stderr}`)
        }
        await wait(100)
    }
}

function writeProvenance(name, contents) {
    writeFileSync(path.join(PROVENANCE, name), contents)
}

function provenanceRecord(command, extra = {}) {
    return {
        runId: RUN_ID,
        task: TASK,
        commit: COMMIT,
        vm: VM_NAME,
        ts: command.record.ts,
        finishedAt: command.record.finishedAt,
        argv: command.record.argv,
        command: command.record.command,
        cwd: command.record.cwd,
        exitCode: command.exitCode,
        signal: command.record.signal,
        timedOut: command.record.timedOut,
        stdoutFile: `guest-trace/${command.record.stdoutFile}`,
        stderrFile: `guest-trace/${command.record.stderrFile}`,
        ...extra,
    }
}

async function main() {
    execute(
        [
            "mkdir",
            "-p",
            TRACE_DIR,
            OUTPUT_DIR,
            SRC,
            ARTIFACTS,
            PROVENANCE,
            `${HOME}/t0142-artifacts/${COMMIT}`,
        ],
        { cwd: HOME, label: "prepare directories" },
    )
    execute(["test", "-x", APP], { cwd: HOME, label: "verify OpenCode app binary" })
    execute(["test", "-d", NODE_MODULES], { cwd: HOME, label: "verify node_modules source" })
    execute(["test", "-f", TARBALL], { cwd: HOME, label: "verify plugin tarball" })

    execute(
        [
            "bash",
            "-c",
            "rm -rf /tmp/dcp-e2e-* /tmp/dcp-package-* /tmp/dcp-e2e-snap-* /tmp/dcp-e2e-matrix-snap-*",
        ],
        { cwd: HOME, label: "clear stale e2e temporary profiles and packages" },
    )

    execute(["pkill", "-f", "[o]pencode-cli serve --service"], {
        cwd: HOME,
        allowExitCodes: [0, 1],
        label: "stop any prior OpenCode service",
    })
    const started = Date.now()
    for (;;) {
        const check = execute(["pgrep", "-f", "[o]pencode-cli serve --service"], {
            cwd: HOME,
            allowExitCodes: [0, 1],
            label: "ensure prior OpenCode service stopped",
        })
        if (check.exitCode === 1) break
        if (Date.now() - started >= 5_000) {
            throw new Error("prior OpenCode service did not stop within 5 seconds")
        }
        await wait(100)
    }

    const display = execute(["pgrep", "-f", "Xvfb :99"], {
        cwd: HOME,
        allowExitCodes: [0, 1],
        label: "check Xvfb display",
    })
    if (display.exitCode === 1) {
        launchBackground(
            ["Xvfb", DISPLAY_NAME, "-screen", "0", "1920x1200x24", "-nolisten", "tcp", "-ac"],
            { cwd: HOME, label: "start Xvfb display" },
        )
        await waitForPath("/tmp/.X11-unix/X99", "Xvfb socket X99")
    }

    execute(["tar", "-xzf", TARBALL, "-C", SRC], {
        cwd: HOME,
        label: "extract plugin source",
    })
    execute(["ln", "-s", NODE_MODULES, `${SRC}/node_modules`], {
        cwd: HOME,
        label: "link node_modules",
    })

    const tarballHash = execute(["sha256sum", TARBALL], {
        cwd: HOME,
        label: "hash uploaded source tarball",
    })
    writeProvenance("source-tarball.sha256", tarballHash.stdout)

    const build = execute(["npm", "run", "build"], {
        cwd: SRC,
        timeoutMs: 300_000,
        label: "build plugin at capture commit",
    })
    writeProvenance("build.stdout", build.stdout)
    writeProvenance("build.stderr", build.stderr)
    writeProvenance(
        "build.json",
        `${JSON.stringify(provenanceRecord(build, { artifact: "plugin build" }), null, 2)}\n`,
    )

    const verify = execute(["npm", "run", "verify:package"], {
        cwd: SRC,
        timeoutMs: 300_000,
        label: "verify built plugin package at capture commit",
    })
    writeProvenance("verify-package.stdout", verify.stdout)
    writeProvenance("verify-package.stderr", verify.stderr)
    writeProvenance(
        "verify-package.json",
        `${JSON.stringify(provenanceRecord(verify, { artifact: "package verification" }), null, 2)}\n`,
    )

    const hashes = execute(["sha256sum", ...BUILT_FILES], {
        cwd: SRC,
        label: "record source and built package hashes",
    })
    writeProvenance("package-hashes.sha256", hashes.stdout)
    writeProvenance(
        "provenance.json",
        `${JSON.stringify(
            {
                runId: RUN_ID,
                task: TASK,
                commit: COMMIT,
                vm: VM_NAME,
                os: OS_LABEL,
                desktop: DESKTOP_LABEL,
                package: JSON.parse(readFileSync(path.join(SRC, "package.json"), "utf8")).name,
                build: provenanceRecord(build),
                verifyPackage: provenanceRecord(verify),
                hashes: provenanceRecord(hashes, { files: BUILT_FILES }),
                sourceTarballSha256: tarballHash.stdout.trim().split(/\s+/)[0] ?? null,
            },
            null,
            2,
        )}\n`,
    )

    const recoverySearch = execute(
        ["find", HOME, "-maxdepth", "3", "-name", "*183357*"],
        {
            cwd: HOME,
            allowExitCodes: [0, 1],
            label: "search for superseded first-run guest records",
        },
    )
    writeFileSync(
        path.join(TRACE_DIR, "recovered-first-run-search.txt"),
        recoverySearch.stdout,
    )
    const recovered = recoverySearch.stdout
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
    if (recovered.length > 0) {
        const destination = path.join(TRACE_DIR, "recovered-20261221T183357Z")
        execute(["mkdir", "-p", destination], {
            cwd: HOME,
            label: "prepare recovered first-run directory",
        })
        execute(["cp", "-r", ...recovered, destination], {
            cwd: HOME,
            label: "copy recovered superseded first-run records",
        })
    }

    const e2e = execute(
        [
            "node",
            "scripts/visual/desktop-dcp.e2e.mjs",
            "--app",
            APP,
            "--plugin",
            SRC,
            "--artifacts",
            ARTIFACTS,
            "--widths",
            "768,1128",
            "--height",
            "1200",
        ],
        {
            cwd: SRC,
            env: {
                DISPLAY: DISPLAY_NAME,
                DCP_E2E_HEAD: COMMIT,
                DCP_E2E_VM: VM_NAME,
                DCP_E2E_OS: OS_LABEL,
                DCP_E2E_DESKTOP: DESKTOP_LABEL,
                DCP_E2E_RUN_ID: RUN_ID,
                DCP_E2E_TASK: TASK,
                DCP_E2E_TRACE_DIR: TRACE_DIR,
            },
            envUnset: ["WAYLAND_DISPLAY", "XAUTHORITY"],
            timeoutMs: 480_000,
            allowNonZero: true,
            label: "canonical Layer B real Desktop capture",
        },
    )
    process.stdout.write(e2e.stdout)
    if (e2e.stderr) process.stderr.write(e2e.stderr)

    execute(["pkill", "-f", "[o]pencode-cli serve --service"], {
        cwd: HOME,
        allowExitCodes: [0, 1],
        label: "stop OpenCode service after capture",
    })
    const manifestPath = `${ARTIFACTS}/manifest.json`
    const manifestExists = existsSync(manifestPath)
    let manifestHead = null
    if (manifestExists) {
        try {
            manifestHead = JSON.parse(readFileSync(manifestPath, "utf8")).head ?? null
        } catch {
            manifestHead = null
        }
    }
    console.log(
        `FINAL_RUN_RC=${e2e.exitCode} MANIFEST_EXISTS=${manifestExists} MANIFEST_HEAD=${manifestHead}`,
    )
    process.exitCode = e2e.exitCode
}

main().catch((error) => {
    process.stderr.write(`GUEST_RUNNER_ERROR: ${error?.stack ?? error}\n`)
    process.exitCode = 1
})
