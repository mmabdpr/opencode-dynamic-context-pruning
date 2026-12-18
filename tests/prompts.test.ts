import assert from "node:assert/strict"
import test from "node:test"
import { Logger } from "../lib/logger"
import { buildProtectedToolsExtension } from "../lib/prompts/extensions/system"
import { SYSTEM, systemPrompt } from "../lib/prompts/system"
import {
    PromptStore,
    type PromptStoreEnvironment,
    type PromptStoreFileSystem,
    type PromptStoreOptions,
} from "../lib/prompts/store"

interface FakeFileSystemState {
    files: Map<string, string>
    directories: Set<string>
    throwStat: Set<string>
    throwRead: Set<string>
    failWrite: Set<string>
    failMkdir: boolean
}

function createFakeFileSystem(initial: Partial<FakeFileSystemState> = {}): {
    state: FakeFileSystemState
    fileSystem: PromptStoreFileSystem
} {
    const state: FakeFileSystemState = {
        files: initial.files ?? new Map<string, string>(),
        directories: initial.directories ?? new Set<string>(),
        throwStat: initial.throwStat ?? new Set<string>(),
        throwRead: initial.throwRead ?? new Set<string>(),
        failWrite: initial.failWrite ?? new Set<string>(),
        failMkdir: initial.failMkdir ?? false,
    }

    const fileSystem: PromptStoreFileSystem = {
        existsSync: (path) => state.files.has(path) || state.directories.has(path),
        statSync: (path) => {
            if (state.throwStat.has(path)) {
                throw new Error(`stat failed: ${path}`)
            }
            if (state.directories.has(path)) {
                return { isDirectory: () => true }
            }
            if (state.files.has(path)) {
                return { isDirectory: () => false }
            }
            throw new Error(`missing: ${path}`)
        },
        readFileSync: (path) => {
            if (state.throwRead.has(path)) {
                throw new Error(`read failed: ${path}`)
            }
            const content = state.files.get(path)
            if (content === undefined) {
                throw new Error(`missing: ${path}`)
            }
            return content
        },
        writeFileSync: (path, content) => {
            if (state.failWrite.has(path)) {
                throw new Error(`write failed: ${path}`)
            }
            state.files.set(path, content)
        },
        mkdirSync: (path) => {
            if (state.failMkdir) {
                throw new Error(`mkdir failed: ${path}`)
            }
            state.directories.add(path)
        },
    }

    return { state, fileSystem }
}

function createEnvironment(
    values: Partial<Record<"XDG_CONFIG_HOME" | "OPENCODE_CONFIG_DIR", string | undefined>> = {},
    home = "/home/tester",
): PromptStoreEnvironment {
    return {
        get: (name) => values[name],
        homedir: () => home,
    }
}

const CONFIG_HOME = "/config"
const OPENCODE_CONFIG_DIR = "/configdir"
const WORKSPACE = "/workspace/project/sub"
const DEFAULTS_DIR = `${CONFIG_HOME}/opencode/dcp-prompts/defaults`
const GLOBAL_OVERRIDES_DIR = `${CONFIG_HOME}/opencode/dcp-prompts/overrides`
const CONFIG_DIR_OVERRIDES_DIR = `${OPENCODE_CONFIG_DIR}/dcp-prompts/overrides`
const PROJECT_OVERRIDES_DIR = "/workspace/project/.opencode/dcp-prompts/overrides"

function createStore(
    options: {
        fileSystem?: PromptStoreFileSystem
        environment?: PromptStoreEnvironment
        workingDirectory?: string
        customPromptsEnabled?: boolean
        idFormat?: "xml" | "compact"
        promptOptions?: PromptStoreOptions
    } = {},
) {
    return new PromptStore(
        new Logger(false),
        options.workingDirectory ?? WORKSPACE,
        options.customPromptsEnabled ?? true,
        options.idFormat ?? "xml",
        {
            fileSystem: options.fileSystem,
            environment:
                options.environment ??
                createEnvironment({
                    XDG_CONFIG_HOME: CONFIG_HOME,
                    OPENCODE_CONFIG_DIR: OPENCODE_CONFIG_DIR,
                }),
            ...options.promptOptions,
        },
    )
}

