import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { parse as parseJsonc } from "jsonc-parser"
import {
    DEFAULT_LOGGING_CONFIG,
    type ConfigContext,
    type ConfigOptions,
    getConfig,
    getInvalidConfigKeys,
    resolveConfigOptions,
    resolveLoggingConfig,
    validateConfigTypes,
} from "../lib/config"

interface FakeState {
    env: Record<string, string | undefined>
    homeDir: string
    files: Map<string, string>
    dirs: Set<string>
    mkdirs: string[]
    writes: Array<{ path: string; content: string }>
    schedules: number[]
    toasts: unknown[]
}

function createState(
    overrides: {
        env?: Record<string, string | undefined>
        homeDir?: string
        files?: Record<string, string>
        dirs?: string[]
    } = {},
): FakeState {
    return {
        env: overrides.env ?? { XDG_CONFIG_HOME: "/xdg" },
        homeDir: overrides.homeDir ?? "/home/tester",
        files: new Map(Object.entries(overrides.files ?? {})),
        dirs: new Set(overrides.dirs ?? []),
        mkdirs: [],
        writes: [],
        schedules: [],
        toasts: [],
    }
}

function buildOptions(state: FakeState, overrides: ConfigOptions = {}): ConfigOptions {
    return {
        env: state.env,
        homeDir: state.homeDir,
        readFile: (path) => {
            const content = state.files.get(path)
            if (content === undefined) {
                throw new Error(`ENOENT: ${path}`)
            }
            return content
        },
        writeFile: (path, content) => {
            state.files.set(path, content)
            state.writes.push({ path, content })
        },
        exists: (path) => state.files.has(path) || state.dirs.has(path),
        stat: (path) => ({ isDirectory: () => state.dirs.has(path) }),
        mkdir: (path) => {
            state.mkdirs.push(path)
            state.dirs.add(path)
        },
        schedule: (callback, delay) => {
            state.schedules.push(delay)
            callback()
        },
        ...overrides,
    }
}

function buildContext(
    state: FakeState,
    directory = "/repo",
    showToast?: (input: unknown) => unknown,
): ConfigContext {
    return {
        directory,
        client: {
            tui: {
                showToast:
                    showToast ??
                    ((input: unknown) => {
                        state.toasts.push(input)
                    }),
            },
        },
    }
}

test("valid config keys include nested sections without flagging model maps", () => {
    assert.deepEqual(
        getInvalidConfigKeys({
            $schema: "x",
            enabled: true,
            turnProtection: { enabled: true, turns: 4 },
            commands: { enabled: true, protectedTools: ["a"] },
            experimental: { allowSubAgents: true, customPrompts: false },
            compress: {
                mode: "range",
                modelMaxLimits: { "openai/gpt": 100, "x/y": "50%" },
                modelMinLimits: { "a/b": 100 },
            },
            strategies: {
                deduplication: { enabled: true, protectedTools: [] },
                purgeErrors: { turns: 2 },
            },
        }),
        [],
    )
})

test("unknown keys are reported at every nesting level", () => {
    assert.deepEqual(
        getInvalidConfigKeys({
            nope: 1,
            compress: { bad: 2, modelMaxLimits: { "x/y": 1 } },
            strategies: { deduplication: { mystery: true } },
        }),
        ["nope", "compress.bad", "strategies.deduplication.mystery"],
    )
})

test("array values are not traversed for nested keys", () => {
    assert.deepEqual(
        getInvalidConfigKeys({
            protectedFilePatterns: [{ nested: true }],
            commands: { protectedTools: ["a"] },
        }),
        [],
    )
})

function expectTypeError(config: Record<string, any>, key: string): void {
    const errors = validateConfigTypes(config)
    assert.ok(
        errors.some((error) => error.key === key),
        `expected an error for ${key}, got ${JSON.stringify(errors)}`,
    )
}

test("a full valid config produces no type errors", () => {
    assert.deepEqual(
        validateConfigTypes({
            enabled: true,
            autoUpdate: false,
            debug: true,
            pruneNotification: "off",
            pruneNotificationType: "toast",
            protectedFilePatterns: ["**/*.lock"],
            turnProtection: { enabled: true, turns: 1 },
            experimental: { allowSubAgents: true, customPrompts: true },
            commands: { enabled: true, protectedTools: ["a"] },
            manualMode: { enabled: true, automaticStrategies: false },
            compress: {
                mode: "message",
                permission: "ask",
                showCompression: true,
                summaryBuffer: false,
                maxContextLimit: 1000,
                minContextLimit: "50%",
                modelMaxLimits: { "a/b": 1, "c/d": "25%" },
                modelMinLimits: { "e/f": 2 },
                nudgeFrequency: 4,
                iterationNudgeThreshold: 2,
                nudgeForce: "strong",
                protectedTools: ["a"],
                protectTags: true,
                protectUserMessages: true,
                outOfBand: "always",
                outOfBandChunkTokens: 1,
                outOfBandMaxChunks: 1,
                outOfBandAgent: "agent",
            },
            strategies: {
                deduplication: { enabled: false, protectedTools: ["a"] },
                purgeErrors: { enabled: false, turns: 1, protectedTools: ["a"] },
            },
        }),
        [],
    )
})

