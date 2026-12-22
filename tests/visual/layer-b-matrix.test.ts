import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { LAYER_A_MATRIX } from "./matrix.ts"
import {
    checkPanelGeometry,
    desktopMain,
    finishDesktopRun,
    launchApp,
} from "../../scripts/visual/desktop-dcp.e2e.mjs"
import { canonicalMain } from "../../scripts/visual/layer-b-matrix-runner.mjs"
import {
    EXPECTED_ABSENT_STEPS,
    LAYER_A_ONLY_WIDTHS,
    LAYER_B_STEP_REQUIREMENTS,
    REAL_HOST_WIDTHS,
    matrixDigest,
    stepRequirements,
    validateCanonicalMatrix,
    validateRunManifest,
} from "../../scripts/visual/layer-b-validators.mjs"

type Rect = [number, number, number, number]

interface TestElement {
    path: string
    key: string | null
    role: string
    label: string | null
    text: string | null
    disabled: boolean
    rect: Rect
    clips?: boolean
}

interface TestTree {
    elements: TestElement[]
    viewport: [number, number]
}

interface PngInfo {
    width: number
    height: number
    bytes: number
}

interface ManifestStep {
    journey: string
    width: number
    requestedWidth: number
    viewportWidth: number
    step: string
    states: string[]
    description: string
    capture: "panel" | "viewport-absent"
    viewport: [number, number]
    png: string
    tree: string
    panel: { key: string | null; path: string; rect: Rect } | null
    snap: {
        frame: number
        window: string
        width: number
        height: number
        scale: number
        bytes: number
    }
    geometry: {
        ok: boolean
        reason: string | null
        panel: { key: string | null; path: string; rect: Rect } | null
        failures: string[]
        absent?: boolean
    }
    tokens: {
        requiredTexts: string[]
        requiredKeys: string[]
        forbiddenTexts: string[]
        forbiddenKeys: string[]
    }
    assertions: Record<string, unknown>
}

interface TestManifest {
    schemaVersion: number
    layer: string
    evidenceScope: string
    matrixDigest: string
    head: string
    app: string
    plugin: string
    profile: string
    service: string
    vm: string
    os: string
    desktop: string
    command: string[]
    startedAt: string
    finishedAt: string
    widths: number[]
    realHostWidths: number[]
    layerAOnlyWidths: number[]
    hostLimitation: string
    amendedAcceptance: string
    sessions: Record<string, unknown>
    steps: ManifestStep[]
}

function canonicalTree(step: ManifestStep): TestTree {
    const width = step.width
    const tokens = stepRequirements(step.journey, step.step)
    const viewport: [number, number] = [width, 600]
    if (step.capture === "viewport-absent") {
        const elements: TestElement[] = []
        let y = 20
        for (const key of tokens.requiredKeys) {
            elements.push({
                path: `zoom/#0/${key}`,
                key,
                role: "group",
                label: key,
                text: null,
                disabled: false,
                rect: [10, y, Math.min(200, width - 20), 20],
            })
            y += 25
        }
        tokens.requiredTexts.forEach((text, index) => {
            elements.push({
                path: `zoom/#0/req-text-${index}`,
                key: "label",
                role: "text",
                label: null,
                text,
                disabled: false,
                rect: [10, y, Math.min(200, width - 20), 20],
            })
            y += 25
        })
        return { viewport, elements }
    }
    const elements: TestElement[] = [
        {
            path: "zoom/panel",
            key: "dcp-panel",
            role: "panel",
            label: "DCP",
            text: null,
            disabled: false,
            rect: [0, 0, width, 500],
        },
    ]
    let y = 10
    for (const key of tokens.requiredKeys) {
        if (key === "dcp-panel") continue
        elements.push({
            path: `zoom/panel/${key}`,
            key,
            role: "group",
            label: key,
            text: null,
            disabled: false,
            rect: [10, y, Math.min(200, width - 20), 20],
        })
        y += 25
    }
    tokens.requiredTexts.forEach((text, index) => {
        elements.push({
            path: `zoom/panel/req-text-${index}`,
            key: "label",
            role: "text",
            label: null,
            text,
            disabled: false,
            rect: [10, y, Math.min(200, width - 20), 20],
        })
        y += 25
    })
    return { viewport, elements }
}

function memoryIo(manifest: TestManifest): {
    readTree: (relative: string) => TestTree | null
    readPng: (relative: string) => PngInfo | null
    pngs: Map<string, PngInfo>
} {
    const pngs = new Map<string, PngInfo>()
    for (const step of manifest.steps) {
        pngs.set(step.png, { ...step.snap })
    }
    return {
        pngs,
        readTree: (relative) => {
            const step = manifest.steps.find((candidate) => candidate.tree === relative)
            if (!step) return null
            return canonicalTree(step)
        },
        readPng: (relative) => pngs.get(relative) ?? null,
    }
}

function makeManifest(): TestManifest {
    const steps: ManifestStep[] = []
    for (const width of REAL_HOST_WIDTHS) {
        for (const journey of LAYER_A_MATRIX.journeys) {
            for (const step of journey.steps) {
                const absent = EXPECTED_ABSENT_STEPS.has(`${journey.id}/${step.id}`)
                const rect: Rect = [0, 0, width, 500]
                const panel = { key: "dcp-panel", path: "zoom/panel", rect }
                const snap = absent
                    ? { frame: 1, window: "window", width, height: 600, scale: 1, bytes: 2048 }
                    : { frame: 1, window: "window", width, height: 500, scale: 1, bytes: 2048 }
                const canonicalTokens = stepRequirements(journey.id, step.id)
                steps.push({
                    journey: journey.id,
                    width,
                    requestedWidth: width,
                    viewportWidth: width,
                    step: step.id,
                    states: [...step.states],
                    description: step.description,
                    capture: absent ? "viewport-absent" : "panel",
                    viewport: [width, 600],
                    png: `${journey.id}/${width}/${step.id}.png`,
                    tree: `${journey.id}/${width}/${step.id}.tree.json`,
                    panel: absent ? null : panel,
                    snap,
                    geometry: absent
                        ? {
                              ok: true,
                              reason: "no panel expected",
                              panel: null,
                              failures: [],
                              absent: true,
                          }
                        : { ok: true, reason: null, panel, failures: [] },
                    tokens: {
                        requiredTexts: [...canonicalTokens.requiredTexts],
                        requiredKeys: [...canonicalTokens.requiredKeys],
                        forbiddenTexts: [...canonicalTokens.forbiddenTexts],
                        forbiddenKeys: [...canonicalTokens.forbiddenKeys],
                    },
                    assertions: {},
                })
            }
        }
    }
    return {
        schemaVersion: 1,
        layer: "B",
        evidenceScope: "real-host",
        matrixDigest: matrixDigest(LAYER_A_MATRIX),
        head: "0123456789abcdef0123456789abcdef01234567",
        app: "/home/parallels/opencode",
        plugin: "/home/parallels/source",
        profile: "/tmp/profile",
        service: "http://127.0.0.1:49374",
        vm: "Parallels Desktop TestVM-Ubuntu26Arm-Clone-dcp",
        os: "Ubuntu 26.04 LTS aarch64 kernel 7.0.0-29-generic",
        desktop: "OpenCode Desktop 2.6.4",
        command: ["node", "scripts/visual/desktop-dcp.e2e.mjs"],
        startedAt: "2026-12-21T00:00:00.000Z",
        finishedAt: "2026-12-21T00:01:00.000Z",
        widths: [...REAL_HOST_WIDTHS],
        realHostWidths: [...REAL_HOST_WIDTHS],
        layerAOnlyWidths: [...LAYER_A_ONLY_WIDTHS],
        hostLimitation:
            "tests/visual/artifacts/e0ca142996185620d04399b3acd24fa0bbe4fe0e/layer-b/narrow-limitation/REPORT.md",
        amendedAcceptance:
            "Real-host screenshots cover 768/1128; 320/480 are covered by Layer A only.",
        sessions: {
            primary: { id: "ses_primary", title: "primary" },
            agentless: { id: "ses_agentless", title: "agentless" },
            agentAppears: { id: "ses_agent", title: "agent" },
        },
        steps,
    }
}

function stepKey(step: ManifestStep): string {
    return `${step.journey}/${step.width}/${step.step}`
}

function assertInvalid(manifest: TestManifest, io = memoryIo(manifest), label = "tampered"): void {
    const errors = validateRunManifest(manifest, LAYER_A_MATRIX, io)
    assert.ok(errors.length > 0, `${label} must fail validation`)
}

test("canonical matrix validator accepts the full matrix and matrix digest is stable", () => {
    assert.deepEqual(validateCanonicalMatrix(LAYER_A_MATRIX), [])
    const digest = matrixDigest(LAYER_A_MATRIX)
    assert.match(digest, /^[0-9a-f]{64}$/)
    assert.equal(matrixDigest(structuredClone(LAYER_A_MATRIX)), digest)
    assert.notEqual(
        matrixDigest({ ...structuredClone(LAYER_A_MATRIX), requiredStates: ["other"] }),
        digest,
    )
})

function mutableMatrix(): {
    widths: number[]
    requiredStates: string[]
    journeys: {
        id: string
        description: string
        steps: { id: string; description: string; states: string[] }[]
    }[]
} {
    return structuredClone(LAYER_A_MATRIX) as unknown as {
        widths: number[]
        requiredStates: string[]
        journeys: {
            id: string
            description: string
            steps: { id: string; description: string; states: string[] }[]
        }[]
    }
}

test("canonical matrix validator rejects missing coverage, duplicate steps, and bad widths", () => {
    const missing = mutableMatrix()
    missing.requiredStates = [...missing.requiredStates, "never-covered"]
    assert.ok(validateCanonicalMatrix(missing).length > 0)

    const duplicate = mutableMatrix()
    duplicate.journeys[0].steps.push({ ...duplicate.journeys[0].steps[0] })
    assert.ok(validateCanonicalMatrix(duplicate).length > 0)

    const widths = mutableMatrix()
    widths.widths.splice(0, widths.widths.length, 320)
    assert.ok(validateCanonicalMatrix(widths).length > 0)
})

