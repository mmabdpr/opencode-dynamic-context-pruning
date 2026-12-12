#!/usr/bin/env node
/**
 * Per-module coverage gate.
 *
 * Reads the Istanbul JSON summary written by `c8` (`coverage/coverage-summary.json`)
 * and fails when any file matched by the supplied glob patterns is below 100%
 * line, branch, function, or statement coverage. With no patterns, every file in
 * the summary is checked.
 *
 * Usage:
 *   node scripts/coverage-check.mjs 'lib/state/**'
 *   npm run coverage:check -- 'lib/state/**' 'lib/compress/**'
 */
import { readFileSync } from "node:fs"
import { isAbsolute, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"

export const METRICS = ["lines", "branches", "functions", "statements"]
export const REQUIRED_PERCENT = 100
export const SUMMARY_PATH = "coverage/coverage-summary.json"

const REGEX_SPECIAL = /[.+^${}()|[\]\\]/g

function toPosix(value) {
    return value.split(sep).join("/")
}

/**
 * Convert a coverage-summary key into a repository-relative POSIX path.
 */
export function normalizePath(filePath, cwd) {
    const normalized = toPosix(filePath)
    if (!isAbsolute(normalized)) {
        return normalized.replace(/^\.\//, "")
    }
    return toPosix(relative(cwd, normalized))
}

/**
 * Translate a glob pattern (supporting `*`, `**`, and `?`) into a RegExp that
 * matches repository-relative POSIX paths.
 */
export function globToRegExp(pattern) {
    const glob = toPosix(pattern)
    let source = "^"
    for (let index = 0; index < glob.length; index++) {
        const char = glob[index]
        if (char === "*") {
            if (glob[index + 1] === "*") {
                index++
                if (glob[index + 1] === "/") {
                    index++
                    source += "(?:[^/]+/)*"
                } else {
                    source += ".*"
                }
                continue
            }
            source += "[^/]*"
            continue
        }
        if (char === "?") {
            source += "[^/]"
            continue
        }
        source += char.replace(REGEX_SPECIAL, "\\$&")
    }
    return new RegExp(`${source}$`)
}

/**
 * Normalize one Istanbul metric counter. A metric with no measurable units is
 * treated as satisfied rather than as a failure.
 */
export function metricPercent(metric) {
    const total = Number(metric?.total ?? 0)
    const covered = Number(metric?.covered ?? 0)
    if (!Number.isFinite(total) || total <= 0) {
        return { total: 0, covered: 0, percent: REQUIRED_PERCENT }
    }
    return { total, covered, percent: (covered / total) * 100 }
}

/**
 * Select every coverage-summary entry matched by at least one pattern.
 */
export function selectFiles(summary, patterns, cwd = process.cwd()) {
    const entries = Object.entries(summary)
        .filter(([key]) => key !== "total")
        .map(([key, metrics]) => ({ file: normalizePath(key, cwd), metrics }))
    const selected = new Map()
    const unmatched = []
    if (entries.length === 0) {
        return { selected: [], unmatched }
    }
    for (const pattern of patterns) {
        const matcher = globToRegExp(pattern)
        const matches = entries.filter((entry) => matcher.test(entry.file))
        if (matches.length === 0) {
            unmatched.push(pattern)
        }
        for (const match of matches) {
            selected.set(match.file, match)
        }
    }
    return {
        selected: [...selected.values()].sort((left, right) => left.file.localeCompare(right.file)),
        unmatched,
    }
}

/**
 * Evaluate 100% line/branch/function/statement coverage for the selected files.
 */
export function checkCoverage(summary, patterns = ["**"], cwd = process.cwd()) {
    const { selected, unmatched } = selectFiles(summary, patterns, cwd)
    const violations = []
    for (const entry of selected) {
        for (const metric of METRICS) {
            const stats = metricPercent(entry.metrics?.[metric])
            if (stats.total > 0 && stats.covered < stats.total) {
                violations.push({ file: entry.file, metric, ...stats })
            }
        }
    }
    return {
        ok: selected.length > 0 && unmatched.length === 0 && violations.length === 0,
        selected,
        unmatched,
        violations,
    }
}

function formatMetric(metric, metrics) {
    return `${metric} ${metricPercent(metrics?.[metric]).percent.toFixed(2)}%`
}

/**
 * Render a human-readable gate report, printing every offending file row.
 */
export function formatReport(result, patterns = ["**"]) {
    const lines = []
    if (result.unmatched.length > 0) {
        lines.push(`coverage:check: no coverage file matched: ${result.unmatched.join(", ")}`)
    }
    if (result.selected.length === 0) {
        if (result.unmatched.length === 0) {
            lines.push("coverage:check: no coverage files selected")
            lines.push(
                "coverage:check: run `npm run test:coverage` to generate coverage/coverage-summary.json first.",
            )
        }
        return lines.join("\n")
    }
    if (result.violations.length > 0) {
        const files = [...new Set(result.violations.map((violation) => violation.file))]
        lines.push(
            `coverage:check: ${files.length} of ${result.selected.length} selected file(s) below 100% coverage:`,
        )
        for (const file of files) {
            const entry = result.selected.find((candidate) => candidate.file === file)
            lines.push(
                `  ${file}: ${METRICS.map((metric) => formatMetric(metric, entry?.metrics)).join(", ")}`,
            )
        }
        return lines.join("\n")
    }
    if (result.unmatched.length > 0) {
        return lines.join("\n")
    }
    lines.push(
        `coverage:check: ${result.selected.length} file(s) at 100% coverage (${patterns.join(", ")})`,
    )
    return lines.join("\n")
}

/**
 * CLI entry point. Returns the process exit code so it can be unit tested with
 * injected filesystem, cwd, and log sinks.
 */
export function runCoverageCheck(
    argv = [],
    { cwd = process.cwd(), readFile = readFileSync, log = console.log, error = console.error } = {},
) {
    const patterns = argv.length > 0 ? argv : ["**"]
    const summaryPath = resolve(cwd, SUMMARY_PATH)
    let summary
    try {
        summary = JSON.parse(readFile(summaryPath, "utf8"))
    } catch (cause) {
        error(`coverage:check: cannot read ${SUMMARY_PATH}: ${cause.message}`)
        error("coverage:check: run `npm run test:coverage` first.")
        return 1
    }
    if (!summary || typeof summary !== "object" || Array.isArray(summary)) {
        error(`coverage:check: ${SUMMARY_PATH} is not a coverage summary object`)
        return 1
    }
    const result = checkCoverage(summary, patterns, cwd)
    const report = formatReport(result, patterns)
    if (result.ok) {
        log(report)
    } else {
        error(report)
    }
    return result.ok ? 0 : 1
}

/**
 * Detect whether this module was executed directly rather than imported.
 */
export function isEntryPoint(argv1, moduleUrl = import.meta.url) {
    if (!argv1) {
        return false
    }
    return resolve(argv1) === resolve(fileURLToPath(moduleUrl))
}

if (isEntryPoint(process.argv[1])) {
    process.exitCode = runCoverageCheck(process.argv.slice(2))
}
