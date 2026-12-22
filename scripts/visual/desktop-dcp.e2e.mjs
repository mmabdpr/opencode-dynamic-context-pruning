#!/usr/bin/env node
/**
 * Screenshot-backed Desktop GUI journey harness for the DCP panel.
 *
 * This driver runs the real OpenCode Desktop application in an isolated
 * profile, injects a fixture plugin that serves deterministic dcp RPC data,
 * drives the Rune inspector socket, captures a PNG at every journey step, and
 * fails when the panel or any descendant overflows or is clipped.
 *
 * It is intentionally dependency-free (Node 22) and must run inside the
 * isolated VM described in tests/visual/README.md. Host-window captures are
 * never acceptable evidence.
 *
 * Usage:
 *   node scripts/visual/desktop-dcp.e2e.mjs [options]
 *   node scripts/visual/desktop-dcp.e2e.mjs --check <tree.json> [--width 480]
 *
 * Options:
 *   --socket <path>        Inspector socket (default: temp file)
 *   --attach               Do not launch OpenCode; attach to --socket
 *   --app <path>           OpenCode executable
 *   --plugin <path>        Built plugin package (default: repository root)
 *   --workspace <path>     Session workspace
 *   --artifacts <path>     Artifact directory
 *   --widths <list>        Comma-separated widths (default 768,1128; pass
 *                          320,480 only on a host that keeps the panel mounted
 *                          below 768 logical pixels)
 *   --height <px>          Window height (default 900)
 *   --service <url>        Desktop service URL (default http://127.0.0.1:49374)
 *   --keep                 Leave OpenCode running
 *   --check <tree.json>    Validate geometry of an existing captured tree
 */

import { execFileSync } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import process from "node:process"
import { fileURLToPath } from "node:url"
import {
    EXPECTED_ABSENT_STEPS,
    REAL_HOST_WIDTHS,
    LAYER_A_ONLY_WIDTHS,
    matrixDigest,
    validateCanonicalMatrix,
    validateRunManifest,
} from "./layer-b-validators.mjs"
import { createNodeDesktopHarness } from "./desktop-harness.mjs"

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(scriptDir, "..", "..")
const DEFAULT_APP = "/Applications/OpenCode.app/Contents/MacOS/OpenCode"
const DEFAULT_WIDTHS = [768, 1128]
const LAYER_A_ONLY_WIDTHS_LEGACY = [320, 480]
const HOST_LIMITATION_EVIDENCE =
    "tests/visual/artifacts/e0ca142996185620d04399b3acd24fa0bbe4fe0e/layer-b/narrow-limitation/REPORT.md"
const WIDE_WIDTH = 1128
const AGENTLESS_BANNER_HEIGHT = 1200
const EPSILON = 0.5
const REFRESH_LOADING_TEXT = "Refreshing DCP stats…"

function parseArgs(argv = process.argv.slice(2), env = process.env) {
    const options = {
        app: env.DCP_E2E_APP ?? DEFAULT_APP,
        plugin: env.DCP_E2E_PLUGIN ?? repoRoot,
        workspace: env.DCP_E2E_WORKSPACE ?? null,
        artifacts: env.DCP_VISUAL_ARTIFACTS ?? null,
        socket: env.DCP_INSPECT_SOCKET ?? null,
        attach: false,
        keep: false,
        check: null,
        widths: DEFAULT_WIDTHS,
        height: Number(env.DCP_E2E_HEIGHT ?? 900),
        service: env.DCP_E2E_SERVICE_URL ?? "http://127.0.0.1:49374",
    }
    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index]
        const take = () => {
            index += 1
            if (index >= argv.length) throw new Error(`${arg} needs a value`)
            return argv[index]
        }
        switch (arg) {
            case "--socket":
                options.socket = take()
                break
            case "--app":
                options.app = take()
                break
            case "--plugin":
                options.plugin = take()
                break
            case "--workspace":
                options.workspace = take()
                break
            case "--artifacts":
                options.artifacts = take()
                break
            case "--widths":
                options.widths = take()
                    .split(",")
                    .map((value) => Number(value.trim()))
                    .filter((value) => Number.isFinite(value) && value > 0)
                break
            case "--height":
                options.height = Number(take())
                break
            case "--service":
                options.service = take()
                break
            case "--attach":
                options.attach = true
                break
            case "--keep":
                options.keep = true
                break
            case "--check":
                options.check = take()
                break
            case "--help":
            case "-h":
                process.stdout.write(
                    readFileSync(fileURLToPath(import.meta.url), "utf8").split("*/")[0],
                )
                process.exit(0)
                break
            default:
                throw new Error(`unknown argument: ${arg}`)
        }
    }
    if (!(options.height > 0)) throw new Error("--height must be a positive number")
    if (options.widths.length === 0) throw new Error("--widths must include a positive width")
    return options
}

function gitHead() {
    const override = process.env.DCP_E2E_HEAD?.trim()
    if (override) return override
    try {
        return execFileSync("git", ["rev-parse", "HEAD"], {
            cwd: repoRoot,
            encoding: "utf8",
        }).trim()
    } catch {
        return "unknown"
    }
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms))
}

function log(message) {
    process.stdout.write(`[dcp-e2e] ${message}\n`)
}

function assert(condition, message) {
    if (!condition) throw new Error(message)
}

let driverTraceSequence = 0

function shellQuote(value) {
    return /^[A-Za-z0-9_./:=,@%+-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`
}

function traceEnvironment(harness = nodeDesktopHarness) {
    const env = harness.env()
    return {
        traceDir: env.DCP_E2E_TRACE_DIR ?? null,
        runId: env.DCP_E2E_RUN_ID ?? env.RUN_ID ?? null,
        task: env.DCP_E2E_TASK ?? env.TASK ?? null,
        commit: env.DCP_E2E_HEAD ?? env.COMMIT ?? null,
        vm: env.DCP_E2E_VM ?? env.VM_NAME ?? null,
    }
}

function slugCommand(argv) {
    const stem = argv
        .slice(0, 3)
        .join("-")
        .replace(/[^A-Za-z0-9._-]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 80)
    return stem || "command"
}

function appendTraceRecord(trace, record, harness = nodeDesktopHarness) {
    if (!trace.traceDir) return
    const fs = harness.fs
    fs.mkdirSync(trace.traceDir, { recursive: true })
    fs.appendFileSync(path.join(trace.traceDir, "commands.ndjson"), `${JSON.stringify(record)}\n`)
}

function writeTraceOutput(trace, stem, suffix, contents, harness = nodeDesktopHarness) {
    const relative = `output/${stem}.${suffix}`
    if (trace.traceDir) {
        const fs = harness.fs
        fs.mkdirSync(path.join(trace.traceDir, "output"), { recursive: true })
        fs.writeFileSync(path.join(trace.traceDir, relative), contents, { flag: "wx" })
    }
    return relative
}

/**
 * Runs a command inside the VM and, when a guest trace directory is configured,
 * appends an R-0016 record with full argv, cwd, exit, and stdout/stderr files.
 */
export function runRecordedCommand(argv, options = {}, harness = nodeDesktopHarness) {
    const fs = harness.fs
    const startedAt = harness.now()
    const cwd = options.cwd ?? harness.cwd()
    const result = harness.spawnSync(argv[0], argv.slice(1), {
        cwd,
        env: { ...harness.env(), ...(options.env ?? {}) },
        encoding: "utf8",
        timeout: options.timeoutMs,
        maxBuffer: 64 * 1024 * 1024,
    })
    const finishedAt = harness.now()
    const stdout = result.stdout ?? ""
    const stderr = result.stderr ?? ""
    const timedOut = result.error?.code === "ETIMEDOUT"
    const exitCode = timedOut ? 124 : typeof result.status === "number" ? result.status : 1
    const trace = traceEnvironment(harness)
    let stdoutFile = null
    let stderrFile = null
    if (trace.traceDir) {
        driverTraceSequence += 1
        const stem = `driver-${String(driverTraceSequence).padStart(3, "0")}-${slugCommand(argv)}`
        stdoutFile = writeTraceOutput(trace, stem, "stdout", stdout, harness)
        stderrFile = writeTraceOutput(trace, stem, "stderr", stderr, harness)
        appendTraceRecord(
            trace,
            {
                ts: startedAt.toISOString(),
                finishedAt: finishedAt.toISOString(),
                runId: trace.runId,
                task: trace.task,
                commit: trace.commit,
                vm: trace.vm,
                seq: `driver-${driverTraceSequence}`,
                recordedBy: "desktop-driver",
                label: options.label ?? null,
                argv,
                command: argv.map(shellQuote).join(" "),
                cwd,
                environment: options.env ?? {},
                environmentUnset: options.envUnset ?? [],
                exitCode,
                signal: result.signal ?? null,
                timedOut,
                durationMs: finishedAt.getTime() - startedAt.getTime(),
                error: result.error ? String(result.error.message ?? result.error) : null,
                stdoutFile,
                stderrFile,
            },
            harness,
        )
    }
    return {
        stdout,
        stderr,
        exitCode,
        signal: result.signal ?? null,
        timedOut,
        error: result.error ?? null,
        stdoutFile,
        stderrFile,
    }
}

class Inspector {
    constructor(socketPath) {
        this.socketPath = socketPath
        this.nextId = 1
        this.buffer = ""
        this.pending = new Map()
        this.socket = null
    }

    async connect() {
        this.socket = await new Promise((resolve, reject) => {
            const socket = net.createConnection(this.socketPath)
            socket.setEncoding("utf8")
            socket.once("connect", () => resolve(socket))
            socket.once("error", reject)
        })
        this.socket.on("data", (chunk) => {
            this.buffer += chunk
            let newline = this.buffer.indexOf("\n")
            while (newline >= 0) {
                const line = this.buffer.slice(0, newline).trim()
                this.buffer = this.buffer.slice(newline + 1)
                if (line) this.handleLine(line)
                newline = this.buffer.indexOf("\n")
            }
        })
        this.socket.on("error", (error) => {
            for (const pending of this.pending.values()) pending.reject(error)
            this.pending.clear()
        })
        return this
    }

    handleLine(line) {
        let message
        try {
            message = JSON.parse(line)
        } catch {
            return
        }
        const pending = this.pending.get(message.id)
        if (!pending) return
        this.pending.delete(message.id)
        if (message.error) {
            pending.reject(
                new Error(
                    `${pending.method}: ${message.error.message ?? JSON.stringify(message.error)}`,
                ),
            )
        } else {
            pending.resolve(message.result)
        }
    }

    request(method, params = {}, timeoutMs = 30_000) {
        assert(this.socket !== null, "inspector is not connected")
        const id = this.nextId
        this.nextId += 1
        const payload = `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id)
                reject(new Error(`${method} timed out after ${timeoutMs}ms`))
            }, timeoutMs)
            this.pending.set(id, {
                method,
                resolve: (value) => {
                    clearTimeout(timer)
                    resolve(value)
                },
                reject: (error) => {
                    clearTimeout(timer)
                    reject(error)
                },
            })
            this.socket.write(payload)
        })
    }

    close() {
        if (this.socket) this.socket.destroy()
        this.socket = null
    }
}