test("valid canonical manifest and 84 PNG/tree captures pass", () => {
    const manifest = makeManifest()
    assert.equal(manifest.steps.length, 84)
    assert.deepEqual(validateRunManifest(manifest, LAYER_A_MATRIX, memoryIo(manifest)), [])
})

test("manifest validator rejects missing, duplicate, and unknown canonical steps", () => {
    const missing = makeManifest()
    missing.steps.splice(0, 1)
    assertInvalid(missing, memoryIo(missing), "missing step")

    const duplicate = makeManifest()
    duplicate.steps.push({ ...duplicate.steps[0] })
    assertInvalid(duplicate, memoryIo(duplicate), "duplicate step")

    const unknown = makeManifest()
    unknown.steps[0] = { ...unknown.steps[0], step: "not-a-step" }
    assertInvalid(unknown, memoryIo(unknown), "unknown step")

    const keys = unknown.steps.map(stepKey)
    assert.equal(new Set(keys).size, keys.length)
})

test("manifest validator rejects wrong width, viewport, geometry, and digest", () => {
    const width = makeManifest()
    width.steps[0] = { ...width.steps[0], requestedWidth: 320, viewportWidth: 320 }
    assertInvalid(width, memoryIo(width), "width mismatch")

    const viewport = makeManifest()
    viewport.steps[0] = { ...viewport.steps[0], viewport: [320, 600] }
    assertInvalid(viewport, memoryIo(viewport), "viewport mismatch")

    const geometry = makeManifest()
    const firstPanel = geometry.steps.findIndex((step) => step.capture === "panel")
    geometry.steps[firstPanel] = {
        ...geometry.steps[firstPanel],
        geometry: { ...geometry.steps[firstPanel].geometry, ok: false, reason: "overflow" },
    }
    assertInvalid(geometry, memoryIo(geometry), "geometry not ok")

    const geometryFailures = makeManifest()
    geometryFailures.steps[firstPanel] = {
        ...geometryFailures.steps[firstPanel],
        geometry: { ...geometryFailures.steps[firstPanel].geometry, failures: ["clipped"] },
    }
    assertInvalid(geometryFailures, memoryIo(geometryFailures), "geometry failures")

    const digest = makeManifest()
    digest.matrixDigest = "0".repeat(64)
    assertInvalid(digest, memoryIo(digest), "digest mismatch")

    const vm = makeManifest()
    vm.vm = "Parallels Desktop TestVM-Windows11-Clone-dcp"
    assertInvalid(vm, memoryIo(vm), "wrong vm")
})

test("manifest validator rejects absent PNG or tree and PNG dimension mismatches", () => {
    const manifest = makeManifest()
    const panelStep = manifest.steps.find((step) => step.capture === "panel")
    assert.ok(panelStep)

    const missingPngIo = memoryIo(manifest)
    missingPngIo.pngs.delete(panelStep.png)
    assertInvalid(manifest, missingPngIo, "missing png")

    const missingTreeIo = memoryIo(manifest)
    missingTreeIo.readTree = (relative) =>
        relative === panelStep.tree ? null : memoryIo(manifest).readTree(relative)
    assertInvalid(manifest, missingTreeIo, "missing tree")

    const wrongPngIo = memoryIo(manifest)
    const info = wrongPngIo.pngs.get(panelStep.png)
    assert.ok(info)
    wrongPngIo.pngs.set(panelStep.png, { ...info, width: info.width - 1 })
    assertInvalid(manifest, wrongPngIo, "png dimensions")

    const wrongSnap = makeManifest()
    wrongSnap.steps[0] = {
        ...wrongSnap.steps[0],
        snap: { ...wrongSnap.steps[0].snap, height: 499 },
    }
    assertInvalid(wrongSnap, memoryIo(wrongSnap), "snap dimensions")
})

test("canonical token requirements cover the matrix and cannot be cleared or weakened by a manifest", () => {
    const canonicalKeys = new Set<string>()
    for (const journey of LAYER_A_MATRIX.journeys) {
        for (const step of journey.steps) {
            canonicalKeys.add(`${journey.id}/${step.id}`)
            const required = stepRequirements(journey.id, step.id)
            assert.ok(
                required.requiredTexts.length + required.requiredKeys.length > 0,
                `${journey.id}/${step.id} must require a visible token`,
            )
            assert.throws(() => stepRequirements(journey.id, "not-a-step"))
        }
    }
    assert.equal(canonicalKeys.size, 42)
    assert.deepEqual(Object.keys(LAYER_B_STEP_REQUIREMENTS).sort(), [...canonicalKeys].sort())

    const cleared = makeManifest()
    const target = cleared.steps.find(
        (step) => step.journey === "ready-connected" && step.step === "loading",
    )
    assert.ok(target)
    target.tokens = {
        requiredTexts: [],
        requiredKeys: [],
        forbiddenTexts: [],
        forbiddenKeys: [],
    }
    assertInvalid(cleared, memoryIo(cleared), "cleared manifest tokens")

    const tampered = makeManifest()
    const targetIndex = tampered.steps.findIndex(
        (step) => step.journey === "ready-connected" && step.step === "loading",
    )
    assert.ok(targetIndex >= 0)
    tampered.steps[targetIndex] = {
        ...tampered.steps[targetIndex],
        tokens: {
            ...tampered.steps[targetIndex].tokens,
            requiredTexts: ["Definitely not rendered"],
        },
    }
    assertInvalid(tampered, memoryIo(tampered), "tampered manifest text requirement")

    const manifest = makeManifest()
    const step = manifest.steps.find(
        (candidate) => candidate.journey === "ready-connected" && candidate.step === "loading",
    )
    assert.ok(step)
    const io = memoryIo(manifest)
    const readTree = io.readTree
    io.readTree = (relative) => {
        const tree = readTree(relative)
        if (relative !== step.tree || !tree) return tree
        const mutated = structuredClone(tree)
        mutated.elements = mutated.elements.filter(
            (element) =>
                element.key !== "panel-loading" &&
                !(element.text ?? "").includes("Loading DCP stats…"),
        )
        return mutated
    }
    assertInvalid(manifest, io, "tree missing canonical required tokens")
})

test("manifest validator rejects visible forbidden tokens from the canonical table", () => {
    const missingForbiddenKey = makeManifest()
    const noAgent = missingForbiddenKey.steps.find(
        (step) => step.journey === "no-agent" && step.step === "ready",
    )
    assert.ok(noAgent)
    const io = memoryIo(missingForbiddenKey)
    const readTree = io.readTree
    io.readTree = (relative) => {
        const tree = readTree(relative)
        if (relative !== noAgent.tree || !tree) return tree
        const mutated = structuredClone(tree)
        mutated.elements.push({
            path: "zoom/panel/forbidden-key",
            key: "panel-loading",
            role: "group",
            label: null,
            text: null,
            disabled: false,
            rect: [10, 10, 80, 20],
        })
        return mutated
    }
    assertInvalid(missingForbiddenKey, io, "forbidden key from canonical table")

    const missingForbiddenText = makeManifest()
    const refreshAfter = missingForbiddenText.steps.find(
        (step) => step.journey === "refresh" && step.step === "after",
    )
    assert.ok(refreshAfter)
    const textIo = memoryIo(missingForbiddenText)
    const readTextTree = textIo.readTree
    textIo.readTree = (relative) => {
        const tree = readTextTree(relative)
        if (relative !== refreshAfter.tree || !tree) return tree
        const mutated = structuredClone(tree)
        mutated.elements.push({
            path: "zoom/panel/forbidden-text",
            key: "label",
            role: "text",
            label: null,
            text: "Refreshing DCP stats…",
            disabled: false,
            rect: [10, 10, 120, 20],
        })
        return mutated
    }
    assertInvalid(missingForbiddenText, textIo, "forbidden text from canonical table")
})

test("manifest validator recomputes geometry instead of trusting geometry.ok", () => {
    const manifest = makeManifest()
    const panelIndex = manifest.steps.findIndex((step) => step.capture === "panel")
    assert.ok(panelIndex >= 0)
    const panelStep = manifest.steps[panelIndex]
    const io = memoryIo(manifest)
    const readTree = io.readTree
    io.readTree = (relative) => {
        const tree = readTree(relative)
        if (relative !== panelStep.tree || !tree) return tree
        const mutated = structuredClone(tree)
        const child = mutated.elements.find((element) => element.key !== "dcp-panel")
        assert.ok(child)
        child.rect = [panelStep.width - 10, 300, 40, 20]
        return mutated
    }
    assertInvalid(manifest, io, "overflowing tree with geometry.ok true")

    const clipped = makeManifest()
    const clippedStep = clipped.steps[panelIndex]
    const clippedIo = memoryIo(clipped)
    const readClippedTree = clippedIo.readTree
    clippedIo.readTree = (relative) => {
        const tree = readClippedTree(relative)
        if (relative !== clippedStep.tree || !tree) return tree
        const mutated = structuredClone(tree)
        mutated.elements.push(
            {
                path: "zoom/panel/clip",
                key: "clip",
                role: "group",
                label: null,
                text: null,
                disabled: false,
                clips: true,
                rect: [10, 300, 100, 50],
            },
            {
                path: "zoom/panel/clip/child",
                key: "child",
                role: "text",
                label: null,
                text: null,
                disabled: false,
                rect: [150, 300, 100, 20],
            },
        )
        return mutated
    }
    assertInvalid(clipped, clippedIo, "horizontally clipped tree with geometry.ok true")

    const negative = makeManifest()
    const negativeStep = negative.steps[panelIndex]
    const negativeIo = memoryIo(negative)
    const readNegativeTree = negativeIo.readTree
    negativeIo.readTree = (relative) => {
        const tree = readNegativeTree(relative)
        if (relative !== negativeStep.tree || !tree) return tree
        const mutated = structuredClone(tree)
        const child = mutated.elements.find((element) => element.key !== "dcp-panel")
        assert.ok(child)
        child.rect = [10, 300, -20, 20]
        return mutated
    }
    assertInvalid(negative, negativeIo, "negative-size tree with geometry.ok true")

    const geometryPanel = makeManifest()
    geometryPanel.steps[panelIndex] = {
        ...geometryPanel.steps[panelIndex],
        geometry: {
            ...geometryPanel.steps[panelIndex].geometry,
            panel: {
                key: "dcp-panel",
                path: "zoom/panel",
                rect: [0, 0, geometryPanel.steps[panelIndex].width, 499],
            },
        },
    }
    assertInvalid(geometryPanel, memoryIo(geometryPanel), "geometry.panel mismatch")

    const manifestPanel = makeManifest()
    manifestPanel.steps[panelIndex] = {
        ...manifestPanel.steps[panelIndex],
        panel: {
            key: "dcp-panel",
            path: "zoom/panel",
            rect: [0, 0, manifestPanel.steps[panelIndex].width, 499],
        },
    }
    assertInvalid(manifestPanel, memoryIo(manifestPanel), "manifest panel mismatch")
})

