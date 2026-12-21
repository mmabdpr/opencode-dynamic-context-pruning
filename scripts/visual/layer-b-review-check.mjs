#!/usr/bin/env node
/**
 * Head-scoped visual review gate for the real-host Layer B artifacts.
 *
 * The checker is pure over injected ReviewIO (readJson, readBytes, listHeads,
 * listFiles). It never resolves commit SHAs or reads git ancestry: squash
 * merges and branch deletion erase ancestry, so staleness is decided by content
 * digests (`matrixDigest` and `evidenceDigest`). Commit SHAs in manifests and
 * verdicts are recorded provenance only.
 *
 * `checkLayerBReview` never writes files and never fabricates a PNG or verdict.
 * The CLI entry point below is the only composition root: it wires node:fs and
 * the pure PNG header parser into a ReviewIO.
 */

import { createHash } from "node:crypto"
import { readFileSync, readdirSync } from "node:fs"
import path from "node:path"
import process from "node:process"
import { fileURLToPath } from "node:url"
import { loadMatrix } from "./load-matrix.mjs"
import {
    matrixDigest,
    validateCanonicalMatrix,
    validateRunManifest,
} from "./layer-b-validators.mjs"

export const REVIEW_DIRECTORY = "review"
export const REVIEW_VERDICT_PATH = `${REVIEW_DIRECTORY}/verdict.json`
export const REVIEWED_HEAD_PATTERN = /^[0-9a-f]{40}$/
export const SHA256_PATTERN = /^[0-9a-f]{64}$/
const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10]
const IHDR_TYPE = [73, 72, 68, 82]
const MARKER_NAMES = new Set(["SUPERSEDED", "SUPERSEDED.md", "INCOMPLETE", "INCOMPLETE.md"])

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(scriptDir, "..", "..")
export const DEFAULT_ARTIFACTS_ROOT = path.join(repoRoot, "tests", "visual", "artifacts")

function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value)
}

function nonEmptyString(value) {
    return typeof value === "string" && value.length > 0
}

export function sha256Hex(bytes) {
    return createHash("sha256").update(bytes).digest("hex")
}

/**
 * Parse the dimensions and byte length of a PNG from its signature and IHDR
 * chunk. Returns null when the bytes are not a PNG header.
 */
export function parsePngInfo(bytes) {
    if (!bytes || typeof bytes.length !== "number" || bytes.length < 24) return null
    for (let index = 0; index < PNG_SIGNATURE.length; index += 1) {
        if (bytes[index] !== PNG_SIGNATURE[index]) return null
    }
    for (let index = 0; index < IHDR_TYPE.length; index += 1) {
        if (bytes[12 + index] !== IHDR_TYPE[index]) return null
    }
    const readUInt32 = (offset) =>
        ((bytes[offset] << 24) |
            (bytes[offset + 1] << 16) |
            (bytes[offset + 2] << 8) |
            bytes[offset + 3]) >>>
        0
    const width = readUInt32(16)
    const height = readUInt32(20)
    if (!(width > 0) || !(height > 0)) return null
    return { width, height, bytes: bytes.length }
}

function normalizeFiles(value) {
    if (!Array.isArray(value)) return []
    const files = new Set()
    for (const entry of value) {
        if (!nonEmptyString(entry)) continue
        files.add(entry)
    }
    return [...files].sort()
}

function isMarkerFile(file) {
    return !file.includes("/") && MARKER_NAMES.has(file)
}

function readJsonValue(io, head, relative) {
    try {
        return io.readJson(head, relative)
    } catch {
        return null
    }
}

function readBytesValue(io, head, relative) {
    try {
        const value = io.readBytes(head, relative)
        return value instanceof Uint8Array ? value : null
    } catch {
        return null
    }
}

function candidateFinishedAt(manifest) {
    if (!isRecord(manifest) || typeof manifest.finishedAt !== "string") {
        return Number.POSITIVE_INFINITY
    }
    const parsed = Date.parse(manifest.finishedAt)
    return Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY
}

/**
 * Select the newest eligible head directory: it must contain layer-b/manifest.json
 * and must not carry a SUPERSEDED or INCOMPLETE marker. Newest is ordered by the
 * manifest finishedAt timestamp; invalid or missing timestamps fail closed by
 * sorting newest-first.
 */
