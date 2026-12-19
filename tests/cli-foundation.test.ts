import assert from "node:assert/strict"
import test from "node:test"
import {
    authHeaders,
    buildBasicAuthHeader,
    createSdkClient,
    defaultClientFactory,
    probeServerHealth,
} from "../cli/client"
import {
    DEFAULT_SERVER_USERNAME,
    normalizeServerUrl,
    parseServiceRegistration,
    resolveServer,
    ServerDiscoveryError,
    stateServicePath,
} from "../cli/discovery"
import { createCliConfigLoader, DEFAULT_CLI_CONFIG, loadCliConfig } from "../cli/config"
import { formatProbe, parseArgs, runProbe, UsageError, USAGE } from "../cli/probe-run"
import {
    fetchSession,
    legacySessionClient,
    loadTarget,
    resolveCompressPermission,
    type LoadedTarget,
} from "../cli/target"
import type { DiscoveryEnvironment, ReadFileSystem, ServerInfo, SdkClient } from "../cli/types"

function server(overrides: Partial<ServerInfo> = {}): ServerInfo {
    return {
        url: "http://127.0.0.1:4096",
        source: "flag",
        authSource: "none",
        username: DEFAULT_SERVER_USERNAME,
        ...overrides,
    }
}

function fakeFs(files: Record<string, string>): ReadFileSystem & { reads: string[] } {
    const reads: string[] = []
    return {
        reads,
        readFile: async (path: string) => {
            reads.push(path)
            const value = files[path]
            if (value === undefined) {
                throw new Error("ENOENT")
            }
            return value
        },
    }
}

function config(overrides: Record<string, any> = {}): any {
    return {
        debug: false,
        enabled: true,
        manualMode: { enabled: false, automaticStrategies: true },
        compress: { permission: "allow", ...(overrides.compress ?? {}) },
        ...overrides,
    }
}

function logger(): any {
    return {
        info() {},
        debug() {},
        warn() {},
        error() {},
        saveContext: async () => {},
    }
}

function sessionInfo(overrides: Record<string, any> = {}): any {
    return {
        id: "ses_1",
        projectID: "prj_1",
        agent: "build",
        model: { providerID: "provider", id: "model", variant: "high" },
        cost: 0,
        tokens: {
            input: 0,
            output: 0,
            reasoning: 0,
            cache: { read: 0, write: 0 },
        },
        time: { created: 1, updated: 2 },
        title: "test session",
        location: { directory: "/tmp/project" },
        ...overrides,
    }
}

function userEntry(overrides: Record<string, any> = {}): any {
    return {
        id: "m1",
        type: "user",
        sessionID: "ses_1",
        time: { created: 1 },
        text: "hello",
        ...overrides,
    }
}

function assistantEntry(overrides: Record<string, any> = {}): any {
    return {
        id: "m2",
        type: "assistant",
        agent: "build",
        model: { providerID: "provider", id: "model" },
        time: { created: 2 },
        content: [{ type: "text", id: "c1", text: "world" }],
        ...overrides,
    }
}

function agentInfo(overrides: Record<string, any> = {}): any {
    return {
        id: "build",
        mode: "primary",
        hidden: false,
        request: { headers: {}, body: {} },
        permissions: [],
        ...overrides,
    }
}

function sdk(input: {
    session?: any
    entries?: any
    agents?: any
    sessionData?: boolean
    contextData?: boolean
    agentData?: boolean
    sessionError?: unknown
    contextError?: unknown
    agentError?: unknown
    onAgentList?: (value: any) => void
}): SdkClient {
    // The real generated client returns the parsed HTTP body in `data`; the V2
    // success bodies are enveloped as `{ data: <payload> }`. Fakes mirror that
    // contract so a bare-payload regression fails here.
    const envelope = (payload: unknown, error: unknown) =>
        error === undefined ? { data: { data: payload } } : { error }
    const client = {
        v2: {
            session: {
                get: async () =>
                    envelope(
                        input.sessionData === false ? undefined : (input.session ?? sessionInfo()),
                        input.sessionError,
                    ),
                context: async () =>
                    envelope(
                        input.contextData === false
                            ? undefined
                            : (input.entries ?? [userEntry(), assistantEntry()]),
                        input.contextError,
                    ),
            },
            agent: {
                list: async (value?: any) => {
                    input.onAgentList?.(value)
                    return envelope(
                        input.agentData === false ? undefined : (input.agents ?? [agentInfo()]),
                        input.agentError,
                    )
                },
            },
        },
    }
    return client as unknown as SdkClient
}