const nodeDesktopHarness = createNodeDesktopHarness({
    connectInspector: (socketPath) => new Inspector(socketPath).connect(),
})

function flatten(tree) {
    return tree.elements ?? []
}

function parentPath(nodePath) {
    const index = nodePath.lastIndexOf("/")
    return index < 0 ? null : nodePath.slice(0, index)
}

function center(rect) {
    return { x: rect[0] + rect[2] / 2, y: rect[1] + rect[3] / 2 }
}

function findElement(elements, selector) {
    return elements.find((element) => {
        if (selector.key !== undefined && element.key !== selector.key) return false
        if (selector.role !== undefined && element.role !== selector.role) return false
        if (selector.label !== undefined && element.label !== selector.label) return false
        if (selector.text !== undefined) {
            const text = typeof element.text === "string" ? element.text : ""
            if (!text.includes(selector.text)) return false
        }
        if (selector.within !== undefined) {
            const within = elements.find((candidate) => candidate.key === selector.within)
            if (!within || !element.path.startsWith(`${within.path}/`)) return false
        }
        return true
    })
}

function requireElement(elements, selector, description = JSON.stringify(selector)) {
    const element = findElement(elements, selector)
    assert(element, `could not find ${description}`)
    return element
}

function findInPanel(elements, panel, selector) {
    return findElement(
        elements.filter((element) => element.path.startsWith(`${panel.path}/`)),
        selector,
    )
}

function findElementByKeyPrefix(elements, prefix) {
    return elements.find(
        (element) => typeof element.key === "string" && element.key.startsWith(prefix),
    )
}

function viewportSize(viewport) {
    if (!Array.isArray(viewport) || viewport.length < 2) return null
    const width = viewport[0]
    const height = viewport[1]
    if (!(width > 0) || !(height > 0)) return null
    return [0, 0, width, height]
}

/**
 * Returns the DCP panel only when it is actually rendered inside the window.
 *
 * The desktop keeps collapsed side panels mounted at x = viewport width, so a
 * plain key lookup can capture an off-screen panel while the user sees a
 * different surface. Screenshot and geometry assertions must use a visible
 * panel.
 */
function isPanelElement(element) {
    return (
        element.key === "dcp-panel" ||
        (typeof element.key === "string" && element.key.startsWith("js:dcp:panel:"))
    )
}

function sessionPathToken(sessionID) {
    return sessionID.startsWith("ses_") ? sessionID : `ses_${sessionID}`
}

function panelForSession(elements, viewport, sessionID) {
    if (!sessionID) return findVisiblePanel(elements, viewport)
    const bounds = viewportSize(viewport)
    return (
        elements.find(
            (element) =>
                isPanelElement(element) &&
                element.path.includes(sessionPathToken(sessionID)) &&
                element.rect[2] > 0 &&
                element.rect[3] > 0 &&
                (!bounds || rectInside(element.rect, bounds)),
        ) ?? null
    )
}

function findVisiblePanel(elements, viewport) {
    const bounds = viewportSize(viewport)
    const panels = elements.filter((element) => isPanelElement(element))
    if (panels.length === 0) return null
    if (!bounds) return panels.find((element) => element.rect[2] > 0 && element.rect[3] > 0) ?? null
    return (
        panels.find(
            (element) =>
                element.rect[2] > 0 && element.rect[3] > 0 && rectInside(element.rect, bounds),
        ) ?? null
    )
}

function rectInside(inner, outer, epsilon = EPSILON) {
    return (
        inner[0] >= outer[0] - epsilon &&
        inner[1] >= outer[1] - epsilon &&
        inner[0] + inner[2] <= outer[0] + outer[2] + epsilon &&
        inner[1] + inner[3] <= outer[1] + outer[3] + epsilon
    )
}

function horizontalOverflow(inner, outer, epsilon = EPSILON) {
    const left = outer[0] - inner[0]
    const right = inner[0] + inner[2] - (outer[0] + outer[2])
    return Math.max(0, left, right) > epsilon
}

function verticalOverflow(inner, outer, epsilon = EPSILON) {
    const top = outer[1] - inner[1]
    const bottom = inner[1] + inner[3] - (outer[1] + outer[3])
    return Math.max(0, top, bottom) > epsilon
}

export function refreshLoadingState(tree, sessionID) {
    const elements = tree?.elements ?? []
    const panel = panelForSession(elements, tree?.viewport, sessionID)
    if (!panel) {
        return {
            panel: null,
            indicator: null,
            visible: false,
            refresh: null,
            refreshDisabled: false,
        }
    }
    const indicator = findInPanel(elements, panel, { text: REFRESH_LOADING_TEXT }) ?? null
    const refresh = findInPanel(elements, panel, { role: "button", label: "Refresh" }) ?? null
    const visible =
        Boolean(indicator) &&
        indicator.rect[2] > 0 &&
        indicator.rect[3] > 0 &&
        rectInside(indicator.rect, panel.rect)
    return {
        panel,
        indicator,
        visible,
        refresh,
        refreshDisabled: refresh?.disabled === true,
    }
}

export function isRefreshLoading(tree, sessionID) {
    const state = refreshLoadingState(tree, sessionID)
    return Boolean(state.indicator) && state.refreshDisabled
}

export function isVisibleRefreshLoading(tree, sessionID) {
    const state = refreshLoadingState(tree, sessionID)
    return state.visible && state.refreshDisabled
}

export function isRefreshComplete(tree, sessionID) {
    const elements = tree?.elements ?? []
    const panel = panelForSession(elements, tree?.viewport, sessionID)
    if (!panel) return false
    const indicator = findInPanel(elements, panel, { text: REFRESH_LOADING_TEXT })
    const refresh = findInPanel(elements, panel, { role: "button", label: "Refresh" })
    const contextCard = findInPanel(elements, panel, { key: "context-card" })
    return Boolean(contextCard && refresh && refresh.disabled !== true && !indicator)
}

export function isAgentlessRefreshIdle(tree, sessionID) {
    const state = agentlessRefreshState(tree, sessionID)
    if (!state.panel || !state.warning || !state.refresh || state.refreshDisabled) return false
    const elements = tree?.elements ?? []
    return !findInPanel(elements, state.panel, { text: REFRESH_LOADING_TEXT })
}

export function agentlessRefreshState(tree, sessionID) {
    const elements = tree?.elements ?? []
    const panel = panelForSession(elements, tree?.viewport, sessionID)
    if (!panel) {
        return {
            panel: null,
            warning: null,
            warningVisible: false,
            refresh: null,
            refreshVisible: false,
            refreshDisabled: false,
        }
    }
    const warning = findInPanel(elements, panel, { key: "agent-warning" }) ?? null
    const refresh = findInPanel(elements, panel, { role: "button", label: "Refresh" }) ?? null
    const visible = (element) =>
        Boolean(
            element &&
            element.rect[2] > 0 &&
            element.rect[3] > 0 &&
            rectInside(element.rect, panel.rect),
        )
    return {
        panel,
        warning,
        warningVisible: visible(warning),
        refresh,
        refreshVisible: visible(refresh),
        refreshDisabled: refresh?.disabled === true,
    }
}

export function isAgentlessRefreshLoading(tree, sessionID) {
    const state = agentlessRefreshState(tree, sessionID)
    return Boolean(state.warning) && state.refreshDisabled
}

export function assertAgentlessRefreshState(tree, sessionID) {
    const state = agentlessRefreshState(tree, sessionID)
    assert(state.panel, "agentless refresh loading state has no visible panel")
    assert(state.warning, "agentless refresh loading state has no missing-agent warning")
    assert(state.warningVisible, "missing-agent warning is clipped outside the panel")
    assert(state.refresh, "agentless refresh loading state has no Refresh button")
    assert(state.refreshVisible, "Refresh button is clipped outside the panel")
    assert(
        state.refreshDisabled,
        "Refresh button must be disabled after the agentless refresh action",
    )
    return { agentWarningVisible: true, refreshDisabled: true }
}

export function assertAgentlessRefreshIdleState(tree, sessionID) {
    const state = agentlessRefreshState(tree, sessionID)
    assert(state.panel, "agentless idle state has no visible panel")
    assert(state.warning, "agentless idle state has no missing-agent warning")
    assert(state.warningVisible, "missing-agent warning is clipped outside the panel")
    assert(state.refresh, "agentless idle state has no Refresh button")
    assert(state.refreshVisible, "Refresh button is clipped outside the panel")
    assert(
        state.refreshDisabled !== true,
        "Refresh must be enabled after the agentless refresh completes",
    )
    const indicator = findInPanel(tree?.elements ?? [], state.panel, { text: REFRESH_LOADING_TEXT })
    assert(!indicator, "agentless idle state still shows the refresh loading indicator")
    return { agentWarningVisible: true, refreshEnabled: true }
}