test("scalar section types are validated", () => {
    expectTypeError({ enabled: "yes" }, "enabled")
    expectTypeError({ autoUpdate: 1 }, "autoUpdate")
    expectTypeError({ debug: "no" }, "debug")
    expectTypeError({ pruneNotification: "loud" }, "pruneNotification")
    expectTypeError({ pruneNotificationType: "email" }, "pruneNotificationType")
})

test("protectedFilePatterns must be a string array", () => {
    expectTypeError({ protectedFilePatterns: "**/*.lock" }, "protectedFilePatterns")
    expectTypeError({ protectedFilePatterns: ["ok", 3] }, "protectedFilePatterns")
})

test("turnProtection validates booleans and positive turns", () => {
    expectTypeError({ turnProtection: { enabled: "yes" } }, "turnProtection.enabled")
    expectTypeError({ turnProtection: { turns: "4" } }, "turnProtection.turns")
    expectTypeError({ turnProtection: { turns: 0 } }, "turnProtection.turns")
    assert.deepEqual(validateConfigTypes({ turnProtection: {} }), [])
})

test("experimental must be an object with boolean flags", () => {
    expectTypeError({ experimental: "yes" }, "experimental")
    expectTypeError({ experimental: null }, "experimental")
    expectTypeError({ experimental: [] }, "experimental")
    expectTypeError({ experimental: { allowSubAgents: "yes" } }, "experimental.allowSubAgents")
    expectTypeError({ experimental: { customPrompts: "yes" } }, "experimental.customPrompts")
    assert.deepEqual(validateConfigTypes({ experimental: {} }), [])
})

test("commands must be an object with a boolean and array", () => {
    expectTypeError({ commands: "yes" }, "commands")
    expectTypeError({ commands: null }, "commands")
    expectTypeError({ commands: [] }, "commands")
    expectTypeError({ commands: { enabled: "yes" } }, "commands.enabled")
    expectTypeError({ commands: { protectedTools: "task" } }, "commands.protectedTools")
    assert.deepEqual(validateConfigTypes({ commands: {} }), [])
})

test("manualMode must be an object with boolean flags", () => {
    expectTypeError({ manualMode: "yes" }, "manualMode")
    expectTypeError({ manualMode: null }, "manualMode")
    expectTypeError({ manualMode: [] }, "manualMode")
    expectTypeError({ manualMode: { enabled: "yes" } }, "manualMode.enabled")
    expectTypeError(
        { manualMode: { automaticStrategies: "yes" } },
        "manualMode.automaticStrategies",
    )
    assert.deepEqual(validateConfigTypes({ manualMode: {} }), [])
})

test("compress must be an object", () => {
    expectTypeError({ compress: "yes" }, "compress")
    expectTypeError({ compress: null }, "compress")
    expectTypeError({ compress: [] }, "compress")
})

test("compress enum and boolean options are validated", () => {
    expectTypeError({ compress: { mode: "auto" } }, "compress.mode")
    expectTypeError({ compress: { summaryBuffer: "yes" } }, "compress.summaryBuffer")
    expectTypeError({ compress: { nudgeForce: "loud" } }, "compress.nudgeForce")
    expectTypeError({ compress: { protectedTools: "task" } }, "compress.protectedTools")
    expectTypeError({ compress: { protectTags: "yes" } }, "compress.protectTags")
    expectTypeError({ compress: { protectUserMessages: "yes" } }, "compress.protectUserMessages")
    expectTypeError({ compress: { showCompression: "yes" } }, "compress.showCompression")
    expectTypeError({ compress: { permission: "maybe" } }, "compress.permission")
    expectTypeError({ compress: { outOfBand: "sometimes" } }, "compress.outOfBand")
    expectTypeError({ compress: { outOfBandAgent: 5 } }, "compress.outOfBandAgent")
    assert.deepEqual(
        validateConfigTypes({
            compress: {
                mode: "range",
                summaryBuffer: true,
                nudgeForce: "soft",
                protectTags: false,
                protectUserMessages: false,
                showCompression: false,
                permission: "deny",
                outOfBand: "off",
                outOfBandAgent: "agent",
            },
        }),
        [],
    )
})