/** A session.get that returns exactly the given SDK result body. */
function sdkClient(sessionGetResult: unknown): SdkClient {
    return {
        v2: {
            session: {
                get: async () => sessionGetResult,
                context: async () => ({ data: { data: [] } }),
            },
            agent: { list: async () => ({ data: { data: [] } }) },
        },
    } as unknown as SdkClient
}

const initializeNoop = async (_client: any, state: any, sessionID: string): Promise<void> => {
    state.sessionId = sessionID
}

test("stateServicePath honors XDG_STATE_HOME and falls back to home", () => {
    assert.equal(
        stateServicePath({ XDG_STATE_HOME: "/xdg/state" }, "/home/user"),
        "/xdg/state/opencode/service.json",
    )
    assert.equal(
        stateServicePath({ XDG_STATE_HOME: "  " }, "/home/user"),
        "/home/user/.local/state/opencode/service.json",
    )
})

test("normalizeServerUrl trims and rejects invalid values", () => {
    assert.equal(normalizeServerUrl("  http://127.0.0.1:4096/// "), "http://127.0.0.1:4096")
    assert.throws(() => normalizeServerUrl("  "), ServerDiscoveryError)
    assert.throws(() => normalizeServerUrl("not a url"), /Invalid OpenCode server URL/)
    assert.throws(() => normalizeServerUrl("ftp://127.0.0.1"), /protocol/)
})

test("parseServiceRegistration accepts the OpenCode registration shape", () => {
    const parsed = parseServiceRegistration(
        JSON.stringify({
            id: "abc",
            version: "2.5.1",
            url: "http://127.0.0.1:49374",
            pid: 42,
            password: "secret",
        }),
    )
    assert.deepEqual(parsed, {
        url: "http://127.0.0.1:49374",
        password: "secret",
        pid: 42,
        version: "2.5.1",
    })
    assert.deepEqual(parseServiceRegistration(JSON.stringify({ url: "http://host:1" })), {
        url: "http://host:1",
    })
})

test("parseServiceRegistration rejects malformed registrations", () => {
    const invalid: Array<string | Record<string, unknown>> = [
        "{",
        "null",
        "42",
        "[]",
        JSON.stringify({}),
        JSON.stringify({ url: "" }),
        JSON.stringify({ url: 42 }),
        JSON.stringify({ url: "http://host:1", password: 42 }),
        JSON.stringify({ url: "http://host:1", pid: 1.5 }),
        JSON.stringify({ url: "http://host:1", pid: -1 }),
        JSON.stringify({ url: "http://host:1", pid: "42" }),
        JSON.stringify({ url: "http://host:1", version: 42 }),
    ]
    for (const value of invalid) {
        assert.equal(parseServiceRegistration(String(value)), null)
    }
})

test("resolveServer prefers the explicit flag", async () => {
    const fs = fakeFs({})
    const resolved = await resolveServer({
        server: " https://example.test:8443/ ",
        env: { OPENCODE_SERVER_URL: "http://env:1", OPENCODE_SERVER_PASSWORD: "pw" },
        fs,
        homeDir: "/home/user",
    })
    assert.equal(resolved.url, "https://example.test:8443")
    assert.equal(resolved.source, "flag")
    assert.equal(resolved.authSource, "env")
    assert.equal(resolved.password, "pw")
    assert.equal(resolved.username, "opencode")
    assert.deepEqual(fs.reads, [])
})

test("resolveServer flag without password has no auth", async () => {
    const resolved = await resolveServer({
        server: "http://flag:1",
        env: {},
        fs: fakeFs({}),
        homeDir: "/home/user",
    })
    assert.equal(resolved.authSource, "none")
    assert.equal(resolved.password, undefined)
})

test("resolveServer falls back to OPENCODE_SERVER_URL", async () => {
    const resolved = await resolveServer({
        env: {
            OPENCODE_SERVER_URL: "http://env:2",
            OPENCODE_SERVER_USERNAME: "custom",
            OPENCODE_SERVER_PASSWORD: "pw",
        },
        fs: fakeFs({}),
        homeDir: "/home/user",
    })
    assert.equal(resolved.url, "http://env:2")
    assert.equal(resolved.source, "env")
    assert.equal(resolved.authSource, "env")
    assert.equal(resolved.username, "custom")
})