test("manifest validator rejects state mismatches and absence mode mismatches", () => {
    const states = makeManifest()
    states.steps[0] = { ...states.steps[0], states: ["wrong-state"] }
    assertInvalid(states, memoryIo(states), "states mismatch")

    const absentIndex = makeManifest().steps.findIndex((step) => step.capture === "viewport-absent")
    assert.ok(absentIndex >= 0)
    const panelAsAbsent = makeManifest()
    panelAsAbsent.steps[absentIndex] = {
        ...panelAsAbsent.steps[absentIndex],
        states: [...panelAsAbsent.steps[absentIndex].states],
        description: "tampered",
    }
    // Description mismatch alone must fail.
    assertInvalid(panelAsAbsent, memoryIo(panelAsAbsent), "description mismatch")

    const unexpectedAbsent = makeManifest()
    unexpectedAbsent.steps[0] = {
        ...unexpectedAbsent.steps[0],
        capture: "viewport-absent",
        panel: null,
        geometry: {
            ok: true,
            reason: "no panel expected",
            panel: null,
            failures: [],
            absent: true,
        },
        snap: {
            ...unexpectedAbsent.steps[0].snap,
            width: unexpectedAbsent.steps[0].width,
            height: 600,
        },
    }
    assertInvalid(unexpectedAbsent, memoryIo(unexpectedAbsent), "unexpected absence mode")
})

test("geometry and manifest validation reject partial left and top overflow hidden by geometry.ok", () => {
    const panel = {
        path: "zoom/panel",
        key: "dcp-panel",
        role: "panel",
        label: "DCP",
        text: null,
        disabled: false,
        rect: [0, 0, 768, 500] as Rect,
    }
    const geometryTree = (extra: TestElement[]): TestTree => ({
        elements: [panel, ...extra],
        viewport: [768, 600],
    })
    const child = (fields: Partial<TestElement> & { path: string; rect: Rect }): TestElement => ({
        key: null,
        role: "group",
        label: null,
        text: null,
        disabled: false,
        ...fields,
    })

    assert.equal(checkPanelGeometry(geometryTree([]), { width: 768 }).ok, true)

    const partialLeft = geometryTree([
        child({ path: "zoom/panel/partial-left", key: "partial-left", rect: [-40, 300, 100, 20] }),
    ])
    const leftReport = checkPanelGeometry(partialLeft, { width: 768 })
    assert.equal(leftReport.ok, false)
    assert.match(leftReport.failures.join("; "), /overflows the panel horizontally/)

    const partialTop = geometryTree([
        child({
            path: "zoom/panel/clip-top",
            key: "clip-top",
            clips: true,
            rect: [10, 300, 100, 50],
        }),
        child({
            path: "zoom/panel/clip-top/child",
            key: "clip-top-child",
            rect: [20, 240, 40, 80],
        }),
    ])
    const topReport = checkPanelGeometry(partialTop, { width: 768 })
    assert.equal(topReport.ok, false)
    assert.match(topReport.failures.join("; "), /vertically clipped/)

    const clippedLeft = geometryTree([
        child({
            path: "zoom/panel/clip-left",
            key: "clip-left",
            clips: true,
            rect: [200, 300, 100, 50],
        }),
        child({
            path: "zoom/panel/clip-left/child",
            key: "clip-left-child",
            rect: [160, 310, 80, 20],
        }),
    ])
    const leftClipReport = checkPanelGeometry(clippedLeft, { width: 768 })
    assert.equal(leftClipReport.ok, false)
    assert.match(leftClipReport.failures.join("; "), /horizontally clipped/)

    const manifest = makeManifest()
    const panelIndex = manifest.steps.findIndex((step) => step.capture === "panel")
    const panelStep = manifest.steps[panelIndex]
    const withExtra = (extra: TestElement[]) => {
        const io = memoryIo(manifest)
        const readTree = io.readTree
        io.readTree = (relative) => {
            const tree = readTree(relative)
            if (relative !== panelStep.tree || !tree) return tree
            const mutated = structuredClone(tree)
            mutated.elements.push(...extra)
            return mutated
        }
        return io
    }
    assertInvalid(
        manifest,
        withExtra([
            child({
                path: "zoom/panel/partial-left",
                key: "partial-left",
                rect: [-40, 300, 100, 20],
            }),
        ]),
        "partial left overflow with geometry.ok true",
    )
    assertInvalid(
        manifest,
        withExtra([
            child({
                path: "zoom/panel/clip-top",
                key: "clip-top",
                clips: true,
                rect: [10, 300, 100, 50],
            }),
            child({
                path: "zoom/panel/clip-top/child",
                key: "clip-top-child",
                rect: [20, 240, 40, 80],
            }),
        ]),
        "partial top clipping with geometry.ok true",
    )
    assertInvalid(
        manifest,
        withExtra([
            child({
                path: "zoom/panel/clip-left",
                key: "clip-left",
                clips: true,
                rect: [200, 300, 100, 50],
            }),
            child({
                path: "zoom/panel/clip-left/child",
                key: "clip-left-child",
                rect: [160, 310, 80, 20],
            }),
        ]),
        "partial left clipping with geometry.ok true",
    )
})

test("OOB post-run steps require the refreshed estimate and reject the stale estimate", () => {
    for (const [journey, step] of [
        ["oob-run-success", "success"],
        ["oob-run-error", "error"],
        ["oob-outcome-unknown", "outcome-unknown"],
    ]) {
        const required = stepRequirements(journey, step)
        assert.ok(
            required.requiredTexts.includes("~39,000 tokens · current estimate"),
            `${journey}/${step} must require the refreshed estimate`,
        )
        assert.ok(
            required.forbiddenTexts.includes("~31,500 tokens · current estimate"),
            `${journey}/${step} must reject the stale estimate`,
        )
    }

    const manifest = makeManifest()
    const target = manifest.steps.find(
        (step) => step.journey === "oob-run-error" && step.step === "error",
    )
    assert.ok(target)
    const io = memoryIo(manifest)
    const readTree = io.readTree
    io.readTree = (relative) => {
        const tree = readTree(relative)
        if (relative !== target.tree || !tree) return tree
        const mutated = structuredClone(tree)
        for (const element of mutated.elements) {
            if (typeof element.text === "string") {
                element.text = element.text.replace(
                    "~39,000 tokens · current estimate",
                    "~31,500 tokens · current estimate",
                )
            }
        }
        return mutated
    }
    assertInvalid(manifest, io, "OOB capture with stale estimate")
})

interface FakeDirent {
    name: string
    isFile(): boolean
    isDirectory(): boolean
}

interface FakeDesktopFileSystem {
    readonly events: string[]
    readonly files: Map<string, string>
    failNext: ((event: string) => boolean) | null
    fdPath(fd: number): string | null
    writeDirect(file: string, contents: string): void
    appendDirect(file: string, contents: string): void
    appendFileSync(file: string, contents: string): void
    closeSync(fd: number): void
    copyFileSync(source: string, target: string): void
    existsSync(target: string): boolean
    mkdirSync(dir: string, options?: { recursive?: boolean }): void
    openSync(file: string, flags: string): number
    readFileSync(file: string, encoding?: string): string
    readdirSync(dir: string, options?: { withFileTypes?: boolean }): FakeDirent[] | string[]
    rmSync(target: string, options?: { recursive?: boolean; force?: boolean }): void
    symlinkSync(source: string, target: string, type?: string): void
    writeFileSync(file: string, contents: string, options?: { flag?: string }): void
}