test("compress numeric nudge settings are validated and clamped warnings reported", () => {
    expectTypeError({ compress: { nudgeFrequency: "5" } }, "compress.nudgeFrequency")
    expectTypeError({ compress: { nudgeFrequency: 0 } }, "compress.nudgeFrequency")
    expectTypeError(
        { compress: { iterationNudgeThreshold: "15" } },
        "compress.iterationNudgeThreshold",
    )
    expectTypeError(
        { compress: { iterationNudgeThreshold: 0 } },
        "compress.iterationNudgeThreshold",
    )
})

test("compress context limits accept numbers and percent strings only", () => {
    expectTypeError({ compress: { maxContextLimit: true } }, "compress.maxContextLimit")
    expectTypeError({ compress: { minContextLimit: "lots" } }, "compress.minContextLimit")
    assert.deepEqual(
        validateConfigTypes({ compress: { maxContextLimit: "80%", minContextLimit: 500 } }),
        [],
    )
})

test("compress model limit maps are validated entry by entry", () => {
    expectTypeError({ compress: { modelMaxLimits: "100" } }, "compress.modelMaxLimits")
    expectTypeError({ compress: { modelMinLimits: [] } }, "compress.modelMinLimits")
    expectTypeError(
        { compress: { modelMaxLimits: { "a/b": "half" } } },
        "compress.modelMaxLimits.a/b",
    )
    expectTypeError(
        { compress: { modelMinLimits: { "a/b": false } } },
        "compress.modelMinLimits.a/b",
    )
    assert.deepEqual(
        validateConfigTypes({
            compress: {
                modelMaxLimits: { "a/b": 1, "c/d": "25%" },
                modelMinLimits: { "e/f": 2 },
            },
        }),
        [],
    )
})

test("compress out-of-band chunk settings must be positive integers", () => {
    expectTypeError({ compress: { outOfBandChunkTokens: 0 } }, "compress.outOfBandChunkTokens")
    expectTypeError({ compress: { outOfBandChunkTokens: 1.5 } }, "compress.outOfBandChunkTokens")
    expectTypeError({ compress: { outOfBandMaxChunks: "4" } }, "compress.outOfBandMaxChunks")
})

test("strategy settings are validated", () => {
    assert.deepEqual(validateConfigTypes({ strategies: {} }), [])
    expectTypeError(
        { strategies: { deduplication: { enabled: "yes" } } },
        "strategies.deduplication.enabled",
    )
    expectTypeError(
        { strategies: { deduplication: { protectedTools: "a" } } },
        "strategies.deduplication.protectedTools",
    )
    expectTypeError(
        { strategies: { purgeErrors: { enabled: "yes" } } },
        "strategies.purgeErrors.enabled",
    )
    expectTypeError({ strategies: { purgeErrors: { turns: "4" } } }, "strategies.purgeErrors.turns")
    expectTypeError({ strategies: { purgeErrors: { turns: 0 } } }, "strategies.purgeErrors.turns")
    expectTypeError(
        { strategies: { purgeErrors: { protectedTools: "a" } } },
        "strategies.purgeErrors.protectedTools",
    )
})

test("getConfig creates the default global config and then loads it", () => {
    const state = createState()
    const context = buildContext(state)

    const first = getConfig(context, buildOptions(state))

    assert.equal(first.enabled, true)
    assert.equal(state.dirs.has("/xdg/opencode"), true)
    assert.equal(state.writes.length, 1)
    assert.equal(state.writes[0]!.path, "/xdg/opencode/dcp.jsonc")
    assert.deepEqual(JSON.parse(state.writes[0]!.content), {
        $schema:
            "https://raw.githubusercontent.com/mmabdpr/opencode-dynamic-context-pruning/main/dcp.schema.json",
    })

    const second = getConfig(context, buildOptions(state))
    assert.equal(second.enabled, true)
})

test("getConfig writes the default config when the global config dir already exists", () => {
    const state = createState({ dirs: ["/xdg/opencode"] })

    const config = getConfig(buildContext(state), buildOptions(state))

    assert.equal(config.enabled, true)
    assert.deepEqual(state.mkdirs, [])
    assert.equal(state.writes.length, 1)
    assert.equal(state.writes[0]!.path, "/xdg/opencode/dcp.jsonc")
    assert.match(state.writes[0]!.content, /"\$schema"/)
})

