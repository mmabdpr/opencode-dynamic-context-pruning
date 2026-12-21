import { createHash } from "node:crypto"

/** Widths captured in the real Desktop host (all other matrix widths are Layer A only). */
export const REAL_HOST_WIDTHS = Object.freeze([768, 1128])
/** Desktop 2.6.4 cannot mount the side panel at these widths; Layer A covers them. */
export const LAYER_A_ONLY_WIDTHS = Object.freeze([320, 480])
export const EXPECTED_ABSENT_STEPS = Object.freeze(new Set(["no-session/no-session"]))
export const HOST_LIMITATION_EVIDENCE =
    "tests/visual/artifacts/e0ca142996185620d04399b3acd24fa0bbe4fe0e/layer-b/narrow-limitation/REPORT.md"

const EPSILON = 0.5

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
const HELP_TEXT =
    "Pauses automatic compression nudges for this session. Other automatic pruning may still run."
const RUNNING_TEXT =
    "Compression is running. No phase or round detail is streamed, and this panel cannot cancel the run."

function requirement(requiredTexts, requiredKeys, forbiddenTexts = [], forbiddenKeys = []) {
    return Object.freeze({
        requiredTexts: Object.freeze([...requiredTexts]),
        requiredKeys: Object.freeze([...requiredKeys]),
        forbiddenTexts: Object.freeze([...forbiddenTexts]),
        forbiddenKeys: Object.freeze([...forbiddenKeys]),
    })
}