function createFakeDesktopFileSystem(
    initialFiles: Record<string, string> = {},
): FakeDesktopFileSystem {
    const events: string[] = []
    const files = new Map<string, string>()
    const dirs = new Set<string>(["/"])
    const descriptors = new Map<number, string>()
    let nextFd = 3
    const normalize = (value: string) => path.normalize(value)
    const ensureDir = (dir: string) => {
        const normalized = normalize(dir)
        dirs.add("/")
        const parts = normalized.split("/").filter(Boolean)
        let current = ""
        for (const part of parts) {
            current = `${current}/${part}`
            dirs.add(current)
        }
    }
    const deleteTree = (target: string) => {
        const normalized = normalize(target)
        for (const file of [...files.keys()]) {
            if (file === normalized || file.startsWith(`${normalized}/`)) files.delete(file)
        }
        for (const dir of [...dirs]) {
            if (dir !== "/" && (dir === normalized || dir.startsWith(`${normalized}/`))) {
                dirs.delete(dir)
            }
        }
    }
    const maybeFail = (event: string) => {
        if (!fs.failNext) return
        const shouldFail = fs.failNext(event)
        if (!shouldFail) return
        fs.failNext = null
        throw new Error(`injected failure for ${event}`)
    }
    const fs: FakeDesktopFileSystem = {
        events,
        files,
        failNext: null,
        fdPath(fd) {
            return descriptors.get(fd) ?? null
        },
        writeDirect(file, contents) {
            const normalized = normalize(file)
            ensureDir(path.dirname(normalized))
            files.set(normalized, contents)
        },
        appendDirect(file, contents) {
            const normalized = normalize(file)
            ensureDir(path.dirname(normalized))
            files.set(normalized, (files.get(normalized) ?? "") + contents)
        },
        appendFileSync(file, contents) {
            const normalized = normalize(file)
            const event = `append:${normalized}`
            events.push(event)
            maybeFail(event)
            fs.appendDirect(normalized, contents)
        },
        closeSync(fd) {
            events.push(`close:${fd}`)
            if (!descriptors.has(fd)) throw new Error(`unknown fd ${fd}`)
            descriptors.delete(fd)
        },
        copyFileSync(source, target) {
            const from = normalize(source)
            const to = normalize(target)
            const event = `copy:${from}->${to}`
            events.push(event)
            maybeFail(event)
            const contents = files.get(from)
            if (contents === undefined) throw new Error(`ENOENT ${from}`)
            ensureDir(path.dirname(to))
            files.set(to, contents)
        },
        existsSync(target) {
            const normalized = normalize(target)
            return files.has(normalized) || dirs.has(normalized)
        },
        mkdirSync(dir) {
            const normalized = normalize(dir)
            const event = `mkdir:${normalized}`
            events.push(event)
            maybeFail(event)
            ensureDir(normalized)
        },
        openSync(file, flags) {
            const normalized = normalize(file)
            const event = `open:${normalized}:${flags}`
            events.push(event)
            maybeFail(event)
            ensureDir(path.dirname(normalized))
            if (flags === "w") files.set(normalized, "")
            const fd = nextFd
            nextFd += 1
            descriptors.set(fd, normalized)
            return fd
        },
        readFileSync(file) {
            const normalized = normalize(file)
            events.push(`read:${normalized}`)
            const contents = files.get(normalized)
            if (contents === undefined) throw new Error(`ENOENT ${normalized}`)
            return contents
        },
        readdirSync(dir, options) {
            const normalized = normalize(dir)
            events.push(`readdir:${normalized}`)
            const prefix = normalized === "/" ? "/" : `${normalized}/`
            const names = new Set<string>()
            for (const file of files.keys()) {
                if (!file.startsWith(prefix)) continue
                const rest = file.slice(prefix.length)
                if (rest && !rest.includes("/")) names.add(rest)
            }
            for (const child of dirs) {
                if (!child.startsWith(prefix)) continue
                const rest = child.slice(prefix.length)
                if (rest && !rest.includes("/")) names.add(rest)
            }
            const entries: FakeDirent[] = [...names].map((name) => {
                const full = `${prefix}${name}`
                return {
                    name,
                    isFile: () => files.has(full),
                    isDirectory: () => dirs.has(full),
                }
            })
            return options?.withFileTypes ? entries : entries.map((entry) => entry.name)
        },
        rmSync(target) {
            const normalized = normalize(target)
            const event = `rm:${normalized}`
            events.push(event)
            maybeFail(event)
            deleteTree(normalized)
        },
        symlinkSync(source, target) {
            const from = normalize(source)
            const to = normalize(target)
            const event = `symlink:${from}->${to}`
            events.push(event)
            maybeFail(event)
        },
        writeFileSync(file, contents, options) {
            const normalized = normalize(file)
            const event = `write:${normalized}`
            events.push(event)
            maybeFail(event)
            if (options?.flag === "wx" && files.has(normalized)) {
                const error = new Error(`EEXIST ${normalized}`) as Error & { code?: string }
                error.code = "EEXIST"
                throw error
            }
            ensureDir(path.dirname(normalized))
            files.set(normalized, contents)
        },
    }
    for (const [file, contents] of Object.entries(initialFiles)) fs.writeDirect(file, contents)
    return fs
}

interface FakeChild extends EventEmitter {
    pid: number | undefined
    exitCode: number | null
    signalCode: string | null
    stdoutPath: string
    stderrPath: string
    finalStdout: string
    finalStderr: string
    signals: string[]
    logsFinalized: boolean
    unref(): void
    kill(signal?: string): boolean
}

interface FakeSpawnOptions {
    cwd?: string
    env?: Record<string, string | undefined>
    stdio?: Array<string | number>
    detached?: boolean
}

interface FakeInspector {
    request(method: string): Promise<Record<string, unknown>>
    close(): void
}

interface FakeDesktopHarness {
    fs: FakeDesktopFileSystem
    cwd(): string
    env(): Record<string, string | undefined>
    now(): Date
    pid(): number
    tmpdir(): string
    spawn(command: string, args: string[], options: FakeSpawnOptions): FakeChild
    spawnSync(): never
    kill(pid: number, signal: string): void
    processGroupAlive(pgid: number): boolean
    waitForExit(child: FakeChild, timeoutMs: number): Promise<{ timedOut: boolean }>
    sleep(ms: number): Promise<void>
    connectInspector(socketPath: string): Promise<FakeInspector>
    inspectorTimeoutMs: number
    killError: Error | null
    killErrors: Error[]
    waitForExitError: Error | null
}

interface FakeDesktopHarnessOptions {
    cwd?: string
    traceDir?: string | null
    ready?: boolean
    inspectorTimeoutMs?: number
    hostPid?: number
    firstChildPid?: number
    initialFiles?: Record<string, string>
    env?: Record<string, string | undefined>
    pluginRoot?: string
    connectError?: Error | null
    spawnError?: Error | null
    groupMember?: { ignoresSIGTERM?: boolean; ignoresSIGKILL?: boolean } | null
    leaderExitsBeforeCleanup?: boolean
}

function seedDesktopPluginFiles(
    pluginRoot: string,
    fixtureServerPath: string,
    extra: Record<string, string>,
): Record<string, string> {
    return {
        [path.join(pluginRoot, "gui", "plugin.toml")]: 'name = "dcp"\n',
        [path.join(pluginRoot, "package.json")]: JSON.stringify({ name: "@mmabdpr/opencode-dcp" }),
        [path.join(pluginRoot, "dist", "index.js")]: "",
        [path.join(pluginRoot, "dist", "index.d.ts")]: "",
        [path.join(pluginRoot, "dist", "tui.js")]: "",
        [path.join(pluginRoot, "dist", "tui.d.ts")]: "",
        [path.join(pluginRoot, "dist", "cli", "main.js")]: "",
        [path.join(pluginRoot, "dist", "cli", "main.d.ts")]: "",
        [fixtureServerPath]: "// fixture server\n",
        ...extra,
    }
}

