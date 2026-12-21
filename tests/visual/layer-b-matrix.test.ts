import assert from "node:assert/strict"
import test from "node:test"
import { LAYER_A_MATRIX } from "./matrix.ts"
import {
    EXPECTED_ABSENT_STEPS,
    LAYER_A_ONLY_WIDTHS,
    REAL_HOST_WIDTHS,
    matrixDigest,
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

function panelTree(width: number): TestTree {
    const panelRect: Rect = [0, 0, width, 500]
    return {
        viewport: [width, 600],
        elements: [
            {
                path: "zoom/panel",
                key: "dcp-panel",
                role: "panel",
                label: "DCP",
                text: null,
                disabled: false,
                rect: panelRect,
            },
            {
                path: "zoom/panel/title",
                key: "label",
                role: "text",
                label: null,
                text: "DCP",
                disabled: false,
                rect: [10, 10, 80, 20],
            },
        ],
    }
}

function absentTree(width: number): TestTree {
    return {
        viewport: [width, 600],
        elements: [
            {
                path: "zoom/#0/home-page",
                key: "home-page",
                role: "group",
                label: "Home",
                text: null,
                disabled: false,
                rect: [0, 40, width, 560],
            },
            {
                path: "zoom/#0/home-page/title",
                key: "label",
                role: "text",
                label: null,
                text: "Home",
                disabled: false,
                rect: [20, 60, 80, 20],
            },
        ],
    }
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
            return step.capture === "viewport-absent"
                ? absentTree(step.width)
                : panelTree(step.width)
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
                    tokens: absent
                        ? {
                              requiredTexts: ["Home"],
                              requiredKeys: ["home-page"],
                              forbiddenTexts: [],
                              forbiddenKeys: [],
                          }
                        : {
                              requiredTexts: ["DCP"],
                              requiredKeys: ["dcp-panel"],
                              forbiddenTexts: [],
                              forbiddenKeys: [],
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

test("manifest validator rejects missing required tokens and visible forbidden tokens", () => {
    const missingToken = makeManifest()
    const panelIndex = missingToken.steps.findIndex((step) => step.capture === "panel")
    missingToken.steps[panelIndex] = {
        ...missingToken.steps[panelIndex],
        tokens: {
            ...missingToken.steps[panelIndex].tokens,
            requiredTexts: ["Definitely not rendered"],
        },
    }
    assertInvalid(missingToken, memoryIo(missingToken), "missing required token")

    const missingKey = makeManifest()
    missingKey.steps[panelIndex] = {
        ...missingKey.steps[panelIndex],
        tokens: { ...missingKey.steps[panelIndex].tokens, requiredKeys: ["not-rendered"] },
    }
    assertInvalid(missingKey, memoryIo(missingKey), "missing required key")

    const forbidden = makeManifest()
    forbidden.steps[panelIndex] = {
        ...forbidden.steps[panelIndex],
        tokens: { ...forbidden.steps[panelIndex].tokens, forbiddenTexts: ["DCP"] },
    }
    assertInvalid(forbidden, memoryIo(forbidden), "visible forbidden token")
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
        tokens: {
            requiredTexts: ["Home"],
            requiredKeys: ["home-page"],
            forbiddenTexts: [],
            forbiddenKeys: [],
        },
    }
    const io = memoryIo(unexpectedAbsent)
    io.pngs.set(unexpectedAbsent.steps[0].png, { ...unexpectedAbsent.steps[0].snap })
    io.readTree = (relative) => {
        const step = unexpectedAbsent.steps.find((candidate) => candidate.tree === relative)
        if (!step) return null
        return step.capture === "viewport-absent" ? absentTree(step.width) : panelTree(step.width)
    }
    assertInvalid(unexpectedAbsent, io, "unexpected absence mode")
})