test("resolveServer env URL without a password has no auth", async () => {
    const resolved = await resolveServer({
        env: { OPENCODE_SERVER_URL: "http://env:3" },
        fs: fakeFs({}),
        homeDir: "/home/user",
    })
    assert.equal(resolved.source, "env")
    assert.equal(resolved.authSource, "none")
    assert.equal(resolved.password, undefined)
})

test("resolveServer discovers the local service registration", async () => {
    const path = "/xdg/opencode/service.json"
    const fs = fakeFs({
        [path]: JSON.stringify({
            id: "abc",
            version: "2.5.1",
            url: "http://127.0.0.1:49374/",
            pid: 4468,
            password: "local-secret",
        }),
    })
    const resolved = await resolveServer({
        env: { XDG_STATE_HOME: "/xdg" },
        fs,
        homeDir: "/home/user",
    })
    assert.deepEqual(fs.reads, [path])
    assert.equal(resolved.url, "http://127.0.0.1:49374")
    assert.equal(resolved.source, "discovery")
    assert.equal(resolved.authSource, "discovery")
    assert.equal(resolved.password, "local-secret")
    assert.equal(resolved.pid, 4468)
    assert.equal(resolved.version, "2.5.1")
    assert.equal(resolved.serviceFile, path)
})

test("resolveServer uses env credentials over the discovered password", async () => {
    const path = "/home/user/.local/state/opencode/service.json"
    const resolved = await resolveServer({
        env: {
            OPENCODE_SERVER_PASSWORD: "env-secret",
            OPENCODE_SERVER_USERNAME: "custom",
        },
        fs: fakeFs({
            [path]: JSON.stringify({ url: "http://127.0.0.1:1", password: "local-secret" }),
        }),
        homeDir: "/home/user",
    })
    assert.equal(resolved.authSource, "env")
    assert.equal(resolved.password, "env-secret")
    assert.equal(resolved.username, "custom")
    assert.equal(resolved.pid, undefined)
    assert.equal(resolved.version, undefined)
})

test("resolveServer discovery without a password has no auth", async () => {
    const path = "/home/user/.local/state/opencode/service.json"
    const resolved = await resolveServer({
        env: {},
        fs: fakeFs({ [path]: JSON.stringify({ url: "http://127.0.0.1:1" }) }),
        homeDir: "/home/user",
    })
    assert.equal(resolved.authSource, "none")
    assert.equal(resolved.password, undefined)
})

test("resolveServer reports a missing or malformed registration", async () => {
    await assert.rejects(
        resolveServer({ env: {}, fs: fakeFs({}), homeDir: "/home/user" }),
        (error: any) =>
            error instanceof ServerDiscoveryError && /Could not find/.test(error.message),
    )
    const path = "/home/user/.local/state/opencode/service.json"
    await assert.rejects(
        resolveServer({
            env: {},
            fs: fakeFs({ [path]: "{" }),
            homeDir: "/home/user",
        }),
        (error: any) => error instanceof ServerDiscoveryError && /invalid/.test(error.message),
    )
})

test("resolveServer health-checks a discovered registration before trusting it", async () => {
    const path = "/home/user/.local/state/opencode/service.json"
    const registration = JSON.stringify({
        url: "http://127.0.0.1:49374",
        password: "local-secret",
    })
    const checked: ServerInfo[] = []
    const resolved = await resolveServer({
        env: {},
        fs: fakeFs({ [path]: registration }),
        homeDir: "/home/user",
        healthCheck: async (info) => {
            checked.push(info)
            return true
        },
    })
    assert.equal(resolved.source, "discovery")
    assert.equal(checked[0]?.url, "http://127.0.0.1:49374")
    assert.equal(checked[0]?.password, "local-secret")

    await assert.rejects(
        resolveServer({
            env: {},
            fs: fakeFs({ [path]: registration }),
            homeDir: "/home/user",
            healthCheck: async () => false,
        }),
        (error: any) =>
            error instanceof ServerDiscoveryError &&
            /health check/.test(error.message) &&
            /not health-checked/.test(error.message),
    )
    await assert.rejects(
        resolveServer({
            env: {},
            fs: fakeFs({ [path]: registration }),
            homeDir: "/home/user",
            healthCheck: async () => {
                throw new Error("connection refused")
            },
        }),
        (error: any) => error instanceof ServerDiscoveryError && /health check/.test(error.message),
    )
})

test("loadCliConfig returns defaults when no config files exist", async () => {
    const result = await loadCliConfig({
        fs: fakeFs({}),
        env: {},
        homeDir: "/home/user",
        cwd: "/",
    })
    assert.deepEqual(result, DEFAULT_CLI_CONFIG)
})