function createFakeDesktopHarness(options: FakeDesktopHarnessOptions = {}) {
    let cwd = options.cwd ?? "/home/parallels/t0142-src-20261221T212724Z-ubuntu-dcp"
    const pluginRoot = options.pluginRoot ?? cwd
    const traceDir = options.traceDir ?? null
    const hostPid = options.hostPid ?? 53855
    const firstChildPid = options.firstChildPid ?? 53865
    let nextChildPid = firstChildPid
    let clockMs = Date.parse("2026-12-21T21:28:25.826Z")
    let launchIndex = 0
    const fixtureSourcePath = fileURLToPath(
        new URL("../../scripts/visual/layer-b-fixture-server.mjs", import.meta.url),
    )
    const fs = createFakeDesktopFileSystem(
        seedDesktopPluginFiles(pluginRoot, fixtureSourcePath, options.initialFiles ?? {}),
    )
    const env: Record<string, string | undefined> = {
        PATH: "/usr/bin",
        DCP_E2E_RUN_ID: "20261221T212724Z-ubuntu-dcp",
        DCP_E2E_TASK: "T-0142",
        DCP_E2E_HEAD: "4dbb6b478082473d69f53f66b03eb3e5cb9a2d4f",
        DCP_E2E_VM: "Parallels Desktop TestVM-Ubuntu26Arm-Clone-dcp",
        ...(traceDir ? { DCP_E2E_TRACE_DIR: traceDir } : {}),
        ...(options.env ?? {}),
    }
    const children = new Map<number, FakeChild>()
    const groupMembers = new Map<
        number,
        { alive: boolean; ignoresSIGTERM: boolean; ignoresSIGKILL: boolean }
    >()
    const spawns: Array<{
        command: string
        args: string[]
        options: FakeSpawnOptions
        child: FakeChild
    }> = []
    const kills: Array<{ pid: number; signal: string }> = []
    const waitForExitTimeouts: number[] = []
    const isLeaderAlive = (child: FakeChild) => child.exitCode === null && child.signalCode === null
    const finalizeLeaderLogs = (child: FakeChild) => {
        if (child.logsFinalized) return
        child.logsFinalized = true
        fs.appendDirect(child.stdoutPath, child.finalStdout)
        fs.appendDirect(child.stderrPath, child.finalStderr)
    }
    const stopLeader = (child: FakeChild, signal: string) => {
        if (!isLeaderAlive(child)) return false
        child.signals.push(signal)
        finalizeLeaderLogs(child)
        child.signalCode = signal
        clockMs += 1_500
        return true
    }
    const stopChild = (pid: number, signal: string) => {
        const child = children.get(pid)
        if (!child) return false
        return stopLeader(child, signal)
    }
    const groupAlive = (pgid: number) => {
        const child = children.get(pgid)
        if (!child) return false
        return isLeaderAlive(child) || (groupMembers.get(pgid)?.alive ?? false)
    }
    const signalGroup = (pgid: number, signal: string) => {
        const child = children.get(pgid)
        if (!child || !groupAlive(pgid)) throw new Error(`ESRCH ${-pgid}`)
        stopLeader(child, signal)
        const member = groupMembers.get(pgid)
        if (member?.alive) {
            if (signal === "SIGKILL" && !member.ignoresSIGKILL) {
                member.alive = false
            } else if (signal === "SIGTERM" && !member.ignoresSIGTERM) {
                member.alive = false
            }
        }
    }
    const harness: FakeDesktopHarness = {
        fs,
        cwd: () => cwd,
        env: () => env,
        now: () => new Date(clockMs),
        pid: () => hostPid,
        tmpdir: () => "/tmp",
        spawn(command, args, spawnOptions) {
            launchIndex += 1
            const spawnError = options.spawnError ?? null
            const pid = spawnError ? undefined : nextChildPid
            if (pid !== undefined) nextChildPid += 1
            const stdoutPath = fs.fdPath(Number(spawnOptions.stdio?.[1] ?? -1))
            const stderrPath = fs.fdPath(Number(spawnOptions.stdio?.[2] ?? -1))
            if (!stdoutPath || !stderrPath) throw new Error("spawn missing log descriptors")
            if (!spawnError) {
                fs.appendDirect(stdoutPath, `child-${launchIndex}-initial-stdout\n`)
                fs.appendDirect(stderrPath, `child-${launchIndex}-initial-stderr\n`)
            }
            const child = Object.assign(new EventEmitter(), {
                pid,
                exitCode: (spawnError ? -2 : null) as number | null,
                signalCode: null as string | null,
                stdoutPath,
                stderrPath,
                finalStdout: `child-${launchIndex}-final-stdout\n`,
                finalStderr: `child-${launchIndex}-final-stderr\n`,
                signals: [] as string[],
                logsFinalized: false,
                unref() {
                    fs.events.push(`unref:${pid ?? "missing"}`)
                },
                kill(signal?: string) {
                    if (pid === undefined) return false
                    stopChild(pid, signal ?? "SIGTERM")
                    return true
                },
            })
            if (pid !== undefined) {
                children.set(pid, child)
                if (options.groupMember) {
                    groupMembers.set(pid, {
                        alive: true,
                        ignoresSIGTERM: options.groupMember.ignoresSIGTERM ?? false,
                        ignoresSIGKILL: options.groupMember.ignoresSIGKILL ?? false,
                    })
                }
            }
            spawns.push({ command, args, options: spawnOptions, child })
            if (spawnError) {
                queueMicrotask(() => {
                    fs.events.push("child-error")
                    child.emit("error", spawnError)
                })
                return child
            }
            if (options.leaderExitsBeforeCleanup) {
                child.exitCode = 1
                finalizeLeaderLogs(child)
            }
            if (options.ready) {
                const socketIndex = args.indexOf("--inspect-socket")
                const socketPath = socketIndex >= 0 ? args[socketIndex + 1] : null
                if (socketPath) fs.writeDirect(socketPath, "")
            }
            return child
        },
        spawnSync() {
            throw new Error("spawnSync is not used by launch lifecycle tests")
        },
        kill(pid, signal) {
            kills.push({ pid, signal })
            if (harness.killError) {
                const error = harness.killError
                harness.killError = null
                throw error
            }
            if (harness.killErrors.length > 0) {
                const error = harness.killErrors.shift()
                if (error) throw error
            }
            const targetPid = Math.abs(pid)
            if (!children.has(targetPid)) throw new Error(`ESRCH ${pid}`)
            if (pid < 0) signalGroup(targetPid, signal)
            else stopChild(targetPid, signal)
        },
        processGroupAlive: groupAlive,
        waitForExit(child, timeoutMs) {
            waitForExitTimeouts.push(timeoutMs)
            if (harness.waitForExitError) {
                const error = harness.waitForExitError
                harness.waitForExitError = null
                return Promise.reject(error)
            }
            return Promise.resolve({ timedOut: isLeaderAlive(child) })
        },
        sleep(ms) {
            clockMs += ms
            return Promise.resolve()
        },
        connectInspector() {
            if (options.connectError) return Promise.reject(options.connectError)
            return Promise.resolve({
                request: async (method: string) => {
                    if (method === "hello") {
                        return { protocol: "rune", version: "1", defaultWindow: "main" }
                    }
                    return {}
                },
                close() {},
            })
        },
        inspectorTimeoutMs: options.inspectorTimeoutMs ?? 500,
        killError: null,
        killErrors: [],
        waitForExitError: null,
    }
    return {
        harness,
        fs,
        spawns,
        kills,
        children,
        waitForExitTimeouts,
        pluginRoot,
        setCwd(next: string) {
            cwd = next
        },
    }
}

function desktopLaunchOptions(
    fake: ReturnType<typeof createFakeDesktopHarness>,
    overrides: Record<string, unknown> = {},
) {
    return {
        app: "/home/parallels/opencode-app-run5/squashfs-root/usr/bin/opencode",
        plugin: fake.pluginRoot,
        widths: [768, 1128],
        height: 1200,
        service: "http://127.0.0.1:49374",
        keep: false,
        ...overrides,
    }
}

test("inspector readiness timeout or connection failure hands off the child and forces cleanup even with --keep", async () => {
    const artifactRoot = "/guest-artifacts/layer-b"
    const fakeCwd = "/home/parallels/t0142-src-20261221T212724Z-ubuntu-dcp"
    for (const scenario of [
        { name: "missing socket", ready: false, connectError: null },
        { name: "connection failure", ready: true, connectError: new Error("ECONNREFUSED") },
    ]) {
        const traceDir = `/guest-trace-${scenario.name.replace(/\s+/g, "-")}`
        const fake = createFakeDesktopHarness({
            traceDir,
            ready: scenario.ready,
            connectError: scenario.connectError,
        })
        let spawned: any = null
        let failure: unknown = null
        let completed = false
        try {
            await launchApp(desktopLaunchOptions(fake, { keep: true }), {
                harness: fake.harness,
                onSpawn: (handle: any) => {
                    spawned = handle
                    fake.fs.events.push("handoff")
                },
            })
            completed = true
        } catch (error) {
            failure = error
        }
        assert.ok(spawned, `${scenario.name}: launchApp must hand off launch metadata on spawn`)
        assert.equal(completed, false)
        assert.ok(failure instanceof Error, `${scenario.name}: readiness must fail`)
        assert.match(failure.message, /inspector socket .* did not become ready/)
        assert.match(failure.message, /OpenCode stdout tail:\nchild-1-initial-stdout/)
        assert.match(failure.message, /OpenCode stderr tail:\nchild-1-initial-stderr/)
        assert.equal(spawned.child.signalCode, null)
        assert.equal(spawned.cwd, fakeCwd)
        assert.equal(spawned.workspace, "/tmp/dcp-e2e-home-53855/workspace")
        assert.notEqual(spawned.cwd, spawned.workspace)
        assert.equal(fake.spawns[0].options.cwd, fakeCwd)
        assert.deepEqual(fake.spawns[0].args.slice(-2), ["--directory", spawned.workspace])
        assert.equal(fake.spawns[0].options.detached, true)
        const handoffIndex = fake.fs.events.indexOf("handoff")
        const closeEvents = fake.fs.events
            .map((event, index) => ({ event, index }))
            .filter(({ event }) => event.startsWith("close:"))
        const unrefIndex = fake.fs.events.indexOf(`unref:${spawned.child.pid}`)
        assert.equal(closeEvents.length, 2)
        assert.ok(handoffIndex >= 0)
        assert.ok(handoffIndex < closeEvents[0].index)
        assert.ok(handoffIndex < unrefIndex)
        await finishDesktopRun({
            launched: spawned,
            artifactRoot,
            keep: true,
            completed,
            failure,
            harness: fake.harness,
        })
        assert.equal(spawned.child.signalCode, "SIGTERM")
        assert.equal(spawned.exit.signal, "SIGTERM")
        assert.equal(spawned.exit.termination, "SIGTERM:process-group")
        const fullStdout = "child-1-initial-stdout\nchild-1-final-stdout\n"
        const fullStderr = "child-1-initial-stderr\nchild-1-final-stderr\n"
        assert.equal(fake.fs.readFileSync(`${artifactRoot}/process/desktop.stdout.log`), fullStdout)
        assert.equal(fake.fs.readFileSync(`${artifactRoot}/process/desktop.stderr.log`), fullStderr)
        const artifactRecord = JSON.parse(
            fake.fs.readFileSync(`${artifactRoot}/process/desktop-process.json`),
        )
        assert.equal(artifactRecord.cwd, fakeCwd)
        assert.equal(artifactRecord.stdoutFile, "process/desktop.stdout.log")
        assert.equal(artifactRecord.stderrFile, "process/desktop.stderr.log")
        assert.equal(artifactRecord.exitCode, null)
        assert.equal(artifactRecord.signal, "SIGTERM")
        assert.equal(artifactRecord.termination, "SIGTERM:process-group")
        assert.ok(artifactRecord.durationMs > 0)
        const traceRecords = fake.fs
            .readFileSync(`${traceDir}/commands.ndjson`)
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line))
        assert.equal(traceRecords.length, 1)
        const traceRecord = traceRecords[0]
        assert.equal(traceRecord.stdoutFile, "output/desktop-process.stdout")
        assert.equal(traceRecord.stderrFile, "output/desktop-process.stderr")
        assert.equal(
            fake.fs.readFileSync(path.posix.join(traceDir, traceRecord.stdoutFile)),
            fullStdout,
        )
        assert.equal(
            fake.fs.readFileSync(path.posix.join(traceDir, traceRecord.stderrFile)),
            fullStderr,
        )
        const appendIndex = fake.fs.events.indexOf(`append:${traceDir}/commands.ndjson`)
        const stdoutWriteIndex = fake.fs.events.indexOf(
            `write:${traceDir}/${traceRecord.stdoutFile}`,
        )
        const stderrWriteIndex = fake.fs.events.indexOf(
            `write:${traceDir}/${traceRecord.stderrFile}`,
        )
        assert.ok(stdoutWriteIndex >= 0 && stderrWriteIndex >= 0)
        assert.ok(stdoutWriteIndex < appendIndex && stderrWriteIndex < appendIndex)
    }
})