function selectReviewedHead(io) {
    let rawHeads
    try {
        rawHeads = io.listHeads()
    } catch {
        rawHeads = []
    }
    if (!Array.isArray(rawHeads)) rawHeads = []
    const heads = [...new Set(rawHeads.filter((head) => nonEmptyString(head)))].sort()
    const candidates = []
    for (const head of heads) {
        let rawFiles
        try {
            rawFiles = io.listFiles(head)
        } catch {
            continue
        }
        const files = normalizeFiles(rawFiles)
        if (!files.includes("manifest.json")) continue
        if (files.some(isMarkerFile)) continue
        const manifest = readJsonValue(io, head, "manifest.json")
        candidates.push({
            head,
            files,
            manifest: isRecord(manifest) ? manifest : null,
            finishedAt: candidateFinishedAt(manifest),
        })
    }
    candidates.sort((left, right) => {
        if (left.finishedAt !== right.finishedAt) return left.finishedAt < right.finishedAt ? 1 : -1
        if (left.head === right.head) return 0
        return left.head < right.head ? 1 : -1
    })
    return candidates[0] ?? null
}

/**
 * Compute the sorted `path:sha256` digest for every layer-b file except
 * review/. Paths are relative to the layer-b directory with POSIX separators.
 */
export function computeEvidenceDigest(entries) {
    const pairs = [...entries]
        .filter(([file]) => file !== REVIEW_DIRECTORY && !file.startsWith(`${REVIEW_DIRECTORY}/`))
        .map(([file, hash]) => [file, hash])
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    const lines = pairs.map(([file, hash]) => `${file}:${hash}`)
    return sha256Hex(lines.join("\n"))
}

/**
 * Validate the newest reviewed Layer B head against the canonical matrix and
 * its independent visual verdict. Returns every failure; never writes evidence.
 */