// Canonical per-step token requirements live with the validator so a manifest
// cannot weaken or clear its own checks.
export const LAYER_B_STEP_REQUIREMENTS = Object.freeze({
    "ready-connected/loading": requirement([LOADING_TEXT], ["panel-loading"], [], ["context-card"]),
    "ready-connected/ready": requirement(
        [
            "DCP",
            AVAILABLE_BADGE,
            "v4.0.0 · 8c2fff1",
            "Context",
            "~31,500 tokens · current estimate",
            "This session",
        ],
        ["context-card", "session-stats-card"],
        [LOADING_TEXT, EMPTY_TEXT],
        ["panel-loading", "empty-data"],
    ),
    "no-session/idle": requirement(
        ["DCP", IDLE_TEXT, "Refresh"],
        ["panel-message"],
        [LOADING_TEXT, EMPTY_TEXT],
        ["context-card", "panel-loading"],
    ),
    "no-session/no-session": requirement(
        ["New session"],
        ["home-page"],
        [IDLE_TEXT, OFFLINE_TEXT, EMPTY_TEXT],
        [],
    ),
    "no-agent/loading": requirement(
        ["No agent selected for this session.", LOADING_TEXT],
        ["panel-loading", "agent-warning"],
        [],
        ["context-card"],
    ),
    "no-agent/ready": requirement(
        [
            "No agent selected for this session.",
            AVAILABLE_BADGE,
            "Manual mode",
            "Compress out of band",
            "Preview",
            "Run compression",
        ],
        ["context-card", "agent-warning", "manual-card", "oob-card", "oob-preview", "oob-run"],
        [LOADING_TEXT, EMPTY_TEXT],
        ["panel-loading", "empty-data"],
    ),
    "chat-switch/before": requirement(
        [AVAILABLE_BADGE, "Context"],
        ["context-card"],
        ["No agent selected for this session."],
        [],
    ),
    "chat-switch/action": requirement(
        ["No agent selected for this session.", LOADING_TEXT],
        ["panel-loading", "agent-warning"],
        [],
        ["context-card"],
    ),
    "chat-switch/after": requirement(
        ["No agent selected for this session.", AVAILABLE_BADGE],
        ["context-card", "agent-warning"],
    ),
    "chat-switch/agent-appears": requirement(
        [AVAILABLE_BADGE, "Context"],
        ["context-card"],
        ["No agent selected for this session.", LOADING_TEXT],
        ["agent-warning", "panel-loading"],
    ),
    "disabled/loading": requirement([LOADING_TEXT], ["panel-loading"]),
    "disabled/disabled": requirement(
        [DISABLED_BADGE, "v4.0.0 · 8c2fff1", DISABLED_TEXT, "Refresh"],
        ["panel-message"],
        [LOADING_TEXT, EMPTY_TEXT],
        ["context-card", "panel-loading"],
    ),
    "connection-lost/connected": requirement(
        [AVAILABLE_BADGE, "Context"],
        ["context-card"],
        [OFFLINE_TEXT],
        ["panel-notice"],
    ),
    "connection-lost/offline": requirement(
        [UNAVAILABLE_BADGE, "v4.0.0 · 8c2fff1", OFFLINE_TEXT, "Context"],
        ["panel-notice", "context-card"],
        [],
        ["panel-loading"],
    ),
    "connection-lost/reconnecting": requirement([LOADING_TEXT], ["panel-loading"]),
    "connection-lost/reconnected": requirement(
        [AVAILABLE_BADGE, "Context", "~31,500 tokens · current estimate"],
        ["context-card"],
        [OFFLINE_TEXT, LOADING_TEXT],
        ["panel-notice", "panel-loading"],
    ),
    "status-error/loading": requirement([LOADING_TEXT], ["panel-loading"]),
    "status-error/error": requirement(
        [UNAVAILABLE_BADGE, "DCP request failed (HTTP 500).", "Refresh"],
        ["panel-message"],
        [LOADING_TEXT, EMPTY_TEXT],
        ["context-card", "panel-loading"],
    ),
    "status-error/recovered": requirement(
        [AVAILABLE_BADGE, "v4.0.0 · 8c2fff1", "Context"],
        ["context-card"],
        ["DCP request failed", LOADING_TEXT],
        ["panel-message", "panel-loading"],
    ),
    "refresh/before": requirement(
        [AVAILABLE_BADGE, "Context", "~31,500 tokens · current estimate"],
        ["context-card"],
    ),
    "refresh/loading": requirement(
        ["Refreshing DCP stats…", "Compress out of band", "Preview"],
        ["oob-card", "oob-preview"],
        [],
        ["panel-loading"],
    ),
    "refresh/after": requirement(
        [AVAILABLE_BADGE, "Context", "~42,000 tokens · current estimate"],
        ["context-card"],
        ["Refreshing DCP stats…", LOADING_TEXT, "~31,500 tokens · current estimate"],
        ["panel-loading"],
    ),
    "stats-empty/loading": requirement([LOADING_TEXT], ["panel-loading"]),
    "stats-empty/empty": requirement(
        [AVAILABLE_BADGE, EMPTY_TEXT, "~0 tokens · current estimate"],
        ["empty-data", "context-card"],
        [LOADING_TEXT],
        ["panel-loading"],
    ),
    "manual-mode/off": requirement(["Manual mode", "Off", HELP_TEXT], ["manual-card"]),
    "manual-mode/saving": requirement(["Manual mode", "Off", SAVING_TEXT], ["manual-card"]),
    "manual-mode/verifying": requirement(["Manual mode", "Off", SAVING_TEXT], ["manual-card"]),
    "manual-mode/on": requirement(
        ["Manual mode", "On", HELP_TEXT, "~36,000 tokens · current estimate"],
        ["manual-card"],
        [SAVING_TEXT, "~31,500 tokens · current estimate"],
    ),
    "oob-preview-cancel/off": requirement(
        ["Compress out of band", "Preview", "Run compression"],
        ["oob-card", "oob-preview", "oob-run"],
        [],
        ["oob-progress", "oob-result"],
    ),
    "oob-preview-cancel/preview-pending": requirement(
        ["Resolving the compression plan…", "Compress out of band"],
        ["oob-card"],
        [],
        ["oob-preview-details"],
    ),
    "oob-preview-cancel/preview": requirement(
        [
            "Preview only — nothing has run yet.",
            "Resolved instruction:",
            "Timeout:",
            "Projected context before:",
        ],
        ["oob-preview-details", "oob-run"],
        [],
        ["oob-progress", "oob-result"],
    ),
    "oob-preview-cancel/confirm": requirement(
        ["Confirm run", "Back", "Preview only — nothing has run yet."],
        ["oob-confirm", "oob-confirm-back"],
        [],
        ["oob-progress", "oob-result"],
    ),
    "oob-preview-cancel/cancel": requirement(
        ["Preview only — nothing has run yet.", "Run compression"],
        ["oob-run", "oob-preview-details"],
        [],
        ["oob-confirm", "oob-confirm-back", "oob-progress", "oob-result"],
    ),
    "oob-run-success/confirm": requirement(
        ["Confirm run", "Back", "Preview only — nothing has run yet."],
        ["oob-confirm", "oob-confirm-back"],
        [],
        ["oob-progress", "oob-result"],
    ),
    "oob-run-success/running": requirement(
        [RUNNING_TEXT],
        ["oob-progress", "oob-card"],
        [],
        ["oob-result"],
    ),
    "oob-run-success/success": requirement(
        [
            "Last out-of-band result",
            "Completed",
            "Context before",
            "Context after",
            "Token delta",
            "Rounds",
            "Chunks",
            "~39,000 tokens · current estimate",
        ],
        ["oob-result", "oob-card"],
        ["~31,500 tokens · current estimate"],
        ["oob-progress"],
    ),
    "oob-run-error/running": requirement(
        [RUNNING_TEXT],
        ["oob-progress", "oob-card"],
        [],
        ["oob-result"],
    ),
    "oob-run-error/error": requirement(
        [RUN_FAILED_TEXT, "Compress out of band", "~39,000 tokens · current estimate"],
        ["oob-card"],
        ["Last out-of-band result", "~31,500 tokens · current estimate"],
        ["oob-progress", "oob-result"],
    ),
    "oob-outcome-unknown/running": requirement(
        [RUNNING_TEXT],
        ["oob-progress", "oob-card"],
        [],
        ["oob-result"],
    ),
    "oob-outcome-unknown/outcome-unknown": requirement(
        [UNKNOWN_OUTCOME_TEXT, "Compress out of band", "~39,000 tokens · current estimate"],
        ["oob-card"],
        ["Last out-of-band result", "~31,500 tokens · current estimate"],
        ["oob-progress", "oob-result"],
    ),
    "all-time/closed": requirement(
        ["All-time DCP stats"],
        ["all-time", "all-time-trigger"],
        [],
        ["panel-loading", "panel-message", "empty-data"],
    ),
    "all-time/open": requirement(
        [
            "All-time DCP stats",
            "Estimated tokens pruned",
            "Tools pruned",
            "Messages pruned",
            "Sessions with recorded pruning",
        ],
        ["all-time", "all-time-trigger"],
    ),
})