test("cleanup kills a surviving process group when the leader already exited", async () => {
    const traceDir = "/guest-trace-group-leader-exited"
    const artifactRoot = "/guest-artifacts/layer-b"
    const fake = createFakeDesktopHarness({
        traceDir,
        ready: false,
        leaderExitsBeforeCleanup: true,
        groupMember: { ignoresSIGTERM: true },
    })
    let spawned: any = null
    let failure: unknown = null
    try {
        await launchApp(desktopLaunchOptions(fake, { keep: true }), {
            harness: fake.harness,
            onSpawn: (handle: any) => {
                spawned = handle
            },
        })
    } catch (error) {
        failure = error
    }
    assert.ok(failure instanceof Error)
    assert.ok(spawned)
    assert.equal(spawned.child.exitCode, 1)
    assert.equal(spawned.child.signalCode, null)
    assert.equal(fake.harness.processGroupAlive(spawned.child.pid), true)
    await finishDesktopRun({
        launched: spawned,
        artifactRoot,
        keep: true,
        completed: false,
        failure,
        harness: fake.harness,
    })
    assert.equal(fake.harness.processGroupAlive(spawned.child.pid), false)
    assert.deepEqual(fake.kills, [
        { pid: -spawned.child.pid, signal: "SIGTERM" },
        { pid: -spawned.child.pid, signal: "SIGKILL" },
    ])
    assert.equal(spawned.exit.exitCode, 1)
    assert.equal(spawned.exit.signal, null)
    assert.equal(spawned.exit.termination, "SIGKILL:process-group")
})

test("cleanup escalates to SIGKILL when a group member survives leader SIGTERM", async () => {
    const traceDir = "/guest-trace-group-member-survives"
    const artifactRoot = "/guest-artifacts/layer-b"
    const fake = createFakeDesktopHarness({
        traceDir,
        ready: false,
        groupMember: { ignoresSIGTERM: true },
    })
    let spawned: any = null
    let failure: unknown = null
    try {
        await launchApp(desktopLaunchOptions(fake, { keep: true }), {
            harness: fake.harness,
            onSpawn: (handle: any) => {
                spawned = handle
            },
        })
    } catch (error) {
        failure = error
    }
    assert.ok(failure instanceof Error)
    assert.ok(spawned)
    assert.equal(fake.harness.processGroupAlive(spawned.child.pid), true)
    assert.equal(spawned.child.signalCode, null)
    await finishDesktopRun({
        launched: spawned,
        artifactRoot,
        keep: true,
        completed: false,
        failure,
        harness: fake.harness,
    })
    assert.equal(spawned.child.signalCode, "SIGTERM")
    assert.equal(fake.harness.processGroupAlive(spawned.child.pid), false)
    assert.deepEqual(fake.kills, [
        { pid: -spawned.child.pid, signal: "SIGTERM" },
        { pid: -spawned.child.pid, signal: "SIGKILL" },
    ])
    assert.equal(spawned.exit.signal, "SIGTERM")
    assert.equal(spawned.exit.termination, "SIGKILL:process-group")
})

test("cleanup reports unconfirmed shutdown when the process group survives SIGKILL while retaining logs", async () => {
    const traceDir = "/guest-trace-group-unconfirmed"
    const artifactRoot = "/guest-artifacts/layer-b"
    const fake = createFakeDesktopHarness({
        traceDir,
        ready: false,
        groupMember: { ignoresSIGTERM: true, ignoresSIGKILL: true },
    })
    let spawned: any = null
    let failure: unknown = null
    try {
        await launchApp(desktopLaunchOptions(fake, { keep: true }), {
            harness: fake.harness,
            onSpawn: (handle: any) => {
                spawned = handle
            },
        })
    } catch (error) {
        failure = error
    }
    assert.ok(failure instanceof Error)
    assert.ok(spawned)
    assert.match(failure.message, /inspector socket .* did not become ready/)
    const cleanupResult = await finishDesktopRun({
        launched: spawned,
        artifactRoot,
        keep: true,
        completed: false,
        failure,
        harness: fake.harness,
    })
    assert.ok(cleanupResult instanceof Error)
    assert.match(
        cleanupResult.message,
        /Desktop process group 53865 did not shut down after SIGKILL/,
    )
    assert.equal(fake.harness.processGroupAlive(spawned.child.pid), true)
    assert.deepEqual(fake.kills, [
        { pid: -spawned.child.pid, signal: "SIGTERM" },
        { pid: -spawned.child.pid, signal: "SIGKILL" },
    ])
    assert.match(failure.message, /inspector socket .* did not become ready/)
    const fullStdout = "child-1-initial-stdout\nchild-1-final-stdout\n"
    const fullStderr = "child-1-initial-stderr\nchild-1-final-stderr\n"
    assert.equal(fake.fs.readFileSync(`${artifactRoot}/process/desktop.stdout.log`), fullStdout)
    assert.equal(fake.fs.readFileSync(`${artifactRoot}/process/desktop.stderr.log`), fullStderr)
    const artifactRecord = JSON.parse(
        fake.fs.readFileSync(`${artifactRoot}/process/desktop-process.json`),
    )
    assert.equal(artifactRecord.signal, "SIGTERM")
    assert.equal(artifactRecord.termination, null)
    assert.equal(artifactRecord.error, null)
    assert.equal(artifactRecord.cleanupError, cleanupResult.message)
    const traceRecord = JSON.parse(
        fake.fs.readFileSync(`${traceDir}/commands.ndjson`, "utf8").trim(),
    )
    assert.equal(traceRecord.signal, "SIGTERM")
    assert.equal(traceRecord.termination, null)
    assert.equal(traceRecord.error, null)
    assert.equal(traceRecord.cleanupError, cleanupResult.message)
    assert.equal(
        fake.fs.readFileSync(path.posix.join(traceDir, traceRecord.stdoutFile)),
        fullStdout,
    )
    assert.equal(
        fake.fs.readFileSync(path.posix.join(traceDir, traceRecord.stderrFile)),
        fullStderr,
    )
})

test("cleanup reports unconfirmed shutdown when group signals fail after the leader exits", async () => {
    const traceDir = "/guest-trace-group-signal-failure"
    const artifactRoot = "/guest-artifacts/layer-b"
    const fake = createFakeDesktopHarness({
        traceDir,
        ready: false,
        leaderExitsBeforeCleanup: true,
        groupMember: { ignoresSIGTERM: true, ignoresSIGKILL: true },
    })
    let spawned: any = null
    let failure: unknown = null
    try {
        await launchApp(desktopLaunchOptions(fake, { keep: true }), {
            harness: fake.harness,
            onSpawn: (handle: any) => {
                spawned = handle
            },
        })
    } catch (error) {
        failure = error
    }
    assert.ok(failure instanceof Error)
    assert.ok(spawned)
    assert.equal(spawned.child.exitCode, 1)
    fake.harness.killErrors = [
        new Error("kill group SIGTERM denied"),
        new Error("kill group SIGKILL denied"),
    ]
    const cleanupResult = await finishDesktopRun({
        launched: spawned,
        artifactRoot,
        keep: true,
        completed: false,
        failure,
        harness: fake.harness,
    })
    assert.ok(cleanupResult instanceof Error)
    assert.match(
        cleanupResult.message,
        /Desktop process group 53865 did not shut down after SIGKILL: kill group SIGKILL denied/,
    )
    assert.equal(fake.harness.processGroupAlive(spawned.child.pid), true)
    assert.deepEqual(fake.kills, [
        { pid: -spawned.child.pid, signal: "SIGTERM" },
        { pid: -spawned.child.pid, signal: "SIGKILL" },
    ])
    assert.match(failure.message, /inspector socket .* did not become ready/)
    assert.equal(
        fake.fs.readFileSync(`${artifactRoot}/process/desktop.stdout.log`),
        "child-1-initial-stdout\nchild-1-final-stdout\n",
    )
    assert.equal(
        fake.fs.readFileSync(`${artifactRoot}/process/desktop.stderr.log`),
        "child-1-initial-stderr\nchild-1-final-stderr\n",
    )
})