export function checkLayerBReview(io, matrix) {
    if (
        !io ||
        typeof io.readJson !== "function" ||
        typeof io.readBytes !== "function" ||
        typeof io.listHeads !== "function" ||
        typeof io.listFiles !== "function"
    ) {
        return {
            ok: false,
            failures: ["ReviewIO must provide readJson, readBytes, listHeads, and listFiles"],
            head: null,
            steps: 0,
        }
    }
    if (!isRecord(matrix)) {
        return {
            ok: false,
            failures: ["a canonical Layer B matrix is required to check the review"],
            head: null,
            steps: 0,
        }
    }
    const matrixErrors = validateCanonicalMatrix(matrix)
    if (matrixErrors.length > 0) {
        return { ok: false, failures: matrixErrors, head: null, steps: 0 }
    }
    const expectedMatrixDigest = matrixDigest(matrix)
    const selected = selectReviewedHead(io)
    if (!selected) {
        return {
            ok: false,
            failures: [
                "no reviewed Layer B head directory with layer-b/manifest.json and no " +
                    "SUPERSEDED/INCOMPLETE marker",
            ],
            head: null,
            steps: 0,
        }
    }
    const { head, files } = selected
    const failures = []
    if (!REVIEWED_HEAD_PATTERN.test(head)) {
        failures.push(
            `reviewed head directory name ${JSON.stringify(head)} must be a 40-hex commit SHA`,
        )
    }
    const manifest = selected.manifest
    if (!manifest) {
        failures.push(`missing or invalid manifest.json under layer-b of head ${head}`)
        return { ok: false, failures, head, steps: 0 }
    }
    if (manifest.head !== head) {
        failures.push(
            `manifest.head ${JSON.stringify(manifest.head)} does not match reviewed head directory ` +
                JSON.stringify(head),
        )
    }

    const manifestIo = {
        readTree: (relative) => readJsonValue(io, head, relative),
        readPng: (relative) => {
            const bytes = readBytesValue(io, head, relative)
            return bytes ? parsePngInfo(bytes) : null
        },
    }
    failures.push(...validateRunManifest(manifest, matrix, manifestIo))

    const manifestSteps = Array.isArray(manifest.steps) ? manifest.steps : []
    const evidenceFiles = files.filter(
        (file) => file !== REVIEW_DIRECTORY && !file.startsWith(`${REVIEW_DIRECTORY}/`),
    )
    const evidenceHashes = new Map()
    let evidenceComplete = true
    for (const file of evidenceFiles) {
        const bytes = readBytesValue(io, head, file)
        if (!bytes) {
            failures.push(`layer-b evidence file ${file} is missing`)
            evidenceComplete = false
            continue
        }
        evidenceHashes.set(file, sha256Hex(bytes))
    }
    const computedEvidenceDigest = evidenceComplete
        ? computeEvidenceDigest(evidenceFiles.map((file) => [file, evidenceHashes.get(file)]))
        : null

    const expectedPngs = new Set()
    for (const step of manifestSteps) {
        if (isRecord(step) && nonEmptyString(step.png)) expectedPngs.add(step.png)
    }
    for (const file of evidenceFiles) {
        if (file.endsWith(".png") && !expectedPngs.has(file)) {
            failures.push(`layer-b PNG ${file} has no recorded step verdict (R-0013)`)
        }
    }

    const verdict = readJsonValue(io, head, REVIEW_VERDICT_PATH)
    if (!isRecord(verdict)) {
        failures.push(`missing independent visual verdict at ${REVIEW_VERDICT_PATH} (R-0013)`)
        return {
            ok: false,
            failures,
            head,
            steps: manifestSteps.length,
            matrixDigest: expectedMatrixDigest,
            evidenceDigest: computedEvidenceDigest,
        }
    }

    if (!nonEmptyString(verdict.reviewer)) {
        failures.push("verdict.reviewer must name the independent reviewer")
    }
    if (!nonEmptyString(verdict.reviewedAt)) {
        failures.push("verdict.reviewedAt must be a non-empty timestamp")
    } else if (!Number.isFinite(Date.parse(verdict.reviewedAt))) {
        failures.push("verdict.reviewedAt must be a valid timestamp")
    }
    if (verdict.captureHead !== head || verdict.captureHead !== manifest.head) {
        failures.push(
            `verdict.captureHead ${JSON.stringify(verdict.captureHead)} does not match captured head ` +
                `${JSON.stringify(manifest.head)} and reviewed directory ${JSON.stringify(head)}`,
        )
    }
    if (
        typeof verdict.reviewedHead !== "string" ||
        !REVIEWED_HEAD_PATTERN.test(verdict.reviewedHead)
    ) {
        failures.push(
            "verdict.reviewedHead must be a 40-hex recorded commit SHA (informational; never resolved)",
        )
    }
    if (verdict.matrixDigest !== expectedMatrixDigest) {
        failures.push(
            `stale verdict: matrixDigest ${JSON.stringify(verdict.matrixDigest)} does not match the ` +
                `canonical matrix digest ${expectedMatrixDigest}`,
        )
    }
    if (computedEvidenceDigest !== null && verdict.evidenceDigest !== computedEvidenceDigest) {
        failures.push(
            `stale verdict: evidenceDigest ${JSON.stringify(verdict.evidenceDigest)} does not match ` +
                `the committed layer-b evidence digest ${computedEvidenceDigest}`,
        )
    }

    if (!isRecord(verdict.pngSha256)) {
        failures.push("verdict.pngSha256 must be a map of PNG path to sha256")
    } else {
        for (const pngPath of [...expectedPngs].sort()) {
            if (!Object.prototype.hasOwnProperty.call(verdict.pngSha256, pngPath)) {
                failures.push(`verdict has no PNG sha256 for ${pngPath} (R-0013)`)
                continue
            }
            const recorded = verdict.pngSha256[pngPath]
            if (typeof recorded !== "string" || !SHA256_PATTERN.test(recorded)) {
                failures.push(`verdict PNG sha256 for ${pngPath} is not a 64-hex digest`)
                continue
            }
            const actual = evidenceHashes.get(pngPath)
            if (actual !== undefined && recorded !== actual) {
                failures.push(
                    `hash drift: verdict PNG sha256 for ${pngPath} does not match the committed PNG`,
                )
            }
        }
        for (const pngPath of Object.keys(verdict.pngSha256).sort()) {
            if (!expectedPngs.has(pngPath)) {
                failures.push(`verdict records PNG ${pngPath} that is not in the manifest`)
            }
        }
    }

    const expectedSteps = new Map()
    for (const step of manifestSteps) {
        if (
            isRecord(step) &&
            nonEmptyString(step.journey) &&
            nonEmptyString(step.step) &&
            Number.isFinite(step.width)
        ) {
            expectedSteps.set(`${step.journey}/${step.width}/${step.step}`, step)
        }
    }
    if (!Array.isArray(verdict.steps)) {
        failures.push("verdict.steps must be an array of per-step visual verdicts")
    } else {
        const seen = new Set()
        verdict.steps.forEach((entry, index) => {
            if (
                !isRecord(entry) ||
                !nonEmptyString(entry.journey) ||
                !nonEmptyString(entry.step) ||
                !Number.isFinite(entry.width)
            ) {
                failures.push(
                    `verdict.steps[${index}] must have journey, step, width, and verdict (R-0013)`,
                )
                return
            }
            const key = `${entry.journey}/${entry.width}/${entry.step}`
            if (seen.has(key)) {
                failures.push(`verdict.steps has a duplicate step verdict for ${key}`)
                return
            }
            seen.add(key)
            if (!expectedSteps.has(key)) {
                failures.push(`verdict.steps includes unknown step ${key}`)
                return
            }
            if (entry.verdict !== "pass") {
                failures.push(
                    `verdict step ${key} must be pass, found ${JSON.stringify(entry.verdict)}`,
                )
            }
        })
        for (const key of [...expectedSteps.keys()].sort()) {
            if (!seen.has(key)) failures.push(`verdict has no step verdict for ${key} (R-0013)`)
        }
    }

    return {
        ok: failures.length === 0,
        failures,
        head,
        steps: manifestSteps.length,
        matrixDigest: expectedMatrixDigest,
        evidenceDigest: computedEvidenceDigest,
    }
}

