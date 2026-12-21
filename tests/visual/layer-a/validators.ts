import ts from "typescript"
import { LAYER_A_REQUIRED_STATES, LAYER_A_WIDTHS } from "../matrix.ts"
import type { LayerAMatrixDefinition } from "../matrix.ts"
import { assertSafeArtifactPath, sha256Hex } from "./artifacts.ts"
import type { ArtifactSink } from "./artifacts.ts"
import { canonicalJson } from "./canonical.ts"

export interface ValidationReport {
    ok: boolean
    failures: string[]
}

export interface GeometryReport extends ValidationReport {
    width: number
}

export interface TokenReport extends ValidationReport {
    checked: number
}

export interface ManifestFile {
    path: string
    kind: "view" | "tree"
    sha256: string
    bytes: number
}

export interface ManifestStep {
    journey: string
    width: number
    step: string
    states: string[]
    skipped: false
    view: string
    tree: string
    geometry: GeometryReport
    tokens: TokenReport
}

export interface LayerAMatrixShape {
    widths: number[]
    requiredStates: string[]
    journeys: { id: string; steps: { id: string; states: string[] }[] }[]
}

export interface LayerAManifest {
    schemaVersion: 1
    layer: "A"
    satisfiesVisualGate: false
    supportingOnly: true
    evidenceScope: "supporting-only"
    note: string
    head: string
    matrixDigest: string
    widths: number[]
    requiredStates: string[]
    journeys: LayerAMatrixShape["journeys"]
    steps: ManifestStep[]
    files: ManifestFile[]
}

export interface ManifestValidationContext {
    matrix: LayerAMatrixDefinition
    store: ArtifactSink
    allowlist: ReadonlySet<string>
    expectedHead?: string
}

const COLOR_KEYS = new Set(["color", "fill", "border", "background", "tint"])
const FORBIDDEN_ROOT_CLAIMS = [
    "png",
    "pngs",
    "screenshot",
    "screenshots",
    "realHost",
    "realHostEvidence",
    "layerB",
    "layer_b",
    "vm",
    "vmRun",
    "vmRuns",
]
const FORBIDDEN_STEP_CLAIMS = ["png", "screenshot", "screenshotPath", "realHost"]

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isString(value: unknown): value is string {
    return typeof value === "string"
}

function deepEqualJson(left: unknown, right: unknown): boolean {
    return canonicalJson(left) === canonicalJson(right)
}

function cellKey(journey: string, width: number, step: string): string {
    return `${journey}\u0000${width}\u0000${step}`
}

export function layerAStepPaths(
    journey: string,
    width: number,
    step: string,
): { view: string; tree: string } {
    return {
        view: `${journey}/${width}/${step}.view.json`,
        tree: `${journey}/${width}/${step}.tree.json`,
    }
}

export function parseSemanticTokenAllowlist(source: string): ReadonlySet<string> {
    const file = ts.createSourceFile(
        "gui/host-plugin.d.ts",
        source,
        ts.ScriptTarget.Latest,
        true,
        ts.ScriptKind.TS,
    )
    const tokens = new Set<string>()
    const visit = (node: ts.Node): void => {
        if (ts.isTypeAliasDeclaration(node) && node.name.text === "SemanticToken") {
            if (!ts.isUnionTypeNode(node.type)) {
                throw new Error("SemanticToken must be a union of string literal types")
            }
            for (const member of node.type.types) {
                if (!ts.isLiteralTypeNode(member) || !ts.isStringLiteral(member.literal)) {
                    throw new Error("SemanticToken members must be string literal types")
                }
                tokens.add(member.literal.text)
            }
        }
        ts.forEachChild(node, visit)
    }
    visit(file)
    if (tokens.size === 0) {
        throw new Error("gui/host-plugin.d.ts declares no SemanticToken union")
    }
    return tokens
}

