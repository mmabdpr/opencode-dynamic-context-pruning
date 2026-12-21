import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import {
    LAYER_A_MATRIX,
    LAYER_A_REQUIRED_STATES,
    LAYER_A_WIDTHS,
    type LayerAMatrixDefinition,
} from "./visual/matrix.ts"
import { MemoryArtifactSink, NodeFsArtifactSink, sha256Hex } from "./visual/layer-a/artifacts.ts"
import type { ArtifactSink } from "./visual/layer-a/artifacts.ts"
import { canonicalJson, cloneJson } from "./visual/layer-a/canonical.ts"
import { assertRpcCall, generateLayerAMatrix, LAYER_A_NOTE } from "./visual/layer-a/driver.ts"
import { FIXED_CLOCK, TEST_HEAD } from "./visual/layer-a/fixtures.ts"
import { createLayerAHost, layerAPluginHalf } from "./visual/layer-a/host.ts"
import type { LayerATreeNode } from "./visual/layer-a/tree.ts"
import {
    layerAMatrixDigest,
    layerAStepPaths,
    parseSemanticTokenAllowlist,
    validateGeometry,
    validateManifest,
    validateMatrix,
    validateNoForbiddenMarkers,
    validateNoSkippedSteps,
    validateSemanticTokens,
    type LayerAManifest,
    type ManifestFile,
    type ManifestStep,
} from "./visual/layer-a/validators.ts"

const allowlist = parseSemanticTokenAllowlist(
    readFileSync(new URL("../gui/host-plugin.d.ts", import.meta.url), "utf8"),
)

const OTHER_HEAD = "fedcba9876543210fedcba9876543210fedcba98"

interface GeneratedFixture {
    manifest: LayerAManifest
    sink: MemoryArtifactSink
}

let cachedFixture: Promise<GeneratedFixture> | null = null

function generatedFixture(): Promise<GeneratedFixture> {
    if (cachedFixture === null) {
        cachedFixture = (async () => {
            const sink = new MemoryArtifactSink()
            const manifest = await generateLayerAMatrix({
                head: TEST_HEAD,
                sink,
                allowlist,
            })
            return { manifest, sink }
        })()
    }
    return cachedFixture
}

async function readJson(sink: ArtifactSink, path: string): Promise<unknown> {
    const bytes = await sink.read(path)
    return JSON.parse(Buffer.from(bytes).toString("utf8"))
}

async function copySinkWithout(
    source: MemoryArtifactSink,
    excluded: string,
): Promise<MemoryArtifactSink> {
    const copy = new MemoryArtifactSink()
    for (const path of await source.list()) {
        if (path === excluded) continue
        await copy.write(path, await source.read(path))
    }
    return copy
}

type MutateResult = MemoryArtifactSink | void | Promise<MemoryArtifactSink | void>

async function expectManifestFailure(
    mutate: (manifest: LayerAManifest, sink: MemoryArtifactSink) => MutateResult,
    expected: RegExp,
    options: { expectedHead?: string } = {},
): Promise<string[]> {
    const fixture = await generatedFixture()
    const manifest = cloneJson(fixture.manifest)
    const sink = fixture.sink.copy()
    const override = await mutate(manifest, sink)
    const store = override ?? sink
    const report = await validateManifest(manifest, {
        matrix: LAYER_A_MATRIX,
        store,
        allowlist,
        expectedHead: options.expectedHead ?? TEST_HEAD,
    })
    assert.equal(report.ok, false, `expected manifest validation to fail (${expected})`)
    assert.ok(
        report.failures.some((failure) => expected.test(failure)),
        `expected ${expected} in failures: ${report.failures.join("; ")}`,
    )
    return report.failures
}

function findManifestFile(manifest: LayerAManifest, path: string): ManifestFile {
    const entry = manifest.files.find((file) => file.path === path)
    assert.ok(entry, `missing manifest file entry ${path}`)
    return entry
}

function validTree(): LayerATreeNode {
    return {
        kind: "col",
        props: {
            key: "dcp-panel",
            w: "full",
            h: "full",
            minW: 0,
            shrink: true,
            fill: "bg-base",
            scrollY: true,
            pad: 16,
            gap: 12,
        },
        children: [
            {
                kind: "row",
                props: { w: "full", minW: 0, shrink: true, gap: 8 },
                children: [
                    {
                        kind: "text",
                        props: {
                            w: "full",
                            minW: 0,
                            shrink: true,
                            noWrap: true,
                            truncate: true,
                            color: "text-base",
                        },
                        content: "ok",
                    },
                    {
                        kind: "button",
                        props: { text: "Refresh", disabled: false, color: "text-strong" },
                        content: "Refresh",
                    },
                ],
            },
            {
                kind: "text",
                props: { w: "full", wrap: true, color: "text-weak" },
                content: "wrapped",
            },
        ],
    }
}

