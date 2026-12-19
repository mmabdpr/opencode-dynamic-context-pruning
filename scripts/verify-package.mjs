import { builtinModules, createRequire } from "node:module"
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    rmSync,
    statSync,
    symlinkSync,
} from "node:fs"
import { execFileSync } from "node:child_process"
import { tmpdir } from "node:os"
import path from "node:path"
import process from "node:process"
import { fileURLToPath } from "node:url"

const require = createRequire(import.meta.url)
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

const builtinNames = new Set([
    ...builtinModules,
    ...builtinModules.map((name) => name.replace(/^node:/, "")),
])

const CLI_BIN_NAME = "dcp-compress"
const CLI_BIN_TARGET = "./dist/cli/main.js"
const PACKAGE_NAME = "@mmabdpr/opencode-dcp"

const GUI_MANIFEST_PATH = "gui/plugin.toml"
const GUI_ENTRY_PATH = "gui/init.ts"
const GUI_EXPORT_SUBPATH = "./gui-experimental"
const GUI_EXPORT_TARGET = "./gui/plugin.toml"

const requiredRepoFiles = [
    "dist/index.js",
    "dist/index.d.ts",
    "dist/cli/main.js",
    "dist/cli/main.d.ts",
    "dist/tui.js",
    "dist/tui.d.ts",
    GUI_MANIFEST_PATH,
    GUI_ENTRY_PATH,
    "README.md",
    "LICENSE",
]

const requiredTarballFiles = ["package.json", ...requiredRepoFiles]

const forbiddenTarballPatterns = [
    /^node_modules\//,
    /^index\.ts$/,
    /^tui\.tsx$/,
    /^cli\//,
    /^lib\//,
    /^tests\//,
    /^scripts\//,
    /^docs\//,
    /^assets\//,
    /^notes\//,
    /^\.github\//,
    /^package-lock\.json$/,
    /^tsconfig\.json$/,
    /^dcp\.schema\.json$/,
]

// Shipped runtime must be compiled JavaScript; declarations are the only
// TypeScript files a published tarball may contain outside of the experimental
// Desktop GUI folder. The Desktop GUI host loads its `gui/` TypeScript folder
// directly, so `.ts`/`.tsx` files under `gui/` are the narrow, documented
// exception; TypeScript source anywhere else is still rejected.
const shippedTypeScriptPattern = /^(?!.*\.d\.ts$).*\.(ts|tsx)$/
const allowedGuiSourcePattern = /^gui\/(?!.*\.d\.ts$).+\.(ts|tsx)$/

export function isAllowedGuiSource(filePath) {
    if (!allowedGuiSourcePattern.test(filePath)) {
        return false
    }
    const segments = filePath.split("/")
    return (
        segments.every((segment) => segment.length > 0) &&
        !segments.some((segment) => segment === "." || segment === "..")
    )
}

const packageInfoCache = new Map()

/**
 * Named-import interop exceptions. Each entry must name one package and explain
 * why the bare specifier is safe to keep: shipped packages default to plain ESM
 * named imports, so this list stays explicit instead of skipping by pattern.
 */
export const NAMED_IMPORT_ALLOWLIST = new Map([
    [
        "jsonc-parser",
        "ships a UMD main and an ESM build without type: module; its extensionless ESM imports only resolve through a bundler",
    ],
])

const shippedEntries = ["dist/index.js", "dist/tui.js", "dist/cli/main.js"]

// Matches `from "<specifier>"`, dynamic `import("<specifier>")`, and bare
// side-effect `import "<specifier>"` forms, including the minified
// `from"./x.js"` / `import"./x.js"` spellings. tsup/esbuild can emit any of them.
const importSpecifierPattern = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s*)["']([^"']+)["']/g

// Only `./` and `../` name files inside the package; bare and `node:`
// specifiers are dependencies and must never be resolved locally.
const relativeSpecifierPattern = /^\.\.?\//

// Runtime modules the bundler can emit. Sourcemaps and declarations are not
// importable and are filtered out by extension.
const BUILT_MODULE_EXTENSIONS = new Set([".js", ".mjs", ".cjs"])

function toPosix(value) {
    return value.split(path.sep).join("/")
}

function fail(message) {
    console.error(`package verification failed: ${message}`)
    process.exit(1)
}

function assertRepoFilesExist() {
    for (const relativePath of requiredRepoFiles) {
        if (!existsSync(path.join(root, relativePath))) {
            fail(`missing required file: ${relativePath}`)
        }
    }
}

