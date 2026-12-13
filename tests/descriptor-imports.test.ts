import assert from "node:assert/strict"
import test from "node:test"
import { existsSync, readFileSync, statSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")

/**
 * Modules every V2 consumer shares. Their transitive relative import graph must
 * never reach the legacy `@opencode-ai/plugin` package through the adapter.
 */
const ENTRIES = [
    "lib/compress/tool-spec.ts",
    "lib/compress/message.ts",
    "lib/compress/range.ts",
    "lib/compress/oob.ts",
    "lib/v2/index.ts",
    "lib/v2/rpc.ts",
]

function resolveRelative(fromFile: string, specifier: string): string | undefined {
    const base = resolve(dirname(fromFile), specifier)
    const candidates = [
        base,
        `${base}.ts`,
        `${base}.tsx`,
        join(base, "index.ts"),
        join(base, "index.tsx"),
    ]
    return candidates.find((candidate) => {
        if (!existsSync(candidate)) {
            return false
        }
        return statSync(candidate).isFile()
    })
}

test("shared descriptor modules never import the legacy plugin package", () => {
    const visited = new Set<string>()
    const violations: string[] = []
    const pending = ENTRIES.map((entry) => resolve(repoRoot, entry))

    for (const entry of pending) {
        assert.ok(existsSync(entry), `missing entry ${entry}`)
    }

    while (pending.length > 0) {
        const file = pending.pop()!
        if (visited.has(file)) {
            continue
        }
        visited.add(file)
        const source = readFileSync(file, "utf8")
        const parsed = ts.preProcessFile(source, true, true)
        for (const imported of parsed.importedFiles) {
            const specifier = imported.fileName
            if (
                specifier === "@opencode-ai/plugin" ||
                specifier.startsWith("@opencode-ai/plugin/")
            ) {
                violations.push(`${file.replace(repoRoot + "/", "")} -> ${specifier}`)
                continue
            }
            if (!specifier.startsWith(".")) {
                continue
            }
            const resolved = resolveRelative(file, specifier)
            assert.ok(
                resolved,
                `unresolved relative import ${specifier} from ${file.replace(repoRoot + "/", "")}`,
            )
            pending.push(resolved)
        }
    }

    assert.deepEqual(violations, [])
    // Direct proof that the V1-only adapter is outside the shared graph.
    assert.equal(
        visited.has(resolve(repoRoot, "lib/tools/legacy-adapter.ts")),
        false,
        "the legacy adapter must stay behind the V1 registration boundary",
    )
    for (const entry of ENTRIES) {
        assert.ok(visited.has(resolve(repoRoot, entry)), `entry ${entry} was not scanned`)
    }
})