export function assertVisibleRefreshState(tree, sessionID) {
    const state = refreshLoadingState(tree, sessionID)
    assert(state.panel, "refresh loading state has no visible panel")
    assert(state.indicator, `refresh loading indicator "${REFRESH_LOADING_TEXT}" is missing`)
    assert(
        state.visible,
        `refresh loading indicator "${REFRESH_LOADING_TEXT}" is clipped outside the panel`,
    )
    assert(state.refresh, "refresh loading state has no Refresh button")
    assert(state.refreshDisabled, "Refresh button must be disabled while loading")
    return {
        loadingVisible: true,
        loadingText: REFRESH_LOADING_TEXT,
        refreshDisabled: true,
    }
}

/**
 * Validates the captured tree for the DCP panel.
 *
 * - Every descendant must stay inside the panel's horizontal content box.
 * - Every clipping container under the panel must not horizontally clip a
 *   child; vertical clipping is only allowed inside explicit scroll owners.
 * - Horizontal overflow is measured from descendant bounds. The host tree does
 *   not expose scroll extents, so there is no separate scrollWidth check.
 */
export function checkPanelGeometry(tree, options = {}) {
    const elements = flatten(tree)
    const mounted = elements.filter((element) => isPanelElement(element))
    if (mounted.length === 0) {
        return { ok: false, reason: "missing dcp-panel", panel: null, failures: [] }
    }
    const panel = findVisiblePanel(elements, tree.viewport)
    if (!panel) {
        const offscreen = mounted[0]
        return {
            ok: false,
            reason: "dcp-panel is not visible in the viewport",
            panel: offscreen,
            failures: [
                `dcp-panel is mounted off-screen at ${JSON.stringify(offscreen.rect)} ` +
                    `for viewport ${JSON.stringify(tree.viewport)}`,
            ],
        }
    }
    const expectedWidth = options.width ?? null
    if (expectedWidth !== null) {
        assert(
            panel.rect[2] <= expectedWidth + EPSILON,
            `panel width ${panel.rect[2]} exceeds viewport ${expectedWidth}`,
        )
    }
    const byPath = new Map(elements.map((element) => [element.path, element]))
    const descendants = elements.filter((element) => element.path.startsWith(`${panel.path}/`))
    const failures = []

    for (const element of descendants) {
        if (!Array.isArray(element.rect) || element.rect.some((value) => !Number.isFinite(value))) {
            failures.push(`${element.path} has an invalid rect`)
            continue
        }
        if (horizontalOverflow(element.rect, panel.rect)) {
            failures.push(
                `${element.key ?? element.path} overflows the panel horizontally ` +
                    `(${JSON.stringify(element.rect)} vs ${JSON.stringify(panel.rect)})`,
            )
        }
    }

    for (const element of descendants) {
        const parent = byPath.get(parentPath(element.path))
        if (!parent || parent.clips !== true) continue
        if (horizontalOverflow(element.rect, parent.rect)) {
            failures.push(
                `${element.key ?? element.path} is horizontally clipped by ${parent.key ?? parent.path} ` +
                    `(${JSON.stringify(element.rect)} vs ${JSON.stringify(parent.rect)})`,
            )
        }
        const scrollOwner =
            parent.key === "dcp-panel" ||
            isPanelElement(parent) ||
            String(parent.key ?? "").includes("scroll") ||
            String(parent.path).includes("scroll")
        if (!scrollOwner && verticalOverflow(element.rect, parent.rect)) {
            failures.push(
                `${element.key ?? element.path} is vertically clipped by ${parent.key ?? parent.path} ` +
                    `(${JSON.stringify(element.rect)} vs ${JSON.stringify(parent.rect)})`,
            )
        }
    }

    for (const element of descendants) {
        if (!Array.isArray(element.rect) || element.rect[2] < 0 || element.rect[3] < 0) {
            failures.push(`${element.path} has a negative size`)
        }
    }

    return {
        ok: failures.length === 0,
        reason: failures.length === 0 ? null : failures[0],
        panel,
        failures,
    }
}

async function waitForSocket(
    socketPath,
    timeoutMs = 30_000,
    harness = nodeDesktopHarness,
    spawnFailure = null,
) {
    const started = harness.now().getTime()
    const throwSpawnError = () => {
        if (spawnFailure?.error) throw spawnFailure.error
    }
    while (harness.now().getTime() - started < timeoutMs) {
        throwSpawnError()
        if (harness.fs.existsSync(socketPath)) {
            try {
                const inspector = await harness.connectInspector(socketPath)
                throwSpawnError()
                try {
                    await inspector.request("hello", {})
                } finally {
                    inspector.close()
                }
                return
            } catch (error) {
                if (error === spawnFailure?.error) throw error
                // The socket file can exist before the listener accepts.
            }
        }
        throwSpawnError()
        await Promise.race([
            harness.sleep(200),
            ...(spawnFailure?.promise ? [spawnFailure.promise] : []),
        ])
    }
    throwSpawnError()
    throw new Error(`inspector socket ${socketPath} did not become ready`)
}

function writeConfig(home, fixturePackage, harness = nodeDesktopHarness) {
    const fs = harness.fs
    const configDir = path.join(home, ".config", "opencode")
    fs.mkdirSync(configDir, { recursive: true })
    fs.writeFileSync(
        path.join(configDir, "opencode.json"),
        `${JSON.stringify(
            {
                $schema: "https://opencode.ai/config.json",
                plugins: [{ package: fixturePackage }],
                permissions: [{ action: "compress", resource: "*", effect: "allow" }],
            },
            null,
            4,
        )}\n`,
    )
}

function copyDirectory(source, target, harness = nodeDesktopHarness) {
    const fs = harness.fs
    fs.mkdirSync(target, { recursive: true })
    for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
        const from = path.join(source, entry.name)
        const to = path.join(target, entry.name)
        if (entry.isDirectory()) {
            copyDirectory(from, to, harness)
        } else if (entry.isFile() && /\.(?:ts|d\.ts|toml)$/.test(entry.name)) {
            fs.copyFileSync(from, to)
        }
    }
}

const FIXTURE_SERVER = `import { Plugin } from "@opencode/plugin"

const manual = new Map()
const status = { enabled: true, version: "4.0.0", commit: "8c2fff1" }
const context = {
    system: 2000,
    user: 5000,
    assistant: 12000,
    tools: 9000,
    summaries: 3000,
    toolCount: 42,
    toolsInContextCount: 17,
    prunedTokens: 5500,
    prunedToolCount: 6,
    prunedMessageCount: 3,
    total: 31000,
    reportedTotal: 30000,
    liveTotal: 31500,
    systemKnown: true,
    reportedFresh: true,
}
const stats = {
    sessionTokens: 1200,
    sessionSummaryTokens: 300,
    sessionDurationMs: 3_725_000,
    sessionTools: 42,
    sessionMessages: 18,
    allTime: {
        totalTokens: 91000,
        totalTools: 140,
        totalMessages: 51,
        sessionCount: 7,
    },
}
const string = { type: "string" }
const number = { type: "number" }
const boolean = { type: "boolean" }
const object = (properties, required) => ({
    type: "object",
    properties,
    ...(required ? { required } : {}),
    additionalProperties: false,
})
const inputObject = (properties, required) => ({
    type: "object",
    properties,
    ...(required ? { required } : {}),
    additionalProperties: true,
})
const sessionID = inputObject({ sessionID: string }, ["sessionID"])

const definition = {
    id: "dcp",
    methods: {
        status: { input: inputObject({}), output: object({ enabled: boolean, version: string, commit: string }, ["enabled", "version", "commit"]) },
        snapshot: {
            input: sessionID,
            output: object(
                {
                    manualMode: boolean,
                    canCompress: boolean,
                    blockedReason: string,
                    context: object(
                        {
                            system: number,
                            user: number,
                            assistant: number,
                            tools: number,
                            summaries: number,
                            toolCount: number,
                            toolsInContextCount: number,
                            prunedTokens: number,
                            prunedToolCount: number,
                            prunedMessageCount: number,
                            total: number,
                            reportedTotal: number,
                            liveTotal: number,
                            systemKnown: boolean,
                            reportedFresh: boolean,
                        },
                        ["system", "user", "assistant", "tools", "summaries", "toolCount", "toolsInContextCount", "prunedTokens", "prunedToolCount", "prunedMessageCount", "total", "reportedTotal", "liveTotal", "systemKnown", "reportedFresh"],
                    ),
                    stats: object(
                        {
                            sessionTokens: number,
                            sessionSummaryTokens: number,
                            sessionDurationMs: number,
                            sessionTools: number,
                            sessionMessages: number,
                            allTime: object(
                                { totalTokens: number, totalTools: number, totalMessages: number, sessionCount: number },
                                ["totalTokens", "totalTools", "totalMessages", "sessionCount"],
                            ),
                        },
                        ["sessionTokens", "sessionSummaryTokens", "sessionDurationMs", "sessionTools", "sessionMessages", "allTime"],
                    ),
                },
                ["manualMode", "canCompress", "context", "stats"],
            ),
        },
        manual: {
            input: inputObject({ sessionID: string, enabled: boolean }, ["sessionID", "enabled"]),
            output: object({}, []),
        },
        compress: {
            input: inputObject({ sessionID: string, instruction: string, timeoutMinutes: number, dryRun: boolean }, ["sessionID", "instruction", "timeoutMinutes"]),
            output: object({ sessionID: string, dryRun: boolean, plan: object({ sessionID: string, instruction: string, timeoutMinutes: number, permission: string, before: number }, ["sessionID", "instruction", "timeoutMinutes", "permission", "before"]), before: number, after: number, chunks: number, rounds: number, blocks: number }),
        },
    },
    events: {},
}

export default Plugin.define({
    id: "dcp-e2e-fixture",
    async setup(ctx) {
        await ctx.rpc.register(definition, {
            status: async () => status,
            snapshot: async (input) => {
                const delay = Number(process.env.DCP_E2E_DELAY_MS ?? 0)
                if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay))
                const sessionID = input.sessionID
                return {
                    manualMode: manual.get(sessionID) === true,
                    canCompress: true,
                    blockedReason: "",
                    context,
                    stats,
                }
            },
            manual: async (input) => {
                manual.set(input.sessionID, input.enabled === true)
                return {}
            },
            compress: async (input) => ({
                sessionID: input.sessionID,
                dryRun: input.dryRun === true,
                plan: {
                    sessionID: input.sessionID,
                    instruction: input.instruction,
                    timeoutMinutes: input.timeoutMinutes,
                    permission: "allow",
                    before: context.total,
                },
                before: context.total,
                after: 24500,
                chunks: 3,
                rounds: 1,
                blocks: 2,
            }),
        })
    },
})
`