test("config files may use jsonc comments and trailing commas", () => {
    const source = `{
        // Keep the defaults except for the overrides below.
        "debug": true,
        "compress": { "permission": "allow", },
    }`
    const state = createState({ files: { "/xdg/opencode/dcp.jsonc": source } })
    const parses: Array<{ text: string; allowTrailingComma: boolean }> = []
    const options = buildOptions(state, {
        parseJson: (text, errors, parseOptions) => {
            parses.push({ text, allowTrailingComma: parseOptions.allowTrailingComma })
            return parseJsonc(text, errors, parseOptions)
        },
    })

    const config = getConfig(buildContext(state), options)

    assert.equal(config.debug, true)
    assert.equal(config.compress.permission, "allow")
    assert.equal(parses.length, 1)
    assert.equal(parses[0]!.text, source)
    assert.equal(parses[0]!.allowTrailingComma, true)
})

test("getConfig merges a full global override", () => {
    const fullOverride = {
        enabled: false,
        autoUpdate: false,
        debug: true,
        pruneNotification: "minimal",
        pruneNotificationType: "toast",
        commands: { enabled: false, protectedTools: ["bash"] },
        manualMode: { enabled: true, automaticStrategies: false },
        turnProtection: { enabled: true, turns: 7 },
        experimental: { allowSubAgents: true, customPrompts: true },
        protectedFilePatterns: ["**/*.lock"],
        compress: {
            mode: "message",
            permission: "ask",
            showCompression: true,
            summaryBuffer: false,
            maxContextLimit: "80%",
            minContextLimit: 1000,
            modelMaxLimits: { "openai/gpt": 500, "x/y": "50%" },
            modelMinLimits: { "a/b": 100 },
            nudgeFrequency: 2,
            iterationNudgeThreshold: 3,
            nudgeForce: "strong",
            protectedTools: ["bash"],
            protectTags: true,
            protectUserMessages: true,
            outOfBand: "always",
            outOfBandChunkTokens: 123,
            outOfBandMaxChunks: 4,
            outOfBandAgent: "agent-x",
        },
        strategies: {
            deduplication: { enabled: false, protectedTools: ["grep"] },
            purgeErrors: { enabled: false, turns: 2, protectedTools: ["read"] },
        },
    }
    const state = createState({
        files: { "/xdg/opencode/dcp.json": JSON.stringify(fullOverride) },
    })

    const config = getConfig(buildContext(state), buildOptions(state))

    assert.equal(config.enabled, false)
    assert.equal(config.autoUpdate, false)
    assert.equal(config.debug, true)
    assert.equal(config.pruneNotification, "minimal")
    assert.equal(config.pruneNotificationType, "toast")
    assert.deepEqual(config.commands, {
        enabled: false,
        protectedTools: [...config.commands.protectedTools],
    })
    assert.equal(config.commands.protectedTools.includes("bash"), true)
    assert.equal(config.commands.protectedTools.includes("task"), true)
    assert.deepEqual(config.manualMode, { enabled: true, automaticStrategies: false })
    assert.deepEqual(config.turnProtection, { enabled: true, turns: 7 })
    assert.deepEqual(config.experimental, { allowSubAgents: true, customPrompts: true })
    assert.deepEqual(config.protectedFilePatterns, ["**/*.lock"])
    assert.equal(config.compress.mode, "message")
    assert.equal(config.compress.permission, "ask")
    assert.equal(config.compress.showCompression, true)
    assert.equal(config.compress.summaryBuffer, false)
    assert.equal(config.compress.maxContextLimit, "80%")
    assert.equal(config.compress.minContextLimit, 1000)
    assert.deepEqual(config.compress.modelMaxLimits, { "openai/gpt": 500, "x/y": "50%" })
    assert.deepEqual(config.compress.modelMinLimits, { "a/b": 100 })
    assert.equal(config.compress.nudgeFrequency, 2)
    assert.equal(config.compress.iterationNudgeThreshold, 3)
    assert.equal(config.compress.nudgeForce, "strong")
    assert.equal(config.compress.protectTags, true)
    assert.equal(config.compress.protectUserMessages, true)
    assert.equal(config.compress.outOfBand, "always")
    assert.equal(config.compress.outOfBandChunkTokens, 123)
    assert.equal(config.compress.outOfBandMaxChunks, 4)
    assert.equal(config.compress.outOfBandAgent, "agent-x")
    assert.deepEqual(config.strategies.deduplication, {
        enabled: false,
        protectedTools: ["grep"],
    })
    assert.deepEqual(config.strategies.purgeErrors, {
        enabled: false,
        turns: 2,
        protectedTools: ["read"],
    })
})