export function validateSemanticTokens(tree: unknown, allowlist: ReadonlySet<string>): TokenReport {
    const failures: string[] = []
    let checked = 0
    if (allowlist.size === 0) failures.push("semantic token allowlist is empty")
    const visit = (node: unknown, path: string): void => {
        if (!isRecord(node)) {
            failures.push(`invalid tree node at ${path}`)
            return
        }
        if (!isRecord(node.props)) {
            failures.push(`invalid props at ${path}`)
            return
        }
        for (const [key, value] of Object.entries(node.props)) {
            if (COLOR_KEYS.has(key)) {
                checked += 1
                if (!isString(value)) {
                    failures.push(
                        `invalid color token at ${path}.${key}: expected a semantic token string`,
                    )
                } else if (value.startsWith("#")) {
                    failures.push(`raw color token at ${path}.${key}: ${value}`)
                } else if (!allowlist.has(value)) {
                    failures.push(`unknown semantic token at ${path}.${key}: ${value}`)
                }
                continue
            }
            if (isString(value) && value.startsWith("#")) {
                failures.push(`raw color token at ${path}.${key}: ${value}`)
            }
        }
        const children = node.children
        if (children !== undefined) {
            if (!Array.isArray(children)) {
                failures.push(`invalid children at ${path}`)
                return
            }
            children.forEach((child, index) =>
                visit(child, `${path}.${String(node.kind ?? "node")}[${index}]`),
            )
        }
    }
    visit(tree, "dcp-panel")
    return { ok: failures.length === 0, checked, failures }
}

function checkSize(
    value: unknown,
    prop: string,
    path: string,
    width: number | null,
    failures: string[],
): void {
    if (value === undefined) return
    if (typeof value === "number") {
        if (!Number.isFinite(value) || value < 0) {
            failures.push(`invalid geometry at ${path}.${prop}: ${String(value)}`)
            return
        }
        if (width !== null && value > width) {
            failures.push(`overflow at ${path}.${prop}: ${value} exceeds width ${width}`)
        }
        return
    }
    if (typeof value === "string") {
        if (value === "full") return
        const match = /^(\d+(?:\.\d+)?)%$/.exec(value)
        if (match === null) {
            failures.push(`invalid geometry at ${path}.${prop}: ${value}`)
            return
        }
        const percent = Number(match[1])
        if (!Number.isFinite(percent) || percent < 0) {
            failures.push(`invalid geometry at ${path}.${prop}: ${value}`)
            return
        }
        if (percent > 100) {
            failures.push(`overflow at ${path}.${prop}: ${value}`)
        }
        return
    }
    failures.push(`invalid geometry at ${path}.${prop}: expected size`)
}

function checkNonNegative(
    value: unknown,
    prop: string,
    path: string,
    failures: string[],
): number | null {
    if (value === undefined) return null
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
        failures.push(`invalid geometry at ${path}.${prop}: ${String(value)}`)
        return null
    }
    return value
}