function prepareFixture(options, harness = nodeDesktopHarness) {
    const fs = harness.fs
    assert(
        fs.existsSync(path.join(options.plugin, "gui", "plugin.toml")),
        `plugin ${options.plugin} has no gui/plugin.toml`,
    )
    const packagePath = path.join(options.plugin, "package.json")
    assert(fs.existsSync(packagePath), `plugin ${options.plugin} has no package.json`)
    const packageJson = JSON.parse(fs.readFileSync(packagePath, "utf8"))
    assert(
        packageJson?.name === "@mmabdpr/opencode-dcp",
        `plugin ${options.plugin} is not the DCP package`,
    )
    for (const built of [
        "dist/index.js",
        "dist/index.d.ts",
        "dist/tui.js",
        "dist/tui.d.ts",
        "dist/cli/main.js",
        "dist/cli/main.d.ts",
    ]) {
        assert(
            fs.existsSync(path.join(options.plugin, built)),
            `plugin ${options.plugin} has no built ${built}; build and verify the package at the capture commit before running the driver`,
        )
    }
    const fixture = path.join(harness.tmpdir(), `dcp-e2e-fixture-${harness.pid()}`)
    fs.rmSync(fixture, { recursive: true, force: true })
    fs.mkdirSync(fixture, { recursive: true })
    copyDirectory(path.join(options.plugin, "gui"), path.join(fixture, "gui"), harness)
    fs.writeFileSync(
        path.join(fixture, "server.mjs"),
        fs.readFileSync(path.join(scriptDir, "layer-b-fixture-server.mjs"), "utf8"),
    )
    fs.writeFileSync(
        path.join(fixture, "package.json"),
        `${JSON.stringify(
            {
                name: "dcp-e2e-fixture",
                private: true,
                type: "module",
                main: "./server.mjs",
                exports: {
                    ".": "./server.mjs",
                    "./gui-experimental": "./gui/plugin.toml",
                },
            },
            null,
            4,
        )}\n`,
    )
    const modules = path.join(options.plugin, "node_modules")
    if (fs.existsSync(modules)) {
        try {
            fs.symlinkSync(modules, path.join(fixture, "node_modules"), "dir")
        } catch (error) {
            if (error?.code !== "EEXIST") throw error
        }
    }
    return fixture
}

function prepareProfile(options, harness = nodeDesktopHarness) {
    const fs = harness.fs
    const home = path.join(harness.tmpdir(), `dcp-e2e-home-${harness.pid()}`)
    fs.rmSync(home, { recursive: true, force: true })
    fs.mkdirSync(home, { recursive: true })
    const workspace = options.workspace ?? path.join(home, "workspace")
    fs.mkdirSync(workspace, { recursive: true })
    return { home, workspace }
}

/**
 * @param {any} options
 * @param {any} [launchOptions]
 * @returns {Promise<any>}
 */
async function launchApp(options, { harness = nodeDesktopHarness, onSpawn = null } = {}) {
    const fs = harness.fs
    const fixture = prepareFixture(options, harness)
    const { home, workspace } = prepareProfile(options, harness)
    writeConfig(home, fixture, harness)
    const controlFile = options.controlFile ?? path.join(home, "dcp-e2e-control.json")
    fs.writeFileSync(controlFile, "{}\n")
    const stdoutPath = path.join(home, "opencode.stdout.log")
    const stderrPath = path.join(home, "opencode.stderr.log")
    const socketPath =
        options.socket ?? path.join(harness.tmpdir(), `dcp-e2e-${harness.pid()}`, "inspect.sock")
    fs.mkdirSync(path.dirname(socketPath), { recursive: true })
    try {
        fs.rmSync(socketPath, { force: true })
    } catch {
        // ignore
    }
    const stdoutFd = fs.openSync(stdoutPath, "w")
    let stderrFd
    try {
        stderrFd = fs.openSync(stderrPath, "w")
    } catch (error) {
        fs.closeSync(stdoutFd)
        throw error
    }
    let descriptorsClosed = false
    const closeDescriptors = () => {
        if (descriptorsClosed) return
        descriptorsClosed = true
        fs.closeSync(stdoutFd)
        fs.closeSync(stderrFd)
    }
    const spawnCwd = harness.cwd()
    const startedAt = harness.now().toISOString()
    const baseEnv = harness.env()
    const env = {
        ...baseEnv,
        HOME: home,
        XDG_CONFIG_HOME: path.join(home, ".config"),
        XDG_DATA_HOME: path.join(home, ".local", "share"),
        XDG_STATE_HOME: path.join(home, ".local", "state"),
        XDG_CACHE_HOME: path.join(home, ".cache"),
        RUNE_PREFS_DIR: path.join(home, ".rune"),
        OPENCODE_CONFIG_DIR: path.join(home, ".config", "opencode"),
        DCP_E2E_CONTROL_FILE: controlFile,
        DCP_E2E_DELAY_MS: baseEnv.DCP_E2E_DELAY_MS ?? "0",
    }
    const argv = [
        options.app,
        "--inspect-socket",
        socketPath,
        "--inspect-background",
        "--directory",
        workspace,
    ]
    let child
    let launched
    let spawnError = null
    let resolveSpawnError = () => {}
    const spawnErrorPromise = new Promise((resolve) => {
        resolveSpawnError = resolve
    })
    try {
        try {
            child = harness.spawn(argv[0], argv.slice(1), {
                cwd: spawnCwd,
                env,
                stdio: ["ignore", stdoutFd, stderrFd],
                detached: true,
            })
            child.once("error", (error) => {
                const original = error instanceof Error ? error : new Error(String(error))
                spawnError = original
                if (launched) launched.spawnError = original
                resolveSpawnError(original)
            })
            launched = {
                child,
                argv,
                startedAt,
                cwd: spawnCwd,
                socketPath,
                home,
                workspace,
                stdoutPath,
                stderrPath,
                fixture,
                controlFile,
            }
            if (spawnError) launched.spawnError = spawnError
            if (onSpawn) onSpawn(launched)
        } finally {
            closeDescriptors()
        }
    } catch (error) {
        if (!descriptorsClosed) closeDescriptors()
        throw error
    }
    child.unref()
    try {
        await waitForSocket(socketPath, harness.inspectorTimeoutMs ?? 30_000, harness, {
            get error() {
                return spawnError
            },
            promise: spawnErrorPromise,
        })
    } catch (error) {
        const readTail = (file) =>
            fs.existsSync(file)
                ? fs.readFileSync(file, "utf8").split("\n").slice(-40).join("\n")
                : ""
        throw new Error(
            `${error.message}\nOpenCode stdout tail:\n${readTail(stdoutPath)}\n` +
                `OpenCode stderr tail:\n${readTail(stderrPath)}`,
            { cause: error },
        )
    }
    return launched
}

async function waitForProcessGroupExit(pgid, timeoutMs, harness) {
    const started = harness.now().getTime()
    while (harness.processGroupAlive(pgid)) {
        if (harness.now().getTime() - started >= timeoutMs) return { timedOut: true }
        await harness.sleep(50)
    }
    return { timedOut: false }
}

async function stopLaunchedApp(launched, options = {}) {
    const harness = options.harness ?? nodeDesktopHarness
    const child = launched?.child
    if (!child) return { exitCode: null, signal: null, termination: null }
    const pid = child.pid
    const hasPid = typeof pid === "number" && Number.isFinite(pid) && pid > 0
    if (!hasPid) {
        return {
            exitCode: null,
            signal: child.signalCode ?? null,
            termination: null,
        }
    }
    const leaderAlive = () => child.exitCode === null && child.signalCode === null
    let termination = null
    let signalError = null
    if (options.terminate !== false) {
        const leaderWasAlive = leaderAlive()
        const groupWasAlive = harness.processGroupAlive(pid)
        if (leaderWasAlive || groupWasAlive) {
            const graceMs = options.graceMs ?? 5_000
            const waitStarted = harness.now().getTime()
            try {
                harness.kill(-pid, "SIGTERM")
                termination = "SIGTERM:process-group"
            } catch (error) {
                if (leaderAlive()) {
                    try {
                        child.kill("SIGTERM")
                        termination = "SIGTERM:process"
                    } catch {
                        termination = null
                        signalError = error
                    }
                } else {
                    signalError = error
                }
            }
            let leaderTimedOut = false
            if (leaderWasAlive) {
                const graceful = await harness.waitForExit(child, graceMs)
                leaderTimedOut = graceful.timedOut
            }
            const elapsed = harness.now().getTime() - waitStarted
            const groupGraceful = await waitForProcessGroupExit(
                pid,
                Math.max(0, graceMs - elapsed),
                harness,
            )
            if (leaderTimedOut || groupGraceful.timedOut) {
                try {
                    harness.kill(-pid, "SIGKILL")
                    termination = "SIGKILL:process-group"
                    signalError = null
                } catch (error) {
                    if (leaderAlive()) {
                        try {
                            child.kill("SIGKILL")
                            termination = "SIGKILL:process"
                            signalError = null
                        } catch {
                            signalError = error
                        }
                    } else {
                        signalError = error
                    }
                }
                const finalGroup = await waitForProcessGroupExit(pid, 2_000, harness)
                let finalLeaderTimedOut = false
                if (leaderAlive()) {
                    const finalLeader = await harness.waitForExit(child, 2_000)
                    finalLeaderTimedOut = finalLeader.timedOut
                }
                if (finalGroup.timedOut || finalLeaderTimedOut) {
                    const detail = signalError
                        ? `: ${signalError.message ?? String(signalError)}`
                        : ""
                    throw new Error(
                        `Desktop process group ${pid} did not shut down after SIGKILL${detail}`,
                    )
                }
            }
        }
    }
    return {
        exitCode: typeof child.exitCode === "number" ? child.exitCode : null,
        signal: child.signalCode ?? null,
        termination,
    }
}