test("prompt store returns bundled prompts without custom prompts enabled", () => {
    const { state, fileSystem } = createFakeFileSystem()
    const store = createStore({ fileSystem, customPromptsEnabled: false })
    const prompts = store.getRuntimePrompts()

    assert.match(prompts.system, /context-constrained environment/)
    assert.match(prompts.system, /`compress_oob`/)
    assert.doesNotMatch(prompts.system, /ONLY tool/)
    assert.match(prompts.compressRange, /Collapse a range/)
    assert.match(prompts.compressMessage, /Collapse selected individual messages/)
    assert.match(prompts.contextLimitNudge, /MAX CONTEXT LIMIT REACHED/)
    assert.match(prompts.turnNudge, /Evaluate the conversation/)
    assert.match(prompts.iterationNudge, /iterating for a while/)
    assert.match(prompts.manualExtension, /Manual mode is enabled/)
    assert.match(prompts.subagentExtension, /subagent environment/)
    assert.equal(state.files.size, 0)
})

test("prompt store writes defaults and README once and skips unchanged files", () => {
    const { state, fileSystem } = createFakeFileSystem()
    createStore({ fileSystem })

    assert.match(state.files.get(`${DEFAULTS_DIR}/system.md`) ?? "", /context-constrained/)
    assert.doesNotMatch(
        state.files.get(`${DEFAULTS_DIR}/system.md`) ?? "",
        /^<dcp-system-reminder>/,
    )
    assert.match(state.files.get(`${DEFAULTS_DIR}/system.md`) ?? "", /^\n*You operate/)
    assert.ok(state.files.get(`${DEFAULTS_DIR}/compress-range.md`)?.includes("Collapse a range"))
    assert.ok(state.files.get(`${DEFAULTS_DIR}/compress-message.md`)?.includes("Collapse selected"))
    assert.ok(state.files.get(`${DEFAULTS_DIR}/context-limit-nudge.md`)?.includes("MAX CONTEXT"))
    assert.ok(
        state.files.get(`${DEFAULTS_DIR}/turn-nudge.md`)?.includes("Evaluate the conversation"),
    )
    assert.ok(
        state.files.get(`${DEFAULTS_DIR}/iteration-nudge.md`)?.includes("iterating for a while"),
    )
    assert.match(state.files.get(`${DEFAULTS_DIR}/README.md`) ?? "", /# DCP Prompt Defaults/)
    assert.match(state.files.get(`${DEFAULTS_DIR}/README.md`) ?? "", /Override precedence/)
    assert.ok(state.directories.has(DEFAULTS_DIR))
    assert.ok(state.directories.has(GLOBAL_OVERRIDES_DIR))

    const writtenFiles = new Map(state.files)
    createStore({ fileSystem })
    assert.deepEqual(state.files, writtenFiles)
})

test("project overrides take precedence over config-dir and global overrides", () => {
    const { state, fileSystem } = createFakeFileSystem({
        directories: new Set(["/workspace/project/.opencode"]),
    })
    createStore({ fileSystem })
    state.files.set(`${PROJECT_OVERRIDES_DIR}/system.md`, "Project override body")
    state.files.set(`${CONFIG_DIR_OVERRIDES_DIR}/system.md`, "Config dir override body")
    state.files.set(`${GLOBAL_OVERRIDES_DIR}/system.md`, "Global override body")

    const prompts = createStore({ fileSystem }).getRuntimePrompts()

    assert.match(prompts.system, /Project override body/)
    assert.doesNotMatch(prompts.system, /Config dir override body/)
    assert.match(prompts.system, /^<dcp-system-reminder>/)
})

test("invalid overrides fall through to the next candidate and ultimately bundled prompts", () => {
    const { state, fileSystem } = createFakeFileSystem({
        directories: new Set(["/workspace/project/.opencode"]),
    })
    createStore({ fileSystem })
    state.files.set(`${PROJECT_OVERRIDES_DIR}/system.md`, "<!-- only a comment -->")
    state.files.set(
        `${CONFIG_DIR_OVERRIDES_DIR}/system.md`,
        "\uFEFFWrapped\r\n\r\n// legacy //\r\n",
    )

    const prompts = createStore({ fileSystem }).getRuntimePrompts()
    assert.match(prompts.system, /Wrapped/)
    assert.doesNotMatch(prompts.system, /legacy/)

    state.files.delete(`${CONFIG_DIR_OVERRIDES_DIR}/system.md`)
    const fallback = createStore({ fileSystem }).getRuntimePrompts()
    assert.match(fallback.system, /context-constrained environment/)
})

test("override normalization strips comments, BOM, CRLF, and conditional sections", () => {
    const { state, fileSystem } = createFakeFileSystem()
    createStore({ fileSystem })
    state.files.set(
        `${GLOBAL_OVERRIDES_DIR}/system.md`,
        [
            "\uFEFF<dcp-system-reminder>",
            "Base system override",
            "",
            "<manual>manual-only text</manual>",
            "<subagent>subagent-only text</subagent>",
            "<!-- html comment -->",
            "</dcp-system-reminder>",
            "",
        ].join("\r\n"),
    )

    const prompts = createStore({ fileSystem }).getRuntimePrompts()

    assert.match(prompts.system, /Base system override/)
    assert.doesNotMatch(prompts.system, /manual-only text/)
    assert.doesNotMatch(prompts.system, /subagent-only text/)
    assert.doesNotMatch(prompts.system, /html comment/)
    const wrappers = prompts.system.match(/<dcp-system-reminder\b[^>]*>/g) ?? []
    assert.equal(wrappers.length, 1)
})

test("malformed reminder wrappers and unreadable overrides fall back to bundled prompts", () => {
    const { state, fileSystem } = createFakeFileSystem()
    createStore({ fileSystem })
    state.files.set(`${GLOBAL_OVERRIDES_DIR}/turn-nudge.md`, "<dcp-system-reminder>\nno close")
    state.files.set(`${GLOBAL_OVERRIDES_DIR}/iteration-nudge.md`, "unreadable")
    state.throwRead.add(`${GLOBAL_OVERRIDES_DIR}/iteration-nudge.md`)

    const prompts = createStore({ fileSystem }).getRuntimePrompts()

    assert.match(prompts.turnNudge, /Evaluate the conversation/)
    assert.doesNotMatch(prompts.turnNudge, /no close/)
    assert.match(prompts.iterationNudge, /iterating for a while/)
})

test("compress prompts are used as raw text without reminder wrappers", () => {
    const { state, fileSystem } = createFakeFileSystem()
    createStore({ fileSystem })
    state.files.set(`${GLOBAL_OVERRIDES_DIR}/compress-range.md`, "Range override body")
    state.files.set(`${GLOBAL_OVERRIDES_DIR}/compress-message.md`, "Message override body")

    const prompts = createStore({ fileSystem }).getRuntimePrompts()

    assert.equal(prompts.compressRange, "Range override body")
    assert.equal(prompts.compressMessage, "Message override body")
})

test("environment fallbacks use the home config directory and ignore a missing config dir", () => {
    const { state, fileSystem } = createFakeFileSystem()
    const environment = createEnvironment({})
    const homeOverrides = "/home/tester/.config/opencode/dcp-prompts/overrides"
    state.files.set(`${homeOverrides}/system.md`, "Home override body")

    const prompts = createStore({ fileSystem, environment }).getRuntimePrompts()

    assert.match(prompts.system, /Home override body/)
    assert.ok(state.directories.has("/home/tester/.config/opencode/dcp-prompts/defaults"))
})

test("project opencode directory discovery walks upward and tolerates stat failures", () => {
    const { state, fileSystem } = createFakeFileSystem({
        directories: new Set(["/workspace/project/.opencode"]),
        throwStat: new Set([`${WORKSPACE}/.opencode`]),
    })
    state.files.set(`${WORKSPACE}/.opencode`, "not a directory")
    state.files.set(`${PROJECT_OVERRIDES_DIR}/turn-nudge.md`, "Walked override body")
    state.files.set(`${DEFAULTS_DIR}/system.md`, "")

    const prompts = createStore({ fileSystem }).getRuntimePrompts()

    assert.match(prompts.turnNudge, /Walked override body/)
})

test("a project .opencode file is ignored and the root directory stops discovery", () => {
    const { state, fileSystem } = createFakeFileSystem()
    state.files.set(`${WORKSPACE}/.opencode`, "not a directory")
    state.files.set(`${GLOBAL_OVERRIDES_DIR}/turn-nudge.md`, "Global turn body")

    const prompts = createStore({ fileSystem }).getRuntimePrompts()
    assert.match(prompts.turnNudge, /Global turn body/)

    const rootPrompts = createStore({ fileSystem, workingDirectory: "/" }).getRuntimePrompts()
    assert.match(rootPrompts.turnNudge, /Global turn body/)

    const relativePrompts = createStore({ fileSystem, workingDirectory: "." }).getRuntimePrompts()
    assert.match(relativePrompts.turnNudge, /Global turn body/)
})

test("directory initialization failures skip default files but still load bundled prompts", () => {
    const { state, fileSystem } = createFakeFileSystem({ failMkdir: true })

    const prompts = createStore({ fileSystem }).getRuntimePrompts()

    assert.equal(state.files.size, 0)
    assert.match(prompts.system, /context-constrained environment/)
})

test("default prompt and README write failures are tolerated", () => {
    const { state, fileSystem } = createFakeFileSystem({
        failWrite: new Set([`${DEFAULTS_DIR}/system.md`, `${DEFAULTS_DIR}/README.md`]),
    })

    const prompts = createStore({ fileSystem }).getRuntimePrompts()

    assert.equal(state.files.has(`${DEFAULTS_DIR}/system.md`), false)
    assert.equal(state.files.has(`${DEFAULTS_DIR}/README.md`), false)
    assert.ok(state.files.has(`${DEFAULTS_DIR}/compress-range.md`))
    assert.match(prompts.system, /context-constrained environment/)
})

test("reload picks up override changes and returns defensive prompt copies", () => {
    const { state, fileSystem } = createFakeFileSystem()
    const store = createStore({ fileSystem })
    const first = store.getRuntimePrompts()
    first.system = "mutated by caller"
    assert.match(store.getRuntimePrompts().system, /context-constrained environment/)

    state.files.set(`${GLOBAL_OVERRIDES_DIR}/system.md`, "Reloaded override body")
    store.reload()

    assert.match(store.getRuntimePrompts().system, /Reloaded override body/)
})

test("compact id format changes bundled prompt id examples", () => {
    const { fileSystem } = createFakeFileSystem()
    const prompts = createStore({ fileSystem, idFormat: "compact" }).getRuntimePrompts()

    assert.match(prompts.system, /`@4@`, `@b1@`, `@blocked@`/)
    assert.match(prompts.compressMessage, /@4@/)
    assert.match(prompts.compressRange, /@b1@/)
})

test("system prompt names both context-management tools without the false ONLY claim", () => {
    for (const format of ["xml", "compact"] as const) {
        const prompt = systemPrompt(format)
        assert.match(prompt, /`compress` for in-context compression/)
        assert.match(
            prompt,
            /When the out-of-band tool is enabled, you also have `compress_oob` for out-of-band compression in a fresh child session\./,
        )
        assert.doesNotMatch(prompt, /ONLY tool/i)
        assert.match(prompt, /THE PHILOSOPHY OF COMPRESS/)
        assert.match(prompt, /Evaluate conversation signal-to-noise REGULARLY/)
        assert.equal(systemPrompt(), SYSTEM)
    }
    assert.match(systemPrompt("compact"), /`@4@`, `@b1@`, `@blocked@`/)
})

test("default dependencies are used when no injection options are provided", () => {
    const store = new PromptStore(new Logger(false), "/", false)
    const prompts = store.getRuntimePrompts()

    assert.match(prompts.system, /context-constrained environment/)
})

test("protected tool extensions list tools or stay empty", () => {
    assert.equal(buildProtectedToolsExtension([]), "")
    const extension = buildProtectedToolsExtension(["read", "grep"])
    assert.match(extension, /`read`, `grep`/)
    assert.match(extension, /environment-managed/)
})