export function validateGeometry(tree: unknown, width: number): GeometryReport {
    const failures: string[] = []
    if (!Number.isFinite(width) || width <= 0) {
        failures.push(`invalid panel width: ${String(width)}`)
    }
    const visit = (node: unknown, path: string, isRoot: boolean): void => {
        if (!isRecord(node) || !isString(node.kind) || !isRecord(node.props)) {
            failures.push(`invalid node at ${path}`)
            return
        }
        const props = node.props
        if (isRoot) {
            if (props.key !== "dcp-panel") {
                failures.push("root node must be keyed dcp-panel")
            }
            if (props.scrollY !== true) {
                failures.push(
                    "unintended clipping: root dcp-panel must be the explicit vertical scroll owner",
                )
            }
        } else {
            if (props.scrollY === true) {
                failures.push(`unintended clipping: nested scroll container at ${path}`)
            }
            if (props.clip === true || props.clipped === true) {
                failures.push(`unintended clipping: nested clip container at ${path}`)
            }
        }
        checkSize(props.w, "w", path, width, failures)
        checkSize(props.minW, "minW", path, width, failures)
        checkSize(props.maxW, "maxW", path, null, failures)
        checkSize(props.h, "h", path, null, failures)
        checkSize(props.minH, "minH", path, null, failures)
        checkSize(props.maxH, "maxH", path, null, failures)
        checkNonNegative(props.pad, "pad", path, failures)
        checkNonNegative(props.gap, "gap", path, failures)
        checkNonNegative(props.height, "height", path, failures)
        if (isRoot) {
            const pad = typeof props.pad === "number" ? props.pad : 0
            if (pad * 2 >= width) {
                failures.push(`overflow at ${path}.pad: ${pad} leaves no content width`)
            }
        }
        if (node.kind === "text") {
            if (typeof node.content !== "string" && typeof node.content !== "number") {
                failures.push(`invalid text content at ${path}`)
            }
            if (props.wrap === true && props.noWrap === true) {
                failures.push(`clipped text: wrap and noWrap are both true at ${path}`)
            }
            if (props.wrap === true && props.w !== "full") {
                failures.push(`clipped text: wrapped text must have w full at ${path}`)
            }
            if (props.noWrap === true) {
                if (props.truncate !== true) {
                    failures.push(`clipped text: noWrap text must truncate at ${path}`)
                }
                if (props.shrink !== true) {
                    failures.push(`clipped text: noWrap text must shrink at ${path}`)
                }
                if (props.minW !== 0) {
                    failures.push(`clipped text: noWrap text must have minW 0 at ${path}`)
                }
            }
        }
        const children = node.children
        if (children !== undefined) {
            if (!Array.isArray(children)) {
                failures.push(`invalid children at ${path}`)
                return
            }
            children.forEach((child, index) =>
                visit(child, `${path}.${node.kind}[${index}]`, false),
            )
        }
    }
    visit(tree, "dcp-panel", true)
    return { ok: failures.length === 0, width, failures }
}

export function validateNoSkippedSteps(steps: readonly unknown[]): ValidationReport {
    const failures: string[] = []
    steps.forEach((entry, index) => {
        if (!isRecord(entry)) {
            failures.push(`steps[${index}] is not an object`)
            return
        }
        const label = `${String(entry.journey ?? "?")}/${String(entry.width ?? "?")}/${String(entry.step ?? index)}`
        if (entry.skipped !== false) {
            failures.push(`skipped step ${label}: skipped must be false`)
        }
        if (entry.status === "skipped") {
            failures.push(`skipped step ${label}: status must not be skipped`)
        }
        if (entry.skip === true) {
            failures.push(`skipped step ${label}: skip flag is set`)
        }
        if (entry.skipReason !== undefined && entry.skipReason !== null) {
            failures.push(`skipped step ${label}: skipReason is not allowed`)
        }
    })
    return { ok: failures.length === 0, failures }
}

export function validateNoForbiddenMarkers(
    sources: Readonly<Record<string, string>>,
): ValidationReport {
    const failures: string[] = []
    const skipMarkers = new RegExp(
        "\\b(?:" +
            ["test", "it", "describe"].join("|") +
            ")\\s*\\.\\s*(?:" +
            ["skip", "todo", "only"].join("|") +
            ")\\s*\\(",
    )
    const clockOrSleep = new RegExp(
        "\\b(?:" +
            ["setTimeout", "setInterval", "setImmediate", "requestAnimationFrame", "sleep"].join(
                "|",
            ) +
            ")\\s*\\(",
    )
    const pragmas = new RegExp(
        "\\b(?:" +
            ["c8", "istanbul", "v8"].join("|") +
            ")\\s+" +
            "ignore|" +
            "@ts-" +
            "(?:" +
            ["ignore", "nocheck", "expect-error"].join("|") +
            ")",
    )
    for (const [file, text] of Object.entries(sources)) {
        if (skipMarkers.test(text)) failures.push(`${file}: skip/todo/only marker found`)
        if (clockOrSleep.test(text)) failures.push(`${file}: sleep or timer call found`)
        if (pragmas.test(text)) failures.push(`${file}: ignore pragma found`)
    }
    return { ok: failures.length === 0, failures }
}