function nextDesktopTraceStem(trace, harness = nodeDesktopHarness) {
    const fs = harness.fs
    let index = 1
    while (true) {
        const stem = index === 1 ? "desktop-process" : `desktop-process-${index}`
        const stdoutExists = fs.existsSync(path.join(trace.traceDir, `output/${stem}.stdout`))
        const stderrExists = fs.existsSync(path.join(trace.traceDir, `output/${stem}.stderr`))
        if (!stdoutExists && !stderrExists) return stem
        index += 1
    }
}

function retainDesktopProcess(
    launched,
    artifactRoot,
    harness = nodeDesktopHarness,
    cleanupError = null,
) {
    if (!launched || !artifactRoot) return null
    const fs = harness.fs
    const processDir = path.join(artifactRoot, "process")
    fs.mkdirSync(processDir, { recursive: true })
    const artifactStdoutFile = "process/desktop.stdout.log"
    const artifactStderrFile = "process/desktop.stderr.log"
    const retainedStdout = path.join(artifactRoot, artifactStdoutFile)
    const retainedStderr = path.join(artifactRoot, artifactStderrFile)
    const stdoutContents = fs.existsSync(launched.stdoutPath)
        ? fs.readFileSync(launched.stdoutPath)
        : ""
    const stderrContents = fs.existsSync(launched.stderrPath)
        ? fs.readFileSync(launched.stderrPath)
        : ""
    fs.writeFileSync(retainedStdout, stdoutContents)
    fs.writeFileSync(retainedStderr, stderrContents)
    const trace = traceEnvironment(harness)
    const finished = harness.now()
    const finishedAt = finished.toISOString()
    const exit = launched.exit ?? {}
    const baseRecord = {
        ts: launched.startedAt,
        finishedAt,
        runId: trace.runId,
        task: trace.task,
        commit: trace.commit,
        vm: trace.vm,
        seq: "desktop-process",
        recordedBy: "desktop-driver",
        label: "OpenCode Desktop process",
        processKind: "desktop-app",
        argv: launched.argv,
        command: launched.argv.map(shellQuote).join(" "),
        cwd: launched.cwd ?? harness.cwd(),
        environment: {},
        environmentUnset: [],
        pid: launched.child?.pid ?? null,
        exitCode: exit.exitCode ?? null,
        signal: exit.signal ?? null,
        termination: exit.termination ?? null,
        timedOut: false,
        durationMs: finished.getTime() - new Date(launched.startedAt).getTime(),
        error: launched.spawnError
            ? String(launched.spawnError.message ?? launched.spawnError)
            : null,
        cleanupError: cleanupError ? String(cleanupError.message ?? cleanupError) : null,
    }
    const record = {
        ...baseRecord,
        stdoutFile: artifactStdoutFile,
        stderrFile: artifactStderrFile,
    }
    fs.writeFileSync(
        path.join(processDir, "desktop-process.json"),
        `${JSON.stringify(record, null, 2)}\n`,
    )
    if (trace.traceDir) {
        const traceOutputDir = path.join(trace.traceDir, "output")
        fs.mkdirSync(traceOutputDir, { recursive: true })
        const stem = nextDesktopTraceStem(trace, harness)
        const stdoutFile = `output/${stem}.stdout`
        const stderrFile = `output/${stem}.stderr`
        fs.writeFileSync(path.join(trace.traceDir, stdoutFile), stdoutContents, { flag: "wx" })
        fs.writeFileSync(path.join(trace.traceDir, stderrFile), stderrContents, { flag: "wx" })
        appendTraceRecord(
            trace,
            {
                ...baseRecord,
                stdoutFile,
                stderrFile,
            },
            harness,
        )
    }
    log(
        `retained Desktop process output and exit (exit=${record.exitCode}, signal=${record.signal}) in ${processDir}`,
    )
    return record
}

/**
 * @param {any} [options]
 * @returns {Promise<any>}
 */
async function finishDesktopRun({
    launched = null,
    artifactRoot = null,
    keep = false,
    completed = false,
    failure = null,
    harness = nodeDesktopHarness,
} = {}) {
    if (!launched) return null
    let cleanupError = null
    const terminate = !(keep && completed && !failure)
    try {
        const exit = await stopLaunchedApp(launched, { terminate, harness })
        launched.exit = exit
    } catch (error) {
        cleanupError = error
        if (!launched.exit) {
            launched.exit = {
                exitCode:
                    typeof launched.child?.exitCode === "number" ? launched.child.exitCode : null,
                signal: launched.child?.signalCode ?? null,
                termination: null,
            }
        }
    }
    try {
        retainDesktopProcess(launched, artifactRoot, harness, cleanupError)
    } catch (error) {
        if (!cleanupError) cleanupError = error
    }
    if (cleanupError) {
        if (!failure) throw cleanupError
        log(`[dcp-e2e] cleanup after failure also failed: ${cleanupError.message}`)
    }
    return cleanupError
}

async function click(inspector, elements, selector) {
    const element = requireElement(elements, selector)
    const point = center(element.rect)
    await inspector.request("input", {
        events: [{ type: "click", x: point.x, y: point.y }],
        awaitFrame: false,
        timeout: 5,
    })
}

async function readTree(inspector) {
    const result = await inspector.request("tree", {})
    return {
        elements: result.tree.elements,
        revision: result.revision,
        viewport: result.tree.viewport,
    }
}

async function waitForTree(inspector, predicate, description, timeoutMs = 15_000) {
    const started = Date.now()
    let last = null
    while (Date.now() - started < timeoutMs) {
        last = await readTree(inspector)
        if (predicate(last.elements, last)) return last
        await sleep(150)
    }
    const keys = last?.elements
        ?.map((element) => element.key)
        .filter(Boolean)
        .slice(-30)
        .join(", ")
    throw new Error(`timed out waiting for ${description}; last keys: ${keys}`)
}

async function captureStep(context, journey, step, _tree, width, assertions = null) {
    await settleTrust(context)
    const tree = await readTree(context.inspector)
    const panel = findVisiblePanel(tree.elements, tree.viewport)
    assert(
        panel,
        `${journey}/${width}/${step}: dcp-panel is not visible in viewport ${JSON.stringify(tree.viewport)}`,
    )
    const actualWidth = Array.isArray(tree.viewport) ? tree.viewport[0] : width
    const report = checkPanelGeometry(tree, { width: actualWidth })
    const bounds = viewportSize(tree.viewport)
    if (bounds && !rectInside(panel.rect, bounds)) {
        throw new Error(
            `${journey}/${width}/${step}: panel ${JSON.stringify(panel.rect)} is clipped by ` +
                `viewport ${JSON.stringify(tree.viewport)}`,
        )
    }
    const directory = path.join(context.artifactRoot, journey, String(width))
    mkdirSync(directory, { recursive: true })
    const png = path.join(directory, `${step}.png`)
    const treePath = path.join(directory, `${step}.tree.json`)
    writeFileSync(treePath, `${JSON.stringify(tree, null, 2)}\n`)
    // The inspector only writes inside the app cwd or the system temp dir;
    // stage the capture in temp and retain it under the artifact root.
    const stagedPng = path.join(
        os.tmpdir(),
        `dcp-e2e-snap-${process.pid}-${Date.now()}-${width}-${step}.png`,
    )
    const snap = await context.inspector.request("snap", {
        path: stagedPng,
        rect: panel.rect,
    })
    copyFileSync(stagedPng, png)
    rmSync(stagedPng, { force: true })
    if (!report.ok) {
        throw new Error(`${journey}/${width}/${step}: ${report.failures.join("; ")}`)
    }
    const resolvedAssertions =
        typeof assertions === "function" ? assertions(tree, panel) : assertions
    context.manifest.steps.push({
        journey,
        width,
        requestedWidth: width,
        viewportWidth: actualWidth,
        step,
        png: path.relative(context.artifactRoot, png),
        tree: path.relative(context.artifactRoot, treePath),
        panel: panel.rect,
        viewport: tree.viewport,
        snap: snap ?? null,
        geometry: report,
        ...(resolvedAssertions === null ? {} : { assertions: resolvedAssertions }),
    })
    log(`${journey} ${width} ${step}: ${png}`)
    return { tree, report, png }
}

async function waitForServicePassword(home) {
    const file = path.join(home, ".config", "opencode", "service.json")
    const started = Date.now()
    while (Date.now() - started < 20_000) {
        if (existsSync(file)) {
            const parsed = JSON.parse(readFileSync(file, "utf8"))
            if (typeof parsed.password === "string" && parsed.password) return parsed.password
        }
        await sleep(100)
    }
    throw new Error(`the desktop service never wrote ${file}`)
}