function safeHeadDirectory(root, head) {
    if (!nonEmptyString(head) || head !== path.basename(head) || head === "." || head === "..") {
        return null
    }
    return path.join(root, head, "layer-b")
}

function resolveLayerBFile(base, relative) {
    if (!base || !nonEmptyString(relative) || path.isAbsolute(relative)) return null
    const target = path.resolve(base, relative)
    const resolvedBase = path.resolve(base)
    const rel = path.relative(resolvedBase, target)
    if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return null
    return target
}

/**
 * Node filesystem ReviewIO adapter. All operations are read-only.
 */
export function createNodeReviewIo(root = DEFAULT_ARTIFACTS_ROOT) {
    const artifactsRoot = path.resolve(root)
    return {
        listHeads() {
            try {
                return readdirSync(artifactsRoot, { withFileTypes: true })
                    .filter((entry) => entry.isDirectory())
                    .map((entry) => entry.name)
                    .sort()
            } catch {
                return []
            }
        },
        listFiles(head) {
            const base = safeHeadDirectory(artifactsRoot, head)
            if (!base) return []
            const files = []
            const walk = (directory) => {
                let entries
                try {
                    entries = readdirSync(directory, { withFileTypes: true })
                } catch {
                    return
                }
                for (const entry of entries) {
                    const absolute = path.join(directory, entry.name)
                    if (entry.isDirectory()) walk(absolute)
                    else if (entry.isFile()) {
                        files.push(path.relative(base, absolute).split(path.sep).join("/"))
                    }
                }
            }
            walk(base)
            return files.sort()
        },
        readJson(head, relative) {
            const target = resolveLayerBFile(safeHeadDirectory(artifactsRoot, head), relative)
            if (!target) return null
            try {
                return JSON.parse(readFileSync(target, "utf8"))
            } catch {
                return null
            }
        },
        readBytes(head, relative) {
            const target = resolveLayerBFile(safeHeadDirectory(artifactsRoot, head), relative)
            if (!target) return null
            try {
                return new Uint8Array(readFileSync(target))
            } catch {
                return null
            }
        },
    }
}

export function isEntryPoint(argv1, moduleUrl = import.meta.url) {
    if (!argv1) return false
    return path.resolve(argv1) === path.resolve(fileURLToPath(moduleUrl))
}

export function parseCliArgs(argv) {
    let root = DEFAULT_ARTIFACTS_ROOT
    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index]
        if (arg === "--root") {
            index += 1
            if (index >= argv.length) throw new Error("--root needs a directory")
            root = path.resolve(argv[index])
        } else {
            throw new Error(`unknown argument ${JSON.stringify(arg)}`)
        }
    }
    return { root }
}

/**
 * Run the CLI check and return its exit code (0 valid, 1 invalid).
 */
export function runLayerBReview(io, matrix, output = console) {
    const report = checkLayerBReview(io, matrix)
    if (report.ok) {
        output.log(
            `Layer B review valid at head ${report.head}: ${report.steps} steps, ` +
                `matrix ${report.matrixDigest}, evidence ${report.evidenceDigest}`,
        )
        return 0
    }
    output.error(
        `Layer B review validation failed${report.head ? ` for head ${report.head}` : ""}:`,
    )
    for (const failure of report.failures) output.error(` - ${failure}`)
    return 1
}

export async function main(argv = process.argv.slice(2), options = {}) {
    const { root } = parseCliArgs(argv)
    const matrix = options.matrix ?? (await loadMatrix())
    const io = options.io ?? createNodeReviewIo(root)
    return runLayerBReview(io, matrix, options.output ?? console)
}

if (isEntryPoint(process.argv[1])) {
    main().then(
        (code) => {
            process.exitCode = code
        },
        (error) => {
            process.stderr.write(
                `Layer B review check failed to run: ${error instanceof Error ? error.message : String(error)}\n`,
            )
            process.exitCode = 1
        },
    )
}