test("loadCliConfig parses JSONC from the global config", async () => {
    const path = "/xdg/opencode/dcp.jsonc"
    const result = await loadCliConfig({
        fs: fakeFs({
            [path]: `{
                // comment
                "debug": true,
                "manualMode": { "enabled": true },
                "compress": { "permission": "deny" },
            }`,
        }),
        env: { XDG_CONFIG_HOME: "/xdg" },
        homeDir: "/home/user",
        cwd: "/",
    })
    assert.deepEqual(result, {
        enabled: true,
        debug: true,
        compress: { permission: "deny" },
        manualMode: { enabled: true },
        logging: {
            level: null,
            dir: null,
            retentionDays: 7,
            maxFileMB: 8,
            maxTotalMB: 128,
            queueMB: 4,
        },
    })
})

test("loadCliConfig falls back to dcp.json and honors OPENCODE_CONFIG_DIR", async () => {
    const globalJson = "/home/user/.config/opencode/dcp.json"
    const scoped = "/scoped/dcp.jsonc"
    const result = await loadCliConfig({
        fs: fakeFs({
            [globalJson]: JSON.stringify({ compress: { permission: "ask" } }),
            [scoped]: JSON.stringify({
                enabled: false,
                compress: { permission: "deny" },
            }),
        }),
        env: { OPENCODE_CONFIG_DIR: "/scoped" },
        homeDir: "/home/user",
        cwd: "/",
    })
    assert.equal(result.enabled, false)
    assert.equal(result.compress.permission, "deny")
})

test("createCliConfigLoader reads the project config from the supplied directory", async () => {
    const path = "/work/project/.opencode/dcp.json"
    const loader = createCliConfigLoader({
        fs: fakeFs({ [path]: JSON.stringify({ debug: true }) }),
        env: {},
        homeDir: "/home/user",
    })
    const result = await loader("/work/project")
    assert.equal(result.debug, true)
})

test("loadCliConfig ignores OPENCODE_CONFIG_DIR when it has no config file", async () => {
    const fs = fakeFs({})
    const result = await loadCliConfig({
        fs,
        env: { OPENCODE_CONFIG_DIR: "/scoped" },
        homeDir: "/home/user",
        cwd: "/",
    })
    assert.deepEqual(result, DEFAULT_CLI_CONFIG)
    assert.ok(fs.reads.includes("/scoped/dcp.jsonc"))
    assert.ok(fs.reads.includes("/scoped/dcp.json"))
})

test("loadCliConfig walks up to the nearest project config", async () => {
    const path = "/work/project/.opencode/dcp.jsonc"
    const result = await loadCliConfig({
        fs: fakeFs({
            [path]: JSON.stringify({ compress: { permission: "deny" } }),
        }),
        env: {},
        homeDir: "/home/user",
        cwd: "/work/project/sub/deep",
    })
    assert.equal(result.compress.permission, "deny")
})

test("loadCliConfig applies an explicit allow permission", async () => {
    const path = "/home/user/.config/opencode/dcp.jsonc"
    const result = await loadCliConfig({
        fs: fakeFs({ [path]: JSON.stringify({ compress: { permission: "allow" } }) }),
        env: {},
        homeDir: "/home/user",
        cwd: "/",
    })
    assert.equal(result.compress.permission, "allow")
})

test("loadCliConfig ignores invalid field types", async () => {
    const path = "/home/user/.config/opencode/dcp.jsonc"
    const files: Array<[string, string]> = [
        [path, JSON.stringify({ enabled: "yes" })],
        [path, JSON.stringify({ debug: 1 })],
        [path, JSON.stringify({ manualMode: 1 })],
        [path, JSON.stringify({ manualMode: null })],
        [path, JSON.stringify({ manualMode: [] })],
        [path, JSON.stringify({ manualMode: {} })],
        [path, JSON.stringify({ manualMode: { enabled: "yes" } })],
        [path, JSON.stringify({ manualMode: { enabled: null } })],
        [path, JSON.stringify({ compress: 1 })],
        [path, JSON.stringify({ compress: null })],
        [path, JSON.stringify({ compress: [] })],
        [path, JSON.stringify({ compress: { permission: "sometimes" } })],
    ]
    for (const [file, contents] of files) {
        const result = await loadCliConfig({
            fs: fakeFs({ [file]: contents }),
            env: {},
            homeDir: "/home/user",
            cwd: "/",
        })
        assert.deepEqual(result, DEFAULT_CLI_CONFIG)
    }
})