async function apiRequest(context, method, route, body) {
    if (!context.servicePassword) {
        context.servicePassword = await waitForServicePassword(context.home)
    }
    const headers = {
        authorization: `Basic ${Buffer.from(`opencode:${context.servicePassword}`).toString("base64")}`,
    }
    if (body !== undefined) headers["content-type"] = "application/json"
    const response = await fetch(`${context.service}${route}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await response.text()
    if (!response.ok) {
        throw new Error(`service ${method} ${route} -> ${response.status}: ${text.slice(0, 500)}`)
    }
    return text ? JSON.parse(text) : null
}

async function settleTrust(context, timeoutMs = 5_000) {
    const { inspector } = context
    const started = Date.now()
    let tree = await readTree(inspector)
    while (Date.now() - started < timeoutMs) {
        if (findElement(tree.elements, { key: "plugin-trust-enable" })) {
            await click(inspector, tree.elements, { key: "plugin-trust-enable" })
            await sleep(400)
            tree = await readTree(inspector)
            continue
        }
        await sleep(200)
        const next = await readTree(inspector)
        if (!findElement(next.elements, { key: "plugin-trust-enable" })) return next
        tree = next
    }
    return tree
}

async function waitForTreeWithTrust(context, predicate, description, timeoutMs = 30_000) {
    const started = Date.now()
    let last = null
    while (Date.now() - started < timeoutMs) {
        last = await settleTrust(context, 1_500)
        if (predicate(last.elements, last)) return last
        await sleep(200)
    }
    const keys = last?.elements
        ?.map((element) => element.key)
        .filter(Boolean)
        .slice(-30)
        .join(", ")
    throw new Error(`timed out waiting for ${description}; last keys: ${keys}`)
}

async function dismissTrustModal(context) {
    const { inspector } = context
    await waitForTree(
        inspector,
        (elements) =>
            Boolean(findElement(elements, { key: "plugin-trust-enable" })) ||
            Boolean(findElement(elements, { key: "prompt" })) ||
            Boolean(findElement(elements, { key: "draft" })) ||
            Boolean(findElementByKeyPrefix(elements, "t-ses_")),
        "the desktop to leave the first-launch splash",
        90_000,
    )
    for (let attempt = 0; attempt < 25; attempt += 1) {
        const tree = await readTree(inspector)
        if (findElement(tree.elements, { key: "plugin-trust-enable" })) {
            await click(inspector, tree.elements, { key: "plugin-trust-enable" })
            await sleep(400)
            continue
        }
        if (
            findElement(tree.elements, { key: "prompt" }) ||
            findElement(tree.elements, { key: "draft" }) ||
            findElementByKeyPrefix(tree.elements, "t-ses_")
        ) {
            // The plugin-trust prompt can arrive a moment after the draft screen.
            await sleep(400)
            const settled = await readTree(inspector)
            if (!findElement(settled.elements, { key: "plugin-trust-enable" })) {
                return settled
            }
            continue
        }
        await sleep(300)
    }
    throw new Error("the plugin-trust modal never closed")
}

async function createSession(context) {
    const { inspector } = context
    let tree = await dismissTrustModal(context)
    const existing = findElementByKeyPrefix(tree.elements, "t-ses_")
    if (existing) return existing.key.slice("t-".length)
    if (!findElement(tree.elements, { key: "prompt" })) {
        tree = await waitForTreeWithTrust(
            context,
            (elements) => Boolean(findElement(elements, { key: "prompt" })),
            "the draft prompt",
            30_000,
        )
    }
    await click(inspector, tree.elements, { key: "prompt" })
    await inspector.request("input", {
        events: [{ type: "type", text: "DCP e2e session" }],
        awaitFrame: false,
        timeout: 5,
    })
    await sleep(300)
    tree = await dismissTrustModal(context)
    requireElement(tree.elements, { key: "submit" }, "the prompt submit control")
    await click(inspector, tree.elements, { key: "submit" })
    const started = Date.now()
    while (Date.now() - started < 90_000) {
        tree = await settleTrust(context, 1_000)
        const tab = findElementByKeyPrefix(tree.elements, "t-ses_")
        if (tab) return tab.key.slice("t-".length)
        const submit = findElement(tree.elements, { key: "submit" })
        if (submit && submit.disabled !== true) {
            await click(inspector, tree.elements, { key: "submit" })
        }
        await sleep(400)
    }
    throw new Error("timed out waiting for the new session tab")
}

async function openSession(context, session) {
    const { inspector } = context
    const tabKey = `t-${session.id}`
    const token = sessionPathToken(session.id)
    const active = (elements, tree) =>
        Boolean(panelForSession(elements, tree.viewport, session.id)) ||
        elements.some((element) => element.path.includes(`/session-header-${token}/`))
    const visibleTab = (elements, tree) => {
        const tab = findElement(elements, { key: tabKey })
        if (!tab) return null
        const bounds = viewportSize(tree.viewport)
        if (!bounds) return tab
        const point = center(tab.rect)
        return point.x >= 0 && point.x <= bounds[2] && point.y >= 0 && point.y <= bounds[3]
            ? tab
            : null
    }
    let tree = await readTree(inspector)
    if (active(tree.elements, tree)) {
        const tab = visibleTab(tree.elements, tree)
        if (tab) await click(inspector, tree.elements, { key: tabKey })
        return tree
    }
    const firstTab = visibleTab(tree.elements, tree)
    if (firstTab) {
        await click(inspector, tree.elements, { key: tabKey })
        try {
            return await waitForTreeWithTrust(
                context,
                (elements, current) => active(elements, current),
                `the routed session for ${session.id}`,
                30_000,
            )
        } catch (error) {
            // Fall through to the overflow control or home list.
        }
    }
    const overflowEnd = findElement(tree.elements, { key: "overflow-end" })
    if (overflowEnd) {
        await click(inspector, tree.elements, { key: "overflow-end" })
        await sleep(400)
        tree = await readTree(inspector)
        if (visibleTab(tree.elements, tree)) {
            await click(inspector, tree.elements, { key: tabKey })
            try {
                return await waitForTreeWithTrust(
                    context,
                    (elements, current) => active(elements, current),
                    `the routed session for ${session.id}`,
                    30_000,
                )
            } catch (error) {
                // Fall through to the home list.
            }
        }
    }
    let lastError = null
    for (let attempt = 0; attempt < 4; attempt += 1) {
        tree = await readTree(inspector)
        if (active(tree.elements, tree)) return tree
        const home = findElement(tree.elements, { key: "home" })
        if (home) await click(inspector, tree.elements, { key: "home" })
        try {
            tree = await waitForTreeWithTrust(
                context,
                (elements) =>
                    Boolean(findElement(elements, { text: session.title })) ||
                    Boolean(findElement(elements, { key: "home-page" })),
                "the home page",
                20_000,
            )
            if (!findElement(tree.elements, { text: session.title })) {
                tree = await waitForTreeWithTrust(
                    context,
                    (elements) => Boolean(findElement(elements, { text: session.title })),
                    `the home row for ${session.title}`,
                    20_000,
                )
            }
        } catch (error) {
            lastError = error
            continue
        }
        // The home page fades in; a click during the transition is dropped.
        await sleep(700)
        tree = await readTree(inspector)
        const row = findElement(tree.elements, { text: session.title })
        if (!row) continue
        const point = center(row.rect)
        await inspector.request("input", {
            events: [{ type: "click", x: point.x, y: point.y }],
            awaitFrame: false,
            timeout: 5,
        })
        try {
            return await waitForTreeWithTrust(
                context,
                (elements, current) => active(elements, current),
                `the routed session for ${session.id}`,
                30_000,
            )
        } catch (error) {
            lastError = error
        }
    }
    throw new Error(`the session ${session.id} never opened: ${lastError?.message ?? "no row"}`)
}

async function ensureSidePanelOpen(context) {
    const { inspector } = context
    let tree = await waitForTreeWithTrust(
        context,
        (elements) => {
            const region = findElement(elements, { key: "side-region-wrap" })
            return (
                Boolean(region && region.rect[2] > 0) ||
                Boolean(findElement(elements, { key: "side-toggle" }))
            )
        },
        "the review side-panel controls",
        30_000,
    )
    const region = findElement(tree.elements, { key: "side-region-wrap" })
    if (region && region.rect[2] > 0) return tree
    assert(
        findElement(tree.elements, { key: "side-toggle" }),
        "the review side-panel toggle is missing",
    )
    await click(inspector, tree.elements, { key: "side-toggle" })
    return waitForTreeWithTrust(
        context,
        (elements) => {
            const next = findElement(elements, { key: "side-region-wrap" })
            return Boolean(next && next.rect[2] > 0)
        },
        "the open review side panel",
        15_000,
    )
}

async function ensurePanel(context, sessionID) {
    const { inspector } = context
    let tree = await settleTrust(context, 500)
    if (panelForSession(tree.elements, tree.viewport, sessionID)) return tree
    tree = await ensureSidePanelOpen(context)
    if (!panelForSession(tree.elements, tree.viewport, sessionID)) {
        const launcher = findElement(tree.elements, { key: "side-launch-dcp-main" })
        if (launcher) await click(inspector, tree.elements, { key: "side-launch-dcp-main" })
    }
    return waitForTreeWithTrust(
        context,
        (elements, current) => Boolean(panelForSession(elements, current.viewport, sessionID)),
        `the visible DCP panel for ${sessionID}`,
        60_000,
    )
}

async function waitForSessionPanelData(context, sessionID, timeoutMs = 120_000) {
    try {
        return await waitForTreeWithTrust(
            context,
            (elements, tree) => {
                const panel = panelForSession(elements, tree.viewport, sessionID)
                return Boolean(panel && findElement(elements, { key: "context-card" }))
            },
            `the DCP panel data for ${sessionID}`,
            timeoutMs,
        )
    } catch (error) {
        const tree = await readTree(context.inspector)
        const message = findElement(tree.elements, { key: "panel-message" })
        if (message) throw new Error(`${error.message}; panel message: ${message.text ?? ""}`)
        throw error
    }
}

async function scrollCardIntoView(context, sessionID, key) {
    const { inspector } = context
    let tree = await settleTrust(context, 500)
    const element = findElement(tree.elements, { key })
    assert(element, `could not find ${key} before scrolling`)
    await inspector.request("action", {
        revision: tree.revision,
        key,
        action: "scrollIntoView",
    })
    await sleep(350)
    tree = await readTree(inspector)
    const panel = panelForSession(tree.elements, tree.viewport, sessionID)
    assert(panel, `no visible panel for ${sessionID} after scrolling ${key}`)
    const card = findElement(tree.elements, { key })
    assert(card, `${key} disappeared after scrollIntoView`)
    assert(
        card.path.startsWith(`${panel.path}/`),
        `${key} does not belong to the visible panel for ${sessionID}`,
    )
    assert(
        rectInside(card.rect, panel.rect),
        `${key} ${JSON.stringify(card.rect)} is not fully visible in the panel ` +
            `${JSON.stringify(panel.rect)}`,
    )
    for (const child of tree.elements) {
        if (!child.path.startsWith(`${card.path}/`) || !Array.isArray(child.rect)) continue
        assert(
            !horizontalOverflow(child.rect, card.rect),
            `${child.key ?? child.path} overflows ${key} horizontally ` +
                `(${JSON.stringify(child.rect)} vs ${JSON.stringify(card.rect)})`,
        )
        const parent = tree.elements.find((candidate) => candidate.path === parentPath(child.path))
        if (parent?.clips === true) {
            assert(
                !horizontalOverflow(child.rect, parent.rect),
                `${child.key ?? child.path} is horizontally clipped by ` +
                    `${parent.key ?? parent.path}`,
            )
        }
    }
    return tree
}

/**
 * Returns the tree after driving the DCP panel back to its scroll origin.
 *
 * The panel keeps its scroll offset across journeys and session switches, so a
 * `before` capture after an `oob` step would otherwise start mid-panel. A real
 * wheel gesture over the panel mirrors what a user does to scroll back up; the
 * follow-up assertions prove the header and Context title are actually visible
 * at the captured offset instead of trusting that the gesture moved the view.
 */
async function resetPanelToTop(context, sessionID) {
    const { inspector } = context
    let tree = await settleTrust(context, 300)
    let panel = panelForSession(tree.elements, tree.viewport, sessionID)
    assert(panel, `no visible panel for ${sessionID} before scrolling to the top`)
    const point = center(panel.rect)
    await inspector.request("input", {
        events: [{ type: "wheel", x: point.x, y: point.y, dx: 0, dy: 100_000, momentum: false }],
        awaitFrame: true,
        timeout: 5,
    })
    await sleep(250)
    tree = await readTree(inspector)
    panel = panelForSession(tree.elements, tree.viewport, sessionID)
    assert(panel, `no visible panel for ${sessionID} after scrolling to the top`)
    const refresh = findInPanel(tree.elements, panel, { text: "Refresh" })
    const contextCard = findInPanel(tree.elements, panel, { key: "context-card" })
    assert(refresh, "the DCP header Refresh button is not in the panel after scrolling to the top")
    assert(contextCard, "the Context card is not in the panel after scrolling to the top")
    assert(
        rectInside(refresh.rect, panel.rect),
        `the DCP header is not visible after scrolling to the top ` +
            `(${JSON.stringify(refresh.rect)} vs ${JSON.stringify(panel.rect)})`,
    )
    assert(
        rectInside(contextCard.rect, panel.rect),
        `the Context card is not visible after scrolling to the top ` +
            `(${JSON.stringify(contextCard.rect)} vs ${JSON.stringify(panel.rect)})`,
    )
    const contextTitle = findInPanel(tree.elements, panel, { text: "Context" })
    assert(
        contextTitle && contextTitle.path.startsWith(`${contextCard.path}/`),
        "the Context title is not visible after scrolling to the top",
    )
    for (const element of tree.elements) {
        if (parentPath(element.path) !== panel.path || !Array.isArray(element.rect)) continue
        assert(
            element.rect[1] >= panel.rect[1] - EPSILON,
            `the panel is still scrolled down: ${element.key ?? element.path} starts at ` +
                `${element.rect[1]} above the panel top ${panel.rect[1]}`,
        )
    }
    return tree
}

async function captureOobStep(context, journey, session, width, expectAgentless, options = {}) {
    const step = options.step ?? "oob"
    if (options.height) await resizeWindow(context, width, options.height)
    let tree = await scrollCardIntoView(context, session.id, "oob-card")
    if (options.resetToTop) tree = await resetPanelToTop(context, session.id)
    const panel = panelForSession(tree.elements, tree.viewport, session.id)
    assert(panel, `no visible panel for ${session.id} at ${JSON.stringify(tree.viewport)}`)
    const manual = findInPanel(tree.elements, panel, { key: "manual-card" })
    const oob = findInPanel(tree.elements, panel, { key: "oob-card" })
    assert(manual && oob, "the Manual and OOB cards are not visible in the panel")
    assert(
        rectInside(manual.rect, panel.rect),
        `the entire Manual card is not visible (${JSON.stringify(manual.rect)} vs ` +
            `${JSON.stringify(panel.rect)})`,
    )
    assert(
        rectInside(oob.rect, panel.rect),
        `the entire OOB card is not visible (${JSON.stringify(oob.rect)} vs ` +
            `${JSON.stringify(panel.rect)})`,
    )
    const manualSwitch = findInPanel(tree.elements, panel, {
        role: "switch",
        label: "Manual mode",
    })
    const instruction = findInPanel(tree.elements, panel, { key: "oob-instruction" })
    const timeout = findInPanel(tree.elements, panel, { key: "oob-timeout" })
    const preview = findInPanel(tree.elements, panel, { key: "oob-preview" })
    const run = findInPanel(tree.elements, panel, { key: "oob-run" })
    assert(manualSwitch, "the Manual mode switch is missing")
    assert(instruction && timeout && preview && run, "the OOB controls are missing")
    const warning = findInPanel(tree.elements, panel, { key: "agent-warning" })
    if (expectAgentless) {
        assert(warning, "the agentless panel lost its missing-agent warning")
        if (options.requireBanner) {
            assert(
                rectInside(warning.rect, panel.rect),
                `the top missing-agent banner is not fully visible ` +
                    `(${JSON.stringify(warning.rect)} vs ${JSON.stringify(panel.rect)})`,
            )
        }
        for (const [name, control] of [
            ["Manual mode", manualSwitch],
            ["OOB preview", preview],
            ["OOB run", run],
        ]) {
            assert(control.disabled === true, `${name} must be disabled for an agentless session`)
        }
    } else {
        assert(!warning, "the ready panel must not show the agentless warning")
        assert(manualSwitch.disabled !== true, "Manual mode must be enabled for an agent session")
        assert(preview.disabled !== true, "OOB preview must be enabled for an agent session")
        assert(run.disabled === true, "OOB run stays disabled until a preview is confirmed")
    }
    const capture = await captureStep(context, journey, step, tree, width, {
        entireOobVisible: rectInside(oob.rect, panel.rect),
        entireManualVisible: rectInside(manual.rect, panel.rect),
        agentWarningVisible: Boolean(warning && rectInside(warning.rect, panel.rect)),
        manualDisabled: manualSwitch.disabled === true,
        oobPreviewDisabled: preview.disabled === true,
        oobRunDisabled: run.disabled === true,
        agentWarning: Boolean(warning),
        scrolledWith: options.resetToTop ? "wheel-to-top" : "scrollIntoView",
    })
    if (options.requireBanner) {
        const finalPanel = panelForSession(capture.tree.elements, capture.tree.viewport, session.id)
        assert(finalPanel, `the agentless banner capture lost the visible panel for ${session.id}`)
        const finalWarning = findInPanel(capture.tree.elements, finalPanel, {
            key: "agent-warning",
        })
        const finalManual = findInPanel(capture.tree.elements, finalPanel, { key: "manual-card" })
        const finalOob = findInPanel(capture.tree.elements, finalPanel, { key: "oob-card" })
        assert(
            finalWarning && finalManual && finalOob,
            "the agentless banner capture lost the banner, Manual card, or OOB card",
        )
        for (const [name, element] of [
            ["missing-agent banner", finalWarning],
            ["Manual card", finalManual],
            ["OOB card", finalOob],
        ]) {
            assert(
                rectInside(element.rect, finalPanel.rect),
                `the agentless banner capture clips the ${name} ` +
                    `(${JSON.stringify(element.rect)} vs ${JSON.stringify(finalPanel.rect)})`,
            )
        }
        assert(
            finalWarning.rect[1] < finalManual.rect[1] && finalManual.rect[1] < finalOob.rect[1],
            "the agentless banner capture does not stack banner, Manual, and OOB cards",
        )
    }
    return capture
}

async function activateSession(context, session) {
    await openSession(context, session)
    await ensurePanel(context, session.id)
    return waitForTreeWithTrust(
        context,
        (elements, tree) => Boolean(panelForSession(elements, tree.viewport, session.id)),
        `the routed DCP panel for ${session.id}`,
        20_000,
    )
}

async function prepareContextSessions(context) {
    await dismissTrustModal(context)
    const directory = path.join(context.home, "Documents", "Default Project")
    mkdirSync(directory, { recursive: true })
    const createdPrimary = await apiRequest(context, "POST", "/api/session", {
        title: `DCP primary e2e ${process.pid}`,
        agent: "build",
        location: { directory },
    })
    const primary = {
        id: createdPrimary.data.id,
        title: createdPrimary.data.title,
        location: createdPrimary.data.location?.directory ?? directory,
        agent: "build",
    }
    await openSession(context, primary)
    await ensurePanel(context, primary.id)
    await waitForSessionPanelData(context, primary.id)
    const title = `DCP agentless e2e ${process.pid}`
    const created = await apiRequest(context, "POST", "/api/session", {
        title,
        location: { directory: primary.location },
    })
    const agentless = { id: created.data.id, title }
    await openSession(context, agentless)
    await ensurePanel(context, agentless.id)
    await waitForTreeWithTrust(
        context,
        (elements) => Boolean(findElement(elements, { key: "agent-warning" })),
        "the missing-agent warning",
        60_000,
    )
    const agentAppearsTitle = `DCP agent appears e2e ${process.pid}`
    const createdAppears = await apiRequest(context, "POST", "/api/session", {
        title: agentAppearsTitle,
        location: { directory: primary.location },
    })
    const agentAppears = { id: createdAppears.data.id, title: agentAppearsTitle }
    context.sessions = { primary, agentless, agentAppears }
}

async function resizeWindow(context, width, height = context.height) {
    await context.inspector.request("window.resize", {
        width,
        height,
        awaitFrame: false,
        timeout: 5,
    })
    await sleep(300)
}

async function journeyReadyPanel(context, width) {
    const { inspector } = context
    const session = context.sessions.primary
    // Switch sessions before narrowing: below ~600px the desktop replaces the
    // tab strip with a narrow tab sheet, but keeps the active panel mounted.
    await resizeWindow(context, WIDE_WIDTH)
    await activateSession(context, session)
    await resizeWindow(context, width)
    await ensurePanel(context, session.id)
    const beforeTree = await waitForSessionPanelData(context, session.id)
    assert(
        !findElement(beforeTree.elements, { key: "agent-warning" }),
        "the ready panel belongs to an agent session, not the agentless warning state",
    )
    const before = await resetPanelToTop(context, session.id)
    const beforeCapture = await captureStep(context, "wide-ready-panel", "before", before, width)
    await click(inspector, beforeCapture.tree.elements, { text: "Refresh" })
    await waitForTreeWithTrust(
        context,
        (_elements, tree) => isRefreshLoading(tree, session.id),
        "the refresh loading state",
        5_000,
    )
    await scrollCardIntoView(context, session.id, "oob-card")
    await waitForTreeWithTrust(
        context,
        (_elements, tree) => isVisibleRefreshLoading(tree, session.id),
        "the visible refresh loading state",
        5_000,
    )
    await captureStep(context, "wide-ready-panel", "action", null, width, (tree) =>
        assertVisibleRefreshState(tree, session.id),
    )
    await waitForTreeWithTrust(
        context,
        (_elements, tree) => isRefreshComplete(tree, session.id),
        "the refreshed ready panel",
        30_000,
    )
    const after = await resetPanelToTop(context, session.id)
    await captureStep(context, "wide-ready-panel", "after", after, width)
    const titles = after.elements
        .filter((element) => element.role === "text")
        .map((element) => element.text)
    assert(
        titles.some((text) => typeof text === "string" && text.includes("v4.0.0 · 8c2fff1")),
        "header shows the short commit, not unknown",
    )
    assert(
        !findElement(after.elements, { key: "panel-message" }),
        "ready panel shows data, not an error message",
    )
    if (width === 768) {
        await captureOobStep(context, "wide-ready-panel", session, width, false)
    }
}

async function journeyChatSwitch(context, width) {
    const { inspector } = context
    const primary = context.sessions.primary
    const agentless = context.sessions.agentless
    await resizeWindow(context, WIDE_WIDTH)
    await activateSession(context, primary)
    await resizeWindow(context, width)
    await ensurePanel(context, primary.id)
    await waitForSessionPanelData(context, primary.id)
    const before = await resetPanelToTop(context, primary.id)
    await captureStep(context, "chat-switch-no-agent", "before", before, width)
    await resizeWindow(context, WIDE_WIDTH)
    await openSession(context, agentless)
    await ensurePanel(context, agentless.id)
    await resizeWindow(context, width)
    await ensurePanel(context, agentless.id)
    const action = await waitForTreeWithTrust(
        context,
        (elements, tree) => Boolean(panelForSession(elements, tree.viewport, agentless.id)),
        "the agentless panel",
        30_000,
    )
    await captureStep(context, "chat-switch-no-agent", "action", action, width)
    const warned = await waitForTreeWithTrust(
        context,
        (_elements, tree) => isAgentlessRefreshIdle(tree, agentless.id),
        "the agentless refresh completion",
        60_000,
    )
    assert(
        findElement(warned.elements, { text: "No agent selected for this session." }),
        "missing-agent warning copy is visible",
    )
    const warnedPanel = panelForSession(warned.elements, warned.viewport, agentless.id)
    assert(warnedPanel, "the missing-agent warning belongs to the agentless session")
    const refresh = requireElement(warned.elements, { text: "Refresh" })
    assert(refresh.disabled !== true, "Refresh stays enabled for an agentless session")
    const warnedCapture = await captureStep(
        context,
        "chat-switch-no-agent",
        "after",
        warned,
        width,
        (tree) => assertAgentlessRefreshIdleState(tree, agentless.id),
    )
    await click(inspector, warnedCapture.tree.elements, { text: "Refresh" })
    const loading = await waitForTreeWithTrust(
        context,
        (_elements, tree) => isAgentlessRefreshLoading(tree, agentless.id),
        "the agentless refresh loading state",
        5_000,
    )
    const loadingCapture = await captureStep(
        context,
        "chat-switch-no-agent",
        "refresh-loading",
        loading,
        width,
        (tree) => assertAgentlessRefreshState(tree, agentless.id),
    )
    const refocus = await waitForTreeWithTrust(
        context,
        (_elements, tree) => isAgentlessRefreshIdle(tree, agentless.id),
        "the agentless refresh completion",
        30_000,
    )
    assert(
        Boolean(findElement(refocus.elements, { key: "agent-warning" })),
        "the warning survives a refresh of the agentless session",
    )
    const refocusCapture = await captureStep(
        context,
        "chat-switch-no-agent",
        "refocus",
        refocus,
        width,
        (tree) => assertAgentlessRefreshIdleState(tree, agentless.id),
    )
    assert(
        !readFileSync(loadingCapture.png).equals(readFileSync(warnedCapture.png)),
        "the agentless refresh loading frame must differ visibly from the ready warning frame",
    )
    assert(
        !readFileSync(loadingCapture.png).equals(readFileSync(refocusCapture.png)),
        "the agentless refresh loading frame must differ visibly from the settled warning frame",
    )
    if (width === 768) {
        await captureOobStep(context, "chat-switch-no-agent", agentless, width, true)
        await captureOobStep(context, "chat-switch-no-agent", agentless, width, true, {
            step: "oob-banner",
            height: AGENTLESS_BANNER_HEIGHT,
            resetToTop: true,
            requireBanner: true,
        })
        await resizeWindow(context, width)
    }
}

function writeManifest(context) {
    mkdirSync(context.artifactRoot, { recursive: true })
    writeFileSync(
        path.join(context.artifactRoot, "manifest.json"),
        `${JSON.stringify(
            {
                head: context.head,
                app: context.app,
                plugin: context.plugin,
                profile: context.home,
                service: context.service,
                vm: process.env.DCP_E2E_VM ?? null,
                os: process.env.DCP_E2E_OS ?? null,
                desktop: process.env.DCP_E2E_DESKTOP ?? null,
                command: process.argv.slice(2),
                startedAt: context.startedAt,
                finishedAt: new Date().toISOString(),
                widths: context.widths,
                realHostWidths: REAL_HOST_WIDTHS,
                layerAOnlyWidths: LAYER_A_ONLY_WIDTHS,
                hostLimitation: HOST_LIMITATION_EVIDENCE,
                amendedAcceptance:
                    "Real-host screenshots cover 768/1128; 320/480 are covered by Layer A only.",
                sessions: context.sessions ?? null,
                steps: context.manifest.steps,
            },
            null,
            2,
        )}\n`,
    )
}

async function desktopMain(argv = process.argv.slice(2), runtime = {}) {
    const { harness = nodeDesktopHarness, head: headOverride = null } = runtime
    const options = parseArgs(argv, harness.env())
    if (options.check) {
        const tree = JSON.parse(harness.fs.readFileSync(options.check, "utf8"))
        const report = checkPanelGeometry(tree, { width: options.widths[0] })
        if (!report.ok) {
            process.stderr.write(`${report.failures.join("\n")}\n`)
            process.exit(1)
        }
        process.stdout.write(`ok panel=${JSON.stringify(report.panel.rect)}\n`)
        return
    }
    const head = headOverride ?? gitHead()
    const artifactRoot =
        options.artifacts ?? path.join(repoRoot, "tests", "visual", "artifacts", head, "layer-b")
    harness.fs.mkdirSync(artifactRoot, { recursive: true })
    let launched = null
    let inspector = null
    let completed = false
    let failure = null
    const context = {
        head,
        app: options.app,
        plugin: options.plugin,
        widths: options.widths,
        height: options.height,
        artifactRoot,
        service: options.service,
        home: null,
        servicePassword: null,
        sessions: null,
        startedAt: harness.now().toISOString(),
        manifest: { steps: [] },
    }
    try {
        if (options.attach) {
            assert(options.socket, "--attach requires --socket")
            context.home = process.env.DCP_E2E_HOME ?? process.env.HOME
        } else {
            launched = await launchApp(options, {
                harness,
                onSpawn: (handle) => {
                    launched = handle
                },
            })
            options.socket = launched.socketPath
            context.home = launched.home
        }
        inspector = await new Inspector(options.socket).connect()
        context.inspector = inspector
        const hello = await inspector.request("hello", {})
        log(`connected to ${hello.protocol} v${hello.version} (${hello.defaultWindow})`)
        await inspector
            .request("window.appearance", { scheme: "light", awaitFrame: false, timeout: 5 })
            .catch(() => {})
        // Prepare sessions while the tab strip is usable. Narrow windows use a
        // tab sheet that cannot switch to a tab that is not currently open.
        await resizeWindow(context, WIDE_WIDTH)
        await prepareContextSessions(context)
        log(
            `sessions primary=${context.sessions.primary.id} ` +
                `agentless=${context.sessions.agentless.id}`,
        )
        for (const width of options.widths) {
            await journeyReadyPanel(context, width)
            await journeyChatSwitch(context, width)
        }
        writeManifest(context)
        log(`wrote ${context.manifest.steps.length} step captures to ${artifactRoot}`)
        completed = true
    } catch (error) {
        failure = error
        throw error
    } finally {
        let closeError = null
        try {
            inspector?.close()
        } catch (error) {
            closeError = error
        }
        await finishDesktopRun({
            launched,
            artifactRoot,
            keep: options.keep,
            completed,
            failure,
            harness,
        })
        if (closeError) {
            if (!failure) throw closeError
            log(`[dcp-e2e] inspector close after failure also failed: ${closeError.message}`)
        }
    }
}

export {
    parseArgs,
    desktopMain,
    gitHead,
    nodeDesktopHarness,
    sleep,
    log,
    assert,
    Inspector,
    findElement,
    requireElement,
    findInPanel,
    findElementByKeyPrefix,
    viewportSize,
    isPanelElement,
    panelForSession,
    findVisiblePanel,
    rectInside,
    launchApp,
    stopLaunchedApp,
    retainDesktopProcess,
    finishDesktopRun,
    click,
    readTree,
    waitForTree,
    apiRequest,
    settleTrust,
    waitForTreeWithTrust,
    openSession,
    ensurePanel,
    waitForSessionPanelData,
    scrollCardIntoView,
    resetPanelToTop,
    activateSession,
    prepareContextSessions,
    resizeWindow,
    WIDE_WIDTH,
    EPSILON,
    HOST_LIMITATION_EVIDENCE,
    REFRESH_LOADING_TEXT,
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    import("./layer-b-matrix-runner.mjs")
        .then(({ canonicalMain }) => canonicalMain())
        .catch((error) => {
            process.stderr.write(`[dcp-e2e] FAILED: ${error.stack ?? error.message}\n`)
            process.exit(1)
        })
}