test("empty layers keep defaults and preserve nested override fallbacks", () => {
    const state = createState({
        files: {
            "/xdg/opencode/dcp.jsonc": JSON.stringify({
                commands: {},
                manualMode: {},
                turnProtection: {},
                experimental: {},
                compress: {},
                strategies: { deduplication: {}, purgeErrors: {} },
            }),
        },
    })

    const config = getConfig(buildContext(state), buildOptions(state))

    assert.equal(config.commands.enabled, true)
    assert.deepEqual(config.manualMode, { enabled: false, automaticStrategies: true })
    assert.deepEqual(config.turnProtection, { enabled: false, turns: 4 })
    assert.deepEqual(config.experimental, { allowSubAgents: false, customPrompts: false })
    assert.equal(config.compress.mode, "range")
    assert.equal(config.compress.permission, "allow")
    assert.deepEqual(config.strategies.deduplication, { enabled: true, protectedTools: [] })
    assert.deepEqual(config.strategies.purgeErrors, {
        enabled: true,
        turns: 4,
        protectedTools: [],
    })
})

test("partial nested overrides only replace supplied fields", () => {
    const state = createState({
        files: {
            "/xdg/opencode/dcp.jsonc": JSON.stringify({
                turnProtection: { enabled: true },
                compress: { protectedTools: ["custom"], nudgeFrequency: 2 },
                strategies: {
                    deduplication: { protectedTools: ["x", "x"] },
                    purgeErrors: { enabled: false },
                },
            }),
        },
    })

    const config = getConfig(buildContext(state), buildOptions(state))

    assert.deepEqual(config.turnProtection, { enabled: true, turns: 4 })
    assert.equal(config.compress.nudgeFrequency, 2)
    assert.equal(config.compress.nudgeForce, "soft")
    assert.equal(config.compress.protectedTools.includes("custom"), true)
    assert.equal(config.compress.protectedTools.includes("task"), true)
    assert.deepEqual(config.strategies.deduplication, {
        enabled: true,
        protectedTools: ["x"],
    })
    assert.equal(config.strategies.purgeErrors.enabled, false)
    assert.equal(config.strategies.purgeErrors.turns, 4)
})

test("multi-source precedence applies global, configDir, then project layers", () => {
    const state = createState({
        env: { XDG_CONFIG_HOME: "/xdg", OPENCODE_CONFIG_DIR: "/cfg" },
        files: {
            // A file named .opencode exists below the project directory but is
            // not a directory, so discovery keeps walking upwards.
            "/repo/sub/.opencode": "not a directory",
            "/xdg/opencode/dcp.jsonc": JSON.stringify({
                enabled: false,
                compress: { permission: "ask", protectedTools: ["global"] },
                protectedFilePatterns: ["global"],
            }),
            "/cfg/dcp.json": JSON.stringify({
                enabled: true,
                compress: { permission: "deny", protectedTools: ["configDir"] },
                protectedFilePatterns: ["configDir"],
            }),
            "/repo/.opencode/dcp.jsonc": JSON.stringify({
                enabled: false,
                compress: { protectedTools: ["project"] },
                protectedFilePatterns: ["global"],
            }),
        },
        dirs: ["/repo/.opencode"],
    })

    const config = getConfig(buildContext(state, "/repo/sub"), buildOptions(state))

    assert.equal(config.enabled, false)
    assert.equal(config.compress.permission, "deny")
    for (const tool of ["global", "configDir", "project", "task"]) {
        assert.equal(config.compress.protectedTools.includes(tool), true, tool)
    }
    assert.deepEqual(config.protectedFilePatterns, ["global", "configDir"])
})

test("jsonc wins over json for each layer", () => {
    const state = createState({
        env: { XDG_CONFIG_HOME: "/xdg", OPENCODE_CONFIG_DIR: "/cfg" },
        files: {
            "/xdg/opencode/dcp.jsonc": `{ "debug": true }`,
            "/xdg/opencode/dcp.json": `{ "debug": false }`,
            "/cfg/dcp.jsonc": `{ "enabled": false }`,
            "/cfg/dcp.json": `{ "enabled": true }`,
            "/repo/.opencode/dcp.jsonc": `{ "autoUpdate": false }`,
            "/repo/.opencode/dcp.json": `{ "autoUpdate": true }`,
        },
        dirs: ["/repo/.opencode"],
    })

    const config = getConfig(buildContext(state), buildOptions(state))

    assert.equal(config.debug, true)
    assert.equal(config.enabled, false)
    assert.equal(config.autoUpdate, false)
})

