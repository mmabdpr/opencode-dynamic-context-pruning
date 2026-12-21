import { createHash } from "node:crypto"

/** Widths captured in the real Desktop host (all other matrix widths are Layer A only). */
export const REAL_HOST_WIDTHS = Object.freeze([768, 1128])
/** Desktop 2.6.4 cannot mount the side panel at these widths; Layer A covers them. */
export const LAYER_A_ONLY_WIDTHS = Object.freeze([320, 480])
export const EXPECTED_ABSENT_STEPS = Object.freeze(new Set(["no-session/no-session"]))
export const HOST_LIMITATION_EVIDENCE =
    "tests/visual/artifacts/e0ca142996185620d04399b3acd24fa0bbe4fe0e/layer-b/narrow-limitation/REPORT.md"

const EPSILON = 0.5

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

function checkScopeTokens(step, tree, scope, errors) {
    const tokens = step.tokens
    if (!tokens || typeof tokens !== "object") {
        errors.push(`${step.journey}/${step.width}/${step.step} has no token checks`)
        return
    }
    for (const field of ["requiredTexts", "forbiddenTexts", "requiredKeys", "forbiddenKeys"]) {
        if (!Array.isArray(tokens[field]) || tokens[field].some((value) => !strings(value))) {
            errors.push(`${step.journey}/${step.width}/${step.step} has invalid tokens.${field}`)
            return
        }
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
        errors.push(`${step.journey}/${step.width}/${step.step} has no bounds for token checks`)
        return
    }
    const visible = (element) => visibleRect(element?.rect, scope.bounds)
    for (const key of tokens.requiredKeys) {
        const match = scoped.find((element) => element.key === key && visible(element))
        if (!match) {
            errors.push(`${step.journey}/${step.width}/${step.step} is missing visible key ${key}`)
        }
    }
    for (const required of tokens.requiredTexts) {
        const match = scoped.find((element) => {
            const text = typeof element?.text === "string" ? element.text : ""
            return text.includes(required) && visible(element)
        })
        if (!match) {
            errors.push(
                `${step.journey}/${step.width}/${step.step} is missing visible text ${JSON.stringify(required)}`,
            )
        }
    }
    for (const key of tokens.forbiddenKeys) {
        if (scoped.some((element) => element.key === key)) {
            errors.push(`${step.journey}/${step.width}/${step.step} contains forbidden key ${key}`)
        }
    }
    for (const forbidden of tokens.forbiddenTexts) {
        const match = scoped.find(
            (element) => typeof element?.text === "string" && element.text.includes(forbidden),
        )
        if (match) {
            errors.push(
                `${step.journey}/${step.width}/${step.step} contains forbidden text ${JSON.stringify(forbidden)}`,
            )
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
            const anyPanel = (tree.elements ?? []).some(isPanelElement)
            if (anyPanel) errors.push(`${label} absent capture still contains a DCP panel`)
            if (step.snap.width !== bounds[2] || step.snap.height !== bounds[3]) {
                errors.push(`${label} absent capture must capture the full viewport`)
            }
            if (png.width !== bounds[2] || png.height !== bounds[3]) {
                errors.push(`${label} absent PNG dimensions must equal the viewport`)
            }
            checkScopeTokens(step, tree, { path: null, bounds }, errors)
        } else {
            const panel = step.panel
            if (
                !panel ||
                typeof panel !== "object" ||
                !Array.isArray(panel.rect) ||
                !strings(panel.path)
            ) {
                errors.push(`${label} panel metadata is invalid`)
                return
            }
            if (!visibleRect(panel.rect, bounds))
                errors.push(`${label} panel rect is outside the viewport`)
            if (panel.rect[2] > bounds[2] + EPSILON)
                errors.push(`${label} panel exceeds the viewport width`)
            const treePanel = (tree.elements ?? []).find(
                (element) => element.path === panel.path && isPanelElement(element),
            )
            if (!treePanel) errors.push(`${label} panel is missing from the captured tree`)
            else if (canonicalJson(treePanel.rect) !== canonicalJson(panel.rect)) {
                errors.push(`${label} panel rect differs from the captured tree`)
            }
            const expectedSnapWidth = Math.ceil(panel.rect[2] * step.snap.scale)
            const expectedSnapHeight = Math.ceil(panel.rect[3] * step.snap.scale)
            if (step.snap.width !== expectedSnapWidth || step.snap.height !== expectedSnapHeight) {
                errors.push(`${label} snap dimensions do not match the panel rect`)
            }
            if (step.geometry.absent === true) {
                errors.push(`${label} panel capture cannot be marked absent`)
            }
            checkScopeTokens(step, tree, { path: panel.path, bounds: panel.rect }, errors)
        }
    })
    for (const state of matrix.requiredStates) {
        if (!coveredStates.has(state))
            errors.push(`manifest does not cover required state ${state}`)
    }
    return errors
}