export function stepRequirements(journeyID, stepID) {
    const key = canonicalKey(journeyID, stepID)
    if (!Object.prototype.hasOwnProperty.call(LAYER_B_STEP_REQUIREMENTS, key)) {
        throw new Error(`no canonical token requirements for ${key}`)
    }
    const required = LAYER_B_STEP_REQUIREMENTS[key]
    return {
        requiredTexts: [...required.requiredTexts],
        requiredKeys: [...required.requiredKeys],
        forbiddenTexts: [...required.forbiddenTexts],
        forbiddenKeys: [...required.forbiddenKeys],
    }
}

function validateStepRequirements(matrix) {
    const errors = []
    const canonicalKeys = new Set()
    const journeys = Array.isArray(matrix?.journeys) ? matrix.journeys : []
    for (const journey of journeys) {
        const steps = Array.isArray(journey?.steps) ? journey.steps : []
        for (const step of steps) {
            if (strings(journey?.id) && strings(step?.id)) {
                canonicalKeys.add(canonicalKey(journey.id, step.id))
            }
        }
    }
    for (const key of canonicalKeys) {
        if (!Object.prototype.hasOwnProperty.call(LAYER_B_STEP_REQUIREMENTS, key)) {
            errors.push(`canonical step ${key} has no token requirements`)
        }
    }
    for (const [key, tokens] of Object.entries(LAYER_B_STEP_REQUIREMENTS)) {
        if (!canonicalKeys.has(key)) {
            errors.push(`token requirements include unknown step ${key}`)
        }
        for (const field of ["requiredTexts", "requiredKeys", "forbiddenTexts", "forbiddenKeys"]) {
            const values = tokens?.[field]
            if (
                !Array.isArray(values) ||
                values.some((value) => !strings(value)) ||
                new Set(values).size !== values.length
            ) {
                errors.push(`${key} has invalid canonical tokens.${field}`)
            }
        }
        if (
            Array.isArray(tokens?.requiredTexts) &&
            Array.isArray(tokens?.requiredKeys) &&
            tokens.requiredTexts.length + tokens.requiredKeys.length === 0
        ) {
            errors.push(`${key} must require at least one visible token`)
        }
    }
    return errors
}