test("json fallbacks are used when jsonc is absent", () => {
    const state = createState({
        env: { XDG_CONFIG_HOME: "/xdg", OPENCODE_CONFIG_DIR: "/cfg" },
        files: {
            "/xdg/opencode/dcp.json": `{ "debug": true }`,
            "/cfg/dcp.json": `{ "enabled": false }`,
            "/repo/.opencode/dcp.json": `{ "autoUpdate": false }`,
        },
        dirs: ["/repo/.opencode"],
    })

    const config = getConfig(buildContext(state), buildOptions(state))

    assert.equal(config.debug, true)
    assert.equal(config.enabled, false)
    assert.equal(config.autoUpdate, false)
})

test("missing source directories leave defaults untouched", () => {
    const state = createState({
        env: { XDG_CONFIG_HOME: "/xdg", OPENCODE_CONFIG_DIR: "/cfg" },
        files: {},
    })

    const config = getConfig(buildContext(state, "/"), buildOptions(state))

    assert.equal(config.enabled, true)
    assert.equal(config.compress.permission, "allow")
})

test("relative project directory stops when the parent does not change", () => {
    const state = createState()
    const config = getConfig(buildContext(state, "."), buildOptions(state))

    assert.equal(config.enabled, true)
})

test("an .opencode directory without config files keeps defaults", () => {
    const state = createState({ dirs: ["/repo/.opencode"] })

    const config = getConfig(buildContext(state), buildOptions(state))

    assert.equal(config.enabled, true)
})

test("home directory fallback resolves the global config path without XDG", () => {
    const state = createState({
        env: {},
        homeDir: "/home/fallback",
        files: { "/home/fallback/.config/opencode/dcp.json": `{ "enabled": false }` },
    })

    const config = getConfig(buildContext(state), buildOptions(state))

    assert.equal(config.enabled, false)
})

test("empty config files warn and keep the previous values", () => {
    const state = createState({
        files: { "/xdg/opencode/dcp.jsonc": "" },
    })

    const config = getConfig(buildContext(state), buildOptions(state))

    assert.equal(config.enabled, true)
    assert.deepEqual(state.schedules, [7000])
    const toast = state.toasts[0] as any
    assert.equal(toast.body.title, "DCP: Invalid config")
    assert.match(toast.body.message, /Config file is empty or invalid/)
    assert.match(toast.body.message, /Using previous\/default values/)
})

test("parse failures report the parser message", () => {
    const state = createState({
        files: { "/xdg/opencode/dcp.jsonc": "{}" },
    })
    const options = buildOptions(state, {
        parseJson: () => {
            throw new Error("boom")
        },
    })

    const config = getConfig(buildContext(state), options)

    assert.equal(config.enabled, true)
    assert.match((state.toasts[0] as any).body.message, /boom/)
})

test("non-Error parse failures fall back to a generic message", () => {
    const state = createState({
        files: { "/xdg/opencode/dcp.jsonc": "{}" },
    })
    const options = buildOptions(state, {
        parseJson: () => {
            throw "raw failure"
        },
    })

    getConfig(buildContext(state), options)

    assert.match((state.toasts[0] as any).body.message, /Failed to parse config/)
})

test("unreadable config files are skipped silently", () => {
    const state = createState({
        files: { "/xdg/opencode/dcp.jsonc": "{}" },
    })
    const options = buildOptions(state, {
        readFile: () => {
            throw new Error("denied")
        },
    })

    const config = getConfig(buildContext(state), options)

    assert.equal(config.enabled, true)
    assert.deepEqual(state.schedules, [])
})

test("invalid global config reports unknown keys and type errors with truncation", () => {
    const state = createState({
        files: {
            "/xdg/opencode/dcp.jsonc": JSON.stringify({
                bogus1: 1,
                bogus2: 2,
                bogus3: 3,
                bogus4: 4,
                enabled: "yes",
                debug: "yes",
                pruneNotification: "loud",
            }),
        },
    })

    getConfig(buildContext(state), buildOptions(state))

    const toast = state.toasts[0] as any
    assert.equal(toast.body.title, "DCP: config warning")
    assert.match(toast.body.message, /Unknown keys: bogus1, bogus2, bogus3 \(\+1 more\)/)
    assert.match(toast.body.message, /enabled: expected boolean, got string/)
    assert.match(toast.body.message, /debug: expected boolean, got string/)
    assert.match(toast.body.message, /\(\+1 more type errors\)/)
})

