import assert from "node:assert/strict"
import path from "node:path"
import { test } from "node:test"

import {
    NAMED_IMPORT_ALLOWLIST,
    collectBuiltChunkPaths,
    findMissingChunkImports,
    getImportSpecifiers,
    isEntryPoint,
    isRelativeSpecifier,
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

test("getImportSpecifiers enumerates static, dynamic, bare, and re-export forms", () => {
    const source = [
        'import { a } from "./chunk-ABC123.js";',
        'export { b } from "../chunk-DEF456.mjs";',
        'const lazy = () => import("./chunk-GHI789.js");',
        'import "./chunk-SIDE.js";',
        'import type { T } from "./types.js";',
        'import { readFile } from "node:fs/promises";',
    ].join("\n")

    assert.deepEqual(getImportSpecifiers(source), [
        "./chunk-ABC123.js",
        "../chunk-DEF456.mjs",
        "./chunk-GHI789.js",
        "./chunk-SIDE.js",
        "./types.js",
        "node:fs/promises",
    ])
    assert.deepEqual(getImportSpecifiers("const answer = 42"), [])
})

test("getImportSpecifiers handles minified specifier spellings", () => {
    const source = [
        'import{a}from"./chunk-MIN1.js";import"./chunk-MIN2.js";',
        'export{b}from"../chunk-MIN3.mjs";const c=import("./chunk-MIN4.js")',
    ].join("")

    assert.deepEqual(getImportSpecifiers(source), [
        "./chunk-MIN1.js",
        "./chunk-MIN2.js",
        "../chunk-MIN3.mjs",
        "./chunk-MIN4.js",
    ])
})

test("isRelativeSpecifier accepts only ./ and ../ specifiers", () => {
    assert.equal(isRelativeSpecifier("./chunk-ABC123.js"), true)
    assert.equal(isRelativeSpecifier("../chunk-ABC123.js"), true)
    assert.equal(isRelativeSpecifier("chunk-ABC123.js"), false)
    assert.equal(isRelativeSpecifier("vendor/chunk-ABC123.js"), false)
    assert.equal(isRelativeSpecifier("@scope/chunk-ABC123.js"), false)
    assert.equal(isRelativeSpecifier("node:fs"), false)
})

test("collectBuiltChunkPaths derives chunks from the actual build output", () => {
    const distDir = path.join(PACKAGE_DIR, "dist")
    const readDir = () => [
        "index.js",
        "cli/main.js",
        "chunk-RZP7GQSX.js",
        "bundle-RENAMED.mjs",
        "chunk-RZP7GQSX.js.map",
        "cli/main.d.ts",
    ]

    // Entry paths are excluded and only importable runtime modules remain, so a
    // chunk rename or an extension change is still detected.
    assert.deepEqual(collectBuiltChunkPaths(distDir, undefined, readDir), [
        "dist/bundle-RENAMED.mjs",
        "dist/chunk-RZP7GQSX.js",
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

    assert.deepEqual(
        findMissingChunkImports(entries, PACKAGE_DIR, {
            exists,
            readSource: () => "",
            chunkPaths: ["dist/chunk-ABC123.js", "dist/chunk-MISSING.js"],
        }),
        [{ entry: "dist/cli/main.js", specifier: "../chunk-MISSING.js" }],
    )
})

test("findMissingChunkImports reports missing bare side-effect and dynamic imports", () => {
    const entries = [
        {
            relativePath: "dist/index.js",
            source: 'import "./chunk-SIDE.js";\nconst lazy = () => import("./chunk-LAZY.js");',
        },
    ]

    assert.deepEqual(
        findMissingChunkImports(entries, PACKAGE_DIR, {
            exists: () => false,
            chunkPaths: ["dist/chunk-SIDE.js", "dist/chunk-LAZY.js"],
        }),
        [
            { entry: "dist/index.js", specifier: "./chunk-SIDE.js" },
            { entry: "dist/index.js", specifier: "./chunk-LAZY.js" },
        ],
    )
})

test("findMissingChunkImports detects renamed chunks with a different extension", () => {
    const entries = [
        {
            relativePath: "dist/cli/main.js",
            source: 'import { run } from "../bundle-RENAMED.mjs";',
        },
    ]

    assert.deepEqual(
        findMissingChunkImports(entries, PACKAGE_DIR, {
            exists: () => false,
            chunkPaths: ["dist/bundle-RENAMED.mjs"],
        }),
        [{ entry: "dist/cli/main.js", specifier: "../bundle-RENAMED.mjs" }],
    )
})

test("findMissingChunkImports follows chunk-to-chunk imports", () => {
    const chunkA = path.join(PACKAGE_DIR, "dist", "chunk-AAA.js")
    const sources = new Map([[chunkA, 'import { b } from "./chunk-BBB.js";']])
    const entries = [
        {
            relativePath: "dist/index.js",
            source: 'import { a } from "./chunk-AAA.js";',
        },
        {
            relativePath: "dist/cli/main.js",
            source: 'import { a } from "../chunk-AAA.js";',
        },
    ]

    assert.deepEqual(
        findMissingChunkImports(entries, PACKAGE_DIR, {
            exists: (target: string) => target === chunkA,
            readSource: (target: string) => sources.get(target) ?? "",
            chunkPaths: ["dist/chunk-AAA.js", "dist/chunk-BBB.js"],
        }),
        [{ entry: "dist/chunk-AAA.js", specifier: "./chunk-BBB.js" }],
    )
})

test("findMissingChunkImports never resolves non-relative chunk-like specifiers", () => {
    const resolved: string[] = []
    const entries = [
        {
            relativePath: "dist/index.js",
            source: [
                'import { a } from "vendor/chunk-ABC123.js";',
                'import { b } from "@scope/chunk-ABC123.js";',
            ].join("\n"),
        },
    ]

    assert.deepEqual(
        findMissingChunkImports(entries, PACKAGE_DIR, {
            exists: (target: string) => {
                resolved.push(target)
                return false
            },
            chunkPaths: ["dist/chunk-ABC123.js"],
        }),
        [],
    )
    assert.deepEqual(resolved, [])
})

test("findMissingChunkImports ignores relative imports that are not built chunks", () => {
    const entries = [
        {
            relativePath: "dist/index.js",
            source: 'import { helper } from "./helpers.js";',
        },
    ]

    assert.deepEqual(
        findMissingChunkImports(entries, PACKAGE_DIR, {
            exists: () => false,
            chunkPaths: ["dist/chunk-ABC123.js"],
        }),
        [],
    )
})

test("findMissingChunkImports defaults to an empty chunk set", () => {
    const entries = [
        {
            relativePath: "dist/index.js",
            source: 'import "./chunk-ABC123.js";',
        },
    ]

    assert.deepEqual(findMissingChunkImports(entries, PACKAGE_DIR, { exists: () => false }), [])
})

test("findMissingChunkImports rejects chunk imports that escape the package", () => {
    const entries = [
        {
            relativePath: "dist/index.js",
            source: 'import { a } from "../../chunk-ABC123.js";',
        },
    ]
    const exists = () => true

    assert.deepEqual(
        findMissingChunkImports(entries, PACKAGE_DIR, {
            exists,
            chunkPaths: ["chunk-ABC123.js"],
        }),
        [{ entry: "dist/index.js", specifier: "../../chunk-ABC123.js" }],
    )
})

test("isEntryPoint detects direct execution only", () => {
    const script = path.resolve("scripts/verify-package.mjs")
    const moduleUrl = new URL(`file://${script}`).href

    assert.equal(isEntryPoint(script, moduleUrl), true)
    assert.equal(isEntryPoint("", moduleUrl), false)
    assert.equal(isEntryPoint(undefined, moduleUrl), false)
    assert.equal(isEntryPoint(path.resolve("scripts/other.mjs"), moduleUrl), false)
})