test("canonical Layer A matrix covers every required journey state and width", () => {
    assert.deepEqual([...LAYER_A_WIDTHS], [320, 480, 768, 1128])
    assert.deepEqual([...LAYER_A_MATRIX.widths], [...LAYER_A_WIDTHS])
    assert.equal(LAYER_A_REQUIRED_STATES.length, 22)
    const report = validateMatrix(LAYER_A_MATRIX)
    assert.equal(report.ok, true, report.failures.join("; "))
    const covered = new Set(
        LAYER_A_MATRIX.journeys.flatMap((journey) => journey.steps.flatMap((step) => step.states)),
    )
    for (const state of LAYER_A_REQUIRED_STATES) {
        assert.ok(covered.has(state), `matrix must cover state ${state}`)
    }
    assert.deepEqual(
        LAYER_A_MATRIX.journeys.map((journey) => journey.id),
        [
            "ready-connected",
            "no-session",
            "no-agent",
            "chat-switch",
            "disabled",
            "connection-lost",
            "status-error",
            "refresh",
            "stats-empty",
            "manual-mode",
            "oob-preview-cancel",
            "oob-run-success",
            "oob-run-error",
            "oob-outcome-unknown",
            "all-time",
        ],
    )
    for (const journey of LAYER_A_MATRIX.journeys) {
        assert.ok(journey.steps.length > 0, `journey ${journey.id} must have steps`)
        for (const step of journey.steps) {
            assert.ok(step.states.length > 0, `step ${journey.id}/${step.id} must have states`)
        }
    }
})

test("Layer A host wires real gui/init.ts over injected host ports", () => {
    assert.deepEqual(layerAPluginHalf, { __opencodeBrand: "PluginHalf", kind: "window" })
    const host = createLayerAHost()
    host.setup()
    assert.equal(host.editors.count, 2)
    assert.equal(host.editors.instruction.Text(), "")
    assert.equal(host.editors.timeout.Text(), "240")
    assert.equal(host.panel.id, "main")
    assert.equal(host.panel.title, "DCP")
    assert.equal(host.panel.description, "Dynamic context pruning stats and controls")
    assert.equal(host.command.id, "open")
    assert.equal(host.command.title, "DCP: Open panel")
    assert.deepEqual(host.command.slash, { name: "dcp-panel" })
    assert.equal(host.command.requiresSession, true)
    host.command.run()
    assert.equal(host.layout.openPanelCalls.length, 1)
    assert.equal(host.layout.openPanelCalls[0].panelId, "main")
    assert.equal(host.clock.now, FIXED_CLOCK)
    assert.equal(host.diagnostics.length, 0)
    assert.throws(() => host.setup(), /once/)
})