test("invalid project config uses the project warning title", () => {
    const state = createState({
        files: {
            "/repo/.opencode/dcp.jsonc": JSON.stringify({ mystery: true }),
        },
        dirs: ["/repo/.opencode"],
    })

    getConfig(buildContext(state), buildOptions(state))

    assert.equal((state.toasts[0] as any).body.title, "DCP: project config warning")
})

test("config warnings swallow toast failures", () => {
    const state = createState({
        files: { "/xdg/opencode/dcp.jsonc": JSON.stringify({ mystery: true }) },
    })
    const context = buildContext(state, "/repo", () => {
        throw new Error("toast unavailable")
    })

    assert.doesNotThrow(() => getConfig(context, buildOptions(state)))
})

test("parse warnings swallow toast failures", () => {
    const state = createState({
        files: { "/xdg/opencode/dcp.jsonc": "" },
    })
    const context = buildContext(state, "/repo", () => {
        throw new Error("toast unavailable")
    })

    assert.doesNotThrow(() => getConfig(context, buildOptions(state)))
})

test("resolveConfigOptions falls back to the production dependencies", () => {
    const deps = resolveConfigOptions({})

    assert.equal(deps.env, process.env)
    assert.equal(deps.homeDir, homedir())
    assert.equal(deps.readFile, readFileSync)
    assert.equal(deps.writeFile, writeFileSync)
    assert.equal(deps.exists, existsSync)
    assert.equal(deps.stat, statSync)
    assert.equal(deps.mkdir, mkdirSync)
    assert.equal(deps.schedule, setTimeout)
    assert.equal(typeof deps.parseJson, "function")
})

test("logging config accepts every documented field and nested key", () => {
    assert.deepEqual(
        getInvalidConfigKeys({
            logging: {
                level: "debug",
                dir: "/var/log/dcp",
                retentionDays: 7,
                maxFileMB: 8,
                maxTotalMB: 128,
                queueMB: 4,
            },
        }),
        [],
    )
    assert.deepEqual(
        validateConfigTypes({
            logging: {
                level: "off",
                dir: null,
                retentionDays: 1,
                maxFileMB: 0.5,
                maxTotalMB: 2,
                queueMB: 1,
            },
        }),
        [],
    )
    assert.deepEqual(validateConfigTypes({ logging: {} }), [])
})

test("invalid logging values report a type error per field", () => {
    const cases: Array<[Record<string, unknown>, string]> = [
        [{ logging: 1 }, "logging"],
        [{ logging: null }, "logging"],
        [{ logging: [] }, "logging"],
        [{ logging: { level: "verbose" } }, "logging.level"],
        [{ logging: { level: null } }, "logging.level"],
        [{ logging: { dir: 42 } }, "logging.dir"],
        [{ logging: { retentionDays: 0 } }, "logging.retentionDays"],
        [{ logging: { retentionDays: "7" } }, "logging.retentionDays"],
        [{ logging: { maxFileMB: -1 } }, "logging.maxFileMB"],
        [{ logging: { maxTotalMB: Number.NaN } }, "logging.maxTotalMB"],
        [{ logging: { queueMB: Number.POSITIVE_INFINITY } }, "logging.queueMB"],
    ]
    for (const [config, key] of cases) {
        expectTypeError(config, key)
    }
})

test("getConfig merges logging fields across layers without touching debug semantics", () => {
    const state = createState({
        env: { XDG_CONFIG_HOME: "/xdg", OPENCODE_CONFIG_DIR: "/cfg" },
        files: {
            "/xdg/opencode/dcp.jsonc": JSON.stringify({
                debug: true,
                logging: { level: "info", dir: "/global-logs", retentionDays: 3, maxFileMB: 2 },
            }),
            "/cfg/dcp.json": JSON.stringify({
                logging: { maxFileMB: 16, maxTotalMB: 64 },
            }),
            "/repo/.opencode/dcp.jsonc": JSON.stringify({
                logging: { level: "error", queueMB: 2 },
            }),
        },
        dirs: ["/repo/.opencode"],
    })

    const config = getConfig(buildContext(state, "/repo"), buildOptions(state))

    assert.equal(config.debug, true)
    assert.deepEqual(config.logging, {
        level: "error",
        dir: "/global-logs",
        retentionDays: 3,
        maxFileMB: 16,
        maxTotalMB: 64,
        queueMB: 2,
    })
})

