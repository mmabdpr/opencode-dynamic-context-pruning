import assert from "node:assert/strict"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

import {
    METRICS,
    SUMMARY_PATH,
    checkCoverage,
    formatReport,
    globToRegExp,
    isEntryPoint,
    metricPercent,
    normalizePath,
    runCoverageCheck,
    selectFiles,
} from "../scripts/coverage-check.mjs"

const CWD = "/repo"

function metric(covered: number, total: number) {
    return { total, covered, skipped: 0, pct: total === 0 ? 100 : (covered / total) * 100 }
}

function fileCoverage(overrides = {}) {
    const values = {
        lines: [10, 10],
        branches: [4, 4],
        functions: [2, 2],
        statements: [10, 10],
        ...overrides,
    }
    return Object.fromEntries(
        Object.entries(values).map(([name, [covered, total]]) => [name, metric(covered, total)]),
    )
}

function coverageSummary(files: Record<string, any>) {
    return {
        total: fileCoverage(),
        ...Object.fromEntries(
            Object.entries(files).map(([file, overrides]: [string, any]) => [
                `${CWD}/${file}`,
                fileCoverage(overrides),
            ]),
        ),
    }
}

function capture() {
    const lines: string[] = []
    return {
        lines,
        log: (line: string) => lines.push(line),
        error: (line: string) => lines.push(line),
    }
}

test("globToRegExp matches descendants for a trailing double star", () => {
    const matcher = globToRegExp("lib/state/**")
    assert.equal(matcher.test("lib/state/state.ts"), true)
    assert.equal(matcher.test("lib/state/nested/deep.ts"), true)
    assert.equal(matcher.test("lib/states.ts"), false)
    assert.equal(matcher.test("lib/state"), false)
})

test("globToRegExp treats a leading double star as any directory depth", () => {
    const matcher = globToRegExp("**/types.ts")
    assert.equal(matcher.test("types.ts"), true)
    assert.equal(matcher.test("lib/state/types.ts"), true)
    assert.equal(matcher.test("lib/state/types.d.ts"), false)
})

test("globToRegExp supports single-star and question-mark segments", () => {
    assert.equal(globToRegExp("lib/*.ts").test("lib/auth.ts"), true)
    assert.equal(globToRegExp("lib/*.ts").test("lib/state/state.ts"), false)
    assert.equal(globToRegExp("lib/**/utils.ts").test("lib/utils.ts"), true)
    assert.equal(globToRegExp("lib/**/utils.ts").test("lib/state/utils.ts"), true)
    assert.equal(globToRegExp("lib/?.ts").test("lib/a.ts"), true)
    assert.equal(globToRegExp("lib/?.ts").test("lib/ab.ts"), false)
})

test("globToRegExp escapes regular-expression characters literally", () => {
    assert.equal(globToRegExp("lib/a.b.ts").test("lib/a.b.ts"), true)
    assert.equal(globToRegExp("lib/a.b.ts").test("lib/aXb.ts"), false)
    assert.equal(globToRegExp("**").test("lib/state/state.ts"), true)
})

test("normalizePath makes absolute summary keys repository-relative", () => {
    assert.equal(normalizePath(`${CWD}/lib/state/state.ts`, CWD), "lib/state/state.ts")
    assert.equal(normalizePath("lib/state/state.ts", CWD), "lib/state/state.ts")
    assert.equal(normalizePath("./lib/state/state.ts", CWD), "lib/state/state.ts")
    assert.equal(
        normalizePath("/elsewhere/lib/state/state.ts", CWD),
        "../elsewhere/lib/state/state.ts",
    )
})

test("metricPercent treats metrics without measurable units as satisfied", () => {
    assert.deepEqual(metricPercent(metric(3, 4)), { total: 4, covered: 3, percent: 75 })
    assert.deepEqual(metricPercent(metric(0, 0)), { total: 0, covered: 0, percent: 100 })
    assert.deepEqual(metricPercent(undefined), { total: 0, covered: 0, percent: 100 })
    assert.deepEqual(metricPercent({ total: "Unknown", covered: 0 }), {
        total: 0,
        covered: 0,
        percent: 100,
    })
})

