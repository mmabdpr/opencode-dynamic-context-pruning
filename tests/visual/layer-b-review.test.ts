import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import {
    checkLayerBReview,
    createNodeReviewIo,
    main,
    parsePngInfo,
    REVIEW_VERDICT_PATH,
    runLayerBReview,
    sha256Hex,
} from "../../scripts/visual/layer-b-review-check.mjs"
import {
    EXPECTED_ABSENT_STEPS,
    LAYER_A_ONLY_WIDTHS,
    REAL_HOST_WIDTHS,
    matrixDigest,
    stepRequirements,
    validateRunManifest,
} from "../../scripts/visual/layer-b-validators.mjs"
import { LAYER_A_MATRIX } from "./matrix.ts"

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

interface VerdictStep {
    journey: string
    step: string
    width: number
    verdict: string
}

interface Verdict {
    reviewer: string
    reviewedAt: string
    captureHead: string
    reviewedHead: string
    matrixDigest: string
    evidenceDigest: string
    pngSha256: Record<string, string>
    steps: VerdictStep[]
}

interface FixtureIo {
    listHeads(): string[]
    listFiles(head: string): string[]
    readJson(head: string, relative: string): unknown
    readBytes(head: string, relative: string): Uint8Array | null
}

const HEAD = "1".repeat(40)
const OTHER_HEAD = "2".repeat(40)
const UNRESOLVABLE_REVIEWED_HEAD = "9".repeat(40)

function digestHex(bytes: Uint8Array | string): string {
    return createHash("sha256").update(bytes).digest("hex")
}