test("asynchronous spawn error aborts readiness and records the failed launch without signaling or waiting on a missing pid", async () => {
    const traceDir = "/guest-trace-spawn-error"
    const artifactRoot = "/guest-artifacts/layer-b"
    const spawnError = Object.assign(new Error("spawn /missing/opencode ENOENT"), {
        code: "ENOENT",
    })
    const fake = createFakeDesktopHarness({ traceDir, spawnError })
    let spawned: any = null
    let failure: unknown = null
    let completed = false
    try {
        await launchApp(desktopLaunchOptions(fake, { keep: true }), {
            harness: fake.harness,
            onSpawn: (handle: any) => {
                spawned = handle
                fake.fs.events.push("handoff")
            },
        })
        completed = true
    } catch (error) {
        failure = error
    }
    assert.ok(spawned, "launchApp must hand off the failed spawn metadata synchronously")
    assert.equal(completed, false)
    assert.ok(failure instanceof Error)
    assert.match(failure.message, /^spawn \/missing\/opencode ENOENT/)
    assert.equal(failure.cause, spawnError)
    assert.equal(spawned.spawnError, spawnError)
    assert.equal(spawned.child.pid, undefined)
    assert.equal(spawned.child.exitCode, -2)
    assert.equal(fake.spawns.length, 1)
    assert.equal(fake.spawns[0].options.detached, true)
    const handoffIndex = fake.fs.events.indexOf("handoff")
    const errorIndex = fake.fs.events.indexOf("child-error")
    const closeEvents = fake.fs.events
        .map((event, index) => ({ event, index }))
        .filter(({ event }) => event.startsWith("close:"))
    const unrefIndex = fake.fs.events.indexOf("unref:missing")
    assert.equal(closeEvents.length, 2)
    assert.ok(handoffIndex >= 0 && errorIndex > handoffIndex)
    assert.ok(handoffIndex < closeEvents[0].index)
    assert.ok(handoffIndex < unrefIndex)
    assert.ok(unrefIndex < errorIndex)
    assert.equal(fake.kills.length, 0)
    assert.deepEqual(fake.waitForExitTimeouts, [])
    const cleanupResult = await finishDesktopRun({
        launched: spawned,
        artifactRoot,
        keep: true,
        completed,
        failure,
        harness: fake.harness,
    })
    assert.equal(cleanupResult, null)
    assert.equal(fake.kills.length, 0)
    assert.deepEqual(fake.waitForExitTimeouts, [])
    assert.equal(spawned.child.signals.length, 0)
    assert.equal(spawned.exit.exitCode, null)
    assert.equal(spawned.exit.signal, null)
    assert.equal(spawned.exit.termination, null)
    assert.equal(fake.fs.readFileSync(`${artifactRoot}/process/desktop.stdout.log`), "")
    assert.equal(fake.fs.readFileSync(`${artifactRoot}/process/desktop.stderr.log`), "")
    const artifactRecord = JSON.parse(
        fake.fs.readFileSync(`${artifactRoot}/process/desktop-process.json`),
    )
    assert.equal(artifactRecord.cwd, spawned.cwd)
    assert.equal(artifactRecord.pid, null)
    assert.equal(artifactRecord.exitCode, null)
    assert.equal(artifactRecord.signal, null)
    assert.equal(artifactRecord.termination, null)
    assert.equal(artifactRecord.error, "spawn /missing/opencode ENOENT")
    assert.equal(artifactRecord.cleanupError, null)
    assert.equal(artifactRecord.stdoutFile, "process/desktop.stdout.log")
    assert.equal(artifactRecord.stderrFile, "process/desktop.stderr.log")
    const traceRecord = JSON.parse(
        fake.fs.readFileSync(`${traceDir}/commands.ndjson`, "utf8").trim(),
    )
    assert.equal(traceRecord.error, "spawn /missing/opencode ENOENT")
    assert.equal(traceRecord.cleanupError, null)
    assert.equal(traceRecord.pid, null)
    assert.equal(traceRecord.exitCode, null)
    assert.equal(traceRecord.signal, null)
    assert.equal(traceRecord.stdoutFile, "output/desktop-process.stdout")
    assert.equal(traceRecord.stderrFile, "output/desktop-process.stderr")
    assert.equal(fake.fs.readFileSync(`${traceDir}/${traceRecord.stdoutFile}`), "")
    assert.equal(fake.fs.readFileSync(`${traceDir}/${traceRecord.stderrFile}`), "")
})

test("cleanup errors after readiness failure preserve the original error and still retain logs", async () => {
    const traceDir = "/guest-trace-cleanup"
    const artifactRoot = "/guest-artifacts/layer-b"
    const fake = createFakeDesktopHarness({ traceDir })
    let spawned: any = null
    let failure: unknown = null
    try {
        await launchApp(desktopLaunchOptions(fake, { keep: true }), {
            harness: fake.harness,
            onSpawn: (handle: any) => {
                spawned = handle
            },
        })
    } catch (error) {
        failure = error
    }
    assert.ok(failure instanceof Error)
    assert.ok(spawned)
    fake.harness.waitForExitError = new Error("wait failed")
    const cleanupResult = await finishDesktopRun({
        launched: spawned,
        artifactRoot,
        keep: true,
        completed: false,
        failure,
        harness: fake.harness,
    })
    assert.ok(cleanupResult instanceof Error)
    assert.equal(cleanupResult.message, "wait failed")
    assert.equal(spawned.child.signalCode, "SIGTERM")
    const artifactRecord = JSON.parse(
        fake.fs.readFileSync(`${artifactRoot}/process/desktop-process.json`),
    )
    assert.equal(artifactRecord.error, null)
    assert.equal(artifactRecord.cleanupError, "wait failed")
    const traceRecord = JSON.parse(
        fake.fs.readFileSync(`${traceDir}/commands.ndjson`, "utf8").trim(),
    )
    assert.equal(traceRecord.signal, "SIGTERM")
    assert.equal(traceRecord.termination, null)
    assert.equal(traceRecord.error, null)
    assert.equal(traceRecord.cleanupError, "wait failed")
    assert.equal(
        fake.fs.readFileSync(path.posix.join(traceDir, traceRecord.stdoutFile)),
        "child-1-initial-stdout\nchild-1-final-stdout\n",
    )
    assert.equal(
        fake.fs.readFileSync(path.posix.join(traceDir, traceRecord.stderrFile)),
        "child-1-initial-stderr\nchild-1-final-stderr\n",
    )

    const retentionFake = createFakeDesktopHarness({ traceDir: "/guest-trace-retention" })
    let retentionSpawned: any = null
    let retentionFailure: unknown = null
    try {
        await launchApp(desktopLaunchOptions(retentionFake, { keep: true }), {
            harness: retentionFake.harness,
            onSpawn: (handle: any) => {
                retentionSpawned = handle
            },
        })
    } catch (error) {
        retentionFailure = error
    }
    assert.ok(retentionFailure instanceof Error && retentionSpawned)
    retentionFake.fs.failNext = (event) =>
        event === `write:${artifactRoot}/process/desktop.stdout.log`
    const retentionResult = await finishDesktopRun({
        launched: retentionSpawned,
        artifactRoot,
        keep: true,
        completed: false,
        failure: retentionFailure,
        harness: retentionFake.harness,
    })
    assert.ok(retentionResult instanceof Error)
    assert.match(retentionResult.message, /injected failure/)
    assert.equal(retentionSpawned.child.signalCode, "SIGTERM")
})

test("cleanup failure on a completed run is surfaced", async () => {
    const fake = createFakeDesktopHarness({ ready: true, traceDir: "/guest-trace-complete" })
    const launched = await launchApp(desktopLaunchOptions(fake), { harness: fake.harness })
    fake.fs.failNext = (event) =>
        event === "write:/guest-artifacts/layer-b/process/desktop.stdout.log"
    await assert.rejects(
        finishDesktopRun({
            launched,
            artifactRoot: "/guest-artifacts/layer-b",
            keep: false,
            completed: true,
            failure: null,
            harness: fake.harness,
        }),
        /injected failure/,
    )
    assert.equal(launched.child.signalCode, "SIGTERM")
})

test("Desktop trace provenance records spawn cwd and unique full-byte log paths without touching prior runs", async () => {
    const fakeCwd = "/home/parallels/t0142-src-20261221T212724Z-ubuntu-dcp"
    const traceDir = "/guest-trace-provenance"
    const artifactRoot = "/guest-artifacts/layer-b"
    const priorRecord = {
        seq: "prior",
        stdoutFile: "output/prior.stdout",
        stderrFile: "output/prior.stderr",
    }
    const priorLine = `${JSON.stringify(priorRecord)}\n`
    const priorStdout = "prior stdout bytes\n"
    const priorStderr = "prior stderr bytes\n"
    const fake = createFakeDesktopHarness({
        cwd: fakeCwd,
        traceDir,
        ready: true,
        initialFiles: {
            [path.join(traceDir, "commands.ndjson")]: priorLine,
            [path.join(traceDir, "output", "prior.stdout")]: priorStdout,
            [path.join(traceDir, "output", "prior.stderr")]: priorStderr,
        },
    })
    let firstHandle: any = null
    const first = await launchApp(desktopLaunchOptions(fake, { keep: true }), {
        harness: fake.harness,
        onSpawn: (handle: any) => {
            firstHandle = handle
            fake.setCwd("/tmp/cwd-changed-after-spawn")
        },
    })
    assert.equal(firstHandle, first)
    assert.equal(first.cwd, fakeCwd)
    assert.equal(fake.harness.cwd(), "/tmp/cwd-changed-after-spawn")
    assert.equal(fake.spawns[0].options.cwd, fakeCwd)
    const firstResult = await finishDesktopRun({
        launched: first,
        artifactRoot,
        keep: true,
        completed: true,
        failure: null,
        harness: fake.harness,
    })
    assert.equal(firstResult, null)
    assert.equal(first.child.signalCode, null)
    assert.equal(first.exit.termination, null)
    assert.equal(fake.kills.length, 0)

    fake.setCwd(fakeCwd)
    const second = await launchApp(desktopLaunchOptions(fake, { keep: true }), {
        harness: fake.harness,
    })
    assert.equal(second.cwd, fakeCwd)
    assert.equal(fake.spawns[1].options.cwd, fakeCwd)
    const connectionFailure = new Error("inspector connection refused")
    await finishDesktopRun({
        launched: second,
        artifactRoot,
        keep: true,
        completed: false,
        failure: connectionFailure,
        harness: fake.harness,
    })
    assert.equal(second.child.signalCode, "SIGTERM")
    assert.equal(second.exit.termination, "SIGTERM:process-group")
    assert.equal(fake.kills.length, 1)

    const rawLines = fake.fs
        .readFileSync(`${traceDir}/commands.ndjson`, "utf8")
        .split("\n")
        .filter(Boolean)
    assert.equal(rawLines.length, 3)
    assert.equal(rawLines[0], JSON.stringify(priorRecord))
    const records = rawLines.map((line) => JSON.parse(line))
    const [, firstRecord, secondRecord] = records
    for (const record of [firstRecord, secondRecord]) {
        assert.equal(record.cwd, fakeCwd)
        const directoryIndex = record.argv.indexOf("--directory")
        assert.ok(directoryIndex >= 0)
        assert.equal(record.argv[directoryIndex + 1], "/tmp/dcp-e2e-home-53855/workspace")
        assert.notEqual(record.cwd, record.argv[directoryIndex + 1])
        assert.equal(path.isAbsolute(record.stdoutFile), false)
        assert.equal(path.isAbsolute(record.stderrFile), false)
    }
    assert.equal(firstRecord.stdoutFile, "output/desktop-process.stdout")
    assert.equal(firstRecord.stderrFile, "output/desktop-process.stderr")
    assert.equal(secondRecord.stdoutFile, "output/desktop-process-2.stdout")
    assert.equal(secondRecord.stderrFile, "output/desktop-process-2.stderr")
    assert.equal(
        fake.fs.readFileSync(path.posix.join(traceDir, firstRecord.stdoutFile)),
        "child-1-initial-stdout\n",
    )
    assert.equal(
        fake.fs.readFileSync(path.posix.join(traceDir, firstRecord.stderrFile)),
        "child-1-initial-stderr\n",
    )
    assert.equal(
        fake.fs.readFileSync(path.posix.join(traceDir, secondRecord.stdoutFile)),
        "child-2-initial-stdout\nchild-2-final-stdout\n",
    )
    assert.equal(
        fake.fs.readFileSync(path.posix.join(traceDir, secondRecord.stderrFile)),
        "child-2-initial-stderr\nchild-2-final-stderr\n",
    )
    assert.equal(
        fake.fs.readFileSync(path.posix.join(traceDir, priorRecord.stdoutFile)),
        priorStdout,
    )
    assert.equal(
        fake.fs.readFileSync(path.posix.join(traceDir, priorRecord.stderrFile)),
        priorStderr,
    )
    const appendEvents = fake.fs.events
        .map((event, index) => ({ event, index }))
        .filter(({ event }) => event === `append:${traceDir}/commands.ndjson`)
    assert.equal(appendEvents.length, 2)
    for (const [record, append] of [
        [firstRecord, appendEvents[0]],
        [secondRecord, appendEvents[1]],
    ] as const) {
        const stdoutIndex = fake.fs.events.indexOf(
            `write:${path.posix.join(traceDir, record.stdoutFile)}`,
        )
        const stderrIndex = fake.fs.events.indexOf(
            `write:${path.posix.join(traceDir, record.stderrFile)}`,
        )
        assert.ok(stdoutIndex >= 0 && stderrIndex >= 0)
        assert.ok(stdoutIndex < append.index && stderrIndex < append.index)
    }
    const artifactRecord = JSON.parse(
        fake.fs.readFileSync(`${artifactRoot}/process/desktop-process.json`),
    )
    assert.equal(artifactRecord.cwd, fakeCwd)
    assert.equal(artifactRecord.stdoutFile, "process/desktop.stdout.log")
    assert.equal(artifactRecord.stderrFile, "process/desktop.stderr.log")
    assert.equal(
        fake.fs.readFileSync(`${artifactRoot}/process/desktop.stdout.log`),
        "child-2-initial-stdout\nchild-2-final-stdout\n",
    )
})