export function parseGuiManifest(source) {
    const fields = {}
    for (const line of source.split(/\r?\n/)) {
        const match = /^\s*([a-z_]+)\s*=\s*(.+?)\s*$/.exec(line)
        if (!match) continue
        const key = match[1]
        const raw = match[2]
        if (raw.startsWith("[") && raw.endsWith("]")) {
            fields[key] = raw
                .slice(1, -1)
                .split(",")
                .map((entry) => entry.trim().replace(/^"|"$/g, ""))
                .filter((entry) => entry.length > 0)
            continue
        }
        if (raw.startsWith('"') && raw.endsWith('"')) {
            fields[key] = raw.slice(1, -1)
            continue
        }
        fields[key] = raw
    }
    return fields
}

function assertGuiManifest() {
    const manifest = parseGuiManifest(readFileSync(path.join(root, GUI_MANIFEST_PATH), "utf8"))
    if (manifest.id !== "dcp") {
        fail(`gui/plugin.toml id must be "dcp", found ${manifest.id ?? "<missing>"}`)
    }
    if (typeof manifest.name !== "string" || manifest.name.length === 0) {
        fail("gui/plugin.toml must declare a name")
    }
    if (typeof manifest.version !== "string" || manifest.version.length === 0) {
        fail("gui/plugin.toml must declare a version")
    }
    if (manifest.contract !== "1.22") {
        fail(`gui/plugin.toml contract must be "1.22", found ${manifest.contract ?? "<missing>"}`)
    }
    if (manifest.entry !== "init.ts") {
        fail(`gui/plugin.toml entry must be "init.ts", found ${manifest.entry ?? "<missing>"}`)
    }
    if (
        !Array.isArray(manifest.capabilities) ||
        manifest.capabilities.length !== 1 ||
        manifest.capabilities[0] !== "server-rpc"
    ) {
        fail('gui/plugin.toml capabilities must be exactly ["server-rpc"]')
    }
    const entryPath = path.join(root, "gui", manifest.entry)
    if (!existsSync(entryPath)) {
        fail(`gui/plugin.toml entry does not exist: gui/${manifest.entry}`)
    }
}

function assertPackageJsonShape() {
    const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"))

    if (pkg.name !== PACKAGE_NAME) {
        fail(`package.json name must be ${PACKAGE_NAME}, found ${pkg.name ?? "<missing>"}`)
    }

    if (pkg.main !== "./dist/index.js") {
        fail(`package.json main must remain ./dist/index.js, found ${pkg.main ?? "<missing>"}`)
    }

    if (pkg.types !== "./dist/index.d.ts") {
        fail(
            `package.json types must point at ./dist/index.d.ts, found ${pkg.types ?? "<missing>"}`,
        )
    }

    if (pkg.bin?.[CLI_BIN_NAME] !== CLI_BIN_TARGET) {
        fail(
            `package.json bin must map ${CLI_BIN_NAME} to ${CLI_BIN_TARGET}, found ${pkg.bin?.[CLI_BIN_NAME] ?? "<missing>"}`,
        )
    }

    if (pkg.exports?.["."]?.import !== "./dist/index.js") {
        fail("expected package.json exports['.'].import to be './dist/index.js'")
    }

    if (pkg.exports?.["."]?.types !== "./dist/index.d.ts") {
        fail("expected package.json exports['.'].types to be './dist/index.d.ts'")
    }

    if (pkg.exports?.["./tui"]?.import !== "./dist/tui.js") {
        fail("expected package.json exports['./tui'].import to be './dist/tui.js'")
    }

    if (pkg.exports?.["./tui"]?.types !== "./dist/tui.d.ts") {
        fail("expected package.json exports['./tui'].types to be './dist/tui.d.ts'")
    }

    if (pkg.exports?.[GUI_EXPORT_SUBPATH] !== GUI_EXPORT_TARGET) {
        fail(
            `package.json exports['${GUI_EXPORT_SUBPATH}'] must be '${GUI_EXPORT_TARGET}', found ${pkg.exports?.[GUI_EXPORT_SUBPATH] ?? "<missing>"}`,
        )
    }

    const range = pkg.engines?.node
    if (typeof range !== "string" || !/(?:^|\.\.)>=?22(?:\.|$)/.test(range)) {
        fail(`package.json engines.node must require Node 22+, found ${range ?? "<missing>"}`)
    }

    const files = Array.isArray(pkg.files) ? pkg.files : []
    for (const entry of ["dist/", "gui/", "README.md", "LICENSE"]) {
        if (!files.includes(entry)) {
            fail(`package.json files must include ${entry}`)
        }
    }

    // The tarball ships compiled output and the experimental GUI folder only; a
    // source directory or raw entry in `files` would publish TypeScript the host
    // cannot import.
    for (const entry of ["cli/", "lib/", "tui.tsx", "index.ts", "server.js"]) {
        if (files.includes(entry)) {
            fail(`package.json files must not include source entry ${entry}`)
        }
    }
}