function pngBytes(width: number, height: number, size = 2048): Uint8Array {
    assert.ok(size >= 24, "fixture PNG size must hold the header")
    const bytes = Buffer.alloc(size)
    const signature = [137, 80, 78, 71, 13, 10, 26, 10]
    signature.forEach((value, index) => {
        bytes[index] = value
    })
    bytes.writeUInt32BE(13, 8)
    bytes.write("IHDR", 12, "ascii")
    bytes.writeUInt32BE(width, 16)
    bytes.writeUInt32BE(height, 20)
    return new Uint8Array(bytes)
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

function makeManifest(head: string, finishedAt = "2026-12-21T00:01:00.000Z"): TestManifest {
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
        head,
        app: "/home/parallels/opencode",
        plugin: "/home/parallels/source",
        profile: "/tmp/profile",
        service: "http://127.0.0.1:49374",
        vm: "Parallels Desktop TestVM-Ubuntu26Arm-Clone-dcp",
        os: "Ubuntu 26.04 LTS aarch64 kernel 7.0.0-29-generic",
        desktop: "OpenCode Desktop 2.6.4",
        command: ["node", "scripts/visual/desktop-dcp.e2e.mjs"],
        startedAt: "2026-12-21T00:00:00.000Z",
        finishedAt,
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

function putBytes(files: Map<string, Uint8Array>, file: string, value: Uint8Array): void {
    files.set(file, value)
}

function putJson(files: Map<string, Uint8Array>, file: string, value: unknown): void {
    files.set(file, new Uint8Array(Buffer.from(JSON.stringify(value), "utf8")))
}

function putText(files: Map<string, Uint8Array>, file: string, value: string): void {
    files.set(file, new Uint8Array(Buffer.from(value, "utf8")))
}

function updateJson<T>(
    files: Map<string, Uint8Array>,
    file: string,
    mutate: (value: T) => void,
): void {
    const raw = files.get(file)
    assert.ok(raw, `missing fixture file ${file}`)
    const value = JSON.parse(Buffer.from(raw).toString("utf8")) as T
    mutate(value)
    putJson(files, file, value)
}

function evidenceDigestOf(files: Map<string, Uint8Array>): string {
    const paths = [...files.keys()]
        .filter((file) => file !== "review" && !file.startsWith("review/"))
        .sort()
    const lines = paths.map((file) => {
        const bytes = files.get(file)
        assert.ok(bytes, `missing fixture file ${file}`)
        return `${file}:${digestHex(bytes)}`
    })
    return digestHex(lines.join("\n"))
}

function buildVerdict(
    manifest: TestManifest,
    files: Map<string, Uint8Array>,
    overrides: Partial<Verdict> = {},
): Verdict {
    const pngSha256: Record<string, string> = {}
    for (const step of manifest.steps) {
        const bytes = files.get(step.png)
        assert.ok(bytes, `missing fixture PNG ${step.png}`)
        pngSha256[step.png] = digestHex(bytes)
    }
    return {
        reviewer: "independent visual reviewer",
        reviewedAt: "2026-12-21T23:30:00.000Z",
        captureHead: manifest.head,
        reviewedHead: UNRESOLVABLE_REVIEWED_HEAD,
        matrixDigest: matrixDigest(LAYER_A_MATRIX),
        evidenceDigest: evidenceDigestOf(files),
        pngSha256,
        steps: manifest.steps.map((step) => ({
            journey: step.journey,
            step: step.step,
            width: step.width,
            verdict: "pass",
        })),
        ...overrides,
    }
}

interface Fixture {
    head: string
    manifest: TestManifest
    files: Map<string, Uint8Array>
    verdict: Verdict
}

function makeFixture(head = HEAD, finishedAt = "2026-12-21T00:01:00.000Z"): Fixture {
    const manifest = makeManifest(head, finishedAt)
    const files = new Map<string, Uint8Array>()
    putJson(files, "manifest.json", manifest)
    putText(files, "PROVENANCE.md", "retained provenance\n")
    for (const step of manifest.steps) {
        putJson(files, step.tree, canonicalTree(step))
        putBytes(files, step.png, pngBytes(step.snap.width, step.snap.height, step.snap.bytes))
    }
    const verdict = buildVerdict(manifest, files)
    return { head, manifest, files, verdict }
}

function reviewedFixture(head = HEAD, finishedAt = "2026-12-21T00:01:00.000Z"): Fixture {
    const fixture = makeFixture(head, finishedAt)
    putJson(fixture.files, REVIEW_VERDICT_PATH, fixture.verdict)
    return fixture
}

function fixtureIo(heads: Map<string, Map<string, Uint8Array>>): FixtureIo {
    return {
        listHeads: () => [...heads.keys()].sort(),
        listFiles: (head) => {
            const files = heads.get(head)
            return files ? [...files.keys()].sort() : []
        },
        readJson: (head, relative) => {
            const bytes = heads.get(head)?.get(relative)
            if (!bytes) return null
            try {
                return JSON.parse(Buffer.from(bytes).toString("utf8"))
            } catch {
                return null
            }
        },
        readBytes: (head, relative) => {
            const bytes = heads.get(head)?.get(relative)
            return bytes ? Uint8Array.from(bytes) : null
        },
    }
}

function singleHeadIo(fixture: Fixture): FixtureIo {
    return fixtureIo(new Map([[fixture.head, fixture.files]]))
}

function assertReviewFailure(io: FixtureIo, expected: RegExp): string[] {
    const report = checkLayerBReview(io, LAYER_A_MATRIX)
    assert.equal(report.ok, false, `expected review check to fail with ${expected}`)
    assert.ok(
        report.failures.some((failure: string) => expected.test(failure)),
        `expected ${expected} in failures: ${report.failures.join("; ")}`,
    )
    return report.failures
}

test("parsePngInfo reads PNG dimensions and rejects non-PNG bytes", () => {
    const bytes = pngBytes(310, 1099, 64)
    assert.deepEqual(parsePngInfo(bytes), { width: 310, height: 1099, bytes: 64 })
    assert.equal(parsePngInfo(new Uint8Array([1, 2, 3])), null)
    assert.equal(parsePngInfo(new Uint8Array(32)), null)
})

test("accepts a complete head-scoped Layer B review with unresolvable SHAs", () => {
    const fixture = reviewedFixture()
    const io = singleHeadIo(fixture)
    assert.equal("isAncestor" in io, false)
    assert.equal("headSha" in io, false)

    const report = checkLayerBReview(io, LAYER_A_MATRIX)
    assert.deepEqual(report.failures, [])
    assert.equal(report.ok, true)
    assert.equal(report.head, HEAD)
    assert.equal(report.steps, 84)
    // reviewedHead is only recorded, never resolved: this 40-hex SHA is not a commit.
    assert.notEqual(fixture.verdict.reviewedHead, HEAD)
    assert.match(fixture.verdict.reviewedHead, /^[0-9a-f]{40}$/)
})

test("rejects missing verdict, missing manifest, and no eligible head", () => {
    const missingVerdict = reviewedFixture()
    missingVerdict.files.delete(REVIEW_VERDICT_PATH)
    assertReviewFailure(singleHeadIo(missingVerdict), /missing independent visual verdict/)

    const empty = fixtureIo(new Map())
    assertReviewFailure(empty, /no reviewed Layer B head directory/)

    const onlyNoManifest = fixtureIo(new Map([[HEAD, new Map()]]))
    assertReviewFailure(onlyNoManifest, /no reviewed Layer B head directory/)

    const corruptManifest = fixtureIo(
        new Map([[HEAD, new Map([["manifest.json", new Uint8Array([123, 0])]])]]),
    )
    assertReviewFailure(corruptManifest, /missing or invalid manifest.json/)
})

test("selects the newest unmarked head and excludes SUPERSEDED/INCOMPLETE heads", () => {
    const older = reviewedFixture(HEAD, "2026-12-21T00:01:00.000Z")
    const newerWithoutVerdict = makeFixture(OTHER_HEAD, "2026-12-21T01:01:00.000Z")
    const heads = new Map([
        [older.head, older.files],
        [newerWithoutVerdict.head, newerWithoutVerdict.files],
    ])
    const newestReport = checkLayerBReview(fixtureIo(heads), LAYER_A_MATRIX)
    assert.equal(newestReport.ok, false)
    assert.equal(newestReport.head, OTHER_HEAD)
    assert.ok(
        newestReport.failures.some((failure: string) =>
            /missing independent visual verdict/.test(failure),
        ),
    )

    putText(newerWithoutVerdict.files, "SUPERSEDED.md", "superseded\n")
    const afterSuperseded = checkLayerBReview(fixtureIo(heads), LAYER_A_MATRIX)
    assert.equal(afterSuperseded.ok, true)
    assert.equal(afterSuperseded.head, HEAD)
    assert.deepEqual(afterSuperseded.failures, [])

    const newerMarkedIncomplete = reviewedFixture(OTHER_HEAD, "2026-12-21T02:01:00.000Z")
    putText(newerMarkedIncomplete.files, "INCOMPLETE.md", "incomplete\n")
    const withIncomplete = new Map([
        [older.head, older.files],
        [newerMarkedIncomplete.head, newerMarkedIncomplete.files],
    ])
    const afterIncomplete = checkLayerBReview(fixtureIo(withIncomplete), LAYER_A_MATRIX)
    assert.equal(afterIncomplete.ok, true)
    assert.equal(afterIncomplete.head, HEAD)
})

test("rejects manifest head, capture head, reviewed head, and metadata mismatches", () => {
    const manifestHead = reviewedFixture()
    updateJson<TestManifest>(manifestHead.files, "manifest.json", (manifest) => {
        manifest.head = "3".repeat(40)
    })
    assertReviewFailure(singleHeadIo(manifestHead), /manifest\.head .* does not match/)

    const captureHead = reviewedFixture()
    updateJson<Verdict>(captureHead.files, REVIEW_VERDICT_PATH, (verdict) => {
        verdict.captureHead = "3".repeat(40)
    })
    assertReviewFailure(singleHeadIo(captureHead), /captureHead .* does not match/)

    const reviewedHead = reviewedFixture()
    updateJson<Verdict>(reviewedHead.files, REVIEW_VERDICT_PATH, (verdict) => {
        verdict.reviewedHead = "not-a-sha"
    })
    assertReviewFailure(singleHeadIo(reviewedHead), /reviewedHead must be a 40-hex/)

    const metadata = reviewedFixture()
    updateJson<Verdict>(metadata.files, REVIEW_VERDICT_PATH, (verdict) => {
        verdict.reviewer = ""
        verdict.reviewedAt = "not-a-date"
    })
    const failures = assertReviewFailure(singleHeadIo(metadata), /reviewer/)
    assert.ok(failures.some((failure: string) => /reviewedAt/.test(failure)))

    const badReviewedTime = reviewedFixture()
    updateJson<Verdict>(badReviewedTime.files, REVIEW_VERDICT_PATH, (verdict) => {
        verdict.reviewedAt = "not-a-date"
    })
    assertReviewFailure(singleHeadIo(badReviewedTime), /reviewedAt must be a valid timestamp/)
})

test("rejects stale verdict matrixDigest and evidenceDigest", () => {
    const staleMatrix = reviewedFixture()
    updateJson<Verdict>(staleMatrix.files, REVIEW_VERDICT_PATH, (verdict) => {
        verdict.matrixDigest = "0".repeat(64)
    })
    assertReviewFailure(singleHeadIo(staleMatrix), /stale verdict: matrixDigest/)

    const staleEvidence = reviewedFixture()
    updateJson<Verdict>(staleEvidence.files, REVIEW_VERDICT_PATH, (verdict) => {
        verdict.evidenceDigest = "0".repeat(64)
    })
    assertReviewFailure(singleHeadIo(staleEvidence), /stale verdict: evidenceDigest/)

    // A changed non-PNG evidence file must force a fresh review through evidenceDigest.
    const driftedEvidence = reviewedFixture()
    putText(driftedEvidence.files, "PROVENANCE.md", "tampered provenance\n")
    assertReviewFailure(singleHeadIo(driftedEvidence), /stale verdict: evidenceDigest/)

    // Changing the canonical matrix digest invalidates the old verdict.
    const changedMatrix = reviewedFixture()
    const changedMatrixDefinition = {
        ...LAYER_A_MATRIX,
        requiredStates: [...LAYER_A_MATRIX.requiredStates, "new-required-state"],
    }
    const changedReport = checkLayerBReview(singleHeadIo(changedMatrix), changedMatrixDefinition)
    assert.equal(changedReport.ok, false)
    assert.ok(changedReport.failures.length > 0)
})

test("rejects PNG hash drift, missing PNG hashes, and extra PNGs without verdicts", () => {
    const wrongHash = reviewedFixture()
    updateJson<Verdict>(wrongHash.files, REVIEW_VERDICT_PATH, (verdict) => {
        verdict.pngSha256[wrongHash.manifest.steps[0].png] = "0".repeat(64)
    })
    assertReviewFailure(singleHeadIo(wrongHash), /hash drift: verdict PNG sha256/)

    const missingPngHash = reviewedFixture()
    const firstPng = missingPngHash.manifest.steps[0].png
    updateJson<Verdict>(missingPngHash.files, REVIEW_VERDICT_PATH, (verdict) => {
        delete verdict.pngSha256[firstPng]
    })
    assertReviewFailure(singleHeadIo(missingPngHash), /no PNG sha256 for/)

    const unknownPngHash = reviewedFixture()
    updateJson<Verdict>(unknownPngHash.files, REVIEW_VERDICT_PATH, (verdict) => {
        verdict.pngSha256["not/in/manifest.png"] = "0".repeat(64)
    })
    assertReviewFailure(singleHeadIo(unknownPngHash), /records PNG .* not in the manifest/)

    const driftedPng = reviewedFixture()
    const driftedStep = driftedPng.manifest.steps.find((step) => step.capture === "panel")
    assert.ok(driftedStep)
    const original = driftedPng.files.get(driftedStep.png)
    assert.ok(original)
    const tampered = Uint8Array.from(original)
    tampered[tampered.length - 1] ^= 1
    putBytes(driftedPng.files, driftedStep.png, tampered)
    assertReviewFailure(singleHeadIo(driftedPng), /hash drift: verdict PNG sha256/)

    const missingPng = reviewedFixture()
    missingPng.files.delete(firstPng)
    assertReviewFailure(singleHeadIo(missingPng), /PNG file is missing/)

    // An unreferenced committed PNG has no recorded visual verdict (R-0013).
    const extraPng = reviewedFixture()
    putBytes(extraPng.files, "ready-connected/768/extra.png", pngBytes(10, 10, 64))
    assertReviewFailure(singleHeadIo(extraPng), /PNG .* has no recorded step verdict/)

    const badPngMap = reviewedFixture()
    updateJson<Verdict>(badPngMap.files, REVIEW_VERDICT_PATH, (verdict) => {
        ;(verdict as unknown as Record<string, unknown>).pngSha256 = []
    })
    assertReviewFailure(singleHeadIo(badPngMap), /pngSha256 must be a map/)
})

test("rejects missing trees, missing matrix steps, and unknown journey/step evidence", () => {
    const missingTree = reviewedFixture()
    const firstTree = missingTree.manifest.steps[0].tree
    missingTree.files.delete(firstTree)
    assertReviewFailure(singleHeadIo(missingTree), /tree file is missing/)

    const missingStep = reviewedFixture()
    updateJson<TestManifest>(missingStep.files, "manifest.json", (manifest) => {
        manifest.steps = manifest.steps.slice(1)
    })
    assertReviewFailure(singleHeadIo(missingStep), /manifest must contain 84 canonical steps/)

    const unknownStep = reviewedFixture()
    updateJson<TestManifest>(unknownStep.files, "manifest.json", (manifest) => {
        manifest.steps[0] = { ...manifest.steps[0], step: "not-a-step" }
    })
    assertReviewFailure(singleHeadIo(unknownStep), /unknown canonical step|canonical step/)

    const missingJourney = reviewedFixture()
    updateJson<TestManifest>(missingJourney.files, "manifest.json", (manifest) => {
        manifest.steps = manifest.steps.filter((step) => step.journey !== "no-agent")
    })
    assertReviewFailure(singleHeadIo(missingJourney), /manifest must contain 84 canonical steps/)
})

test("rejects missing, failing, duplicate, and unknown per-step visual verdicts", () => {
    const missingStepVerdict = reviewedFixture()
    updateJson<Verdict>(missingStepVerdict.files, REVIEW_VERDICT_PATH, (verdict) => {
        verdict.steps = verdict.steps.slice(1)
    })
    assertReviewFailure(singleHeadIo(missingStepVerdict), /no step verdict for/)

    const failedStep = reviewedFixture()
    updateJson<Verdict>(failedStep.files, REVIEW_VERDICT_PATH, (verdict) => {
        verdict.steps[0] = { ...verdict.steps[0], verdict: "fail" }
    })
    assertReviewFailure(singleHeadIo(failedStep), /must be pass/)

    const duplicateStep = reviewedFixture()
    updateJson<Verdict>(duplicateStep.files, REVIEW_VERDICT_PATH, (verdict) => {
        verdict.steps.push({ ...verdict.steps[0] })
    })
    assertReviewFailure(singleHeadIo(duplicateStep), /duplicate step verdict/)

    const unknownStep = reviewedFixture()
    updateJson<Verdict>(unknownStep.files, REVIEW_VERDICT_PATH, (verdict) => {
        verdict.steps.push({ journey: "unknown", step: "step", width: 768, verdict: "pass" })
    })
    assertReviewFailure(singleHeadIo(unknownStep), /unknown step/)

    const malformedSteps = reviewedFixture()
    updateJson<Verdict>(malformedSteps.files, REVIEW_VERDICT_PATH, (verdict) => {
        verdict.steps = [
            { journey: "ready-connected", step: "loading", width: 768, verdict: "pass" },
        ]
    })
    assertReviewFailure(singleHeadIo(malformedSteps), /no step verdict for/)

    const nonArraySteps = reviewedFixture()
    updateJson<Verdict>(nonArraySteps.files, REVIEW_VERDICT_PATH, (verdict) => {
        ;(verdict as unknown as Record<string, unknown>).steps = {}
    })
    assertReviewFailure(singleHeadIo(nonArraySteps), /verdict\.steps must be an array/)
})

test("CLI main returns exit codes and reports through injected output", async () => {
    const passing = reviewedFixture()
    const passOutput = {
        logs: [] as string[],
        errors: [] as string[],
        log(message: string) {
            this.logs.push(message)
        },
        error(message: string) {
            this.errors.push(message)
        },
    }
    const passCode = await main(["--root", "/unused"], {
        io: singleHeadIo(passing),
        matrix: LAYER_A_MATRIX,
        output: passOutput,
    })
    assert.equal(passCode, 0)
    assert.equal(passOutput.errors.length, 0)
    assert.match(passOutput.logs.join("\n"), new RegExp(`Layer B review valid at head ${HEAD}`))

    const failing = reviewedFixture()
    failing.files.delete(REVIEW_VERDICT_PATH)
    const failOutput = {
        logs: [] as string[],
        errors: [] as string[],
        log(message: string) {
            this.logs.push(message)
        },
        error(message: string) {
            this.errors.push(message)
        },
    }
    const failCode = await main(["--root", "/unused"], {
        io: singleHeadIo(failing),
        matrix: LAYER_A_MATRIX,
        output: failOutput,
    })
    assert.equal(failCode, 1)
    assert.equal(failOutput.logs.length, 0)
    assert.match(failOutput.errors.join("\n"), /missing independent visual verdict/)

    assert.equal(
        runLayerBReview(singleHeadIo(passing), LAYER_A_MATRIX, {
            log() {},
            error() {},
        } as unknown as Console),
        0,
    )
    await assert.rejects(() => main(["--bogus"], { matrix: LAYER_A_MATRIX }), /unknown argument/)
})

test("real retained 84-step artifact manifest is structurally valid without fabricating a verdict", () => {
    const root = fileURLToPath(new URL("./artifacts", import.meta.url))
    const io = createNodeReviewIo(root)
    const report = checkLayerBReview(io, LAYER_A_MATRIX)
    assert.match(report.head, /^[0-9a-f]{40}$/)
    assert.equal(report.steps, 84)

    const files = io.listFiles(report.head)
    assert.equal(files.filter((file: string) => file.endsWith(".png")).length, 84)
    assert.equal(files.filter((file: string) => file.endsWith(".tree.json")).length, 84)

    const manifest = io.readJson(report.head, "manifest.json") as TestManifest
    assert.equal(report.head, manifest.head)
    const manifestIo = {
        readTree: (relative: string) => io.readJson(report.head, relative),
        readPng: (relative: string) => {
            const bytes = io.readBytes(report.head, relative)
            return bytes ? parsePngInfo(bytes) : null
        },
    }
    assert.deepEqual(validateRunManifest(manifest, LAYER_A_MATRIX, manifestIo), [])

    // The genuine independent verdict is not committed yet; never fabricate one.
    // Structure must be clean either way, and a real verdict must be the only missing piece.
    if (files.includes(REVIEW_VERDICT_PATH)) {
        assert.deepEqual(report.failures, [])
    } else {
        assert.equal(report.failures.length, 1)
        assert.match(report.failures[0], /missing independent visual verdict/)
    }
    assert.equal(typeof sha256Hex(new Uint8Array([1])), "string")
})