test("loadCliConfig rejects malformed config documents", async () => {
    const path = "/home/user/.config/opencode/dcp.jsonc"
    for (const contents of ["42", "[]", "null"]) {
        await assert.rejects(
            loadCliConfig({
                fs: fakeFs({ [path]: contents }),
                env: {},
                homeDir: "/home/user",
                cwd: "/",
            }),
            /Invalid DCP config/,
        )
    }
})

test("buildBasicAuthHeader follows OpenCode basic auth", () => {
    assert.equal(
        buildBasicAuthHeader("opencode", "secret"),
        `Basic ${Buffer.from("opencode:secret", "utf8").toString("base64")}`,
    )
})

test("authHeaders omits auth without a password and uses the username", () => {
    assert.equal(authHeaders(server()), undefined)
    assert.deepEqual(authHeaders(server({ password: "pw" })), {
        Authorization: `Basic ${Buffer.from("opencode:pw", "utf8").toString("base64")}`,
    })
    assert.deepEqual(authHeaders(server({ username: "", password: "pw" })), {
        Authorization: `Basic ${Buffer.from("opencode:pw", "utf8").toString("base64")}`,
    })
    assert.deepEqual(authHeaders(server({ username: "custom", password: "pw" })), {
        Authorization: `Basic ${Buffer.from("custom:pw", "utf8").toString("base64")}`,
    })
})

test("createSdkClient builds the V2 SDK surface without network access", () => {
    const client = createSdkClient(server({ password: "pw" }))
    assert.equal(typeof client.v2.session.get, "function")
    assert.equal(typeof client.v2.session.context, "function")
    assert.equal(typeof client.v2.agent.list, "function")
    const viaFactory = defaultClientFactory(server())
    assert.equal(typeof viaFactory.v2.session.get, "function")
})

test("probeServerHealth checks /global/health with basic auth", async () => {
    const calls: Array<{ url: string; init: any }> = []
    const responses = [{ ok: true }, { ok: false }]
    const fetchImpl = (async (url: any, init: any) => {
        calls.push({ url: String(url), init })
        return responses.shift()
    }) as typeof fetch
    assert.equal(await probeServerHealth(server({ password: "pw" }), { fetchImpl }), true)
    assert.equal(calls[0]?.url, "http://127.0.0.1:4096/global/health")
    assert.equal(
        calls[0]?.init.headers.Authorization,
        `Basic ${Buffer.from("opencode:pw", "utf8").toString("base64")}`,
    )
    assert.equal(calls[0]?.init.signal instanceof AbortSignal, true)
    assert.equal(await probeServerHealth(server(), { fetchImpl }), false)
    assert.equal(calls[1]?.init.headers, undefined)
})

test("probeServerHealth fails closed on a connection error or a timeout", async () => {
    const failing = (async () => {
        throw new Error("ECONNREFUSED")
    }) as unknown as typeof fetch
    assert.equal(await probeServerHealth(server(), { fetchImpl: failing }), false)

    // A server that accepts the connection but never answers must time out.
    const stalled = ((_url: any, init: any) =>
        new Promise((_resolve, reject) => {
            init.signal.addEventListener("abort", () => reject(new Error("aborted")))
        })) as unknown as typeof fetch
    assert.equal(await probeServerHealth(server(), { fetchImpl: stalled, timeoutMs: 10 }), false)
})

test("probeServerHealth uses the real fetch when no implementation is injected", async () => {
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async () => ({ ok: true })) as any
    try {
        assert.equal(await probeServerHealth(server(), { timeoutMs: 50 }), true)
    } finally {
        globalThis.fetch = originalFetch
    }
})