/**
 * Flatten every string target reachable from `exports`, `main`, `types`, and
 * `bin`, keeping the condition trail for error messages.
 */
export function collectManifestTargets(manifest) {
    const targets = []
    const walk = (value, trail) => {
        if (typeof value === "string") {
            targets.push({ trail: trail.join("."), target: value })
            return
        }
        if (Array.isArray(value)) {
            value.forEach((child, index) => walk(child, [...trail, String(index)]))
            return
        }
        if (value && typeof value === "object") {
            for (const [key, child] of Object.entries(value)) {
                walk(child, [...trail, key])
            }
        }
    }

    for (const [subpath, value] of Object.entries(manifest.exports ?? {})) {
        walk(value, ["exports", subpath])
    }
    for (const [name, value] of Object.entries(manifest.bin ?? {})) {
        walk(value, ["bin", name])
    }
    walk(manifest.main, ["main"])
    walk(manifest.types, ["types"])
    return targets
}

function normalizePackageTarget(target) {
    if (typeof target !== "string" || !target.startsWith("./")) {
        fail(`package target must be a string starting with "./", found ${JSON.stringify(target)}`)
    }

    const relativePath = toPosix(path.normalize(target.slice(2)))
    if (relativePath === ".." || relativePath.startsWith("../") || path.isAbsolute(relativePath)) {
        fail(`package target ${target} escapes the package`)
    }
    return relativePath
}

/**
 * Prove every manifest-declared entry resolves to a file that exists, and that
 * the file is present in the tarball when a packed file list is supplied.
 * `label` names the manifest under test (repository or packed).
 */
export function assertManifestTargetsResolve(manifest, packageDir, options = {}) {
    const {
        label = "package.json",
        packedPaths = null,
        exists = existsSync,
        stat = statSync,
    } = options

    const targets = collectManifestTargets(manifest)
    if (targets.length === 0) {
        fail(`${label} declares no exports, bin, main, or types targets`)
    }

    for (const { trail, target } of targets) {
        const relativePath = normalizePackageTarget(target)
        const absolutePath = path.join(packageDir, relativePath)

        if (!exists(absolutePath) || !stat(absolutePath).isFile()) {
            fail(`${label} ${trail} target ${target} does not resolve to a file`)
        }

        if (Array.isArray(packedPaths) && !packedPaths.includes(relativePath)) {
            fail(`${label} ${trail} target ${target} is missing from the packed tarball`)
        }

        if (trail.endsWith(".types") && !relativePath.endsWith(".d.ts")) {
            fail(`${label} ${trail} must resolve to a declaration file, found ${target}`)
        }

        if (trail.endsWith(".import") && !relativePath.endsWith(".js")) {
            fail(`${label} ${trail} must resolve to built JavaScript, found ${target}`)
        }
    }

    for (const [name, target] of Object.entries(manifest.bin ?? {})) {
        const relativePath = normalizePackageTarget(target)
        const absolutePath = path.join(packageDir, relativePath)
        const source = readFileSync(absolutePath, "utf8")

        if (!source.startsWith("#!/usr/bin/env node\n")) {
            fail(`${label} bin ${name} target ${target} must start with the Node shebang`)
        }
        if ((stat(absolutePath).mode & 0o111) === 0) {
            fail(`${label} bin ${name} target ${target} must be executable`)
        }
    }

    return targets
}

function assertBuiltCliEntry() {
    const binPath = path.join(root, CLI_BIN_TARGET)
    const source = readFileSync(binPath, "utf8")

    if (!source.startsWith("#!/usr/bin/env node\n")) {
        fail(`${CLI_BIN_TARGET} must start with the Node shebang`)
    }

    if ((statSync(binPath).mode & 0o111) === 0) {
        fail(`${CLI_BIN_TARGET} must be executable`)
    }
}

function getImportStatements(source) {
    const pattern = /^\s*import\s+([^\n;]+?)\s+from\s+["']([^"']+)["']/gm
    return Array.from(source.matchAll(pattern), (match) => ({
        clause: match[1].trim(),
        specifier: match[2],
    }))
}