test("Layer A driver captures every matrix cell at every width over the real GUI", async () => {
    const { manifest, sink } = await generatedFixture()
    assert.equal(manifest.schemaVersion, 1)
    assert.equal(manifest.layer, "A")
    assert.equal(manifest.satisfiesVisualGate, false)
    assert.equal(manifest.supportingOnly, true)
    assert.equal(manifest.evidenceScope, "supporting-only")
    assert.equal(manifest.note, LAYER_A_NOTE)
    assert.ok(manifest.note.toLowerCase().includes("supporting-only"))
    assert.ok(manifest.note.includes("R-0013"))
    assert.ok(manifest.note.includes("R-0014"))
    assert.equal(manifest.head, TEST_HEAD)
    assert.equal(manifest.matrixDigest, layerAMatrixDigest(LAYER_A_MATRIX))
    const expectedSteps =
        LAYER_A_MATRIX.journeys.reduce((total, journey) => total + journey.steps.length, 0) *
        LAYER_A_WIDTHS.length
    assert.equal(manifest.steps.length, expectedSteps)
    assert.equal(manifest.files.length, expectedSteps * 2)
    assert.equal(new Set(manifest.files.map((file) => file.path)).size, manifest.files.length)
    assert.ok(manifest.files.every((file) => file.kind === "view" || file.kind === "tree"))
    assert.ok(manifest.files.every((file) => !file.path.endsWith(".png")))
    assert.ok(
        manifest.steps.every(
            (step) =>
                step.skipped === false &&
                step.geometry.ok &&
                step.geometry.failures.length === 0 &&
                step.tokens.ok &&
                step.tokens.checked > 0 &&
                step.tokens.failures.length === 0,
        ),
    )
    for (const width of LAYER_A_WIDTHS) {
        for (const journey of LAYER_A_MATRIX.journeys) {
            for (const step of journey.steps) {
                const paths = layerAStepPaths(journey.id, width, step.id)
                assert.ok(manifest.files.some((file) => file.path === paths.view))
                assert.ok(manifest.files.some((file) => file.path === paths.tree))
            }
        }
    }
    const report = await validateManifest(manifest, {
        matrix: LAYER_A_MATRIX,
        store: sink,
        allowlist,
        expectedHead: TEST_HEAD,
    })
    assert.equal(report.ok, true, report.failures.join("; "))
    const stored = await sink.list()
    assert.equal(stored.length, manifest.files.length + 1)
    assert.ok(stored.includes("manifest.json"))

    for (const width of LAYER_A_WIDTHS) {
        const readView = async (journey: string, step: string): Promise<PanelViewShape> =>
            (await readJson(sink, layerAStepPaths(journey, width, step).view)) as PanelViewShape
        const ready = await readView("ready-connected", "ready")
        assert.equal(ready.header.badge?.text, "DCP available")
        assert.equal(ready.body.kind, "data")
        assert.equal(ready.body.context?.headline, "~1,500 tokens · current estimate")
        const loading = await readView("ready-connected", "loading")
        assert.equal(loading.body.kind, "loading")
        assert.equal(loading.body.text, "Loading DCP stats…")
        const empty = await readView("stats-empty", "empty")
        assert.equal(empty.body.kind, "data")
        assert.equal(empty.body.emptyMessage, "No DCP data for this session yet.")
        const noAgent = await readView("no-agent", "ready")
        assert.equal(noAgent.body.manual?.disabled, true)
        assert.equal(noAgent.body.oob?.blockedText, "Select an agent to compress out of band.")
        const disabled = await readView("disabled", "disabled")
        assert.equal(disabled.header.badge?.text, "Controls disabled")
        const offline = await readView("connection-lost", "offline")
        assert.deepEqual(offline.notice, { tone: "danger", text: "OpenCode server is offline." })
        assert.equal(offline.staleLabel, "Last updated 22:13:20 UTC · stale")
        const statusError = await readView("status-error", "error")
        assert.equal(statusError.body.kind, "message")
        assert.equal(statusError.body.text, "DCP request failed (HTTP 500).")
        const manual = await readView("manual-mode", "on")
        assert.equal(manual.body.manual?.checked, true)
        assert.equal(manual.body.manual?.stateText, "On")
        const preview = await readView("oob-preview-cancel", "preview")
        assert.equal(preview.body.oob?.preview?.instruction, "summarize stale tool output")
        assert.equal(preview.body.oob?.preview?.timeout, "4m 0s")
        const success = await readView("oob-run-success", "success")
        assert.equal(success.body.oob?.result?.stopText, "Completed")
        assert.equal(success.body.oob?.result?.delta, "−600 tokens")
        const runError = await readView("oob-run-error", "error")
        assert.equal(runError.body.oob?.failure?.kind, "run-failed")
        const unknown = await readView("oob-outcome-unknown", "outcome-unknown")
        assert.equal(unknown.body.oob?.failure?.kind, "unknown-outcome")
        const allTime = await readView("all-time", "open")
        assert.equal(allTime.allTimeOpen, true)
        const chat = await readView("chat-switch", "agent-appears")
        assert.equal(chat.body.context?.headline, "~3,333 tokens · current estimate")
        const refresh = await readView("refresh", "after")
        assert.equal(refresh.body.context?.headline, "~2,500 tokens · current estimate")
        const noSession = await readView("no-session", "no-session")
        assert.equal(noSession.body.text, "Open a session to see DCP stats.")
    }
})

interface PanelViewShape {
    header: { badge: { text: string; tone: string } | null; secondary: string | null }
    staleLabel: string | null
    notice: { tone: string; text: string } | null
    canRefresh: boolean
    allTimeOpen: boolean
    body: {
        kind: string
        text?: string
        headline?: string
        emptyMessage?: string | null
        context?: { headline: string }
        manual?: { checked: boolean; stateText: string; disabled: boolean }
        oob?: {
            blockedText: string | null
            preview?: { instruction: string; timeout: string; permissionText: string }
            result?: { stopText: string; delta: string } | null
            failure?: { kind: string; message: string } | null
        }
    }
}