test("R-0016 trace preserves the original desktop-process line and appends a self-describing correction", () => {
    const traceDir = fileURLToPath(
        new URL("./vm-runs/20261221T212724Z-ubuntu-dcp/guest-trace", import.meta.url),
    )
    const records = readFileSync(path.join(traceDir, "commands.ndjson"), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    const desktopIndex = records.findIndex((record) => record.seq === "desktop-process")
    assert.equal(desktopIndex, 19)
    assert.equal(records[desktopIndex].cwd, "/tmp/dcp-e2e-home-53855/workspace")
    const corrections = records.filter((record) => record.supersedes === "desktop-process")
    assert.equal(corrections.length, 1)
    const correction = corrections[0]
    assert.equal(correction, records[records.length - 1])
    assert.ok(records.indexOf(correction) > desktopIndex)
    assert.equal(correction.runId, records[desktopIndex].runId)
    assert.equal(correction.task, records[desktopIndex].task)
    assert.equal(correction.commit, records[desktopIndex].commit)
    assert.equal(correction.vm, records[desktopIndex].vm)
    assert.equal(correction.pid, records[desktopIndex].pid)
    assert.equal(correction.exitCode, records[desktopIndex].exitCode)
    assert.equal(correction.signal, records[desktopIndex].signal)
    assert.equal(correction.termination, records[desktopIndex].termination)
    assert.equal(correction.cwd, "/home/parallels/t0142-src-20261221T212724Z-ubuntu-dcp")
    const expectedStdout =
        "../../../artifacts/4dbb6b478082473d69f53f66b03eb3e5cb9a2d4f/layer-b/process/desktop.stdout.log"
    const expectedStderr =
        "../../../artifacts/4dbb6b478082473d69f53f66b03eb3e5cb9a2d4f/layer-b/process/desktop.stderr.log"
    assert.equal(correction.stdoutFile, expectedStdout)
    assert.equal(correction.stderrFile, expectedStderr)
    assert.equal(path.isAbsolute(correction.stdoutFile), false)
    assert.equal(path.isAbsolute(correction.stderrFile), false)
    const resolvedStdout = path.resolve(traceDir, correction.stdoutFile)
    const resolvedStderr = path.resolve(traceDir, correction.stderrFile)
    const artifactProcessDir = path.resolve(
        traceDir,
        "../../..",
        "artifacts",
        "4dbb6b478082473d69f53f66b03eb3e5cb9a2d4f",
        "layer-b",
        "process",
    )
    assert.equal(resolvedStdout, path.join(artifactProcessDir, "desktop.stdout.log"))
    assert.equal(resolvedStderr, path.join(artifactProcessDir, "desktop.stderr.log"))
    assert.equal(existsSync(resolvedStdout), true)
    assert.equal(existsSync(resolvedStderr), true)
    assert.deepEqual(
        readFileSync(resolvedStdout),
        readFileSync(path.join(artifactProcessDir, "desktop.stdout.log")),
    )
    assert.deepEqual(
        readFileSync(resolvedStderr),
        readFileSync(path.join(artifactProcessDir, "desktop.stderr.log")),
    )
})

test("both Desktop launch callers stop and retain the spawned process in finally before propagating failure", async () => {
    const app = "/home/parallels/opencode-app-run5/squashfs-root/usr/bin/opencode"
    const callers = [
        {
            name: "desktopMain",
            artifactRoot: "/guest-artifacts/caller-desktop-main",
            run: (argv: string[], runtime: { harness: unknown; head: string }) =>
                desktopMain(argv, runtime),
        },
        {
            name: "canonicalMain",
            artifactRoot: "/guest-artifacts/caller-canonical-main",
            run: (argv: string[], runtime: { harness: unknown; head: string }) =>
                canonicalMain(argv, runtime),
        },
    ]
    for (const caller of callers) {
        const traceDir = `/guest-trace-caller-${caller.name}`
        const fake = createFakeDesktopHarness({ traceDir, ready: false })
        const argv = [
            "--app",
            app,
            "--plugin",
            fake.pluginRoot,
            "--artifacts",
            caller.artifactRoot,
            "--widths",
            "768,1128",
            "--height",
            "1200",
            "--keep",
        ]
        let rejectedState: any = null
        const outcome = await caller
            .run(argv, { harness: fake.harness, head: "caller-test-head" })
            .then(
                () => {
                    rejectedState = { rejected: false }
                    return { ok: true as const }
                },
                (error: unknown) => {
                    const child = fake.spawns[0]?.child
                    rejectedState = {
                        rejected: true,
                        signal: child?.signalCode ?? null,
                        stdout: fake.fs.existsSync(
                            `${caller.artifactRoot}/process/desktop.stdout.log`,
                        ),
                        stderr: fake.fs.existsSync(
                            `${caller.artifactRoot}/process/desktop.stderr.log`,
                        ),
                        record: fake.fs.existsSync(
                            `${caller.artifactRoot}/process/desktop-process.json`,
                        ),
                        trace: fake.fs.existsSync(`${traceDir}/commands.ndjson`),
                    }
                    return { ok: false as const, error }
                },
            )
        assert.equal(outcome.ok, false, `${caller.name}: launch failure must propagate`)
        if (outcome.ok) throw new Error(`${caller.name}: expected launch failure`)
        assert.ok(outcome.error instanceof Error)
        assert.match(outcome.error.message, /inspector socket .* did not become ready/)
        assert.equal(fake.spawns.length, 1, `${caller.name}: must spawn once`)
        assert.equal(fake.spawns[0].options.detached, true)
        assert.ok(rejectedState, `${caller.name}: rejection handler must run`)
        assert.equal(rejectedState.rejected, true)
        assert.equal(
            rejectedState.signal,
            "SIGTERM",
            `${caller.name}: cleanup must stop the child before the rejection propagates`,
        )
        assert.equal(rejectedState.stdout, true, `${caller.name}: stdout must be retained`)
        assert.equal(rejectedState.stderr, true, `${caller.name}: stderr must be retained`)
        assert.equal(rejectedState.record, true, `${caller.name}: process record must be retained`)
        assert.equal(rejectedState.trace, true, `${caller.name}: trace record must be retained`)
        const child = fake.spawns[0].child
        const pid = child.pid
        assert.ok(typeof pid === "number")
        assert.equal(fake.harness.processGroupAlive(pid), false)
        assert.deepEqual(fake.kills, [{ pid: -pid, signal: "SIGTERM" }])
        const fullStdout = "child-1-initial-stdout\nchild-1-final-stdout\n"
        const fullStderr = "child-1-initial-stderr\nchild-1-final-stderr\n"
        assert.equal(
            fake.fs.readFileSync(`${caller.artifactRoot}/process/desktop.stdout.log`),
            fullStdout,
        )
        assert.equal(
            fake.fs.readFileSync(`${caller.artifactRoot}/process/desktop.stderr.log`),
            fullStderr,
        )
        const artifactRecord = JSON.parse(
            fake.fs.readFileSync(`${caller.artifactRoot}/process/desktop-process.json`),
        )
        assert.equal(artifactRecord.termination, "SIGTERM:process-group")
        assert.equal(artifactRecord.signal, "SIGTERM")
        const traceRecord = JSON.parse(
            fake.fs.readFileSync(`${traceDir}/commands.ndjson`, "utf8").trim(),
        )
        assert.equal(traceRecord.termination, "SIGTERM:process-group")
        assert.equal(
            fake.fs.readFileSync(path.posix.join(traceDir, traceRecord.stdoutFile)),
            fullStdout,
        )
        assert.equal(
            fake.fs.readFileSync(path.posix.join(traceDir, traceRecord.stderrFile)),
            fullStderr,
        )
    }
})