function getImportKind(clause) {
    if (clause.startsWith("type ")) return "type"
    if (clause.startsWith("* as ")) return "namespace"
    if (clause.startsWith("{")) return "named"
    if (clause.includes(",")) {
        const [, trailing = ""] = clause.split(",", 2)
        return trailing.trim().startsWith("* as ") ? "default+namespace" : "default+named"
    }
    return "default"
}

function getPackageName(specifier) {
    if (specifier.startsWith("@")) {
        const parts = specifier.split("/")
        return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier
    }
    return specifier.split("/")[0]
}

function resolveLocalImport(importerPath, specifier) {
    const basePath = path.resolve(path.dirname(importerPath), specifier)
    const candidates = [
        basePath,
        `${basePath}.ts`,
        `${basePath}.tsx`,
        `${basePath}.js`,
        `${basePath}.mjs`,
        path.join(basePath, "index.ts"),
        path.join(basePath, "index.tsx"),
        path.join(basePath, "index.js"),
        path.join(basePath, "index.mjs"),
    ]

    for (const candidate of candidates) {
        if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
    }

    fail(`unable to resolve local import ${specifier} from ${path.relative(root, importerPath)}`)
}

function findPackageInfo(packageName, importerPath) {
    const cacheKey = `${packageName}::${path.dirname(importerPath)}`
    if (packageInfoCache.has(cacheKey)) {
        return packageInfoCache.get(cacheKey)
    }

    let entry
    try {
        entry = require.resolve(packageName, { paths: [path.dirname(importerPath)] })
    } catch {
        packageInfoCache.set(cacheKey, null)
        return null
    }

    let current = path.dirname(entry)
    while (true) {
        const manifest = path.join(current, "package.json")
        if (existsSync(manifest)) {
            const info = JSON.parse(readFileSync(manifest, "utf8"))
            packageInfoCache.set(cacheKey, info)
            return info
        }
        const parent = path.dirname(current)
        if (parent === current) {
            packageInfoCache.set(cacheKey, null)
            return null
        }
        current = parent
    }
}

export function packageLooksCommonJs(pkg) {
    if (!pkg) return false

    // An `import` export condition decides how an import statement resolves.
    // It is only safe for named imports when the target is genuinely ESM: a
    // `.mjs` file, or a `.js` file inside a `"type": "module"` package. A CJS
    // target reached through an import condition stays commonjs.
    const rootExport = pkg.exports?.["."]
    if (rootExport && typeof rootExport === "object" && typeof rootExport.import === "string") {
        const targetExtension = path.extname(rootExport.import).toLowerCase()
        if (targetExtension === ".cjs") return true
        return pkg.type !== "module" && targetExtension !== ".mjs"
    }

    if (pkg.type === "commonjs") return true

    const main = typeof pkg.main === "string" ? pkg.main : ""
    return /(?:^|\/)(cjs|umd)(?:\/|$)/.test(main) || main.endsWith(".cjs")
}

/**
 * Return every module specifier referenced by a static import or export, a
 * dynamic import(), or a bare side-effect import.
 */
export function getImportSpecifiers(source) {
    return Array.from(source.matchAll(importSpecifierPattern), (match) => match[1])
}

/**
 * Detect whether a specifier is package-local. Only `./` and `../` resolve
 * against the importing file's directory.
 */
export function isRelativeSpecifier(specifier) {
    return relativeSpecifierPattern.test(specifier)
}

function readRecursive(dir) {
    return readdirSync(dir, { recursive: true })
}

/**
 * Derive the bundle chunk paths from the actual build output: every emitted
 * runtime module that is not a shipped entry is a chunk. Reading the real
 * output means a chunk rename or extension change cannot silently disable the
 * packed-tarball gate.
 */
export function collectBuiltChunkPaths(
    distDir,
    entryPaths = shippedEntries,
    readDir = readRecursive,
) {
    const packageDir = path.dirname(distDir)
    const entries = new Set(entryPaths.map((entry) => toPosix(entry)))
    return readDir(distDir)
        .map((name) => toPosix(path.relative(packageDir, path.join(distDir, name))))
        .filter((relativePath) => !entries.has(relativePath))
        .filter((relativePath) => BUILT_MODULE_EXTENSIONS.has(path.extname(relativePath)))
        .sort()
}