test("getConfig rejects schema-invalid logging overrides field by field", () => {
    const state = createState({
        env: { XDG_CONFIG_HOME: "/xdg" },
        files: {
            "/xdg/opencode/dcp.jsonc": JSON.stringify({
                logging: {
                    level: "info",
                    dir: "/valid-logs",
                    retentionDays: 3,
                    maxFileMB: 2,
                    maxTotalMB: 64,
                    queueMB: 8,
                },
            }),
            "/repo/.opencode/dcp.jsonc": JSON.stringify({
                logging: {
                    level: "verbose",
                    dir: 42,
                    retentionDays: 0,
                    maxFileMB: "8",
                    maxTotalMB: -1,
                    queueMB: null,
                },
            }),
        },
        dirs: ["/repo/.opencode"],
    })

    const config = getConfig(buildContext(state, "/repo"), buildOptions(state))

    // Every invalid project override is ignored, so the valid global layer wins.
    assert.deepEqual(config.logging, {
        level: "info",
        dir: "/valid-logs",
        retentionDays: 3,
        maxFileMB: 2,
        maxTotalMB: 64,
        queueMB: 8,
    })

    // `dir: null` is schema-valid and must still override a previous layer.
    const nullDir = createState({
        env: { XDG_CONFIG_HOME: "/xdg" },
        files: {
            "/xdg/opencode/dcp.jsonc": JSON.stringify({
                logging: { level: "info", dir: "/valid-logs" },
            }),
            "/repo/.opencode/dcp.jsonc": JSON.stringify({
                logging: { level: "warn", dir: null },
            }),
        },
        dirs: ["/repo/.opencode"],
    })
    const merged = getConfig(buildContext(nullDir, "/repo"), buildOptions(nullDir))
    assert.ok(merged.logging)
    assert.equal(merged.logging.level, "warn")
    assert.equal(merged.logging.dir, null)
})

test("getConfig always supplies the default logging section", () => {
    const state = createState()
    const config = getConfig(buildContext(state), buildOptions(state))
    assert.deepEqual(config.logging, DEFAULT_LOGGING_CONFIG)
})

test("resolveLoggingConfig applies env > logging.level > legacy debug > warn", () => {
    const configured = { ...DEFAULT_LOGGING_CONFIG, level: "info" as const }

    assert.equal(
        resolveLoggingConfig({ debug: false, logging: { ...DEFAULT_LOGGING_CONFIG } }).level,
        "warn",
    )
    assert.equal(
        resolveLoggingConfig({ debug: true, logging: { ...DEFAULT_LOGGING_CONFIG } }).level,
        "debug",
    )
    assert.equal(resolveLoggingConfig({ debug: true, logging: configured }).level, "info")
    assert.equal(
        resolveLoggingConfig({ debug: false, logging: configured }, { DCP_LOG_LEVEL: "off" }).level,
        "off",
    )
    assert.equal(
        resolveLoggingConfig({ debug: false, logging: configured }, { DCP_LOG_LEVEL: " verbose " })
            .level,
        "info",
    )
    assert.equal(
        resolveLoggingConfig(
            { debug: true, logging: { ...DEFAULT_LOGGING_CONFIG } },
            { DCP_LOG_LEVEL: "   " },
        ).level,
        "debug",
    )
    // The logging section is optional for older config literals.
    assert.equal(resolveLoggingConfig({ debug: false }).level, "warn")
    assert.equal(resolveLoggingConfig({ debug: true }).level, "debug")
})

test("resolveLoggingConfig picks the environment directory over config", () => {
    const configured = { ...DEFAULT_LOGGING_CONFIG, dir: "/cfg-logs" }

    assert.equal(
        resolveLoggingConfig({ debug: false, logging: configured }, { DCP_LOG_DIR: " /env-logs " })
            .dir,
        "/env-logs",
    )
    assert.equal(
        resolveLoggingConfig({ debug: false, logging: configured }, { DCP_LOG_DIR: "   " }).dir,
        "/cfg-logs",
    )
    assert.equal(
        resolveLoggingConfig({
            debug: false,
            logging: { ...DEFAULT_LOGGING_CONFIG, dir: "   " },
        }).dir,
        null,
    )
    assert.equal(resolveLoggingConfig({ debug: false }).dir, null)
})

test("resolveLoggingConfig passes retention and size limits through", () => {
    const resolved = resolveLoggingConfig({
        debug: false,
        logging: {
            level: "debug",
            dir: null,
            retentionDays: 1,
            maxFileMB: 2,
            maxTotalMB: 3,
            queueMB: 4,
        },
    })
    assert.deepEqual(resolved, {
        level: "debug",
        dir: null,
        retentionDays: 1,
        maxFileMB: 2,
        maxTotalMB: 3,
        queueMB: 4,
    })
})