test("geometry validator rejects overflow, unintended clipping, and invalid sizes", () => {
    const base = validTree()
    const ok = validateGeometry(base, 320)
    assert.equal(ok.ok, true, ok.failures.join("; "))
    assert.equal(ok.width, 320)

    const overflow = cloneJson(base)
    overflow.props.w = 400
    const overflowReport = validateGeometry(overflow, 320)
    assert.equal(overflowReport.ok, false)
    assert.ok(overflowReport.failures.some((failure) => failure.includes("overflow")))

    const minOverflow = cloneJson(base)
    minOverflow.props.minW = 500
    assert.ok(
        validateGeometry(minOverflow, 320).failures.some((failure) => failure.includes("overflow")),
    )

    const percentageOverflow = cloneJson(base)
    percentageOverflow.children![1].props.w = "120%"
    assert.ok(
        validateGeometry(percentageOverflow, 320).failures.some((failure) =>
            failure.includes("overflow"),
        ),
    )

    const nestedScroll = cloneJson(base)
    nestedScroll.children!.push({
        kind: "box",
        props: { w: "full", minW: 0, shrink: true, scrollY: true },
        children: [],
    })
    const nestedReport = validateGeometry(nestedScroll, 320)
    assert.equal(nestedReport.ok, false)
    assert.ok(
        nestedReport.failures.some(
            (failure) =>
                failure.includes("unintended clipping") && failure.includes("nested scroll"),
        ),
    )

    const missingRootScroll = cloneJson(base)
    missingRootScroll.props.scrollY = false
    const missingRootReport = validateGeometry(missingRootScroll, 320)
    assert.equal(missingRootReport.ok, false)
    assert.ok(missingRootReport.failures.some((failure) => failure.includes("unintended clipping")))

    const wrappedWithoutFull = cloneJson(base)
    wrappedWithoutFull.children![1].props.w = 200
    const wrappedReport = validateGeometry(wrappedWithoutFull, 320)
    assert.equal(wrappedReport.ok, false)
    assert.ok(wrappedReport.failures.some((failure) => failure.includes("clipped text")))

    const noWrapWithoutTruncate = cloneJson(base)
    noWrapWithoutTruncate.children![0].children![0].props.truncate = false
    const noWrapReport = validateGeometry(noWrapWithoutTruncate, 320)
    assert.equal(noWrapReport.ok, false)
    assert.ok(noWrapReport.failures.some((failure) => failure.includes("clipped text")))

    const negativePad = cloneJson(base)
    negativePad.props.pad = -1
    const negativeReport = validateGeometry(negativePad, 320)
    assert.equal(negativeReport.ok, false)
    assert.ok(negativeReport.failures.some((failure) => failure.includes("invalid geometry")))

    const wrongRootKey = cloneJson(base)
    wrongRootKey.props.key = "other-panel"
    assert.ok(
        validateGeometry(wrongRootKey, 320).failures.some((failure) =>
            failure.includes("dcp-panel"),
        ),
    )
})

test("semantic token validator uses gui/host-plugin.d.ts allowlist and rejects raw/unknown tokens", () => {
    assert.ok(allowlist.size > 30)
    for (const token of [
        "bg-base",
        "surface-1",
        "text-strong",
        "status-danger-strong",
        "status-warning",
    ]) {
        assert.ok(allowlist.has(token), `allowlist should include ${token}`)
    }
    const base = validTree()
    const ok = validateSemanticTokens(base, allowlist)
    assert.equal(ok.ok, true, ok.failures.join("; "))
    assert.ok(ok.checked >= 4)

    const raw = cloneJson(base)
    raw.children![0].children![1].props.color = "#ff0000"
    const rawReport = validateSemanticTokens(raw, allowlist)
    assert.equal(rawReport.ok, false)
    assert.ok(rawReport.failures.some((failure) => failure.includes("raw color token")))

    const rawUnkeyed = cloneJson(base)
    rawUnkeyed.props.custom = "#ffffff"
    const rawUnkeyedReport = validateSemanticTokens(rawUnkeyed, allowlist)
    assert.equal(rawUnkeyedReport.ok, false)
    assert.ok(rawUnkeyedReport.failures.some((failure) => failure.includes("raw color token")))

    const unknown = cloneJson(base)
    unknown.children![1].props.color = "brand-magenta"
    const unknownReport = validateSemanticTokens(unknown, allowlist)
    assert.equal(unknownReport.ok, false)
    assert.ok(unknownReport.failures.some((failure) => failure.includes("unknown semantic token")))

    const emptyAllowlist = validateSemanticTokens(base, new Set())
    assert.equal(emptyAllowlist.ok, false)
    assert.ok(emptyAllowlist.failures.some((failure) => failure.includes("allowlist is empty")))

    assert.throws(
        () => parseSemanticTokenAllowlist("type SemanticToken = string;"),
        /union of string literal/,
    )
    assert.throws(
        () => parseSemanticTokenAllowlist('type Other = "x";'),
        /declares no SemanticToken/,
    )
})