/**
 * Return every chunk imported by a shipped entry, or transitively by another
 * chunk, that is missing from the packed package. Only `./` and `../`
 * specifiers are resolved, and only against the importing file's directory.
 * Chunk membership comes from `chunkPaths`, which callers derive from the
 * actual build output. Entry paths and specifiers are resolved inside
 * `packageDir`, so an import escaping the package is reported as missing too.
 */
export function findMissingChunkImports(entries, packageDir, options = {}) {
    const {
        exists = existsSync,
        readSource = (filePath) => readFileSync(filePath, "utf8"),
        chunkPaths = [],
    } = options
    const chunks = new Set(chunkPaths.map((chunkPath) => toPosix(chunkPath)))
    const pending = entries.map(({ relativePath, source }) => ({ relativePath, source }))
    const visited = new Set()
    const missing = []

    while (pending.length > 0) {
        const { relativePath, source } = pending.shift()
        for (const specifier of getImportSpecifiers(source)) {
            if (!isRelativeSpecifier(specifier)) continue

            const target = path.resolve(packageDir, path.dirname(relativePath), specifier)
            const insidePackage =
                target === packageDir || target.startsWith(`${packageDir}${path.sep}`)
            if (!insidePackage) {
                missing.push({ entry: relativePath, specifier })
                continue
            }

            const isChunk = chunks.has(toPosix(path.relative(packageDir, target)))
            if (!exists(target)) {
                if (isChunk) missing.push({ entry: relativePath, specifier })
                continue
            }

            if (!isChunk || visited.has(target)) continue
            visited.add(target)
            pending.push({
                relativePath: toPosix(path.relative(packageDir, target)),
                source: readSource(target),
            })
        }
    }

    return missing
}

function validateRuntimeImportGraph() {
    const pending = [
        path.join(root, "index.ts"),
        path.join(root, "tui.tsx"),
        path.join(root, GUI_ENTRY_PATH),
    ]
    const seen = new Set()

    while (pending.length > 0) {
        const filePath = pending.pop()
        if (!filePath || seen.has(filePath)) continue
        seen.add(filePath)

        const source = readFileSync(filePath, "utf8")
        for (const entry of getImportStatements(source)) {
            if (entry.specifier.startsWith(".")) {
                pending.push(resolveLocalImport(filePath, entry.specifier))
                continue
            }

            const packageName = getPackageName(entry.specifier)
            if (builtinNames.has(packageName)) continue

            // Only packages with an explicit, documented interop reason may keep
            // a bare import while failing the ESM named-import rule.
            if (NAMED_IMPORT_ALLOWLIST.has(packageName)) {
                continue
            }

            const kind = getImportKind(entry.clause)
            if (kind === "type" || kind === "namespace") continue

            const pkg = findPackageInfo(packageName, filePath)
            if (packageLooksCommonJs(pkg)) {
                fail(
                    `${path.relative(root, filePath)} uses ${kind} import from CommonJS-style package ${packageName}`,
                )
            }
        }
    }
}

function validatePackedFiles() {
    const output = execFileSync("npm", ["pack", "--dry-run", "--json"], {
        cwd: root,
        encoding: "utf8",
    })

    // npm versions return either an array or an object keyed by package name.
    const [result] = Object.values(JSON.parse(output))
    if (!result || !Array.isArray(result.files)) {
        fail("npm pack --dry-run --json did not return file metadata")
    }

    const packedPaths = result.files.map((file) => file.path)
    for (const required of requiredTarballFiles) {
        if (!packedPaths.includes(required)) {
            fail(`packed tarball is missing ${required}`)
        }
    }

    const forbidden = packedPaths.find((file) =>
        forbiddenTarballPatterns.some((pattern) => pattern.test(file)),
    )
    if (forbidden) {
        fail(`packed tarball contains forbidden path ${forbidden}`)
    }

    const shippedSource = packedPaths.find(
        (file) => shippedTypeScriptPattern.test(file) && !isAllowedGuiSource(file),
    )
    if (shippedSource) {
        fail(`packed tarball contains TypeScript runtime source ${shippedSource}`)
    }

    const packedGuiManifest = parseGuiManifest(
        readFileSync(path.join(root, GUI_MANIFEST_PATH), "utf8"),
    )
    if (typeof packedGuiManifest.entry !== "string") {
        fail("packed GUI manifest is missing entry")
    }
    if (!packedPaths.includes(`gui/${packedGuiManifest.entry}`)) {
        fail(`packed tarball is missing GUI entry gui/${packedGuiManifest.entry}`)
    }

    const manifest = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"))
    assertManifestTargetsResolve(manifest, root, { label: "repository package.json", packedPaths })

    console.log(`package verification passed for ${result.name}@${result.version}`)
    console.log(`tarball entries: ${result.entryCount}`)
}

