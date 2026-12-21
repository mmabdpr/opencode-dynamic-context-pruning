import { execFileSync } from "node:child_process"
import {
    copyFileSync,
    existsSync,
    mkdirSync,
    readFileSync,
    renameSync,
    rmSync,
    writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import process from "node:process"
import { loadMatrix } from "./load-matrix.mjs"
import {
    EXPECTED_ABSENT_STEPS,
    HOST_LIMITATION_EVIDENCE,
    LAYER_A_ONLY_WIDTHS,
    REAL_HOST_WIDTHS,
    matrixDigest,
    validateCanonicalMatrix,
    validateRunManifest,
} from "./layer-b-validators.mjs"
import {
    EPSILON,
    Inspector,
    WIDE_WIDTH,
    apiRequest,
    assert,
    assertVisibleRefreshState,
    checkPanelGeometry,
    click,
    ensurePanel,
    findElement,
    findElementByKeyPrefix,
    findInPanel,
    findVisiblePanel,
    gitHead,
    isPanelElement,
    isRefreshComplete,
    isRefreshLoading,
    isVisibleRefreshLoading,
    launchApp,
    log,
    openSession,
    panelForSession,
    parseArgs,
    prepareContextSessions,
    readTree,
    rectInside,
    resetPanelToTop,
    resizeWindow,
    scrollCardIntoView,
    settleTrust,
    sleep,
    viewportSize,
    waitForTreeWithTrust,
} from "./desktop-dcp.e2e.mjs"

const LAYER_A_MATRIX = await loadMatrix()

const OFFLINE_TEXT = "OpenCode server is offline."
const IDLE_TEXT = "Select a session to see DCP stats."
const LOADING_TEXT = "Loading DCP stats…"
const SAVING_TEXT = "Saving…"
const UNAVAILABLE_BADGE = "DCP unavailable"
const AVAILABLE_BADGE = "DCP available"
const DISABLED_BADGE = "Controls disabled"
const DISABLED_TEXT = "DCP controls are disabled."
const EMPTY_TEXT = "No DCP data for this session yet."
const UNKNOWN_OUTCOME_TEXT =
    "Outcome unknown: the response was lost before it arrived. The run may still be active; check the session before trying again. The panel will not retry or resubmit."
const RUN_FAILED_TEXT =
    "The out-of-band compression run failed. Check the refreshed snapshot before trying again; the panel will not retry."

function canonicalStep(journeyID, stepID) {
    const journey = LAYER_A_MATRIX.journeys.find((item) => item.id === journeyID)
    assert(journey, `unknown canonical journey ${journeyID}`)
    const step = journey.steps.find((item) => item.id === stepID)
    assert(step, `unknown canonical step ${journeyID}/${stepID}`)
    return { journey, step }
}

function freshControlState(reset) {
    return {
        reset,
        status: { hold: false, mode: "normal" },
        snapshot: { hold: false, mode: "normal" },
        manual: { hold: false, mode: "normal" },
        compress: { hold: false, mode: "completed" },
    }
}

function writeControlFile(context) {
    const temporary = `${context.controlFile}.${process.pid}.tmp`
    writeFileSync(temporary, `${JSON.stringify(context.control)}\n`)
    renameSync(temporary, context.controlFile)
}

function resetControl(context) {
    context.controlReset += 1
    context.control = freshControlState(context.controlReset)
    writeControlFile(context)
}

function patchControl(context, patch) {
    for (const [section, values] of Object.entries(patch)) {
        context.control[section] = { ...context.control[section], ...values }
    }
    writeControlFile(context)
}

function readPngDimensions(file) {
    if (!existsSync(file)) return null
    const bytes = readFileSync(file)
    if (bytes.length < 24) return null
    const signature = [137, 80, 78, 71, 13, 10, 26, 10]
    if (!signature.every((value, index) => bytes[index] === value)) return null
    if (bytes.toString("ascii", 12, 16) !== "IHDR") return null
    return {
        width: bytes.readUInt32BE(16),
        height: bytes.readUInt32BE(20),
        bytes: bytes.length,
    }
}

function nodeManifestIo(root) {
    return {
        readTree(relative) {
            const file = path.join(root, relative)
            if (!existsSync(file)) return null
            try {
                return JSON.parse(readFileSync(file, "utf8"))
            } catch {
                return null
            }
        },
        readPng(relative) {
            return readPngDimensions(path.join(root, relative))
        },
    }
}

function scopedElements(elements, scope) {
    if (scope.path === null) return elements
    return elements.filter(
        (element) => element.path === scope.path || element.path.startsWith(`${scope.path}/`),
    )
}

function tokenScope(elements, scope, bounds, tokens) {
    const scoped = scopedElements(elements, scope)
    const visible = scoped.filter((element) => {
        const rect = element.rect
        return (
            Array.isArray(rect) &&
            rect.length === 4 &&
            rect.every((value) => Number.isFinite(value)) &&
            rect[2] > 0 &&
            rect[3] > 0 &&
            rectInside(rect, bounds)
        )
    })
    for (const key of tokens.requiredKeys) {
        if (!visible.some((element) => element.key === key)) {
            throw new Error(`required key ${JSON.stringify(key)} is not visibly captured`)
        }
    }
    for (const text of tokens.requiredTexts) {
        if (
            !visible.some(
                (element) => typeof element.text === "string" && element.text.includes(text),
            )
        ) {
            throw new Error(`required text ${JSON.stringify(text)} is not visibly captured`)
        }
    }
    for (const key of tokens.forbiddenKeys) {
        if (scoped.some((element) => element.key === key)) {
            throw new Error(`forbidden key ${JSON.stringify(key)} is present in the capture`)
        }
    }
    for (const text of tokens.forbiddenTexts) {
        if (
            scoped.some(
                (element) => typeof element.text === "string" && element.text.includes(text),
            )
        ) {
            throw new Error(`forbidden text ${JSON.stringify(text)} is present in the capture`)
        }
    }
}

function matrixReadyPanel(tree, sessionID) {
    const panel = panelForSession(tree.elements, tree.viewport, sessionID)
    if (!panel) return false
    if (findInPanel(tree.elements, panel, { key: "panel-loading" })) return false
    return Boolean(findInPanel(tree.elements, panel, { key: "context-card" }))
}

function matrixLoadingPanel(tree, sessionID) {
    const panel = panelForSession(tree.elements, tree.viewport, sessionID)
    if (!panel) return false
    return Boolean(
        findInPanel(tree.elements, panel, { key: "panel-loading" }) ??
        findInPanel(tree.elements, panel, { text: LOADING_TEXT }),
    )
}

function matrixIdlePanel(tree) {
    const panel = findVisiblePanel(tree.elements, tree.viewport)
    if (!panel) return false
    if (findInPanel(tree.elements, panel, { key: "context-card" })) return false
    return Boolean(findInPanel(tree.elements, panel, { text: IDLE_TEXT }))
}

function offlinePanel(tree, sessionID) {
    const panel = panelForSession(tree.elements, tree.viewport, sessionID)
    if (!panel) return false
    return Boolean(
        findInPanel(tree.elements, panel, { key: "panel-notice" }) &&
        findInPanel(tree.elements, panel, { text: OFFLINE_TEXT }) &&
        findInPanel(tree.elements, panel, { key: "context-card" }),
    )
}

function manualControls(tree, sessionID) {
    const panel = panelForSession(tree.elements, tree.viewport, sessionID)
    if (!panel) return null
    const card = findInPanel(tree.elements, panel, { key: "manual-card" })
    const toggle = findInPanel(tree.elements, panel, { role: "switch", label: "Manual mode" })
    const state = findInPanel(tree.elements, panel, { label: "Manual mode state" })
    return { panel, card, toggle, state }
}

function oobControls(tree, sessionID) {
    const panel = panelForSession(tree.elements, tree.viewport, sessionID)
    if (!panel) return null
    return {
        panel,
        card: findInPanel(tree.elements, panel, { key: "oob-card" }),
        preview: findInPanel(tree.elements, panel, { key: "oob-preview" }),
        run: findInPanel(tree.elements, panel, { key: "oob-run" }),
        confirm: findInPanel(tree.elements, panel, { key: "oob-confirm" }),
        confirmBack: findInPanel(tree.elements, panel, { key: "oob-confirm-back" }),
        progress: findInPanel(tree.elements, panel, { key: "oob-progress" }),
        details: findInPanel(tree.elements, panel, { key: "oob-preview-details" }),
        result: findInPanel(tree.elements, panel, { key: "oob-result" }),
    }
}

function panelTexts(tree, sessionID) {
    const panel = panelForSession(tree.elements, tree.viewport, sessionID)
    if (!panel) return []
    return tree.elements
        .filter(
            (element) =>
                element.path.startsWith(`${panel.path}/`) && typeof element.text === "string",
        )
        .map((element) => element.text)
}

async function waitForMatrixTree(
    context,
    description,
    predicate,
    timeoutMs = 30_000,
    options = {},
) {
    const started = Date.now()
    let last = null
    while (Date.now() - started < timeoutMs) {
        last = await readTree(context.inspector)
        if (predicate(last)) return last
        await sleep(options.intervalMs ?? 100)
    }
    const panel = findVisiblePanel(last?.elements ?? [], last?.viewport)
    const texts = last?.elements
        .filter((element) => typeof element.text === "string")
        .slice(0, 40)
        .map((element) => element.text)
    const keys = last?.elements
        .map((element) => element.key)
        .filter(Boolean)
        .slice(-35)
        .join(", ")
    throw new Error(
        `timed out waiting for ${description}; panel=${Boolean(panel)} keys=${keys} texts=${JSON.stringify(texts)}`,
    )
}

function managedServicePids() {
    try {
        return execFileSync("pgrep", ["-f", "[o]pencode-cli serve --service"], {
            encoding: "utf8",
        })
            .split("\n")
            .map((value) => Number(value.trim()))
            .filter((value) => Number.isFinite(value) && value > 0)
    } catch {
        return []
    }
}

function killManagedService() {
    const pids = managedServicePids()
    assert(pids.length > 0, "the managed Desktop service process was not found")
    for (const pid of pids) {
        try {
            process.kill(pid, "SIGTERM")
        } catch {
            // The service may exit before the signal lands.
        }
    }
    log(`killed managed Desktop service pid(s) ${pids.join(",")}`)
    return pids
}

async function waitForOfflinePanel(context, sessionID) {
    return waitForMatrixTree(
        context,
        `the offline panel for ${sessionID}`,
        (tree) => offlinePanel(tree, sessionID),
        5_000,
        { intervalMs: 25 },
    )
}

async function waitForReloadIdlePanel(context) {
    return waitForMatrixTree(
        context,
        "the reloaded idle DCP panel",
        (tree) => matrixIdlePanel(tree),
        30_000,
        { intervalMs: 100 },
    )
}

async function waitForReadyPanel(context, sessionID, timeoutMs = 30_000) {
    return waitForMatrixTree(
        context,
        `the ready panel for ${sessionID}`,
        (tree) => matrixReadyPanel(tree, sessionID),
        timeoutMs,
    )
}

async function scrollToTop(context, sessionID) {
    try {
        return await resetPanelToTop(context, sessionID)
    } catch (error) {
        // Allow the final read to still feed a useful failure message.
        throw error
    }
}

async function scrollToCard(context, sessionID, key) {
    return scrollCardIntoView(context, sessionID, key)
}

function alternateSession(context, target) {
    if (target.id === context.sessions.primary.id) return context.sessions.agentless
    return context.sessions.primary
}

async function switchNormally(context, session, width) {
    await resizeWindow(context, WIDE_WIDTH, context.height)
    await openSession(context, session)
    await ensurePanel(context, session.id)
    await waitForReadyPanel(context, session.id)
    context.lastActiveId = session.id
    if (width !== WIDE_WIDTH) {
        await resizeWindow(context, width, context.height)
        await ensurePanel(context, session.id)
    }
}

async function prepareJourneyTarget(context, session, width, patch = {}) {
    resetControl(context)
    if (context.lastActiveId === session.id) {
        await switchNormally(context, alternateSession(context, session), WIDE_WIDTH)
    }
    patchControl(context, patch)
    await resizeWindow(context, WIDE_WIDTH, context.height)
    await openSession(context, session)
    await ensurePanel(context, session.id)
    context.lastActiveId = session.id
    await resizeWindow(context, width, context.height)
    await ensurePanel(context, session.id)
}

async function reopenTargetUnderControl(context, session, width) {
    await resizeWindow(context, WIDE_WIDTH, context.height)
    await openSession(context, session)
    await ensurePanel(context, session.id)
    context.lastActiveId = session.id
    await resizeWindow(context, width, context.height)
    await ensurePanel(context, session.id)
}

function captureTokenDefaults() {
    return { requiredTexts: [], requiredKeys: [], forbiddenTexts: [], forbiddenKeys: [] }
}

async function captureMatrixStep(context, journeyID, stepID, width, options = {}) {
    const { journey, step } = canonicalStep(journeyID, stepID)
    assert(
        width === 768 || width === 1128,
        `real-host captures support only 768 and 1128, got ${width}`,
    )
    const absentExpected = EXPECTED_ABSENT_STEPS.has(`${journey.id}/${step.id}`)
    const capture = options.capture ?? (absentExpected ? "viewport-absent" : "panel")
    assert(
        (capture === "viewport-absent") === absentExpected,
        `${journey.id}/${step.id} has the wrong capture mode ${capture}`,
    )
    const tree = options.preloadedTree ?? (await readTree(context.inspector))
    const viewport = tree.viewport
    assert(Array.isArray(viewport) && viewport.length >= 2, "tree viewport is missing")
    assert(
        viewport[0] === width,
        `${journey.id}/${width}/${step.id}: actual viewport width ${viewport[0]} != ${width}`,
    )
    assert(viewport[1] > 0, "tree viewport height must be positive")
    const bounds = [0, 0, viewport[0], viewport[1]]
    const tokens = { ...captureTokenDefaults(), ...(options.tokens ?? {}) }
    for (const key of ["requiredTexts", "requiredKeys", "forbiddenTexts", "forbiddenKeys"]) {
        tokens[key] = [...tokens[key]]
    }

    let panel = null
    let geometry = null
    let scope = { path: null }
    let snapRect = bounds
    if (capture === "viewport-absent") {
        assert(
            !tree.elements.some((element) => isPanelElement(element)),
            `${journey.id}/${width}/${step.id}: viewport-absent expects no DCP panel`,
        )
        geometry = {
            ok: true,
            reason: "no panel expected",
            panel: null,
            failures: [],
            absent: true,
        }
    } else {
        panel = options.sessionID
            ? panelForSession(tree.elements, viewport, options.sessionID)
            : findVisiblePanel(tree.elements, viewport)
        assert(
            panel,
            `${journey.id}/${width}/${step.id}: no visible DCP panel in viewport ${JSON.stringify(viewport)}`,
        )
        assert(
            rectInside(panel.rect, bounds),
            `${journey.id}/${width}/${step.id}: panel is clipped by the viewport`,
        )
        const report = await checkPanelGeometry(tree, { width: viewport[0] })
        assert(report.ok, `${journey.id}/${width}/${step.id}: ${report.failures.join("; ")}`)
        geometry = {
            ok: true,
            reason: null,
            panel: { key: panel.key ?? null, path: panel.path, rect: panel.rect },
            failures: [],
        }
        scope = { path: panel.path }
        snapRect = panel.rect
    }
    tokens.forbiddenKeys = tokens.forbiddenKeys.filter((key) => key !== "dcp-panel")
    tokenScope(tree.elements, scope, bounds, tokens)

    const directory = path.join(context.artifactRoot, journey.id, String(width))
    mkdirSync(directory, { recursive: true })
    const pngAbsolute = path.join(directory, `${step.id}.png`)
    const treeAbsolute = path.join(directory, `${step.id}.tree.json`)
    assert(!existsSync(pngAbsolute), `${journey.id}/${width}/${step.id}: PNG already exists`)
    assert(!existsSync(treeAbsolute), `${journey.id}/${width}/${step.id}: tree already exists`)
    writeFileSync(treeAbsolute, `${JSON.stringify(tree, null, 2)}\n`)
    const stagedPng = path.join(
        os.tmpdir(),
        `dcp-e2e-matrix-snap-${process.pid}-${Date.now()}-${width}-${journey.id}-${step.id}.png`,
    )
    let snap = null
    try {
        snap = await context.inspector.request("snap", { path: stagedPng, rect: snapRect })
        assert(
            existsSync(stagedPng),
            `${journey.id}/${width}/${step.id}: inspector did not write the snapshot PNG`,
        )
        copyFileSync(stagedPng, pngAbsolute)
    } finally {
        rmSync(stagedPng, { force: true })
    }
    const dimensions = readPngDimensions(pngAbsolute)
    assert(dimensions, `${journey.id}/${width}/${step.id}: captured PNG has no readable IHDR`)
    const scale = Number.isFinite(snap?.scale) && snap.scale > 0 ? snap.scale : 1
    const expectedHeight = capture === "viewport-absent" ? viewport[1] : snapRect[3]
    const expectedWidth = capture === "viewport-absent" ? viewport[0] : snapRect[2]
    const expectedSnapWidth = Math.ceil(expectedWidth * scale)
    const expectedSnapHeight = Math.ceil(expectedHeight * scale)
    assert(
        snap && snap.width === expectedSnapWidth && snap.height === expectedSnapHeight,
        `${journey.id}/${width}/${step.id}: inspector snap ${snap?.width}x${snap?.height} does not match ${expectedSnapWidth}x${expectedSnapHeight}`,
    )
    assert(
        dimensions.width === snap.width && dimensions.height === snap.height,
        `${journey.id}/${width}/${step.id}: PNG ${dimensions.width}x${dimensions.height} does not match snap ${snap.width}x${snap.height}`,
    )
    const resolvedAssertions =
        typeof options.assertions === "function"
            ? await options.assertions(tree, panel, geometry)
            : (options.assertions ?? {})
    const png = path.relative(context.artifactRoot, pngAbsolute)
    const treeRelative = path.relative(context.artifactRoot, treeAbsolute)
    const record = {
        journey: journey.id,
        width,
        requestedWidth: width,
        viewportWidth: viewport[0],
        step: step.id,
        states: [...step.states],
        description: step.description,
        capture,
        viewport,
        png: png.split(path.sep).join("/"),
        tree: treeRelative.split(path.sep).join("/"),
        panel: geometry.panel,
        snap: {
            frame: snap.frame ?? null,
            window: snap.window ?? null,
            width: snap.width,
            height: snap.height,
            scale,
            bytes: snap.bytes ?? dimensions.bytes,
        },
        geometry,
        tokens,
        assertions: resolvedAssertions,
    }
    context.manifest.steps.push(record)
    log(
        `${journey.id} ${width} ${step.id}: ${png}${capture === "viewport-absent" ? " (viewport absence)" : ""}`,
    )
    return { record, tree, panel, png: pngAbsolute, treePath: treeAbsolute, geometry, tokens }
}

async function freshPrimary(context, width, patch = {}) {
    const primary = context.sessions.primary
    await prepareJourneyTarget(context, primary, width, patch)
    return primary
}

async function startOobPreview(context, width) {
    const primary = await freshPrimary(context, width)
    patchControl(context, { compress: { hold: false, mode: "plan" } })
    let tree = await scrollToCard(context, primary.id, "oob-card")
    await click(context.inspector, tree.elements, { key: "oob-preview" })
    tree = await waitForMatrixTree(
        context,
        "the resolved compression preview",
        (current) => Boolean(oobControls(current, primary.id)?.details),
        20_000,
    )
    return { primary, tree }
}

async function captureOobConfirmStep(context, journeyID, width, primary) {
    await scrollToCard(context, primary.id, "oob-card")
    const tree = await readTree(context.inspector)
    return captureMatrixStep(context, journeyID, "confirm", width, {
        preloadedTree: tree,
        sessionID: primary.id,
        tokens: {
            requiredTexts: ["Confirm run", "Back", "Preview only — nothing has run yet."],
            requiredKeys: ["oob-confirm", "oob-confirm-back"],
            forbiddenKeys: ["oob-progress"],
        },
        assertions: { confirmPending: true },
    })
}

async function startOobRunAndCaptureConfirm(context, journeyID, width, options = {}) {
    const primary = await freshPrimary(context, width)
    patchControl(context, { compress: { hold: false, mode: "plan" } })
    let tree = await scrollToCard(context, primary.id, "oob-card")
    await click(context.inspector, tree.elements, { key: "oob-preview" })
    await waitForMatrixTree(
        context,
        "the resolved compression preview",
        (current) => Boolean(oobControls(current, primary.id)?.details),
        20_000,
    )
    tree = await scrollToCard(context, primary.id, "oob-card")
    await click(context.inspector, tree.elements, { key: "oob-run" })
    await waitForMatrixTree(
        context,
        "the OOB confirm buttons",
        (current) => Boolean(oobControls(current, primary.id)?.confirm),
        10_000,
    )
    const confirm =
        options.captureConfirm === false
            ? null
            : await captureOobConfirmStep(context, journeyID, width, primary)
    return { primary, confirm }
}

async function beginOobRunning(context, width, journeyID, mode) {
    const { primary } = await startOobRunAndCaptureConfirm(context, journeyID, width)
    patchControl(context, { compress: { hold: true, mode } })
    let tree = await scrollToCard(context, primary.id, "oob-card")
    await click(context.inspector, tree.elements, { key: "oob-confirm" })
    tree = await waitForMatrixTree(
        context,
        "the OOB running progress",
        (current) => Boolean(oobControls(current, primary.id)?.progress),
        10_000,
        { intervalMs: 50 },
    )
    tree = await scrollToCard(context, primary.id, "oob-card")
    await captureMatrixStep(context, journeyID, "running", width, {
        preloadedTree: await readTree(context.inspector),
        sessionID: primary.id,
        tokens: {
            requiredTexts: [
                "Out-of-band compression running",
                "Compression is running. No phase or round detail is streamed, and this panel cannot cancel the run.",
            ],
            requiredKeys: ["oob-progress", "oob-card"],
            forbiddenKeys: ["oob-result"],
        },
        assertions: { runPending: true },
    })
    return primary
}

async function waitForOobSettled(context, primary, description, predicate, timeoutMs = 20_000) {
    return waitForMatrixTree(
        context,
        description,
        (tree) => {
            const controls = oobControls(tree, primary.id)
            if (!controls) return false
            return predicate(tree, controls)
        },
        timeoutMs,
        { intervalMs: 100 },
    )
}

const JOURNEYS = {
    "ready-connected": async (context, width) => {
        const primary = await freshPrimary(context, width, {
            status: { hold: true, mode: "normal" },
            snapshot: { hold: true, mode: "normal" },
        })
        let tree = await waitForMatrixTree(
            context,
            "loading panel for ready-connected",
            (current) => matrixLoadingPanel(current, primary.id),
            10_000,
        )
        await captureMatrixStep(context, "ready-connected", "loading", width, {
            preloadedTree: tree,
            sessionID: primary.id,
            tokens: {
                requiredTexts: [LOADING_TEXT],
                requiredKeys: ["panel-loading"],
                forbiddenKeys: ["context-card"],
            },
            assertions: { phase: "loading" },
        })
        patchControl(context, { status: { hold: false }, snapshot: { hold: false } })
        tree = await waitForReadyPanel(context, primary.id)
        tree = await scrollToTop(context, primary.id)
        await captureMatrixStep(context, "ready-connected", "ready", width, {
            preloadedTree: tree,
            sessionID: primary.id,
            tokens: {
                requiredTexts: [
                    "DCP",
                    AVAILABLE_BADGE,
                    "v4.0.0 · 8c2fff1",
                    "Context",
                    "~31,500 tokens · current estimate",
                    "This session",
                ],
                requiredKeys: ["context-card", "session-stats-card"],
                forbiddenTexts: [LOADING_TEXT, EMPTY_TEXT],
                forbiddenKeys: ["panel-loading", "empty-data"],
            },
            assertions: { ready: true, manualOff: true, oobOff: true, allTimeClosed: true },
        })
        return primary
    },

    "no-session": async (context, width) => {
        await freshPrimary(context, width)
        killManagedService()
        const idleTree = await waitForReloadIdlePanel(context)
        await captureMatrixStep(context, "no-session", "idle", width, {
            preloadedTree: idleTree,
            sessionID: undefined,
            tokens: {
                requiredTexts: ["DCP", IDLE_TEXT, "Refresh"],
                requiredKeys: ["panel-message"],
                forbiddenTexts: [LOADING_TEXT, EMPTY_TEXT],
                forbiddenKeys: ["context-card", "panel-loading"],
            },
            assertions: { phase: "idle", refreshDisabled: true, noSessionRPC: true },
        })
        let tree = await readTree(context.inspector)
        const home = findElement(tree.elements, { key: "home" })
        assert(home, "home navigation button is missing for the no-session step")
        await click(context.inspector, tree.elements, { key: "home" })
        tree = await waitForMatrixTree(
            context,
            "the home page without a mounted DCP panel",
            (current) =>
                Boolean(findElement(current.elements, { key: "home-page" })) &&
                Boolean(findElement(current.elements, { text: "New session" })) &&
                !current.elements.some((element) => isPanelElement(element)),
            20_000,
        )
        await captureMatrixStep(context, "no-session", "no-session", width, {
            preloadedTree: tree,
            capture: "viewport-absent",
            tokens: {
                requiredTexts: ["New session"],
                requiredKeys: ["home-page"],
                forbiddenTexts: [IDLE_TEXT, OFFLINE_TEXT, EMPTY_TEXT],
                forbiddenKeys: ["dcp-panel"],
            },
            assertions: { phase: "no-session", noPanelMounted: true },
        })
        context.lastActiveId = null
    },

    "no-agent": async (context, width) => {
        const agentless = context.sessions.agentless
        await prepareJourneyTarget(context, agentless, width, {
            status: { hold: true, mode: "normal" },
            snapshot: { hold: true, mode: "normal" },
        })
        let tree = await waitForMatrixTree(
            context,
            "agentless loading panel",
            (current) => {
                const panel = panelForSession(current.elements, current.viewport, agentless.id)
                return Boolean(
                    panel &&
                    findInPanel(current.elements, panel, { key: "panel-loading" }) &&
                    findInPanel(current.elements, panel, { key: "agent-warning" }),
                )
            },
            10_000,
        )
        await captureMatrixStep(context, "no-agent", "loading", width, {
            preloadedTree: tree,
            sessionID: agentless.id,
            tokens: {
                requiredTexts: ["No agent selected for this session.", LOADING_TEXT],
                requiredKeys: ["panel-loading", "agent-warning"],
                forbiddenKeys: ["context-card"],
            },
            assertions: { agentWarning: true, phase: "loading" },
        })
        patchControl(context, { status: { hold: false }, snapshot: { hold: false } })
        tree = await waitForReadyPanel(context, agentless.id)
        tree = await scrollToTop(context, agentless.id)
        await captureMatrixStep(context, "no-agent", "ready", width, {
            preloadedTree: tree,
            sessionID: agentless.id,
            tokens: {
                requiredTexts: ["No agent selected for this session.", AVAILABLE_BADGE],
                requiredKeys: ["context-card", "agent-warning"],
                forbiddenTexts: [LOADING_TEXT, EMPTY_TEXT],
            },
            assertions: {
                agentWarning: true,
                controlsDisabled: true,
                refreshEnabled: true,
            },
        })
        return agentless
    },

    "chat-switch": async (context, width) => {
        const primary = context.sessions.primary
        await prepareJourneyTarget(context, primary, width)
        const createdAgent = await apiRequest(context, "POST", "/api/session", {
            title: `DCP agent appears ${width} e2e ${process.pid}`,
            location: { directory: primary.location },
        })
        const agentAppears = {
            id: createdAgent.data.id,
            title: createdAgent.data.title,
            location: createdAgent.data.location?.directory ?? primary.location,
        }
        context.sessions[`agentAppears${width}`] = agentAppears
        let tree = await waitForReadyPanel(context, primary.id)
        tree = await scrollToTop(context, primary.id)
        await captureMatrixStep(context, "chat-switch", "before", width, {
            preloadedTree: tree,
            sessionID: primary.id,
            tokens: {
                requiredTexts: [AVAILABLE_BADGE, "Context"],
                requiredKeys: ["context-card"],
                forbiddenTexts: ["No agent selected for this session."],
            },
            assertions: { ready: true },
        })
        patchControl(context, {
            status: { hold: true, mode: "normal" },
            snapshot: { hold: true, mode: "normal" },
        })
        await reopenTargetUnderControl(context, agentAppears, width)
        tree = await waitForMatrixTree(
            context,
            "chat-switch loading panel",
            (current) => {
                const panel = panelForSession(current.elements, current.viewport, agentAppears.id)
                return Boolean(
                    panel &&
                    findInPanel(current.elements, panel, { key: "panel-loading" }) &&
                    findInPanel(current.elements, panel, { key: "agent-warning" }),
                )
            },
            10_000,
        )
        await captureMatrixStep(context, "chat-switch", "action", width, {
            preloadedTree: tree,
            sessionID: agentAppears.id,
            tokens: {
                requiredTexts: ["No agent selected for this session.", LOADING_TEXT],
                requiredKeys: ["panel-loading", "agent-warning"],
                forbiddenKeys: ["context-card"],
            },
            assertions: { chatSwitch: true, loading: true, agentWarning: true },
        })
        patchControl(context, { status: { hold: false }, snapshot: { hold: false } })
        tree = await waitForReadyPanel(context, agentAppears.id)
        tree = await scrollToTop(context, agentAppears.id)
        await captureMatrixStep(context, "chat-switch", "after", width, {
            preloadedTree: tree,
            sessionID: agentAppears.id,
            tokens: {
                requiredTexts: ["No agent selected for this session.", AVAILABLE_BADGE],
                requiredKeys: ["context-card", "agent-warning"],
            },
            assertions: { chatSwitch: true, agentWarning: true, ready: true },
        })
        // Real host: sending a prompt in the composer records the default Build agent on the session.
        tree = await readTree(context.inspector)
        const prompt = findElement(tree.elements, { key: "prompt" })
        assert(prompt, "composer prompt is missing for agent-appears")
        await click(context.inspector, tree.elements, { key: "prompt" })
        await context.inspector.request("input", {
            events: [{ type: "type", text: "hello" }],
            awaitFrame: false,
            timeout: 5,
        })
        await sleep(300)
        tree = await waitForMatrixTree(
            context,
            "the enabled composer submit button",
            (current) => {
                const submit = findElement(current.elements, { key: "submit" })
                return Boolean(submit && submit.disabled !== true)
            },
            5_000,
            { intervalMs: 50 },
        )
        await click(context.inspector, tree.elements, { key: "submit" })
        tree = await waitForMatrixTree(
            context,
            "the agent-appears recovery",
            (current) => {
                const panel = panelForSession(current.elements, current.viewport, agentAppears.id)
                return Boolean(
                    panel &&
                    !findInPanel(current.elements, panel, { key: "agent-warning" }) &&
                    findInPanel(current.elements, panel, { key: "context-card" }) &&
                    !findInPanel(current.elements, panel, { key: "panel-loading" }),
                )
            },
            30_000,
        )
        tree = await scrollToTop(context, agentAppears.id)
        await captureMatrixStep(context, "chat-switch", "agent-appears", width, {
            preloadedTree: tree,
            sessionID: agentAppears.id,
            tokens: {
                requiredTexts: [AVAILABLE_BADGE, "Context"],
                requiredKeys: ["context-card"],
                forbiddenTexts: ["No agent selected for this session.", LOADING_TEXT],
                forbiddenKeys: ["agent-warning", "panel-loading"],
            },
            assertions: { chatSwitch: true, agentAppears: true, controlsEnabled: true },
        })
        return agentAppears
    },

    disabled: async (context, width) => {
        const primary = context.sessions.primary
        await prepareJourneyTarget(context, primary, width, {
            status: { hold: true, mode: "disabled" },
            snapshot: { hold: false, mode: "normal" },
        })
        let tree = await waitForMatrixTree(
            context,
            "disabled loading panel",
            (current) => matrixLoadingPanel(current, primary.id),
            10_000,
        )
        await captureMatrixStep(context, "disabled", "loading", width, {
            preloadedTree: tree,
            sessionID: primary.id,
            tokens: { requiredTexts: [LOADING_TEXT], requiredKeys: ["panel-loading"] },
            assertions: { phase: "loading" },
        })
        patchControl(context, { status: { hold: false, mode: "disabled" } })
        tree = await waitForMatrixTree(
            context,
            "disabled status panel",
            (current) => {
                const panel = panelForSession(current.elements, current.viewport, primary.id)
                if (!panel) return false
                return Boolean(
                    findInPanel(current.elements, panel, { text: DISABLED_TEXT }) &&
                    !findInPanel(current.elements, panel, { key: "panel-loading" }),
                )
            },
            20_000,
        )
        await captureMatrixStep(context, "disabled", "disabled", width, {
            preloadedTree: tree,
            sessionID: primary.id,
            tokens: {
                requiredTexts: [DISABLED_BADGE, "v4.0.0 · 8c2fff1", DISABLED_TEXT, "Refresh"],
                requiredKeys: ["panel-message"],
                forbiddenTexts: [LOADING_TEXT, EMPTY_TEXT],
                forbiddenKeys: ["context-card", "panel-loading"],
            },
            assertions: { phase: "disabled", snapshotSkipped: true, refreshEnabled: true },
        })
    },

    "connection-lost": async (context, width) => {
        const primary = context.sessions.primary
        await prepareJourneyTarget(context, primary, width)
        let tree = await waitForReadyPanel(context, primary.id)
        tree = await scrollToTop(context, primary.id)
        await captureMatrixStep(context, "connection-lost", "connected", width, {
            preloadedTree: tree,
            sessionID: primary.id,
            tokens: {
                requiredTexts: [AVAILABLE_BADGE, "Context"],
                requiredKeys: ["context-card"],
                forbiddenTexts: [OFFLINE_TEXT],
                forbiddenKeys: ["panel-notice"],
            },
            assertions: { connected: true },
        })
        killManagedService()
        const offline = await waitForOfflinePanel(context, primary.id)
        await captureMatrixStep(context, "connection-lost", "offline", width, {
            preloadedTree: offline,
            sessionID: primary.id,
            tokens: {
                requiredTexts: [UNAVAILABLE_BADGE, "v4.0.0 · 8c2fff1", OFFLINE_TEXT, "Context"],
                requiredKeys: ["panel-notice", "context-card"],
                forbiddenKeys: ["panel-loading"],
            },
            assertions: { connectionLost: true, staleDataRetained: true },
        })
        await waitForReloadIdlePanel(context)
        const reloadTree = await readTree(context.inspector)
        await click(context.inspector, reloadTree.elements, { key: "home" })
        await waitForMatrixTree(
            context,
            "the home page after reload",
            (current) =>
                Boolean(findElement(current.elements, { key: "home-page" })) &&
                !current.elements.some(isPanelElement),
            10_000,
        )
        patchControl(context, {
            status: { hold: true, mode: "normal" },
            snapshot: { hold: true, mode: "normal" },
        })
        await reopenTargetUnderControl(context, primary, width)
        tree = await waitForMatrixTree(
            context,
            "the reconnecting loading panel",
            (current) => matrixLoadingPanel(current, primary.id),
            20_000,
        )
        await captureMatrixStep(context, "connection-lost", "reconnecting", width, {
            preloadedTree: tree,
            sessionID: primary.id,
            tokens: { requiredTexts: [LOADING_TEXT], requiredKeys: ["panel-loading"] },
            assertions: { connectionLost: true, reconnecting: true, loading: true },
        })
        patchControl(context, { status: { hold: false }, snapshot: { hold: false } })
        tree = await waitForReadyPanel(context, primary.id)
        tree = await scrollToTop(context, primary.id)
        await captureMatrixStep(context, "connection-lost", "reconnected", width, {
            preloadedTree: tree,
            sessionID: primary.id,
            tokens: {
                requiredTexts: [AVAILABLE_BADGE, "Context", "~31,500 tokens · current estimate"],
                requiredKeys: ["context-card"],
                forbiddenTexts: [OFFLINE_TEXT, LOADING_TEXT],
                forbiddenKeys: ["panel-notice", "panel-loading"],
            },
            assertions: { reconnected: true, ready: true },
        })
        return primary
    },

    "status-error": async (context, width) => {
        const primary = context.sessions.primary
        await prepareJourneyTarget(context, primary, width, {
            status: { hold: true, mode: "http-error" },
            snapshot: { hold: false, mode: "normal" },
        })
        let tree = await waitForMatrixTree(
            context,
            "status-error loading panel",
            (current) => matrixLoadingPanel(current, primary.id),
            10_000,
        )
        await captureMatrixStep(context, "status-error", "loading", width, {
            preloadedTree: tree,
            sessionID: primary.id,
            tokens: { requiredTexts: [LOADING_TEXT], requiredKeys: ["panel-loading"] },
            assertions: { phase: "loading" },
        })
        patchControl(context, { status: { hold: false, mode: "http-error" } })
        tree = await waitForMatrixTree(
            context,
            "status-error panel",
            (current) => {
                const panel = panelForSession(current.elements, current.viewport, primary.id)
                if (!panel) return false
                return Boolean(
                    findInPanel(current.elements, panel, { key: "panel-message" }) &&
                    findInPanel(current.elements, panel, { text: "DCP request failed" }),
                )
            },
            20_000,
        )
        const errorText = findInPanel(
            tree.elements,
            panelForSession(tree.elements, tree.viewport, primary.id),
            { key: "panel-message" },
        )
        const errorMessage =
            errorText?.text ??
            tree.elements
                .filter(
                    (element) =>
                        typeof element.text === "string" &&
                        element.text.includes("DCP request failed"),
                )
                .map((element) => element.text)[0] ??
            ""
        await captureMatrixStep(context, "status-error", "error", width, {
            preloadedTree: tree,
            sessionID: primary.id,
            tokens: {
                requiredTexts: [UNAVAILABLE_BADGE, "DCP request failed (HTTP 500).", "Refresh"],
                requiredKeys: ["panel-message"],
                forbiddenTexts: [LOADING_TEXT, EMPTY_TEXT],
                forbiddenKeys: ["context-card", "panel-loading"],
            },
            assertions: { phase: "error", statusError: true, message: errorMessage },
        })
        patchControl(context, { status: { hold: false, mode: "normal" } })
        tree = await readTree(context.inspector)
        await click(context.inspector, tree.elements, { text: "Refresh" })
        tree = await waitForReadyPanel(context, primary.id)
        tree = await scrollToTop(context, primary.id)
        await captureMatrixStep(context, "status-error", "recovered", width, {
            preloadedTree: tree,
            sessionID: primary.id,
            tokens: {
                requiredTexts: [AVAILABLE_BADGE, "v4.0.0 · 8c2fff1", "Context"],
                requiredKeys: ["context-card"],
                forbiddenTexts: ["DCP request failed", LOADING_TEXT],
                forbiddenKeys: ["panel-message", "panel-loading"],
            },
            assertions: { phase: "ready", recovered: true },
        })
    },

    refresh: async (context, width) => {
        const primary = context.sessions.primary
        await prepareJourneyTarget(context, primary, width)
        let tree = await waitForReadyPanel(context, primary.id)
        tree = await scrollToTop(context, primary.id)
        await captureMatrixStep(context, "refresh", "before", width, {
            preloadedTree: tree,
            sessionID: primary.id,
            tokens: {
                requiredTexts: [AVAILABLE_BADGE, "Context"],
                requiredKeys: ["context-card"],
            },
            assertions: { ready: true },
        })
        patchControl(context, {
            status: { hold: true, mode: "normal" },
            snapshot: { hold: true, mode: "normal" },
        })
        tree = await readTree(context.inspector)
        await click(context.inspector, tree.elements, { text: "Refresh" })
        await waitForMatrixTree(
            context,
            "the refresh loading state",
            (current) => isRefreshLoading(current, primary.id),
            10_000,
            { intervalMs: 50 },
        )
        await scrollCardIntoView(context, primary.id, "oob-card")
        tree = await waitForMatrixTree(
            context,
            "the visible refresh loading state",
            (current) => isVisibleRefreshLoading(current, primary.id),
            5_000,
            { intervalMs: 50 },
        )
        await captureMatrixStep(context, "refresh", "loading", width, {
            preloadedTree: await readTree(context.inspector),
            sessionID: primary.id,
            tokens: {
                requiredTexts: ["Refreshing DCP stats…", "Compress out of band", "Preview"],
                requiredKeys: ["oob-card", "oob-preview"],
                forbiddenKeys: ["panel-loading"],
            },
            assertions: (current) => {
                assertVisibleRefreshState(current, primary.id)
                return { refresh: true, loadingVisible: true, refreshDisabled: true }
            },
        })
        patchControl(context, { status: { hold: false }, snapshot: { hold: false } })
        await waitForMatrixTree(
            context,
            "the refresh completion",
            (current) => isRefreshComplete(current, primary.id),
            20_000,
        )
        tree = await scrollToTop(context, primary.id)
        await captureMatrixStep(context, "refresh", "after", width, {
            preloadedTree: tree,
            sessionID: primary.id,
            tokens: {
                requiredTexts: [AVAILABLE_BADGE, "Context", "~31,500 tokens · current estimate"],
                requiredKeys: ["context-card"],
                forbiddenTexts: ["Refreshing DCP stats…", LOADING_TEXT],
                forbiddenKeys: ["panel-loading"],
            },
            assertions: { refresh: true, completed: true },
        })
    },

    "stats-empty": async (context, width) => {
        const primary = context.sessions.primary
        await prepareJourneyTarget(context, primary, width, {
            status: { hold: true, mode: "normal" },
            snapshot: { hold: true, mode: "empty" },
        })
        let tree = await waitForMatrixTree(
            context,
            "stats-empty loading panel",
            (current) => matrixLoadingPanel(current, primary.id),
            10_000,
        )
        await captureMatrixStep(context, "stats-empty", "loading", width, {
            preloadedTree: tree,
            sessionID: primary.id,
            tokens: { requiredTexts: [LOADING_TEXT], requiredKeys: ["panel-loading"] },
            assertions: { phase: "loading" },
        })
        patchControl(context, {
            status: { hold: false, mode: "normal" },
            snapshot: { hold: false, mode: "empty" },
        })
        tree = await waitForMatrixTree(
            context,
            "the empty stats panel",
            (current) => {
                const panel = panelForSession(current.elements, current.viewport, primary.id)
                return Boolean(
                    panel &&
                    findInPanel(current.elements, panel, { key: "empty-data" }) &&
                    !findInPanel(current.elements, panel, { key: "panel-loading" }),
                )
            },
            20_000,
        )
        tree = await scrollToTop(context, primary.id)
        await captureMatrixStep(context, "stats-empty", "empty", width, {
            preloadedTree: tree,
            sessionID: primary.id,
            tokens: {
                requiredTexts: [AVAILABLE_BADGE, EMPTY_TEXT, "~0 tokens · current estimate"],
                requiredKeys: ["empty-data", "context-card"],
                forbiddenTexts: [LOADING_TEXT],
                forbiddenKeys: ["panel-loading"],
            },
            assertions: { emptySnapshot: true, zeroTotals: true },
        })
    },

    "manual-mode": async (context, width) => {
        const primary = context.sessions.primary
        await prepareJourneyTarget(context, primary, width)
        let tree = await waitForReadyPanel(context, primary.id)
        tree = await scrollCardIntoView(context, primary.id, "manual-card")
        const manualOff = manualControls(tree, primary.id)
        assert(manualOff?.toggle, "Manual mode switch is missing")
        await captureMatrixStep(context, "manual-mode", "off", width, {
            preloadedTree: tree,
            sessionID: primary.id,
            tokens: {
                requiredTexts: [
                    "Manual mode",
                    "Off",
                    "Pauses automatic compression nudges for this session. Other automatic pruning may still run.",
                ],
                requiredKeys: ["manual-card"],
            },
            assertions: { manualState: "Off", pending: false },
        })
        patchControl(context, {
            manual: { hold: true, mode: "normal" },
            snapshot: { hold: true, mode: "normal" },
        })
        tree = await readTree(context.inspector)
        await click(context.inspector, tree.elements, {
            role: "switch",
            label: "Manual mode",
        })
        tree = await waitForMatrixTree(
            context,
            "the manual saving state",
            (current) => {
                const controls = manualControls(current, primary.id)
                if (!controls?.toggle) return false
                const texts = panelTexts(current, primary.id).join("\n")
                return (
                    texts.includes(SAVING_TEXT) &&
                    controls.toggle.disabled === true &&
                    controls.card !== undefined
                )
            },
            10_000,
            { intervalMs: 50 },
        )
        await scrollCardIntoView(context, primary.id, "manual-card")
        await captureMatrixStep(context, "manual-mode", "saving", width, {
            preloadedTree: await readTree(context.inspector),
            sessionID: primary.id,
            tokens: {
                requiredTexts: ["Manual mode", "Off", SAVING_TEXT],
                requiredKeys: ["manual-card"],
            },
            assertions: { manualState: "Off", pending: true, manualRpcPending: true },
        })
        patchControl(context, { manual: { hold: false, mode: "normal" } })
        await sleep(1_000)
        await scrollCardIntoView(context, primary.id, "manual-card")
        await captureMatrixStep(context, "manual-mode", "verifying", width, {
            preloadedTree: await readTree(context.inspector),
            sessionID: primary.id,
            tokens: {
                requiredTexts: ["Manual mode", "Off", SAVING_TEXT],
                requiredKeys: ["manual-card"],
            },
            assertions: { manualState: "Off", pending: true, verifyingSnapshot: true },
        })
        patchControl(context, { snapshot: { hold: false, mode: "normal" } })
        tree = await waitForMatrixTree(
            context,
            "the manual on state",
            (current) => {
                const controls = manualControls(current, primary.id)
                if (!controls?.toggle) return false
                const texts = panelTexts(current, primary.id).join("\n")
                return (
                    texts.includes("On") &&
                    !texts.includes(SAVING_TEXT) &&
                    controls.toggle.disabled !== true
                )
            },
            20_000,
        )
        await scrollCardIntoView(context, primary.id, "manual-card")
        tree = await readTree(context.inspector)
        await captureMatrixStep(context, "manual-mode", "on", width, {
            preloadedTree: tree,
            sessionID: primary.id,
            tokens: {
                requiredTexts: [
                    "Manual mode",
                    "On",
                    "Pauses automatic compression nudges for this session. Other automatic pruning may still run.",
                ],
                requiredKeys: ["manual-card"],
                forbiddenTexts: [SAVING_TEXT],
            },
            assertions: { manualState: "On", pending: false },
        })
    },

    "oob-preview-cancel": async (context, width) => {
        const primary = await freshPrimary(context, width)
        patchControl(context, { compress: { hold: false, mode: "plan" } })
        let tree = await scrollCardIntoView(context, primary.id, "oob-card")
        await captureMatrixStep(context, "oob-preview-cancel", "off", width, {
            preloadedTree: tree,
            sessionID: primary.id,
            tokens: {
                requiredTexts: ["Compress out of band", "Preview", "Run compression"],
                requiredKeys: ["oob-card", "oob-preview", "oob-run"],
                forbiddenKeys: ["oob-progress", "oob-result"],
            },
            assertions: (current) => {
                const controls = oobControls(current, primary.id)
                assert(controls?.preview?.disabled !== true, "Preview must be enabled off")
                assert(controls?.run?.disabled === true, "Run compression must start disabled")
                return { oobOff: true, previewEnabled: true, runDisabled: true }
            },
        })
        patchControl(context, { compress: { hold: true, mode: "plan" } })
        tree = await readTree(context.inspector)
        await click(context.inspector, tree.elements, { key: "oob-preview" })
        tree = await waitForMatrixTree(
            context,
            "the pending preview state",
            (current) => {
                const panel = panelForSession(current.elements, current.viewport, primary.id)
                return Boolean(
                    panel &&
                    findInPanel(current.elements, panel, {
                        text: "Resolving the compression plan…",
                    }),
                )
            },
            10_000,
            { intervalMs: 50 },
        )
        await scrollCardIntoView(context, primary.id, "oob-card")
        await captureMatrixStep(context, "oob-preview-cancel", "preview-pending", width, {
            preloadedTree: await readTree(context.inspector),
            sessionID: primary.id,
            tokens: {
                requiredTexts: ["Resolving the compression plan…", "Compress out of band"],
                requiredKeys: ["oob-card"],
                forbiddenKeys: ["oob-preview-details"],
            },
            assertions: { previewPending: true },
        })
        patchControl(context, { compress: { hold: false, mode: "plan" } })
        tree = await waitForMatrixTree(
            context,
            "the resolved preview details",
            (current) => Boolean(oobControls(current, primary.id)?.details),
            20_000,
        )
        await scrollCardIntoView(context, primary.id, "oob-card")
        await captureMatrixStep(context, "oob-preview-cancel", "preview", width, {
            preloadedTree: await readTree(context.inspector),
            sessionID: primary.id,
            tokens: {
                requiredTexts: [
                    "Preview only — nothing has run yet.",
                    "Resolved instruction:",
                    "Timeout:",
                    "Projected context before:",
                ],
                requiredKeys: ["oob-preview-details", "oob-run"],
                forbiddenKeys: ["oob-progress", "oob-result"],
            },
            assertions: { previewResolved: true },
        })
        tree = await readTree(context.inspector)
        await click(context.inspector, tree.elements, { key: "oob-run" })
        tree = await waitForMatrixTree(
            context,
            "the OOB confirm state",
            (current) => {
                const controls = oobControls(current, primary.id)
                return Boolean(controls?.confirm && controls?.confirmBack && !controls?.run)
            },
            10_000,
            { intervalMs: 50 },
        )
        await scrollCardIntoView(context, primary.id, "oob-card")
        await captureMatrixStep(context, "oob-preview-cancel", "confirm", width, {
            preloadedTree: await readTree(context.inspector),
            sessionID: primary.id,
            tokens: {
                requiredTexts: ["Confirm run", "Back", "Preview only — nothing has run yet."],
                requiredKeys: ["oob-confirm", "oob-confirm-back"],
                forbiddenKeys: ["oob-progress", "oob-result"],
            },
            assertions: { confirmPending: true },
        })
        tree = await readTree(context.inspector)
        await click(context.inspector, tree.elements, { key: "oob-confirm-back" })
        tree = await waitForMatrixTree(
            context,
            "the cancelled confirm state",
            (current) => {
                const controls = oobControls(current, primary.id)
                return Boolean(controls?.run && !controls?.confirm && controls?.details)
            },
            10_000,
            { intervalMs: 50 },
        )
        await scrollCardIntoView(context, primary.id, "oob-card")
        await captureMatrixStep(context, "oob-preview-cancel", "cancel", width, {
            preloadedTree: await readTree(context.inspector),
            sessionID: primary.id,
            tokens: {
                requiredTexts: ["Preview only — nothing has run yet.", "Run compression"],
                requiredKeys: ["oob-run", "oob-preview-details"],
                forbiddenKeys: ["oob-confirm", "oob-confirm-back", "oob-progress", "oob-result"],
            },
            assertions: { confirmCancelled: true, runNotStarted: true },
        })
    },

    "oob-run-success": async (context, width) => {
        const { primary } = await startOobRunAndCaptureConfirm(context, "oob-run-success", width)
        patchControl(context, { compress: { hold: true, mode: "completed" } })
        let tree = await scrollCardIntoView(context, primary.id, "oob-card")
        await click(context.inspector, tree.elements, { key: "oob-confirm" })
        tree = await waitForMatrixTree(
            context,
            "the OOB running state",
            (current) => Boolean(oobControls(current, primary.id)?.progress),
            10_000,
            { intervalMs: 50 },
        )
        await scrollCardIntoView(context, primary.id, "oob-card")
        await captureMatrixStep(context, "oob-run-success", "running", width, {
            preloadedTree: await readTree(context.inspector),
            sessionID: primary.id,
            tokens: {
                requiredTexts: [
                    "Compression is running. No phase or round detail is streamed, and this panel cannot cancel the run.",
                ],
                requiredKeys: ["oob-progress", "oob-card"],
                forbiddenKeys: ["oob-result"],
            },
            assertions: { runPending: true },
        })
        patchControl(context, { compress: { hold: false, mode: "completed" } })
        tree = await waitForOobSettled(
            context,
            primary,
            "the successful OOB result",
            (current, controls) => Boolean(controls.result && !controls.progress),
        )
        await waitForMatrixTree(
            context,
            "the OOB success refresh",
            (current) => Boolean(findElement(current.elements, { text: "Refresh" })),
            20_000,
        )
        await scrollCardIntoView(context, primary.id, "oob-card")
        tree = await readTree(context.inspector)
        await captureMatrixStep(context, "oob-run-success", "success", width, {
            preloadedTree: tree,
            sessionID: primary.id,
            tokens: {
                requiredTexts: [
                    "Last out-of-band result",
                    "Completed",
                    "Context before",
                    "Context after",
                    "Token delta",
                    "Rounds",
                    "Chunks",
                ],
                requiredKeys: ["oob-result", "oob-card"],
                forbiddenKeys: ["oob-progress"],
            },
            assertions: { stopped: "completed", resultVisible: true },
        })
    },

    "oob-run-error": async (context, width) => {
        const { primary } = await startOobRunAndCaptureConfirm(context, "oob-run-error", width, {
            captureConfirm: false,
        })
        patchControl(context, { compress: { hold: true, mode: "typed-run-failed" } })
        let tree = await scrollCardIntoView(context, primary.id, "oob-card")
        await click(context.inspector, tree.elements, { key: "oob-confirm" })
        await waitForMatrixTree(
            context,
            "the OOB running state before error",
            (current) => Boolean(oobControls(current, primary.id)?.progress),
            10_000,
            { intervalMs: 50 },
        )
        await scrollCardIntoView(context, primary.id, "oob-card")
        await captureMatrixStep(context, "oob-run-error", "running", width, {
            preloadedTree: await readTree(context.inspector),
            sessionID: primary.id,
            tokens: {
                requiredTexts: [
                    "Compression is running. No phase or round detail is streamed, and this panel cannot cancel the run.",
                ],
                requiredKeys: ["oob-progress", "oob-card"],
                forbiddenKeys: ["oob-result"],
            },
            assertions: { runPending: true },
        })
        patchControl(context, { compress: { hold: false, mode: "typed-run-failed" } })
        await waitForMatrixTree(
            context,
            "the OOB run-failed state",
            (current) => {
                const texts = panelTexts(current, primary.id).join("\n")
                const controls = oobControls(current, primary.id)
                return (
                    texts.includes(RUN_FAILED_TEXT) &&
                    Boolean(controls && !controls.progress && !controls.result)
                )
            },
            20_000,
        )
        await waitForMatrixTree(
            context,
            "the OOB failure post-run refresh",
            (current) => {
                const text = panelTexts(current, primary.id).join("\n")
                return text.includes(RUN_FAILED_TEXT) && text.includes("Refresh")
            },
            20_000,
        )
        await scrollCardIntoView(context, primary.id, "oob-card")
        tree = await readTree(context.inspector)
        await captureMatrixStep(context, "oob-run-error", "error", width, {
            preloadedTree: tree,
            sessionID: primary.id,
            tokens: {
                requiredTexts: [RUN_FAILED_TEXT, "Compress out of band"],
                requiredKeys: ["oob-card"],
                forbiddenTexts: ["Last out-of-band result"],
                forbiddenKeys: ["oob-progress", "oob-result"],
            },
            assertions: { failureKind: "run-failed", refreshedAfterFailure: true },
        })
    },

    "oob-outcome-unknown": async (context, width) => {
        const { primary } = await startOobRunAndCaptureConfirm(
            context,
            "oob-outcome-unknown",
            width,
            { captureConfirm: false },
        )
        patchControl(context, { compress: { hold: true, mode: "http-error" } })
        let tree = await scrollCardIntoView(context, primary.id, "oob-card")
        await click(context.inspector, tree.elements, { key: "oob-confirm" })
        await waitForMatrixTree(
            context,
            "the OOB running state before unknown outcome",
            (current) => Boolean(oobControls(current, primary.id)?.progress),
            10_000,
            { intervalMs: 50 },
        )
        await scrollCardIntoView(context, primary.id, "oob-card")
        await captureMatrixStep(context, "oob-outcome-unknown", "running", width, {
            preloadedTree: await readTree(context.inspector),
            sessionID: primary.id,
            tokens: {
                requiredTexts: [
                    "Compression is running. No phase or round detail is streamed, and this panel cannot cancel the run.",
                ],
                requiredKeys: ["oob-progress", "oob-card"],
                forbiddenKeys: ["oob-result"],
            },
            assertions: { runPending: true },
        })
        patchControl(context, { compress: { hold: false, mode: "http-error" } })
        await waitForMatrixTree(
            context,
            "the OOB unknown-outcome state",
            (current) => {
                const texts = panelTexts(current, primary.id).join("\n")
                const controls = oobControls(current, primary.id)
                return (
                    texts.includes(UNKNOWN_OUTCOME_TEXT) &&
                    Boolean(controls && !controls.progress && !controls.result)
                )
            },
            20_000,
        )
        await waitForMatrixTree(
            context,
            "the OOB unknown-outcome post-run refresh",
            (current) => {
                const text = panelTexts(current, primary.id).join("\n")
                return text.includes(UNKNOWN_OUTCOME_TEXT) && text.includes("Refresh")
            },
            20_000,
        )
        await scrollCardIntoView(context, primary.id, "oob-card")
        tree = await readTree(context.inspector)
        await captureMatrixStep(context, "oob-outcome-unknown", "outcome-unknown", width, {
            preloadedTree: tree,
            sessionID: primary.id,
            tokens: {
                requiredTexts: [UNKNOWN_OUTCOME_TEXT, "Compress out of band"],
                requiredKeys: ["oob-card"],
                forbiddenTexts: ["Last out-of-band result"],
                forbiddenKeys: ["oob-progress", "oob-result"],
            },
            assertions: { failureKind: "unknown-outcome", refreshedAfterFailure: true },
        })
    },

    "all-time": async (context, width) => {
        const primary = await freshPrimary(context, width)
        await waitForReadyPanel(context, primary.id)
        let tree = await scrollCardIntoView(context, primary.id, "all-time")
        const trigger = () => {
            const element = tree.elements.find((item) => item.key === "all-time-trigger")
            assert(element, "all-time trigger is missing")
            return element
        }
        assert(trigger().expanded !== true, "all-time should start closed")
        await captureMatrixStep(context, "all-time", "closed", width, {
            preloadedTree: tree,
            sessionID: primary.id,
            tokens: {
                requiredTexts: ["All-time DCP stats"],
                requiredKeys: ["all-time", "all-time-trigger"],
                forbiddenTexts: [],
                forbiddenKeys: ["panel-loading", "panel-message", "empty-data"],
            },
            assertions: { allTimeOpen: false, collapsed: true, triggerExpanded: false },
        })
        tree = await readTree(context.inspector)
        await click(context.inspector, tree.elements, { key: "all-time-trigger" })
        tree = await waitForMatrixTree(
            context,
            "the open all-time statistics",
            (current) => {
                const panel = panelForSession(current.elements, current.viewport, primary.id)
                if (!panel) return false
                const triggerElement = current.elements.find(
                    (item) => item.key === "all-time-trigger",
                )
                return Boolean(
                    triggerElement?.expanded === true &&
                    findInPanel(current.elements, panel, {
                        text: "Estimated tokens pruned",
                    }) &&
                    findInPanel(current.elements, panel, { text: "Tools pruned" }),
                )
            },
            10_000,
            { intervalMs: 50 },
        )
        await scrollCardIntoView(context, primary.id, "all-time")
        tree = await readTree(context.inspector)
        await captureMatrixStep(context, "all-time", "open", width, {
            preloadedTree: tree,
            sessionID: primary.id,
            tokens: {
                requiredTexts: [
                    "All-time DCP stats",
                    "Estimated tokens pruned",
                    "Tools pruned",
                    "Messages pruned",
                    "Sessions with recorded pruning",
                ],
                requiredKeys: ["all-time", "all-time-trigger"],
            },
            assertions: { allTimeOpen: true, expanded: true },
        })
    },
}

function writeLayerBManifest(context) {
    mkdirSync(context.artifactRoot, { recursive: true })
    const manifest = {
        schemaVersion: 1,
        layer: "B",
        evidenceScope: "real-host",
        matrixDigest: matrixDigest(LAYER_A_MATRIX),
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
    }
    writeFileSync(
        path.join(context.artifactRoot, "manifest.json"),
        `${JSON.stringify(manifest, null, 2)}\n`,
    )
    const errors = validateRunManifest(
        manifest,
        LAYER_A_MATRIX,
        nodeManifestIo(context.artifactRoot),
    )
    if (errors.length > 0) {
        throw new Error(`manifest validation failed:\n - ${errors.join("\n - ")}`)
    }
    return manifest
}

export async function canonicalMain(argv = process.argv.slice(2)) {
    const options = parseArgs(argv)
    if (options.check) {
        const tree = JSON.parse(readFileSync(options.check, "utf8"))
        const report = checkPanelGeometry(tree, { width: options.widths[0] })
        if (!report.ok) {
            process.stderr.write(`${report.failures.join("\n")}\n`)
            process.exit(1)
        }
        process.stdout.write(`ok panel=${JSON.stringify(report.panel.rect)}\n`)
        return
    }
    const matrixErrors = validateCanonicalMatrix(LAYER_A_MATRIX)
    if (matrixErrors.length > 0) {
        throw new Error(`canonical matrix validation failed: ${matrixErrors.join("; ")}`)
    }
    const widths = [...options.widths]
    if (
        widths.length !== REAL_HOST_WIDTHS.length ||
        widths.some((width, index) => width !== REAL_HOST_WIDTHS[index])
    ) {
        throw new Error(
            `real-host matrix requires --widths ${REAL_HOST_WIDTHS.join(",")}; 320/480 are Layer A only`,
        )
    }
    const head = gitHead()
    const artifactRoot =
        options.artifacts ??
        path.join(repoRootDefault(), "tests", "visual", "artifacts", head, "layer-b")
    const context = {
        head,
        app: options.app,
        plugin: options.plugin,
        widths,
        height: options.height,
        artifactRoot,
        service: options.service,
        home: null,
        servicePassword: null,
        sessions: null,
        startedAt: new Date().toISOString(),
        manifest: { steps: [] },
        controlFile: null,
        controlReset: 0,
        control: freshControlState(0),
        lastActiveId: null,
    }
    let launched = null
    let inspector = null
    try {
        mkdirSync(artifactRoot, { recursive: true })
        if (options.attach) {
            assert(options.socket, "--attach requires --socket")
            context.home = process.env.DCP_E2E_HOME ?? process.env.HOME
            context.controlFile =
                process.env.DCP_E2E_CONTROL_FILE ?? path.join(context.home, "dcp-e2e-control.json")
        } else {
            launched = await launchApp(options)
            options.socket = launched.socketPath
            context.home = launched.home
            context.controlFile = launched.controlFile
        }
        resetControl(context)
        inspector = await new Inspector(options.socket).connect()
        context.inspector = inspector
        const hello = await inspector.request("hello", {})
        log(`connected to ${hello.protocol} v${hello.version} (${hello.defaultWindow})`)
        await inspector
            .request("window.appearance", { scheme: "light", awaitFrame: false, timeout: 5 })
            .catch(() => {})
        await resizeWindow(context, WIDE_WIDTH, context.height)
        await prepareContextSessions(context)
        context.lastActiveId = context.sessions.agentless.id
        log(
            `sessions primary=${context.sessions.primary.id} ` +
                `agentless=${context.sessions.agentless.id} ` +
                `agentAppears=${context.sessions.agentAppears.id}`,
        )
        for (const width of widths) {
            for (const journey of LAYER_A_MATRIX.journeys) {
                const handler = JOURNEYS[journey.id]
                assert(handler, `no real-host journey handler for ${journey.id}`)
                await handler(context, width)
            }
        }
        const manifest = writeLayerBManifest(context)
        log(`wrote and validated ${manifest.steps.length} canonical captures to ${artifactRoot}`)
    } finally {
        inspector?.close()
        if (launched && !options.keep) {
            try {
                process.kill(-launched.child.pid, "SIGTERM")
            } catch {
                // The app may already be gone.
            }
        }
    }
}

function repoRootDefault() {
    const here = path.dirname(new URL(import.meta.url).pathname)
    return path.resolve(here, "..", "..")
}