test("legacySessionClient adapts get/messages to the V2 SDK", async () => {
    const client = sdk({})
    const adapter = legacySessionClient(client)
    const session = await adapter.session.get({ path: { id: "ses_1" } })
    assert.equal(session.data.id, "ses_1")
    const messages = await adapter.session.messages({ path: { id: "ses_1" } })
    assert.equal(messages.data.length, 2)
    assert.equal(messages.data[0].parts[0].text, "hello")
    assert.equal(messages.data[1].parts[1].text, "world")

    const sessionError = legacySessionClient(sdk({ sessionError: { status: 404 } }))
    assert.deepEqual(await sessionError.session.get({ path: { id: "ses_1" } }), {
        data: undefined,
    })
    assert.deepEqual(await sessionError.session.messages({ path: { id: "ses_1" } }), { data: [] })

    const noContext = legacySessionClient(sdk({ contextData: false }))
    assert.deepEqual(await noContext.session.messages({ path: { id: "ses_1" } }), { data: [] })

    const contextError = legacySessionClient(sdk({ contextError: { status: 500 } }))
    assert.deepEqual(await contextError.session.messages({ path: { id: "ses_1" } }), {
        data: [],
    })

    const noSession = legacySessionClient(sdk({ sessionData: false }))
    assert.deepEqual(await noSession.session.messages({ path: { id: "ses_1" } }), { data: [] })

    const empty = legacySessionClient(sdk({ sessionData: false, contextData: false }))
    assert.deepEqual(await empty.session.messages({ path: { id: "ses_1" } }), { data: [] })
})

test("fetchSession unwraps the real enveloped session response", async () => {
    const payload = sessionInfo()
    const fetched = await fetchSession(sdk({ session: payload }), "ses_1")
    assert.equal(fetched, payload)
    assert.equal(fetched.id, "ses_1")

    await assert.rejects(
        fetchSession(sdk({ sessionError: { status: 404 } }), "ses_1"),
        /returned no session for ses_1/,
    )
    await assert.rejects(
        fetchSession(sdk({ sessionData: false }), "ses_1"),
        /returned no session for ses_1/,
    )
    await assert.rejects(
        fetchSession(sdkClient({ data: null }), "ses_1"),
        /returned no session for ses_1/,
    )
    await assert.rejects(
        fetchSession(sdkClient({ data: "not a body" }), "ses_1"),
        /returned no session for ses_1/,
    )
})

test("resolveCompressPermission mirrors the V2 permission resolution", () => {
    const allow: any = { action: "compress", resource: "*", effect: "allow" }
    const deny: any = { action: "compress", resource: "*", effect: "deny" }
    const ask: any = { action: "compress", resource: "*", effect: "ask" }
    const otherAction: any = { action: "edit", resource: "*", effect: "deny" }
    const otherResource: any = { action: "compress", resource: "/tmp/*", effect: "deny" }

    assert.equal(resolveCompressPermission("deny", [allow]), "deny")
    assert.equal(resolveCompressPermission("allow", [deny]), "deny")
    assert.equal(resolveCompressPermission("ask", []), "ask")
    assert.equal(resolveCompressPermission("allow", [ask]), "ask")
    assert.equal(resolveCompressPermission("allow", [allow]), "allow")
    assert.equal(resolveCompressPermission("allow", [otherAction]), "allow")
    assert.equal(resolveCompressPermission("allow", [otherResource]), "allow")
    assert.equal(resolveCompressPermission("allow", [allow], [deny]), "deny")
    assert.equal(resolveCompressPermission("allow", [deny], [allow]), "allow")
})

test("loadTarget builds messages, state, and permissions", async () => {
    let agentListInput: any
    const client = sdk({
        agents: [
            agentInfo({ permissions: [{ action: "compress", resource: "*", effect: "ask" }] }),
        ],
        onAgentList: (value) => {
            agentListInput = value
        },
    })
    let initialized: any
    const loaded = await loadTarget({
        sessionID: "ses_1",
        client,
        config: config(),
        logger: logger(),
        initializeState: async (...args: any[]) => {
            initialized = args
            const state = args[1]
            state.sessionId = args[2]
            state.manualMode = "active"
        },
    })

    assert.equal(loaded.agentID, "build")
    assert.equal(loaded.session.id, "ses_1")
    assert.equal(loaded.messages.length, 2)
    assert.equal(loaded.messages[0].info.role, "user")
    assert.equal((loaded.messages[0].parts[0] as any).text, "hello")
    assert.equal(loaded.messages[1].info.role, "assistant")
    assert.equal((loaded.messages[1].parts[1] as any).text, "world")
    assert.equal(loaded.state.sessionId, "ses_1")
    assert.equal(loaded.state.compressPermission, "ask")
    assert.equal(initialized[2], "ses_1")
    assert.equal(initialized[5], false)
    assert.deepEqual(agentListInput, { location: { directory: "/tmp/project" } })

    const legacy = initialized[0]
    assert.equal((await legacy.session.get({ path: { id: "ses_1" } })).data.id, "ses_1")
})