/**
 * Pack the real tarball, extract it, and run the packaged bin with a clean
 * home directory. Dependencies are linked from the repository install because
 * published tarballs never contain node_modules; the executed file itself is
 * the exact artifact npm would publish.
 */
function assertPackedCliRuns() {
    const tmpRoot = mkdtempSync(path.join(tmpdir(), "dcp-package-"))
    try {
        const packOutput = execFileSync("npm", ["pack", "--json", "--pack-destination", tmpRoot], {
            cwd: root,
            encoding: "utf8",
        })
        const [packed] = Object.values(JSON.parse(packOutput))
        if (!packed?.filename) {
            fail("npm pack --json did not report a tarball filename")
        }

        const unpackDir = path.join(tmpRoot, "unpacked")
        mkdirSync(unpackDir)
        execFileSync("tar", ["-xzf", path.join(tmpRoot, packed.filename), "-C", unpackDir], {
            cwd: tmpRoot,
        })

        const packageDir = path.join(unpackDir, "package")
        const binPath = path.join(packageDir, CLI_BIN_TARGET)
        if (!existsSync(binPath)) {
            fail(`packed tarball is missing ${CLI_BIN_TARGET}`)
        }

        if ((statSync(binPath).mode & 0o111) === 0) {
            fail(`packed ${CLI_BIN_TARGET} lost its executable mode`)
        }

        const packedPkg = JSON.parse(readFileSync(path.join(packageDir, "package.json"), "utf8"))
        if (packedPkg.bin?.[CLI_BIN_NAME] !== CLI_BIN_TARGET) {
            fail(`packed package.json lost the ${CLI_BIN_NAME} bin mapping`)
        }

        // Every export/bin/main/types target must resolve inside the extracted
        // tarball, not merely in the repository build.
        assertManifestTargetsResolve(packedPkg, packageDir, { label: "packed package.json" })

        const entrySources = []
        for (const entry of shippedEntries) {
            const entryPath = path.join(packageDir, entry)
            if (!existsSync(entryPath)) {
                fail(`packed tarball is missing ${entry}`)
            }
            entrySources.push({ relativePath: entry, source: readFileSync(entryPath, "utf8") })
        }

        const builtChunkPaths = collectBuiltChunkPaths(path.join(root, "dist"))
        const missingChunks = findMissingChunkImports(entrySources, packageDir, {
            chunkPaths: builtChunkPaths,
        })
        if (missingChunks.length > 0) {
            fail(
                `packed tarball is missing chunks imported by shipped entries: ${missingChunks
                    .map(({ entry, specifier }) => `${entry} -> ${specifier}`)
                    .join(", ")}`,
            )
        }

        symlinkSync(path.join(root, "node_modules"), path.join(packageDir, "node_modules"), "dir")

        const home = path.join(tmpRoot, "home")
        mkdirSync(home)
        const env = {
            ...process.env,
            HOME: home,
            XDG_CONFIG_HOME: path.join(home, ".config"),
            XDG_STATE_HOME: path.join(home, ".local", "state"),
        }
        for (const name of [
            "OPENCODE_CONFIG_DIR",
            "OPENCODE_SERVER_URL",
            "OPENCODE_SERVER_USERNAME",
            "OPENCODE_SERVER_PASSWORD",
        ]) {
            delete env[name]
        }

        const help = execFileSync(binPath, ["--help"], {
            cwd: packageDir,
            env,
            encoding: "utf8",
        })
        if (!help.includes("Usage: dcp <session-id>")) {
            fail(`packed ${CLI_BIN_NAME} --help did not print the usage banner`)
        }

        console.log(`packed ${CLI_BIN_NAME} --help passed`)
    } finally {
        rmSync(tmpRoot, { recursive: true, force: true })
    }
}

/**
 * Detect whether this module was executed directly rather than imported.
 */
export function isEntryPoint(argv1, moduleUrl = import.meta.url) {
    if (!argv1) {
        return false
    }
    return path.resolve(argv1) === path.resolve(fileURLToPath(moduleUrl))
}

if (isEntryPoint(process.argv[1])) {
    assertRepoFilesExist()
    assertPackageJsonShape()
    assertGuiManifest()
    assertBuiltCliEntry()
    validateRuntimeImportGraph()
    validatePackedFiles()
    assertPackedCliRuns()
}
