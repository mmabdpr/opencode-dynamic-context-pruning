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
const TRACE_DIR = `${HOME}/t0142-guest-trace-${RUN_ID}`
const OUTPUT_DIR = path.join(TRACE_DIR, "output")
const LOG_PATH = path.join(TRACE_DIR, "commands.ndjson")
const APP = `${HOME}/opencode-app-run5/squashfs-root/usr/bin/opencode`
const NODE_MODULES = `${HOME}/t0140-src-7db4ce9/node_modules`
const TARBALL = `${HOME}/t0142-src-${RUN_ID}.tgz`
const DISPLAY_NAME = ":99"

mkdirSync(OUTPUT_DIR, { recursive: true })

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

async function main() {
    execute(
        ["mkdir", "-p", TRACE_DIR, OUTPUT_DIR, SRC, ARTIFACTS, `${HOME}/t0142-artifacts/${COMMIT}`],
        { cwd: HOME, label: "prepare directories" },
    )
    execute(["test", "-x", APP], { cwd: HOME, label: "verify OpenCode app binary" })
    execute(["test", "-d", NODE_MODULES], { cwd: HOME, label: "verify node_modules source" })
    execute(["test", "-f", TARBALL], { cwd: HOME, label: "verify plugin tarball" })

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
                DCP_E2E_OS: "Ubuntu 26.04 LTS aarch64 kernel 7.0.0-29-generic",
                DCP_E2E_DESKTOP:
                    "OpenCode Desktop 2.6.4 (opencode-rune 2.6.4 stable) Linux ARM64 AppImage",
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