test("selectFiles deduplicates, sorts, and records unmatched patterns", () => {
    const summary = coverageSummary({
        "lib/state/state.ts": {},
        "lib/state/utils.ts": {},
        "lib/auth.ts": {},
    })
    const selected = selectFiles(
        summary,
        ["lib/state/**", "lib/auth.ts", "lib/state/*.ts", "lib/missing/**"],
        CWD,
    )
    assert.deepEqual(
        selected.selected.map((entry: any) => entry.file),
        ["lib/auth.ts", "lib/state/state.ts", "lib/state/utils.ts"],
    )
    assert.deepEqual(selected.unmatched, ["lib/missing/**"])
})

test("checkCoverage passes when every selected file is fully covered", () => {
    const result = checkCoverage(
        coverageSummary({ "lib/state/state.ts": {} }),
        ["lib/state/**"],
        CWD,
    )
    assert.equal(result.ok, true)
    assert.equal(result.violations.length, 0)
    assert.deepEqual(result.unmatched, [])
})

test("checkCoverage reports every metric below 100 percent", () => {
    const summary = coverageSummary({
        "lib/state/state.ts": {
            lines: [9, 10],
            branches: [1, 2],
            functions: [1, 2],
            statements: [9, 10],
        },
        "lib/state/utils.ts": {},
    })
    const result = checkCoverage(summary, ["lib/state/**"], CWD)
    assert.equal(result.ok, false)
    assert.deepEqual(
        result.violations.map((violation: any) => violation.metric),
        METRICS,
    )
    assert.equal(
        result.violations.every((violation: any) => violation.file === "lib/state/state.ts"),
        true,
    )
})

test("checkCoverage fails when a pattern matches no file", () => {
    const result = checkCoverage(
        coverageSummary({ "lib/state/state.ts": {} }),
        ["lib/empty/**"],
        CWD,
    )
    assert.equal(result.ok, false)
    assert.deepEqual(result.unmatched, ["lib/empty/**"])
    assert.equal(result.selected.length, 0)
})

test("checkCoverage only gates files selected by the supplied patterns", () => {
    const summary = coverageSummary({
        "lib/state/state.ts": { lines: [5, 10] },
        "lib/auth.ts": {},
    })
    const result = checkCoverage(summary, ["lib/auth.ts"], CWD)
    assert.equal(result.ok, true)
    assert.deepEqual(result.violations, [])
})

test("checkCoverage ignores metrics with zero total units", () => {
    const summary = coverageSummary({
        "lib/state/state.ts": { branches: [0, 0] },
    })
    const result = checkCoverage(summary, ["lib/state/**"], CWD)
    assert.equal(result.ok, true)
})

test("checkCoverage fails when the summary has no files", () => {
    const result = checkCoverage({ total: fileCoverage() }, ["**"], CWD)
    assert.equal(result.ok, false)
    assert.equal(result.selected.length, 0)
    assert.deepEqual(result.unmatched, [])
})

test("formatReport renders offending rows", () => {
    const summary = coverageSummary({
        "lib/state/state.ts": { lines: [9, 10], branches: [1, 2] },
    })
    const result = checkCoverage(summary, ["lib/state/**"], CWD)
    const report = formatReport(result, ["lib/state/**"])
    assert.match(report, /1 of 1 selected file\(s\) below 100% coverage/)
    assert.match(report, /lib\/state\/state\.ts: lines 90\.00%, branches 50\.00%/)
    assert.match(report, /functions 100\.00%, statements 100\.00%/)
})

test("formatReport summarizes a passing run", () => {
    const result = checkCoverage(coverageSummary({ "lib/auth.ts": {} }), ["lib/auth.ts"], CWD)
    assert.equal(
        formatReport(result, ["lib/auth.ts"]),
        "coverage:check: 1 file(s) at 100% coverage (lib/auth.ts)",
    )
})