test("loadTarget honors an explicit agent and the assistant fallback", async () => {
    const session = sessionInfo({ agent: undefined })
    const entries = [userEntry(), assistantEntry({ agent: "plan" })]
    const explicit = await loadTarget({
        sessionID: "ses_1",
        client: sdk({ session, entries, agents: [agentInfo({ id: "custom" })] }),
        config: config(),
        logger: logger(),
        agentID: "custom",
        initializeState: initializeNoop,
    })
    assert.equal(explicit.agentID, "custom")

    const fallback = await loadTarget({
        sessionID: "ses_1",
        client: sdk({ session, entries, agents: [agentInfo({ id: "plan" })] }),
        config: config(),
        logger: logger(),
        initializeState: initializeNoop,
    })
    assert.equal(fallback.agentID, "plan")
})

test("loadTarget reuses a pre-fetched session", async () => {
    let gets = 0
    const base = sdk({})
    const client = {
        v2: {
            session: {
                get: async () => {
                    gets++
                    return { data: { data: sessionInfo() } }
                },
                context: base.v2.session.context,
            },
            agent: base.v2.agent,
        },
    } as unknown as SdkClient
    const loaded = await loadTarget({
        sessionID: "ses_1",
        client,
        session: sessionInfo(),
        config: config(),
        logger: logger(),
        initializeState: initializeNoop,
    })
    assert.equal(gets, 0)
    assert.equal(loaded.session.id, "ses_1")
})

test("loadTarget evaluates session permissions after agent rules", async () => {
    const run = async (session: any, agents: any) =>
        loadTarget({
            sessionID: "ses_1",
            client: sdk({ session, agents }),
            config: config(),
            logger: logger(),
            initializeState: initializeNoop,
        })
    const compress = (effect: string) => ({ action: "compress", resource: "*", effect })

    const sessionDeny = await run(sessionInfo({ permissions: [compress("deny")] }), [agentInfo()])
    assert.equal(sessionDeny.state.compressPermission, "deny")

    const sessionAsk = await run(sessionInfo({ permissions: [compress("ask")] }), [agentInfo()])
    assert.equal(sessionAsk.state.compressPermission, "ask")

    const agentDeny = agentInfo({ permissions: [compress("deny")] })
    const sessionAllow = await run(sessionInfo({ permissions: [compress("allow")] }), [agentDeny])
    assert.equal(sessionAllow.state.compressPermission, "allow")
})

test("loadTarget rejects incomplete SDK responses", async () => {
    const reject = (client: SdkClient, pattern: RegExp) =>
        assert.rejects(
            loadTarget({
                sessionID: "ses_1",
                client,
                config: config(),
                logger: logger(),
                initializeState: initializeNoop,
            }),
            pattern,
        )

    await reject(sdk({ sessionError: { status: 404 } }), /no session/)
    await reject(sdk({ sessionData: false }), /no session/)
    await reject(sdk({ contextError: { status: 500 } }), /no context/)
    await reject(sdk({ contextData: false }), /no context/)
    await reject(
        sdk({ session: sessionInfo({ agent: undefined }), entries: [userEntry()] }),
        /selected agent/,
    )
    await reject(sdk({ agents: [] }), /did not return agent build/)
    await reject(sdk({ agentError: { status: 500 } }), /did not return agent build/)
    await reject(sdk({ agentData: false }), /did not return agent build/)
})

test("parseArgs parses help, server, and one session ID", () => {
    assert.deepEqual(parseArgs(["--help"]), { help: true })
    assert.deepEqual(parseArgs(["-h"]), { help: true })
    assert.deepEqual(parseArgs(["ses_1"]), { help: false, sessionID: "ses_1" })
    assert.deepEqual(parseArgs(["--server", "http://host:1", "ses_1"]), {
        help: false,
        server: "http://host:1",
        sessionID: "ses_1",
    })
    assert.deepEqual(parseArgs(["--server=http://host:2", "  ses_1 "]), {
        help: false,
        server: "http://host:2",
        sessionID: "ses_1",
    })
    assert.deepEqual(parseArgs(["--", "--help"]), { help: false, sessionID: "--help" })
})

test("parseArgs rejects invalid command lines", () => {
    assert.throws(() => parseArgs(["--server"]), UsageError)
    assert.throws(() => parseArgs(["--server="]), UsageError)
    assert.throws(() => parseArgs(["--bogus"]), UsageError)
    assert.throws(() => parseArgs(["   "]), UsageError)
    assert.throws(() => parseArgs(["one", "two"]), UsageError)
})