function canonicalValue(value) {
    if (Array.isArray(value)) return value.map(canonicalValue)
    if (value && typeof value === "object") {
        return Object.fromEntries(
            Object.keys(value)
                .sort()
                .map((key) => [key, canonicalValue(value[key])]),
        )
    }
    return value
}

export function canonicalJson(value) {
    return JSON.stringify(canonicalValue(value))
}

export function matrixDigest(matrix) {
    return createHash("sha256").update(canonicalJson(matrix)).digest("hex")
}

function canonicalKey(journey, step) {
    return `${journey}/${step}`
}

function visibleRect(rect, bounds) {
    if (!Array.isArray(rect) || rect.length !== 4) return false
    if (rect.some((value) => !Number.isFinite(value))) return false
    if (!(rect[2] > 0) || !(rect[3] > 0)) return false
    return (
        rect[0] >= bounds[0] - EPSILON &&
        rect[1] >= bounds[1] - EPSILON &&
        rect[0] + rect[2] <= bounds[0] + bounds[2] + EPSILON &&
        rect[1] + rect[3] <= bounds[1] + bounds[3] + EPSILON
    )
}

function isPanelElement(element) {
    return (
        element?.key === "dcp-panel" ||
        (typeof element?.key === "string" && element.key.startsWith("js:dcp:panel:"))
    )
}

function strings(value) {
    return typeof value === "string" && value.length > 0
}

export function validateCanonicalMatrix(matrix) {
    const errors = []
    if (!matrix || typeof matrix !== "object") return ["matrix is not an object"]
    if (!Array.isArray(matrix.widths)) errors.push("matrix.widths must be an array")
    else {
        if (!matrix.widths.includes(768)) errors.push("matrix.widths must include 768")
        if (!matrix.widths.includes(1128)) errors.push("matrix.widths must include 1128")
    }
    if (!Array.isArray(matrix.requiredStates) || matrix.requiredStates.length === 0) {
        errors.push("matrix.requiredStates must be a non-empty array")
    }
    if (!Array.isArray(matrix.journeys) || matrix.journeys.length === 0) {
        errors.push("matrix.journeys must be a non-empty array")
        return errors
    }
    const journeys = new Set()
    const keys = new Set()
    const states = new Set()
    matrix.journeys.forEach((journey, journeyIndex) => {
        if (!strings(journey?.id)) errors.push(`journey ${journeyIndex} has no id`)
        else if (journeys.has(journey.id)) errors.push(`duplicate journey id ${journey.id}`)
        else journeys.add(journey.id)
        if (!Array.isArray(journey?.steps) || journey.steps.length === 0) {
            errors.push(`journey ${journey?.id ?? journeyIndex} has no steps`)
            return
        }
        const stepIds = new Set()
        for (const step of journey.steps) {
            if (!strings(step?.id)) {
                errors.push(`journey ${journey.id} has a step without an id`)
                continue
            }
            if (stepIds.has(step.id)) errors.push(`duplicate step id ${journey.id}/${step.id}`)
            stepIds.add(step.id)
            const key = canonicalKey(journey.id, step.id)
            if (keys.has(key)) errors.push(`duplicate canonical step key ${key}`)
            keys.add(key)
            if (!Array.isArray(step.states) || step.states.length === 0) {
                errors.push(`${key} has no states`)
                continue
            }
            const local = new Set()
            for (const state of step.states) {
                if (!strings(state)) errors.push(`${key} has a non-string state`)
                else if (local.has(state)) errors.push(`${key} repeats state ${state}`)
                else {
                    local.add(state)
                    states.add(state)
                }
            }
        }
    })
    if (Array.isArray(matrix.requiredStates)) {
        for (const state of matrix.requiredStates) {
            if (!states.has(state)) errors.push(`matrix never covers required state ${state}`)
        }
    }
    return errors
}