test("formatReport explains empty and unmatched selections", () => {
    const empty = checkCoverage({ total: fileCoverage() }, ["**"], CWD)
    assert.match(formatReport(empty), /no coverage files selected/)
    assert.match(formatReport(empty), /run `npm run test:coverage`/)

    const unmatched = checkCoverage(coverageSummary({ "lib/auth.ts": {} }), ["lib/state/**"], CWD)
    const report = formatReport(unmatched, ["lib/state/**"])
    assert.match(report, /no coverage file matched: lib\/state\/\*\*/)
    assert.doesNotMatch(report, /at 100% coverage/)
    assert.doesNotMatch(report, /run `npm run test:coverage`/)
})

test("runCoverageCheck exits 0 and logs a passing report", () => {
    const sink = capture()
    const summary = coverageSummary({ "lib/state/state.ts": {} })
    const exitCode = runCoverageCheck(["lib/state/**"], {
        cwd: CWD,
        readFile: ((path: any, encoding: any) => {
            assert.equal(path, `${CWD}/${SUMMARY_PATH}`)
            assert.equal(encoding, "utf8")
            return JSON.stringify(summary)
        }) as any,
        log: sink.log,
        error: sink.error,
    })
    assert.equal(exitCode, 0)
    assert.equal(sink.lines.length, 1)
    assert.match(sink.lines[0], /1 file\(s\) at 100% coverage/)
})

test("runCoverageCheck defaults to every file in the summary", () => {
    const sink = capture()
    const summary = coverageSummary({ "lib/auth.ts": {}, "index.ts": {} })
    const exitCode = runCoverageCheck([], {
        cwd: CWD,
        readFile: (() => JSON.stringify(summary)) as any,
        log: sink.log,
        error: sink.error,
    })
    assert.equal(exitCode, 0)
    assert.match(sink.lines[0], /2 file\(s\) at 100% coverage/)
})

test("runCoverageCheck exits 1 and prints failing rows", () => {
    const sink = capture()
    const summary = coverageSummary({ "lib/state/state.ts": { functions: [1, 2] } })
    const exitCode = runCoverageCheck(["lib/state/**"], {
        cwd: CWD,
        readFile: (() => JSON.stringify(summary)) as any,
        log: sink.log,
        error: sink.error,
    })
    assert.equal(exitCode, 1)
    assert.match(sink.lines[0], /lib\/state\/state\.ts/)
    assert.match(sink.lines[0], /functions 50\.00%/)
})

test("runCoverageCheck reports a missing summary file", () => {
    const sink = capture()
    const exitCode = runCoverageCheck([], {
        cwd: CWD,
        readFile: () => {
            throw new Error("ENOENT: no such file or directory")
        },
        log: sink.log,
        error: sink.error,
    })
    assert.equal(exitCode, 1)
    assert.match(sink.lines[0], /cannot read coverage\/coverage-summary\.json: ENOENT/)
    assert.match(sink.lines[1], /run `npm run test:coverage` first/)
})

test("runCoverageCheck rejects JSON that is not a summary object", () => {
    const sink = capture()
    const exitCode = runCoverageCheck([], {
        cwd: CWD,
        readFile: (() => "[]") as any,
        log: sink.log,
        error: sink.error,
    })
    assert.equal(exitCode, 1)
    assert.match(sink.lines[0], /is not a coverage summary object/)
})

test("runCoverageCheck rejects invalid JSON", () => {
    const sink = capture()
    const exitCode = runCoverageCheck([], {
        cwd: CWD,
        readFile: (() => "not json") as any,
        log: sink.log,
        error: sink.error,
    })
    assert.equal(exitCode, 1)
    assert.match(sink.lines[0], /cannot read coverage\/coverage-summary\.json/)
})

test("isEntryPoint detects direct execution only", () => {
    const script = fileURLToPath(new URL("../scripts/coverage-check.mjs", import.meta.url))
    assert.equal(isEntryPoint(script), true)
    assert.equal(isEntryPoint(""), false)
    assert.equal(isEntryPoint(undefined), false)
    assert.equal(isEntryPoint("/repo/scripts/other.mjs"), false)
})