test("formatProbe prints model variants and unknown models", () => {
    const loaded: LoadedTarget = {
        state: {} as any,
        messages: [{}, {}] as any,
        session: sessionInfo(),
        agent: agentInfo(),
        agentID: "build",
    }
    const text = formatProbe(loaded, server({ source: "discovery", authSource: "discovery" }))
    assert.match(text, /session: ses_1/)
    assert.match(text, /agent: build/)
    assert.match(text, /model: provider\/model \(high\)/)
    assert.match(text, /messages: 2/)
    assert.match(text, /discovery: discovery/)
    assert.match(text, /auth: discovery/)

    const noModel = formatProbe({ ...loaded, session: sessionInfo({ model: undefined }) }, server())
    assert.match(noModel, /model: unknown/)
    const noVariant = formatProbe(
        { ...loaded, session: sessionInfo({ model: { providerID: "p", id: "m" } }) },
        server(),
    )
    assert.match(noVariant, /model: p\/m/)
})

function probeDependencies(overrides: Partial<any> = {}): any {
    const out: string[] = []
    const err: string[] = []
    return {
        out,
        err,
        env: {},
        fs: fakeFs({}),
        homeDir: "/home/user",
        stdout: (text: string) => out.push(text),
        stderr: (text: string) => err.push(text),
        resolveServer: async () => server(),
        createClient: () => sdk({}),
        loadConfig: async (_cwd: string) => config(),
        initializeState: initializeNoop,
        ...overrides,
    }
}

test("runProbe prints usage for --help", async () => {
    const deps = probeDependencies()
    assert.equal(await runProbe(["--help"], deps), 0)
    assert.equal(deps.out.join(""), USAGE)
})

test("runProbe validates the command line", async () => {
    const missing = probeDependencies()
    assert.equal(await runProbe([], missing), 2)
    assert.match(missing.err.join(""), /missing session ID/)

    const invalid = probeDependencies()
    assert.equal(await runProbe(["--bogus"], invalid), 2)
    assert.match(invalid.err.join(""), /Unknown option/)
})

test("runProbe prints the target summary", async () => {
    const deps = probeDependencies()
    assert.equal(await runProbe(["ses_1", "--server", "http://flag:1"], deps), 0)
    const output = deps.out.join("")
    assert.match(output, /session: ses_1/)
    assert.match(output, /agent: build/)
    assert.match(output, /messages: 2/)
    assert.match(output, /discovery: flag/)
    assert.match(output, /auth: none/)
})

test("runProbe loads config from the session directory and forwards the health check", async () => {
    const directories: string[] = []
    const resolveInputs: any[] = []
    const healthCheck = async () => true
    const deps = probeDependencies({
        loadConfig: async (cwd: string) => {
            directories.push(cwd)
            return config()
        },
        resolveServer: async (input: any) => {
            resolveInputs.push(input)
            return server()
        },
        healthCheck,
    })
    assert.equal(await runProbe(["ses_1"], deps), 0)
    assert.deepEqual(directories, ["/tmp/project"])
    assert.equal(resolveInputs[0]?.healthCheck, healthCheck)
})

test("runProbe reports discovery and target failures", async () => {
    const discovery = probeDependencies({
        resolveServer: async () => {
            throw new Error("no server")
        },
    })
    assert.equal(await runProbe(["ses_1"], discovery), 1)
    assert.match(discovery.err.join(""), /no server/)

    const nonError = probeDependencies({
        resolveServer: async () => {
            throw "plain failure"
        },
    })
    assert.equal(await runProbe(["ses_1"], nonError), 1)
    assert.match(nonError.err.join(""), /plain failure/)
})

test("probe.ts entry prints usage when imported as the command", async () => {
    const originalArgv = process.argv
    const originalExitCode = process.exitCode
    const originalWrite = process.stdout.write
    const chunks: string[] = []
    process.argv = [process.execPath, "cli/probe.ts", "--help"]
    // Forward writes so the node:test TAP reporter keeps working, and record a
    // copy for the assertion: the entry writes usage through process.stdout.
    process.stdout.write = function (this: any, chunk: any, ...rest: any[]) {
        chunks.push(String(chunk))
        return originalWrite.apply(process.stdout, [chunk, ...rest] as any)
    } as any
    try {
        await import("../cli/probe.ts")
    } finally {
        process.argv = originalArgv
        process.stdout.write = originalWrite
        process.exitCode = originalExitCode
    }
    assert.equal(chunks.join("").includes(USAGE), true)
})
