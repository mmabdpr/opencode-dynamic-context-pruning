import assert from "node:assert/strict"
import path from "node:path"
import { test } from "node:test"

import {
    NAMED_IMPORT_ALLOWLIST,
    findMissingChunkImports,
    getContentHashedChunkSpecifiers,
    isEntryPoint,
    packageLooksCommonJs,
} from "../scripts/verify-package.mjs"

const PACKAGE_DIR = path.resolve("/repo/package")

test("packageLooksCommonJs treats a type: module import condition as ESM", () => {
    const pkg = {
        type: "module",
        exports: { ".": { import: "./dist/index.js" } },
    }
    assert.equal(packageLooksCommonJs(pkg), false)
})

test("packageLooksCommonJs accepts an .mjs import condition without type: module", () => {
    const pkg = {
        exports: { ".": { import: "./dist/index.mjs" } },
    }
    assert.equal(packageLooksCommonJs(pkg), false)
})

test("packageLooksCommonJs rejects a CJS package whose import condition points at CJS", () => {
    // Fixture: a legacy package that advertises an import condition but still
    // resolves imports to a CommonJS file. The named-import gate must keep it.
    const pkg = {
        type: "commonjs",
        main: "./index.cjs",
        exports: { ".": { import: "./index.cjs" } },
    }
    assert.equal(packageLooksCommonJs(pkg), true)
})

test("packageLooksCommonJs rejects an import condition with no ESM format", () => {
    // jsonc-parser shape: an `import` condition whose target is plain `.js`
    // while the package has no type: module, so Node still loads it as CJS.
    const pkg = {
        main: "./lib/umd/main.js",
        exports: { ".": { import: "./lib/esm/main.js" } },
    }
    assert.equal(packageLooksCommonJs(pkg), true)
})

test("packageLooksCommonJs falls back to type and main checks", () => {
    assert.equal(packageLooksCommonJs(null), false)
    assert.equal(packageLooksCommonJs({ type: "commonjs" }), true)
    assert.equal(packageLooksCommonJs({ main: "./dist/index.cjs" }), true)
    assert.equal(packageLooksCommonJs({ main: "./dist/umd/index.js" }), true)
    assert.equal(packageLooksCommonJs({ main: "./dist/index.js" }), false)
})

test("NAMED_IMPORT_ALLOWLIST is explicit and documented", () => {
    assert.equal(NAMED_IMPORT_ALLOWLIST.has("jsonc-parser"), true)
    for (const [packageName, reason] of NAMED_IMPORT_ALLOWLIST) {
        assert.match(packageName, /^(@[^/]+\/)?[^@/]+$/)
        assert.equal(typeof reason, "string")
        assert.ok(reason.trim().length > 0, `${packageName} needs an allowlist reason`)
    }
})

test("getContentHashedChunkSpecifiers finds static and dynamic chunk imports", () => {
    const source = [
        'import { a } from "./chunk-ABC123.js";',
        'export { b } from "../chunk-DEF456.js";',
        'const lazy = () => import("./chunk-GHI789.js");',
        'import { readFile } from "node:fs/promises";',
        'import { helper } from "./helpers.js";',
    ].join("\n")

    assert.deepEqual(getContentHashedChunkSpecifiers(source), [
        "./chunk-ABC123.js",
        "../chunk-DEF456.js",
        "./chunk-GHI789.js",
    ])
})

test("findMissingChunkImports reports chunks absent from the packed package", () => {
    const entries = [
        {
            relativePath: "dist/index.js",
            source: 'import { a } from "./chunk-ABC123.js";',
        },
        {
            relativePath: "dist/cli/main.js",
            source: 'import { b } from "../chunk-ABC123.js";\nimport { c } from "../chunk-MISSING.js";',
        },
    ]
    const existing = new Set([path.join(PACKAGE_DIR, "dist", "chunk-ABC123.js")])
    const exists = (target: string) => existing.has(target)

    assert.deepEqual(findMissingChunkImports(entries, PACKAGE_DIR, exists), [
        { entry: "dist/cli/main.js", specifier: "../chunk-MISSING.js" },
    ])
})

test("findMissingChunkImports rejects chunk imports that escape the package", () => {
    const entries = [
        {
            relativePath: "dist/index.js",
            source: 'import { a } from "../../chunk-ABC123.js";',
        },
    ]
    const exists = () => true

    assert.deepEqual(findMissingChunkImports(entries, PACKAGE_DIR, exists), [
        { entry: "dist/index.js", specifier: "../../chunk-ABC123.js" },
    ])
})

test("isEntryPoint detects direct execution only", () => {
    const script = path.resolve("scripts/verify-package.mjs")
    const moduleUrl = new URL(`file://${script}`).href

    assert.equal(isEntryPoint(script, moduleUrl), true)
    assert.equal(isEntryPoint("", moduleUrl), false)
    assert.equal(isEntryPoint(undefined, moduleUrl), false)
    assert.equal(isEntryPoint(path.resolve("scripts/other.mjs"), moduleUrl), false)
})
