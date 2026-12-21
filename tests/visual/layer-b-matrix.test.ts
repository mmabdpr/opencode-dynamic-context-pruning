import assert from "node:assert/strict"
import test from "node:test"
import { LAYER_A_MATRIX } from "./matrix.ts"
import { checkPanelGeometry } from "../../scripts/visual/desktop-dcp.e2e.mjs"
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