test("skip validator rejects skipped steps and forbidden markers", () => {
    const clean = [{ journey: "a", width: 320, step: "x", skipped: false }]
    assert.equal(validateNoSkippedSteps(clean).ok, true)
    const badSteps: unknown[][] = [
        [{ journey: "a", width: 320, step: "x", skipped: true }],
        [{ journey: "a", width: 320, step: "x" }],
        [{ journey: "a", width: 320, step: "x", skipped: false, status: "skipped" }],
        [{ journey: "a", width: 320, step: "x", skipped: false, skip: true }],
        [{ journey: "a", width: 320, step: "x", skipped: false, skipReason: "flaky" }],
        ["not-an-object"],
    ]
    for (const bad of badSteps) {
        const report = validateNoSkippedSteps(bad)
        assert.equal(report.ok, false)
        assert.ok(report.failures.length > 0)
    }

    const cleanMarkers = validateNoForbiddenMarkers({ "clean.ts": "export const value = 1\n" })
    assert.equal(cleanMarkers.ok, true)

    const skipSource = ["test", ".skip", "(", ")", ""].join("")
    const skipReport = validateNoForbiddenMarkers({ "a.ts": skipSource })
    assert.equal(skipReport.ok, false)
    assert.ok(skipReport.failures.some((failure) => failure.includes("skip/todo/only")))

    const timerSource = ["sleep", "(", ")"].join("")
    const timerReport = validateNoForbiddenMarkers({ "b.ts": timerSource })
    assert.equal(timerReport.ok, false)
    assert.ok(timerReport.failures.some((failure) => failure.includes("sleep or timer")))

    const pragmaSource = `${"/*"} ${["c8", "ignore"].join(" ")} next ${"*/"}`
    const pragmaReport = validateNoForbiddenMarkers({ "c.ts": pragmaSource })
    assert.equal(pragmaReport.ok, false)
    assert.ok(pragmaReport.failures.some((failure) => failure.includes("ignore pragma")))
})

test("matrix validator rejects missing width, states, and duplicate journeys or steps", () => {
    assert.equal(validateMatrix(LAYER_A_MATRIX).ok, true)
    const missingWidth: LayerAMatrixDefinition = {
        ...LAYER_A_MATRIX,
        widths: LAYER_A_MATRIX.widths.filter((width) => width !== 480),
    }
    const widthReport = validateMatrix(missingWidth)
    assert.equal(widthReport.ok, false)
    assert.ok(
        widthReport.failures.some((failure) => failure.includes("missing required width 480")),
    )

    const missingState: LayerAMatrixDefinition = {
        ...LAYER_A_MATRIX,
        journeys: LAYER_A_MATRIX.journeys.map((journey) => ({
            ...journey,
            steps: journey.steps.map((step) => ({
                ...step,
                states: step.states.filter((state) => state !== "stats-empty"),
            })),
        })),
    }
    const stateReport = validateMatrix(missingState)
    assert.equal(stateReport.ok, false)
    assert.ok(
        stateReport.failures.some((failure) =>
            failure.includes("does not cover required state stats-empty"),
        ),
    )

    const missingRequired: LayerAMatrixDefinition = {
        ...LAYER_A_MATRIX,
        requiredStates: LAYER_A_MATRIX.requiredStates.filter((state) => state !== "refresh"),
    }
    const requiredReport = validateMatrix(missingRequired)
    assert.equal(requiredReport.ok, false)
    assert.ok(
        requiredReport.failures.some((failure) =>
            failure.includes("missing required state refresh"),
        ),
    )

    const uncoveredRequired: LayerAMatrixDefinition = {
        ...LAYER_A_MATRIX,
        requiredStates: [...LAYER_A_MATRIX.requiredStates, "never-covered"],
    }
    const uncoveredReport = validateMatrix(uncoveredRequired)
    assert.equal(uncoveredReport.ok, false)
    assert.ok(
        uncoveredReport.failures.some((failure) =>
            failure.includes("lists uncovered state never-covered"),
        ),
    )

    const firstJourney = LAYER_A_MATRIX.journeys[0]
    const duplicateJourney: LayerAMatrixDefinition = {
        ...LAYER_A_MATRIX,
        journeys: [...LAYER_A_MATRIX.journeys, firstJourney],
    }
    const duplicateJourneyReport = validateMatrix(duplicateJourney)
    assert.equal(duplicateJourneyReport.ok, false)
    assert.ok(
        duplicateJourneyReport.failures.some((failure) =>
            failure.includes("duplicate matrix journey id"),
        ),
    )

    const duplicateStep: LayerAMatrixDefinition = {
        ...LAYER_A_MATRIX,
        journeys: LAYER_A_MATRIX.journeys.map((journey, index) =>
            index === 0 ? { ...journey, steps: [...journey.steps, journey.steps[0]] } : journey,
        ),
    }
    const duplicateStepReport = validateMatrix(duplicateStep)
    assert.equal(duplicateStepReport.ok, false)
    assert.ok(
        duplicateStepReport.failures.some((failure) =>
            failure.includes("duplicate matrix step id"),
        ),
    )
})