export function validateMatrix(matrix: LayerAMatrixDefinition): ValidationReport {
    const failures: string[] = []
    if (!Array.isArray(matrix.widths) || matrix.widths.length === 0) {
        failures.push("matrix widths must be a non-empty array")
    } else {
        const seen = new Set<number>()
        for (const width of matrix.widths) {
            if (!Number.isInteger(width) || width <= 0) {
                failures.push(`invalid matrix width ${String(width)}`)
            }
            if (seen.has(width)) failures.push(`duplicate matrix width ${width}`)
            seen.add(width)
        }
        for (const required of LAYER_A_WIDTHS) {
            if (!seen.has(required)) failures.push(`matrix is missing required width ${required}`)
        }
    }
    if (!Array.isArray(matrix.requiredStates) || matrix.requiredStates.length === 0) {
        failures.push("matrix requiredStates must be a non-empty array")
    } else {
        const requiredSeen = new Set<string>()
        for (const state of matrix.requiredStates) {
            if (!isString(state) || state.length === 0) {
                failures.push("matrix requiredStates must contain non-empty strings")
            }
            if (requiredSeen.has(state)) failures.push(`duplicate required state ${state}`)
            requiredSeen.add(state)
        }
        for (const state of LAYER_A_REQUIRED_STATES) {
            if (!requiredSeen.has(state)) {
                failures.push(`matrix is missing required state ${state} in requiredStates`)
            }
        }
    }
    const coveredStates = new Set<string>()
    if (!Array.isArray(matrix.journeys) || matrix.journeys.length === 0) {
        failures.push("matrix journeys must be a non-empty array")
        return { ok: failures.length === 0, failures }
    }
    const journeyIds = new Set<string>()
    for (const journey of matrix.journeys) {
        if (!isString(journey.id) || journey.id.length === 0) {
            failures.push("matrix journey id must be a non-empty string")
        } else if (journeyIds.has(journey.id)) {
            failures.push(`duplicate matrix journey id ${journey.id}`)
        } else {
            journeyIds.add(journey.id)
        }
        if (!Array.isArray(journey.steps) || journey.steps.length === 0) {
            failures.push(`matrix journey ${journey.id} must have at least one step`)
            continue
        }
        const stepIds = new Set<string>()
        for (const step of journey.steps) {
            if (!isString(step.id) || step.id.length === 0) {
                failures.push(`matrix journey ${journey.id} has a step with an empty id`)
            } else if (stepIds.has(step.id)) {
                failures.push(`duplicate matrix step id ${journey.id}/${step.id}`)
            } else {
                stepIds.add(step.id)
            }
            if (!Array.isArray(step.states) || step.states.length === 0) {
                failures.push(`matrix step ${journey.id}/${step.id} must declare states`)
            } else {
                for (const state of step.states) {
                    if (!isString(state) || state.length === 0) {
                        failures.push(`matrix step ${journey.id}/${step.id} has an invalid state`)
                    } else {
                        coveredStates.add(state)
                    }
                }
            }
        }
    }
    for (const state of LAYER_A_REQUIRED_STATES) {
        if (!coveredStates.has(state))
            failures.push(`matrix does not cover required state ${state}`)
    }
    for (const state of matrix.requiredStates) {
        if (isString(state) && state.length > 0 && !coveredStates.has(state)) {
            failures.push(`matrix requiredStates lists uncovered state ${state}`)
        }
    }
    return { ok: failures.length === 0, failures }
}

export function layerAMatrixShape(matrix: LayerAMatrixDefinition): LayerAMatrixShape {
    return {
        widths: [...matrix.widths],
        requiredStates: [...matrix.requiredStates],
        journeys: matrix.journeys.map((journey) => ({
            id: journey.id,
            steps: journey.steps.map((step) => ({
                id: step.id,
                states: [...step.states],
            })),
        })),
    }
}

