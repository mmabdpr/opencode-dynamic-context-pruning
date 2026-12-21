import { execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import { LAYER_A_MATRIX } from "../matrix.ts"
import { NodeFsArtifactSink } from "./artifacts.ts"
import { generateLayerAMatrix } from "./driver.ts"
import { parseSemanticTokenAllowlist, validateManifest } from "./validators.ts"

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url))
const artifactsRoot = join(repoRoot, "tests", "visual", "artifacts")

function loadAllowlist(): ReadonlySet<string> {
    const source = readFileSync(join(repoRoot, "gui", "host-plugin.d.ts"), "utf8")
    return parseSemanticTokenAllowlist(source)
}

function currentHead(): string {
    const head = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: repoRoot,
        encoding: "utf8",
    }).trim()
    if (!/^[0-9a-f]{40}$/.test(head)) {
        throw new Error(`git rev-parse HEAD returned an unexpected head: ${JSON.stringify(head)}`)
    }
    return head
}

function artifactRoot(head: string): string {
    return join(artifactsRoot, head, "layer-a-matrix")
}

async function generate(head: string): Promise<void> {
    const allowlist = loadAllowlist()
    const root = artifactRoot(head)
    const sink = new NodeFsArtifactSink(root)
    const manifest = await generateLayerAMatrix({ head, sink, allowlist })
    const roundTripStore = new NodeFsArtifactSink(root)
    const manifestPath = join(root, "manifest.json")
    if (!existsSync(manifestPath)) {
        throw new Error(`generated Layer A manifest was not written to ${manifestPath}`)
    }
    const manifestJson: unknown = JSON.parse(readFileSync(manifestPath, "utf8"))
    const report = await validateManifest(manifestJson, {
        matrix: LAYER_A_MATRIX,
        store: roundTripStore,
        allowlist,
        expectedHead: head,
    })
    if (!report.ok) {
        throw new Error(`written Layer A manifest failed validation: ${report.failures.join("; ")}`)
    }
    console.log(
        `Layer A matrix generated at ${relative(repoRoot, root)}: ` +
            `${manifest.steps.length} steps, ${manifest.files.length} artifacts, head ${head}`,
    )
}

async function validate(head: string): Promise<void> {
    const allowlist = loadAllowlist()
    const root = artifactRoot(head)
    const manifestPath = join(root, "manifest.json")
    if (!existsSync(manifestPath)) {
        console.error(
            `Layer A validation failed: missing manifest ${relative(repoRoot, manifestPath)}. ` +
                "Run npm run test:visual:layer-a to generate the canonical artifacts.",
        )
        process.exitCode = 1
        return
    }
    let manifestJson: unknown
    try {
        manifestJson = JSON.parse(readFileSync(manifestPath, "utf8"))
    } catch (error) {
        console.error(
            `Layer A validation failed: invalid manifest JSON at ${relative(repoRoot, manifestPath)}: ` +
                `${error instanceof Error ? error.message : String(error)}`,
        )
        process.exitCode = 1
        return
    }
    const report = await validateManifest(manifestJson, {
        matrix: LAYER_A_MATRIX,
        store: new NodeFsArtifactSink(root),
        allowlist,
        expectedHead: head,
    })
    if (!report.ok) {
        console.error(`Layer A validation failed for ${relative(repoRoot, root)}:`)
        for (const failure of report.failures) console.error(` - ${failure}`)
        process.exitCode = 1
        return
    }
    console.log(
        `Layer A matrix valid at ${relative(repoRoot, root)}: head ${head}, ` +
            `${LAYER_A_MATRIX.journeys.length} journeys, widths ${LAYER_A_MATRIX.widths.join("/")}`,
    )
}

const command = process.argv[2]
if (command !== "generate" && command !== "validate") {
    console.error("usage: cli.ts <generate|validate>")
    process.exitCode = 1
} else {
    const head = currentHead()
    if (command === "generate") await generate(head)
    else await validate(head)
}
