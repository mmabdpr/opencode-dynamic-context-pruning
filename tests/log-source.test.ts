import assert from "node:assert/strict"
import { readdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import test from "node:test"

/**
 * Source-level guardrail for the metadata logging path. The producer must be
 * a pure enqueue path: no synchronous filesystem calls, no console/stdout/
 * stderr writes, no native dependencies, no worker threads, and no manual
 * coverage suppression anywhere in the new modules.
 */
const LOGGING_DIR = new URL("../lib/logging/", import.meta.url)

async function loggingSources(): Promise<Array<{ name: string; source: string }>> {
    const names = (await readdir(LOGGING_DIR)).filter((name) => name.endsWith(".ts")).sort()
    assert.ok(names.length >= 8)
    return Promise.all(
        names.map(async (name) => ({
            name,
            source: await readFile(new URL(name, LOGGING_DIR), "utf8"),
        })),
    )
}

const FORBIDDEN_EVERYWHERE = [
    'node:fs"',
    "node:fs'",
    'require("fs")',
    "node:child_process",
    "node:sqlite",
    "node:worker_threads",
    "worker_threads",
    "console.",
    "process.stdout",
    "process.stderr",
    "/* c8 ignore",
    "/* istanbul ignore",
    "/* v8 ignore",
    "c8 ignore next",
]

const FORBIDDEN_PRODUCER = [
    "node:fs/promises",
    "readFileSync",
    "writeFileSync",
    "appendFileSync",
    "mkdirSync",
    "readdirSync",
    "renameSync",
    "unlinkSync",
    "statSync",
]

test("logging modules contain no sync I/O, console writes, or native dependencies", async () => {
    for (const { name, source } of await loggingSources()) {
        for (const fragment of FORBIDDEN_EVERYWHERE) {
            assert.equal(
                source.includes(fragment),
                false,
                `${name} must not contain ${JSON.stringify(fragment)}`,
            )
        }
    }
})

test("the producer modules never import filesystem APIs at all", async () => {
    for (const { name, source } of await loggingSources()) {
        if (["fs.ts", "sink.ts", "lifecycle.ts"].includes(name)) continue
        for (const fragment of FORBIDDEN_PRODUCER) {
            assert.equal(
                source.includes(fragment),
                false,
                `${name} must not contain ${JSON.stringify(fragment)}`,
            )
        }
    }
})

test("the only async filesystem import is through the owned adapter module", async () => {
    const sources = await loggingSources()
    const withFs = sources.filter((entry) => entry.source.includes("node:fs/promises"))
    assert.deepEqual(
        withFs.map((entry) => entry.name),
        ["fs.ts"],
        "only the injected adapter may reference Node fs",
    )
})

test("the logging directory has no test or dev-only files", async () => {
    const names = await readdir(LOGGING_DIR)
    assert.deepEqual(
        names.filter((name) => name.includes(".test.") || name.startsWith("_")),
        [],
    )
    assert.ok(join("lib", "logging").length > 0)
})