test("manifest validator rejects missing journey, step, view, paths, and drifted matrix/head", async () => {
    await expectManifestFailure((manifest) => {
        manifest.steps = manifest.steps.filter((step) => step.journey !== "all-time")
    }, /missing manifest step for all-time\//)
    await expectManifestFailure((manifest) => {
        manifest.journeys = manifest.journeys.filter((journey) => journey.id !== "all-time")
    }, /journeys do not match/)
    await expectManifestFailure((manifest) => {
        manifest.steps = manifest.steps.filter(
            (step) => !(step.journey === "refresh" && step.width === 320 && step.step === "after"),
        )
    }, /missing manifest step for refresh\/320\/after/)
    await expectManifestFailure((manifest) => {
        delete (manifest.steps[0] as unknown as Record<string, unknown>).view
    }, /missing or invalid view path/)
    await expectManifestFailure((manifest) => {
        const viewPath = layerAStepPaths("ready-connected", 320, "ready").view
        manifest.files = manifest.files.filter((file) => file.path !== viewPath)
    }, /missing manifest artifact file/)
    await expectManifestFailure(async (manifest, sink) => {
        const viewPath = layerAStepPaths("ready-connected", 320, "ready").view
        await sink.write(viewPath, "{}\n")
        const entry = findManifestFile(manifest, viewPath)
        entry.sha256 = sha256Hex("{}\n")
        entry.bytes = Buffer.byteLength("{}\n")
    }, /view artifact is incomplete/)
    const fixture = await generatedFixture()
    const missingStorePath = layerAStepPaths("ready-connected", 320, "ready").view
    const missingStore = await copySinkWithout(fixture.sink, missingStorePath)
    const missingStoreReport = await validateManifest(cloneJson(fixture.manifest), {
        matrix: LAYER_A_MATRIX,
        store: missingStore,
        allowlist,
        expectedHead: TEST_HEAD,
    })
    assert.equal(missingStoreReport.ok, false)
    assert.ok(
        missingStoreReport.failures.some((failure) =>
            failure.includes(`missing artifact in sink: ${missingStorePath}`),
        ),
    )
    await expectManifestFailure((manifest) => {
        manifest.matrixDigest = "0".repeat(64)
    }, /matrix digest drift/)
    await expectManifestFailure((manifest) => {
        manifest.widths = [320, 480, 768]
    }, /widths do not match/)
    await expectManifestFailure((manifest) => {
        manifest.requiredStates = manifest.requiredStates.filter((state) => state !== "refresh")
    }, /requiredStates do not match/)
    await expectManifestFailure((manifest) => {
        manifest.steps[0].states = []
    }, /manifest states mismatch/)
    await expectManifestFailure(() => undefined, /manifest head drift/, {
        expectedHead: OTHER_HEAD,
    })
    await expectManifestFailure((manifest) => {
        manifest.head = "not-a-head"
    }, /40-character/)
    await expectManifestFailure((manifest) => {
        manifest.steps.push(cloneJson(manifest.steps[0]))
    }, /duplicate manifest step/)
})

test("manifest validator rejects missing/drifted hashes, skipped steps, and bad reports", async () => {
    await expectManifestFailure((manifest) => {
        delete (manifest.files[0] as unknown as Record<string, unknown>).sha256
    }, /invalid sha256 for artifact/)
    await expectManifestFailure((manifest) => {
        manifest.files[0].sha256 = "0".repeat(64)
    }, /artifact sha256 drift/)
    await expectManifestFailure((manifest) => {
        manifest.files[0].bytes = manifest.files[0].bytes + 1
    }, /artifact byte size drift/)
    await expectManifestFailure(async (manifest, sink) => {
        const path = manifest.files[0].path
        const current = Buffer.from(await sink.read(path)).toString("utf8")
        await sink.write(path, `${current}\n`)
    }, /artifact sha256 drift/)
    await expectManifestFailure((manifest) => {
        ;(manifest.steps[0] as unknown as Record<string, unknown>).skipped = true
    }, /skipped step/)
    await expectManifestFailure((manifest) => {
        ;(manifest.steps[0] as unknown as Record<string, unknown>).status = "skipped"
    }, /status must not be skipped/)
    await expectManifestFailure((manifest) => {
        manifest.steps[0].geometry.ok = false
    }, /geometry report is not clean/)
    await expectManifestFailure((manifest) => {
        manifest.steps[0].tokens.ok = false
    }, /token report is not clean/)
    await expectManifestFailure((manifest) => {
        restrictStepGeometryReport(manifest)
    }, /geometry report is not clean/)
    await expectManifestFailure(async (manifest, sink) => {
        const path = layerAStepPaths("ready-connected", 320, "ready").tree
        const tree = (await readJson(sink, path)) as LayerATreeNode
        tree.props.key = "tampered-panel"
        const text = `${canonicalJson(tree)}\n`
        await sink.write(path, text)
        const entry = findManifestFile(manifest, path)
        entry.sha256 = sha256Hex(text)
        entry.bytes = Buffer.byteLength(text)
    }, /tree geometry failed/)
})

function restrictStepGeometryReport(manifest: LayerAManifest): void {
    const step = manifest.steps[0] as ManifestStep
    step.geometry = { ok: true, width: 999, failures: [] }
}

test("manifest validator rejects Layer B and real-host claims", async () => {
    await expectManifestFailure((manifest) => {
        ;(manifest as unknown as Record<string, unknown>).layer = "B"
    }, /layer "A"/)
    await expectManifestFailure((manifest) => {
        ;(manifest as unknown as Record<string, unknown>).satisfiesVisualGate = true
    }, /satisfiesVisualGate false/)
    await expectManifestFailure((manifest) => {
        ;(manifest as unknown as Record<string, unknown>).supportingOnly = false
    }, /supportingOnly true/)
    await expectManifestFailure((manifest) => {
        ;(manifest as unknown as Record<string, unknown>).evidenceScope = "layer-b"
    }, /evidenceScope/)
    await expectManifestFailure((manifest) => {
        manifest.note = "Reviewed screenshots."
    }, /supporting-only/)
    await expectManifestFailure((manifest) => {
        ;(manifest as unknown as Record<string, unknown>).vm = "TestVM-Ubuntu26Arm-Clone-dcp"
    }, /real-host claim/)
    await expectManifestFailure((manifest) => {
        ;(manifest as unknown as Record<string, unknown>).screenshots = ["a.png"]
    }, /real-host claim/)
    await expectManifestFailure((manifest) => {
        ;(manifest.steps[0] as unknown as Record<string, unknown>).png = "a.png"
    }, /step.*real-host claim|real-host claim.*step/)
    await expectManifestFailure((manifest) => {
        manifest.files.push({
            path: "ready-connected/320/ready.png",
            kind: "view",
            sha256: "0".repeat(64),
            bytes: 1,
        })
    }, /unexpected manifest artifact file/)
})

test("Layer A guardrails fail on missing driver journey, missing matrix step, and RPC mismatch", async () => {
    assertRpcCall(
        { rpcId: "dcp", method: "status", input: {}, options: { server: "s", directory: "/d" } },
        { method: "status", input: {}, options: { server: "s", directory: "/d" } },
    )
    assert.throws(
        () =>
            assertRpcCall(
                {
                    rpcId: "dcp",
                    method: "status",
                    input: {},
                    options: { server: "s", directory: "/d" },
                },
                { method: "snapshot" },
            ),
        /unexpected RPC method/,
    )
    assert.throws(
        () =>
            assertRpcCall(
                {
                    rpcId: "dcp",
                    method: "status",
                    input: {},
                    options: { server: "s", directory: "/d" },
                },
                { method: "status", input: { sessionID: "ses_x" } },
            ),
        /unexpected input/,
    )
    assert.throws(
        () =>
            assertRpcCall(
                {
                    rpcId: "dcp",
                    method: "status",
                    input: {},
                    options: { server: "s", directory: "/d" },
                },
                { method: "status", options: { server: "other" } },
            ),
        /unexpected options/,
    )
    await assert.rejects(
        () =>
            generateLayerAMatrix({
                head: TEST_HEAD,
                sink: new MemoryArtifactSink(),
                allowlist,
                matrix: { ...LAYER_A_MATRIX, widths: [320] },
            }),
        /invalid Layer A matrix: .*missing required width/,
    )
    const unknownJourney = {
        id: "unknown-layer-a-journey",
        description: "driver guardrail probe",
        steps: [
            {
                id: "only",
                description: "only",
                states: ["ready/connected"],
            },
        ],
    }
    const withUnknownJourney: LayerAMatrixDefinition = {
        ...LAYER_A_MATRIX,
        journeys: [unknownJourney, ...LAYER_A_MATRIX.journeys],
    }
    assert.equal(validateMatrix(withUnknownJourney).ok, true)
    await assert.rejects(
        () =>
            generateLayerAMatrix({
                head: TEST_HEAD,
                sink: new MemoryArtifactSink(),
                allowlist,
                matrix: withUnknownJourney,
            }),
        /No Layer A driver for matrix journey unknown-layer-a-journey/,
    )
    const oobSuccessJourney = LAYER_A_MATRIX.journeys.find(
        (journey) => journey.id === "oob-run-success",
    )
    assert.ok(oobSuccessJourney)
    const modifiedJourney = {
        ...oobSuccessJourney,
        steps: oobSuccessJourney.steps.filter((step) => step.id !== "confirm"),
    }
    const modifiedMatrix: LayerAMatrixDefinition = {
        ...LAYER_A_MATRIX,
        journeys: [
            modifiedJourney,
            ...LAYER_A_MATRIX.journeys.filter((journey) => journey.id !== "oob-run-success"),
        ],
    }
    assert.equal(validateMatrix(modifiedMatrix).ok, true)
    await assert.rejects(
        () =>
            generateLayerAMatrix({
                head: TEST_HEAD,
                sink: new MemoryArtifactSink(),
                allowlist,
                matrix: modifiedMatrix,
            }),
        /expected step running, got confirm/,
    )
})

test("Node fs artifact sink round-trips artifacts and rejects unsafe paths", async () => {
    const root = await mkdtemp(join(tmpdir(), "dcp-layer-a-"))
    try {
        const sink = new NodeFsArtifactSink(root)
        await sink.write("a/b.json", "hello")
        assert.equal(await sink.has("a/b.json"), true)
        assert.equal(Buffer.from(await sink.read("a/b.json")).toString("utf8"), "hello")
        assert.equal(sha256Hex(await sink.read("a/b.json")), sha256Hex("hello"))
        assert.deepEqual(await sink.list(), ["a/b.json"])
        assert.equal(await sink.has("missing.json"), false)
        await assert.rejects(() => sink.write("../escape.txt", "x"), /unsafe artifact path/)
        await assert.rejects(() => sink.write("/abs.txt", "x"), /unsafe artifact path/)
        await assert.rejects(() => sink.read("a\\b.json"), /unsafe artifact path/)
        const nodeSink = new NodeFsArtifactSink(join(root, "fresh"))
        assert.deepEqual(await nodeSink.list(), [])
        assert.equal(await readFile(join(root, "a/b.json"), "utf8"), "hello")
    } finally {
        await rm(root, { recursive: true, force: true })
    }
})

test("new Layer A sources contain no skips, sleeps, timers, or ignore pragmas", () => {
    const files = [
        "tests/visual/matrix.ts",
        "tests/visual/layer-a/canonical.ts",
        "tests/visual/layer-a/artifacts.ts",
        "tests/visual/layer-a/tree.ts",
        "tests/visual/layer-a/fixtures.ts",
        "tests/visual/layer-a/host.ts",
        "tests/visual/layer-a/validators.ts",
        "tests/visual/layer-a/driver.ts",
        "tests/visual/layer-a/cli.ts",
        "tests/layer-a-matrix.test.ts",
    ]
    const sources: Record<string, string> = {}
    for (const path of files) {
        sources[path] = readFileSync(new URL(`../${path}`, import.meta.url), "utf8")
    }
    const report = validateNoForbiddenMarkers(sources)
    assert.equal(report.ok, true, report.failures.join("; "))
    assert.equal(
        validateNoForbiddenMarkers({ "self.ts": sources["tests/visual/layer-a/validators.ts"] }).ok,
        true,
    )
})