function expectedSteps(matrix, widths) {
    const expected = new Map()
    for (const journey of matrix.journeys) {
        for (const step of journey.steps) {
            for (const width of widths) {
                const key = `${canonicalKey(journey.id, step.id)}@${width}`
                expected.set(key, { journey, step, width })
            }
        }
    }
    return expected
}

function horizontalOverflow(inner, outer) {
    const left = outer[0] - inner[0]
    const right = inner[0] + inner[2] - (outer[0] + outer[2])
    return Math.max(0, left, right) > EPSILON
}

function verticalOverflow(inner, outer) {
    const top = outer[1] - inner[1]
    const bottom = inner[1] + inner[3] - (outer[1] + outer[3])
    return Math.max(0, top, bottom) > EPSILON
}

function finiteRect(rect) {
    return Array.isArray(rect) && rect.length === 4 && rect.every((value) => Number.isFinite(value))
}

function parentPath(elementPath) {
    const index = elementPath.lastIndexOf("/")
    return index > 0 ? elementPath.slice(0, index) : ""
}

function recomputePanelGeometry(tree, width) {
    const elements = Array.isArray(tree?.elements) ? tree.elements : []
    const mounted = elements.filter((element) => isPanelElement(element))
    if (mounted.length === 0) {
        return {
            ok: false,
            reason: "missing dcp-panel",
            panel: null,
            panelSummary: null,
            failures: ["missing dcp-panel"],
        }
    }
    const bounds = [0, 0, width, tree?.viewport?.[1]]
    const panel = mounted.find((element) => visibleRect(element.rect, bounds)) ?? null
    if (!panel) {
        return {
            ok: false,
            reason: "dcp-panel is not visible in the viewport",
            panel: null,
            panelSummary: null,
            failures: ["dcp-panel is not visible in the viewport"],
        }
    }
    const failures = []
    if (!(panel.rect[2] <= width + EPSILON)) {
        failures.push(
            `panel width ${panel.rect[2]} exceeds viewport width ${width} ` +
                `(rect ${JSON.stringify(panel.rect)})`,
        )
    }
    const byPath = new Map(elements.map((element) => [element.path, element]))
    const descendants = elements.filter(
        (element) => typeof element?.path === "string" && element.path.startsWith(`${panel.path}/`),
    )
    for (const element of descendants) {
        if (!finiteRect(element.rect)) {
            failures.push(`${element.path} has an invalid rect`)
            continue
        }
        if (element.rect[2] < 0 || element.rect[3] < 0) {
            failures.push(`${element.path} has a negative size`)
        }
        if (horizontalOverflow(element.rect, panel.rect)) {
            failures.push(
                `${element.key ?? element.path} overflows the panel horizontally ` +
                    `(${JSON.stringify(element.rect)} vs ${JSON.stringify(panel.rect)})`,
            )
        }
    }
    for (const element of descendants) {
        if (!finiteRect(element.rect)) continue
        const parent = byPath.get(parentPath(element.path))
        if (!parent || parent.clips !== true || !finiteRect(parent.rect)) continue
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
    return {
        ok: failures.length === 0,
        reason: failures[0] ?? null,
        panel,
        panelSummary: { key: panel.key ?? null, path: panel.path, rect: panel.rect },
        failures,
    }
}

function checkScopeTokens(label, tokens, tree, scope, errors) {
    if (!tokens || typeof tokens !== "object") {
        errors.push(`${label} has no canonical token checks`)
        return
    }
    const elements = Array.isArray(tree?.elements) ? tree.elements : []
    const scoped =
        scope.path === null
            ? elements
            : elements.filter(
                  (element) =>
                      typeof element?.path === "string" &&
                      (element.path === scope.path || element.path.startsWith(`${scope.path}/`)),
              )
    if (scope.bounds === null) {
        errors.push(`${label} has no bounds for token checks`)
        return
    }
    const visible = (element) => visibleRect(element?.rect, scope.bounds)
    for (const key of tokens.requiredKeys) {
        const match = scoped.find((element) => element.key === key && visible(element))
        if (!match) errors.push(`${label} is missing visible key ${key}`)
    }
    for (const required of tokens.requiredTexts) {
        const match = scoped.find((element) => {
            const text = typeof element?.text === "string" ? element.text : ""
            return text.includes(required) && visible(element)
        })
        if (!match) {
            errors.push(`${label} is missing visible text ${JSON.stringify(required)}`)
        }
    }
    for (const key of tokens.forbiddenKeys) {
        if (scoped.some((element) => element.key === key)) {
            errors.push(`${label} contains forbidden key ${key}`)
        }
    }
    for (const forbidden of tokens.forbiddenTexts) {
        const match = scoped.find(
            (element) => typeof element?.text === "string" && element.text.includes(forbidden),
        )
        if (match) {
            errors.push(`${label} contains forbidden text ${JSON.stringify(forbidden)}`)
        }
    }
}

/**
 * Validate a real-host run manifest and its captured files against the
 * canonical matrix. All file access is injected so unit tests stay in-process.
 */
export function validateRunManifest(manifest, matrix, io) {
    const errors = []
    if (!manifest || typeof manifest !== "object") return ["manifest is not an object"]
    if (!io || typeof io.readTree !== "function" || typeof io.readPng !== "function") {
        return ["validator io must provide readTree and readPng"]
    }
    errors.push(...validateCanonicalMatrix(matrix))
    errors.push(...validateStepRequirements(matrix))
    if (manifest.schemaVersion !== 1) errors.push("manifest.schemaVersion must be 1")
    if (manifest.layer !== "B") errors.push("manifest.layer must be B")
    if (manifest.evidenceScope !== "real-host")
        errors.push("manifest.evidenceScope must be real-host")
    if (manifest.matrixDigest !== matrixDigest(matrix)) {
        errors.push("manifest.matrixDigest does not match the canonical matrix")
    }
    if (!strings(manifest.head)) errors.push("manifest.head is required")
    for (const field of ["app", "plugin", "profile", "service", "startedAt", "finishedAt"]) {
        if (!strings(manifest[field])) errors.push(`manifest.${field} is required`)
    }
    if (!strings(manifest.vm) || !manifest.vm.includes("TestVM-Ubuntu26Arm-Clone-dcp")) {
        errors.push("manifest.vm must name TestVM-Ubuntu26Arm-Clone-dcp")
    }
    if (
        !Array.isArray(manifest.widths) ||
        canonicalJson(manifest.widths) !== canonicalJson(REAL_HOST_WIDTHS)
    ) {
        errors.push("manifest.widths must be [768,1128]")
    }
    if (
        !Array.isArray(manifest.realHostWidths) ||
        canonicalJson(manifest.realHostWidths) !== canonicalJson(REAL_HOST_WIDTHS)
    ) {
        errors.push("manifest.realHostWidths must be [768,1128]")
    }
    if (
        !Array.isArray(manifest.layerAOnlyWidths) ||
        canonicalJson(manifest.layerAOnlyWidths) !== canonicalJson(LAYER_A_ONLY_WIDTHS)
    ) {
        errors.push("manifest.layerAOnlyWidths must be [320,480]")
    }
    if (manifest.hostLimitation !== HOST_LIMITATION_EVIDENCE) {
        errors.push("manifest.hostLimitation must point at the retained narrow-width evidence")
    }
    if (!Array.isArray(manifest.steps)) {
        errors.push("manifest.steps must be an array")
        return errors
    }
    const widths = REAL_HOST_WIDTHS.filter((width) => matrix.widths.includes(width))
    const expected = expectedSteps(matrix, widths)
    const seen = new Set()
    const coveredStates = new Set()
    const expectedCount = expected.size
    if (manifest.steps.length !== expectedCount) {
        errors.push(
            `manifest must contain ${expectedCount} canonical steps, found ${manifest.steps.length}`,
        )
    }
    manifest.steps.forEach((step, index) => {
        const label = `${step?.journey ?? "?"}/${step?.width ?? "?"}/${step?.step ?? "?"}`
        if (!step || typeof step !== "object") {
            errors.push(`step ${index} is not an object`)
            return
        }
        if (!strings(step.journey) || !strings(step.step) || !Number.isFinite(step.width)) {
            errors.push(`step ${index} is missing journey, step, or width`)
            return
        }
        const canonical = canonicalKey(step.journey, step.step)
        const key = `${canonical}@${step.width}`
        if (seen.has(key)) errors.push(`duplicate canonical step ${key}`)
        seen.add(key)
        const expectedStep = expected.get(key)
        if (!expectedStep) {
            errors.push(`unknown canonical step ${key}`)
            return
        }
        if (canonicalJson(step.states) !== canonicalJson(expectedStep.step.states)) {
            errors.push(`${label} states do not match the canonical matrix`)
        }
        for (const state of expectedStep.step.states ?? []) coveredStates.add(state)
        if (step.description !== expectedStep.step.description) {
            errors.push(`${label} description does not match the canonical matrix`)
        }
        if (step.requestedWidth !== step.width) {
            errors.push(`${label} requestedWidth must equal width`)
        }
        if (step.viewportWidth !== step.width) {
            errors.push(`${label} viewportWidth must equal the actual width`)
        }
        if (
            !Array.isArray(step.viewport) ||
            step.viewport[0] !== step.width ||
            !(step.viewport[1] > 0)
        ) {
            errors.push(`${label} viewport[0] must equal the actual width`)
        }
        const expectedMode = EXPECTED_ABSENT_STEPS.has(canonical) ? "viewport-absent" : "panel"
        if (step.capture !== expectedMode) {
            errors.push(`${label} capture must be ${expectedMode}`)
        }
        const pngPath = `${step.journey}/${step.width}/${step.step}.png`
        const treePath = `${step.journey}/${step.width}/${step.step}.tree.json`
        if (step.png !== pngPath) errors.push(`${label} png path must be ${pngPath}`)
        if (step.tree !== treePath) errors.push(`${label} tree path must be ${treePath}`)
        const tree = io.readTree(step.tree)
        const png = io.readPng(step.png)
        if (!tree) {
            errors.push(`${label} tree file is missing`)
            return
        }
        if (!png) {
            errors.push(`${label} PNG file is missing`)
            return
        }
        if (!Array.isArray(tree.viewport) || tree.viewport.length < 2) {
            errors.push(`${label} tree has no viewport`)
            return
        }
        if (tree.viewport[0] !== step.width) {
            errors.push(`${label} captured tree viewport width is not the actual width`)
        }
        const requiredTokens = LAYER_B_STEP_REQUIREMENTS[canonical]
        if (!requiredTokens) {
            errors.push(`${label} has no canonical token requirements`)
        } else if (canonicalJson(step.tokens) !== canonicalJson(requiredTokens)) {
            errors.push(`${label} tokens do not match the canonical step requirements`)
        }
        if (!step.geometry || typeof step.geometry !== "object") {
            errors.push(`${label} has no geometry report`)
            return
        }
        if (step.geometry.ok !== true) errors.push(`${label} geometry.ok is not true`)
        if (!Array.isArray(step.geometry.failures) || step.geometry.failures.length > 0) {
            errors.push(`${label} geometry report has failures`)
        }
        if (!step.snap || typeof step.snap !== "object") {
            errors.push(`${label} has no snap metadata`)
            return
        }
        if (
            !(step.snap.width > 0) ||
            !(step.snap.height > 0) ||
            !(step.snap.scale > 0) ||
            !(step.snap.bytes > 0)
        ) {
            errors.push(`${label} snap metadata is invalid`)
        }
        if (png.width !== step.snap.width || png.height !== step.snap.height) {
            errors.push(`${label} PNG dimensions do not match snap dimensions`)
        }
        if (!(png.bytes > 0)) errors.push(`${label} PNG is empty`)
        const bounds = [0, 0, tree.viewport[0], tree.viewport[1]]
        if (step.capture === "viewport-absent") {
            if (step.panel !== null) errors.push(`${label} absent capture must have panel null`)
            if (step.geometry.absent !== true) errors.push(`${label} geometry.absent must be true`)
            if (step.geometry.panel !== null) {
                errors.push(`${label} absent geometry.panel must be null`)
            }
            const anyPanel = (tree.elements ?? []).some(isPanelElement)
            if (anyPanel) errors.push(`${label} absent capture still contains a DCP panel`)
            if (step.snap.width !== bounds[2] || step.snap.height !== bounds[3]) {
                errors.push(`${label} absent capture must capture the full viewport`)
            }
            if (png.width !== bounds[2] || png.height !== bounds[3]) {
                errors.push(`${label} absent PNG dimensions must equal the viewport`)
            }
            if (requiredTokens) {
                checkScopeTokens(label, requiredTokens, tree, { path: null, bounds }, errors)
            }
        } else {
            const computed = recomputePanelGeometry(tree, step.width)
            if (!computed.ok) {
                errors.push(
                    `${label} captured tree geometry failed: ${computed.failures.join("; ")}`,
                )
            }
            const recomputed = computed.panelSummary
            const panel = step.panel
            if (
                !panel ||
                typeof panel !== "object" ||
                !Array.isArray(panel.rect) ||
                !strings(panel.path)
            ) {
                errors.push(`${label} panel metadata is invalid`)
            } else if (!recomputed) {
                errors.push(`${label} captured tree has no visible panel to match metadata`)
            } else if (canonicalJson(panel) !== canonicalJson(recomputed)) {
                errors.push(`${label} panel metadata differs from the captured tree`)
            }
            if (recomputed) {
                if (
                    !step.geometry.panel ||
                    canonicalJson(step.geometry.panel) !== canonicalJson(recomputed)
                ) {
                    errors.push(
                        `${label} geometry.panel differs from the recomputed captured panel`,
                    )
                }
            } else {
                errors.push(`${label} geometry.panel has no captured panel to validate`)
            }
            const effectivePanel = recomputed ?? (panel?.path && panel?.rect ? panel : null)
            if (!effectivePanel) return
            if (!visibleRect(effectivePanel.rect, bounds))
                errors.push(`${label} panel rect is outside the viewport`)
            if (effectivePanel.rect[2] > bounds[2] + EPSILON)
                errors.push(`${label} panel exceeds the viewport width`)
            const expectedSnapWidth = Math.ceil(effectivePanel.rect[2] * step.snap.scale)
            const expectedSnapHeight = Math.ceil(effectivePanel.rect[3] * step.snap.scale)
            if (step.snap.width !== expectedSnapWidth || step.snap.height !== expectedSnapHeight) {
                errors.push(`${label} snap dimensions do not match the panel rect`)
            }
            if (step.geometry.absent === true) {
                errors.push(`${label} panel capture cannot be marked absent`)
            }
            if (requiredTokens) {
                checkScopeTokens(
                    label,
                    requiredTokens,
                    tree,
                    { path: effectivePanel.path, bounds: effectivePanel.rect },
                    errors,
                )
            }
        }
    })
    for (const state of matrix.requiredStates) {
        if (!coveredStates.has(state))
            errors.push(`manifest does not cover required state ${state}`)
    }
    return errors
}