export function layerAMatrixDigest(matrix: LayerAMatrixDefinition): string {
    return sha256Hex(canonicalJson(layerAMatrixShape(matrix)))
}

function parseJsonRecord(bytes: Uint8Array): Record<string, unknown> | null {
    try {
        const parsed: unknown = JSON.parse(Buffer.from(bytes).toString("utf8"))
        return isRecord(parsed) ? parsed : null
    } catch {
        return null
    }
}

function isSha256(value: unknown): value is string {
    return isString(value) && /^[0-9a-f]{64}$/.test(value)
}

function isHeadSha(value: unknown): value is string {
    return isString(value) && /^[0-9a-f]{40}$/.test(value)
}

export async function validateManifest(
    input: unknown,
    context: ManifestValidationContext,
): Promise<ValidationReport> {
    const failures: string[] = []
    const fail = (message: string): void => {
        failures.push(message)
    }
    if (!isRecord(input)) {
        return { ok: false, failures: ["manifest must be a JSON object"] }
    }
    const manifest = input
    if (manifest.schemaVersion !== 1) fail("manifest schemaVersion must be 1")
    if (manifest.layer !== "A") {
        fail(`manifest must declare layer "A"; refusing claims: ${JSON.stringify(manifest.layer)}`)
    }
    if (manifest.satisfiesVisualGate !== false) {
        fail("manifest must declare satisfiesVisualGate false; Layer A is not visual gate evidence")
    }
    if (manifest.supportingOnly !== true) {
        fail("manifest must declare supportingOnly true")
    }
    if (manifest.evidenceScope !== "supporting-only") {
        fail('manifest must declare evidenceScope "supporting-only"')
    }
    if (!isString(manifest.note) || !manifest.note.toLowerCase().includes("supporting-only")) {
        fail("manifest note must label the artifacts supporting-only")
    }
    for (const key of FORBIDDEN_ROOT_CLAIMS) {
        if (manifest[key] !== undefined && manifest[key] !== null) {
            fail(`Layer B/real-host claim is not allowed in a Layer A manifest: ${key}`)
        }
    }
    if (!isHeadSha(manifest.head)) {
        fail("manifest head must be a 40-character lowercase commit SHA")
    } else if (context.expectedHead !== undefined && manifest.head !== context.expectedHead) {
        fail(`manifest head drift: expected ${context.expectedHead}, got ${manifest.head}`)
    }

    const shape = layerAMatrixShape(context.matrix)
    const expectedDigest = sha256Hex(canonicalJson(shape))
    if (manifest.matrixDigest !== expectedDigest) {
        fail(
            `manifest matrix digest drift: expected ${expectedDigest}, got ${String(manifest.matrixDigest)}`,
        )
    }
    if (!deepEqualJson(manifest.widths, shape.widths)) {
        fail("manifest widths do not match the canonical matrix")
    }
    if (!deepEqualJson(manifest.requiredStates, shape.requiredStates)) {
        fail("manifest requiredStates do not match the canonical matrix")
    }
    if (!deepEqualJson(manifest.journeys, shape.journeys)) {
        fail("manifest journeys do not match the canonical matrix")
    }

    const expectedCells = new Map<
        string,
        { journey: string; width: number; step: string; states: string[] }
    >()
    for (const journey of shape.journeys) {
        for (const width of shape.widths) {
            for (const step of journey.steps) {
                expectedCells.set(cellKey(journey.id, width, step.id), {
                    journey: journey.id,
                    width,
                    step: step.id,
                    states: step.states,
                })
            }
        }
    }

    const stepsValue = manifest.steps
    if (!Array.isArray(stepsValue)) {
        fail("manifest steps must be an array")
    } else {
        const skipReport = validateNoSkippedSteps(stepsValue)
        for (const failure of skipReport.failures) fail(failure)
    }

    const expectedFiles = new Map<string, "view" | "tree">()
    for (const cell of expectedCells.values()) {
        const paths = layerAStepPaths(cell.journey, cell.width, cell.step)
        expectedFiles.set(paths.view, "view")
        expectedFiles.set(paths.tree, "tree")
    }

    interface ParsedFile {
        path: string
        kind: string
        sha256?: string
        bytes?: number
    }
    const parsedFiles = new Map<string, ParsedFile>()
    const filesValue = manifest.files
    if (!Array.isArray(filesValue)) {
        fail("manifest files must be an array")
    } else {
        for (const raw of filesValue) {
            if (!isRecord(raw)) {
                fail("manifest files entries must be objects")
                continue
            }
            if (!isString(raw.path)) {
                fail("manifest file entry path must be a string")
                continue
            }
            const path = raw.path
            try {
                assertSafeArtifactPath(path)
            } catch (error) {
                fail(error instanceof Error ? error.message : String(error))
                continue
            }
            if (parsedFiles.has(path)) {
                fail(`duplicate manifest artifact file ${path}`)
                continue
            }
            if (raw.kind !== "view" && raw.kind !== "tree") {
                fail(`invalid artifact kind for ${path}: ${String(raw.kind)}`)
            }
            if (!expectedFiles.has(path)) {
                fail(`unexpected manifest artifact file ${path}`)
            } else if (raw.kind !== expectedFiles.get(path)) {
                fail(
                    `artifact kind mismatch for ${path}: expected ${String(expectedFiles.get(path))}`,
                )
            }
            let sha: string | undefined
            if (!isSha256(raw.sha256)) {
                fail(`invalid sha256 for artifact ${path}`)
            } else {
                sha = raw.sha256
            }
            let size: number | undefined
            if (typeof raw.bytes !== "number" || !Number.isInteger(raw.bytes) || raw.bytes < 0) {
                fail(`invalid byte size for artifact ${path}`)
            } else {
                size = raw.bytes
            }
            parsedFiles.set(path, {
                path,
                kind: isString(raw.kind) ? raw.kind : "",
                sha256: sha,
                bytes: size,
            })
        }
        for (const expectedPath of expectedFiles.keys()) {
            if (!parsedFiles.has(expectedPath)) {
                fail(`missing manifest artifact file ${expectedPath}`)
            }
        }
    }

    const artifactBytes = new Map<string, Uint8Array>()
    for (const [path, entry] of parsedFiles) {
        let exists = false
        try {
            exists = await context.store.has(path)
        } catch (error) {
            fail(
                `artifact store check failed for ${path}: ${error instanceof Error ? error.message : String(error)}`,
            )
            continue
        }
        if (!exists) {
            fail(`missing artifact in sink: ${path}`)
            continue
        }
        let bytes: Uint8Array
        try {
            bytes = await context.store.read(path)
        } catch (error) {
            fail(
                `unreadable artifact ${path}: ${error instanceof Error ? error.message : String(error)}`,
            )
            continue
        }
        artifactBytes.set(path, bytes)
        if (entry.sha256 !== undefined) {
            const actual = sha256Hex(bytes)
            if (actual !== entry.sha256) {
                fail(
                    `artifact sha256 drift for ${path}: manifest ${entry.sha256}, actual ${actual}`,
                )
            }
        }
        if (entry.bytes !== undefined && bytes.byteLength !== entry.bytes) {
            fail(
                `artifact byte size drift for ${path}: manifest ${entry.bytes}, actual ${bytes.byteLength}`,
            )
        }
    }

    const seenCells = new Set<string>()
    if (Array.isArray(stepsValue)) {
        for (let index = 0; index < stepsValue.length; index += 1) {
            const raw = stepsValue[index]
            if (!isRecord(raw)) continue
            for (const key of FORBIDDEN_STEP_CLAIMS) {
                if (raw[key] !== undefined && raw[key] !== null) {
                    fail(`Layer B/real-host claim is not allowed in a Layer A step: ${key}`)
                }
            }
            const journey = raw.journey
            const width = raw.width
            const step = raw.step
            if (!isString(journey) || journey.length === 0) {
                fail(`steps[${index}].journey must be a non-empty string`)
                continue
            }
            if (typeof width !== "number" || !Number.isInteger(width) || width <= 0) {
                fail(`steps[${index}].width must be a positive integer`)
                continue
            }
            if (!isString(step) || step.length === 0) {
                fail(`steps[${index}].step must be a non-empty string`)
                continue
            }
            const key = cellKey(journey, width, step)
            if (seenCells.has(key)) {
                fail(`duplicate manifest step for ${journey}/${width}/${step}`)
                continue
            }
            seenCells.add(key)
            const expectedCell = expectedCells.get(key)
            if (expectedCell === undefined) {
                fail(`unexpected manifest step ${journey}/${width}/${step}`)
                continue
            }
            if (!deepEqualJson(raw.states, expectedCell.states)) {
                fail(`manifest states mismatch for ${journey}/${width}/${step}`)
            }
            const paths = layerAStepPaths(journey, width, step)
            if (raw.view !== paths.view) {
                fail(
                    `missing or invalid view path for ${journey}/${width}/${step}: expected ${paths.view}, got ${String(raw.view)}`,
                )
            }
            if (raw.tree !== paths.tree) {
                fail(
                    `invalid tree path for ${journey}/${width}/${step}: expected ${paths.tree}, got ${String(raw.tree)}`,
                )
            }
            const geometry = raw.geometry
            if (
                !isRecord(geometry) ||
                geometry.ok !== true ||
                geometry.width !== width ||
                !Array.isArray(geometry.failures) ||
                geometry.failures.length !== 0
            ) {
                fail(`manifest geometry report is not clean for ${journey}/${width}/${step}`)
            }
            const tokens = raw.tokens
            if (
                !isRecord(tokens) ||
                tokens.ok !== true ||
                typeof tokens.checked !== "number" ||
                !Number.isInteger(tokens.checked) ||
                tokens.checked <= 0 ||
                !Array.isArray(tokens.failures) ||
                tokens.failures.length !== 0
            ) {
                fail(`manifest token report is not clean for ${journey}/${width}/${step}`)
            }
            const viewBytes = artifactBytes.get(paths.view)
            if (viewBytes === undefined) {
                fail(`missing view artifact for ${journey}/${width}/${step}`)
            } else {
                const view = parseJsonRecord(viewBytes)
                if (view === null) {
                    fail(`view artifact is not a JSON object for ${journey}/${width}/${step}`)
                } else if (
                    !isRecord(view.header) ||
                    !isRecord(view.body) ||
                    !isString(view.body.kind) ||
                    typeof view.canRefresh !== "boolean" ||
                    typeof view.allTimeOpen !== "boolean"
                ) {
                    fail(`view artifact is incomplete for ${journey}/${width}/${step}`)
                }
            }
            const treeBytes = artifactBytes.get(paths.tree)
            if (treeBytes === undefined) {
                fail(`missing tree artifact for ${journey}/${width}/${step}`)
            } else {
                const tree = parseJsonRecord(treeBytes)
                if (tree === null) {
                    fail(`tree artifact is not a JSON object for ${journey}/${width}/${step}`)
                } else {
                    const geometryCheck = validateGeometry(tree, width)
                    if (!geometryCheck.ok) {
                        fail(
                            `tree geometry failed for ${journey}/${width}/${step}: ${geometryCheck.failures.join("; ")}`,
                        )
                    }
                    const tokenCheck = validateSemanticTokens(tree, context.allowlist)
                    if (!tokenCheck.ok) {
                        fail(
                            `tree tokens failed for ${journey}/${width}/${step}: ${tokenCheck.failures.join("; ")}`,
                        )
                    }
                }
            }
        }
        for (const [key, cell] of expectedCells) {
            if (!seenCells.has(key)) {
                fail(`missing manifest step for ${cell.journey}/${cell.width}/${cell.step}`)
            }
        }
    }

    return { ok: failures.length === 0, failures }
}
