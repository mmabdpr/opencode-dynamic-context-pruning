import assert from "node:assert/strict"
import test from "node:test"
import {
    createHost,
    createViewApi,
    errorMessage,
    errorView,
    openPage,
    pageView,
    renderView,
    statusView,
    type DialogComponents,
    type DialogHost,
    type DialogView,
} from "../lib/v2/tui"
import { panelTheme } from "../lib/v2/theme"

/**
 * Coverage suite for the V2 TUI surface. Dialog views are plain data and the
 * renderer is injected, so every branch runs without a terminal, renderer, or
 * live server.
 */

const theme = {
    primary: "#101010",
    accent: "#202020",
    text: "#303030",
    textMuted: "#404040",
    background: "#505050",
    backgroundElement: "#606060",
    borderSubtle: "#707070",
    selectedListItemText: "#808080",
    success: "#909090",
    warning: "#a0a0a0",
    error: "#b0b0b0",
}

function currentTheme(calls: string[] = []) {
    return {
        surface(name: string) {
            calls.push(name)
            return {
                text: {
                    base: theme.text,
                    muted: theme.textMuted,
                    action: {
                        primary: { base: theme.primary },
                        secondary: { base: theme.accent },
                    },
                    feedback: {
                        success: { base: theme.success },
                        warning: { base: theme.warning },
                        error: { base: theme.error },
                    },
                },
                background: {
                    base: theme.background,
                    raised: { base: theme.backgroundElement },
                },
                border: { base: theme.borderSubtle },
            }
        },
    }
}

function earlierTheme() {
    return {
        contextual: {
            overlay: {
                text: {
                    default: theme.text,
                    subdued: theme.textMuted,
                    action: {
                        primary: { default: theme.primary },
                        secondary: { default: theme.accent },
                    },
                    feedback: {
                        success: { default: theme.success },
                        warning: { default: theme.warning },
                        error: { default: theme.error },
                    },
                },
                background: {
                    default: theme.background,
                    surface: { offset: theme.backgroundElement },
                },
                border: { default: theme.borderSubtle },
            },
        },
    }
}

const snapshot = {
    manualMode: true,
    canCompress: false,
    blockedReason: "denied",
    context: { liveTotal: 42 },
    stats: { sessionTokens: 7 },
}
const status = { enabled: true, version: "3.2.2", commit: "abc1234" }

function fakeRenderer() {
    return { height: 40, on() {}, off() {} }
}

function fakeApi(clear: () => void = () => {}) {
    return createViewApi({
        renderer: fakeRenderer() as never,
        theme: currentTheme() as never,
        clear,
    })
}

const mappedTheme = { ...theme, selectedListItemText: theme.background }

test("panelTheme maps the current surface theme", () => {
    const calls: string[] = []
    const mapped = panelTheme(currentTheme(calls) as never)

    assert.deepEqual(calls, ["dialog"])
    assert.deepEqual(mapped, mappedTheme)
})

test("panelTheme falls back to the earlier contextual theme", () => {
    const mapped = panelTheme(earlierTheme() as never)

    assert.deepEqual(mapped, mappedTheme)
})

test("createViewApi exposes the injected renderer, lazily themed view, and clear hook", () => {
    let cleared = 0
    const renderer = fakeRenderer()
    const api = createViewApi({
        renderer: renderer as never,
        theme: currentTheme() as never,
        clear: () => {
            cleared++
        },
    })

    assert.equal(api.renderer, renderer)
    assert.deepEqual(api.theme.current, mappedTheme)
    api.ui.dialog.clear()
    assert.equal(cleared, 1)
})

test("statusView builds the DCP status dialog", () => {
    const api = fakeApi()
    const view = statusView(api, "Disabled", "DCP is disabled in configuration.")

    assert.equal(view.kind, "status")
    assert.deepEqual(view.props, {
        api,
        title: "DCP",
        eyebrow: "Disabled",
        message: "DCP is disabled in configuration.",
    })
})

test("errorMessage normalizes every cause shape", () => {
    assert.equal(errorMessage(new Error("boom")), "boom")
    assert.equal(errorMessage({ message: 42 }), "42")
    assert.equal(errorMessage({ code: "no-message" }), "[object Object]")
    assert.equal(errorMessage(null), "null")
    assert.equal(errorMessage(undefined), "undefined")
    assert.equal(errorMessage("plain"), "plain")
})

test("errorView wraps the normalized message in the error dialog", () => {
    const api = fakeApi()
    const view = errorView(api, { message: "rpc unavailable" })

    assert.equal(view.kind, "status")
    assert.equal(view.props.eyebrow, "DCP Error")
    assert.equal(view.props.message, "rpc unavailable")
})

test("pageView builds the context page from the snapshot breakdown", () => {
    const api = fakeApi()
    const onBack = () => {}
    const view = pageView("context", {
        api,
        snapshot: snapshot as never,
        status,
        onBack,
        onContext: () => {},
        onStats: () => {},
        onManual: () => {},
    })

    assert.equal(view.kind, "context")
    assert.deepEqual(view.props, { api, breakdown: snapshot.context, onBack })
})

test("pageView builds the stats page from the snapshot report", () => {
    const api = fakeApi()
    const onBack = () => {}
    const view = pageView("stats", {
        api,
        snapshot: snapshot as never,
        status,
        onBack,
        onContext: () => {},
        onStats: () => {},
        onManual: () => {},
    })

    assert.equal(view.kind, "stats")
    assert.deepEqual(view.props, { api, report: snapshot.stats, onBack })
})

test("pageView builds the panel page with version, commit, and handlers", () => {
    const api = fakeApi()
    const onBack = () => {}
    const onContext = () => {}
    const onStats = () => {}
    const onManual = () => {}
    const view = pageView("panel", {
        api,
        snapshot: snapshot as never,
        status,
        onBack,
        onContext,
        onStats,
        onManual,
    })

    assert.equal(view.kind, "panel")
    assert.deepEqual(view.props, {
        api,
        manualMode: true,
        canCompress: false,
        blockedReason: "denied",
        version: "3.2.2",
        commit: "abc1234",
        onContext,
        onStats,
        onManual,
    })
})

test("renderView dispatches every dialog kind through the injected components", () => {
    const api = fakeApi()
    const calls: string[] = []
    const components = {
        status: (props: { eyebrow: string }) => {
            calls.push(`status:${props.eyebrow}`)
            return { rendered: "status" }
        },
        context: () => {
            calls.push("context")
            return { rendered: "context" }
        },
        stats: () => {
            calls.push("stats")
            return { rendered: "stats" }
        },
        panel: () => {
            calls.push("panel")
            return { rendered: "panel" }
        },
    } as unknown as DialogComponents
    const pageInput = {
        api,
        snapshot: snapshot as never,
        status,
        onBack: () => {},
        onContext: () => {},
        onStats: () => {},
        onManual: () => {},
    }

    assert.deepEqual(renderView(statusView(api, "Disabled", "message"), components), {
        rendered: "status",
    })
    assert.deepEqual(renderView(pageView("context", pageInput), components), {
        rendered: "context",
    })
    assert.deepEqual(renderView(pageView("stats", pageInput), components), {
        rendered: "stats",
    })
    assert.deepEqual(renderView(pageView("panel", pageInput), components), {
        rendered: "panel",
    })
    assert.deepEqual(calls, ["status:Disabled", "context", "stats", "panel"])
})

interface FakeContextOptions {
    location?: { directory: string }
    route?: { type: string; sessionID?: string }
}

function fakeContext(options: FakeContextOptions = {}) {
    const calls = {
        status: [] as Array<{ input: unknown; options: unknown }>,
        snapshot: [] as Array<{ input: unknown; options: unknown }>,
        manual: [] as Array<{ input: unknown; options: unknown }>,
        dialogs: [] as Array<{ kind: string; value: unknown }>,
        defaultLocations: 0,
        cleared: 0,
    }
    const client = {
        status: async (input: unknown, callOptions: unknown) => {
            calls.status.push({ input, options: callOptions })
            return status
        },
        snapshot: async (input: unknown, callOptions: unknown) => {
            calls.snapshot.push({ input, options: callOptions })
            return snapshot
        },
        manual: async (input: unknown, callOptions: unknown) => {
            calls.manual.push({ input, options: callOptions })
            return { ok: true }
        },
    }
    const ctx = {
        client: {
            rpc: (definition: { id: string }) => {
                assert.equal(definition.id, "dcp")
                return client
            },
        },
        location: options.location,
        data: {
            location: {
                default: () => {
                    calls.defaultLocations++
                    return { directory: "/fallback" }
                },
            },
        },
        renderer: fakeRenderer(),
        theme: currentTheme(),
        ui: {
            dialog: {
                clear: () => {
                    calls.cleared++
                },
                set: (value: unknown) => calls.dialogs.push({ kind: "set", value }),
                show: (render: unknown) => calls.dialogs.push({ kind: "show", value: render }),
            },
            router: {
                current: () => options.route ?? { type: "session", sessionID: "ses_host" },
            },
        },
    }
    return { ctx, calls }
}

test("createHost defaults the RPC location and forwards every RPC payload", async () => {
    const { ctx, calls } = fakeContext()
    const host = createHost(ctx as never)

    assert.deepEqual(host.route(), { type: "session", sessionID: "ses_host" })
    assert.deepEqual(await host.status(), status)
    assert.deepEqual(await host.snapshot("ses_host"), snapshot)
    assert.deepEqual(await host.manual("ses_host", true), { ok: true })

    const location = { directory: "/fallback" }
    assert.deepEqual(calls.status, [{ input: {}, options: { location } }])
    assert.deepEqual(calls.snapshot, [{ input: { sessionID: "ses_host" }, options: { location } }])
    assert.deepEqual(calls.manual, [
        { input: { sessionID: "ses_host", enabled: true }, options: { location } },
    ])
    assert.equal(calls.defaultLocations, 3)

    host.api.ui.dialog.clear()
    assert.equal(calls.cleared, 1)
})

test("createHost prefers an explicit location over the data default", async () => {
    const location = { directory: "/explicit" }
    const { ctx, calls } = fakeContext({ location })
    const host = createHost(ctx as never)

    await host.status()

    assert.deepEqual(calls.status, [{ input: {}, options: { location } }])
    assert.equal(calls.defaultLocations, 0)
})

test("createHost shows views with xlarge presentation and reports errors", () => {
    const { ctx, calls } = fakeContext()
    const host = createHost(ctx as never)

    host.show(statusView(host.api, "No session", "Open a session first."))
    host.report(new Error("rpc unavailable"))

    assert.deepEqual(
        calls.dialogs.map((call) => call.kind),
        ["set", "show", "set", "show"],
    )
    assert.deepEqual(calls.dialogs[0], { kind: "set", value: { size: "xlarge" } })
    assert.deepEqual(calls.dialogs[2], { kind: "set", value: { size: "xlarge" } })
    assert.equal(typeof calls.dialogs[1].value, "function")
    assert.equal(typeof calls.dialogs[3].value, "function")
})

interface FakeHostOptions {
    route?: { type: string; sessionID?: string }
    statusError?: Error
    statusDisabled?: boolean
    snapshotError?: Error
    manualError?: Error
}

function fakeHost(options: FakeHostOptions = {}) {
    const shown: DialogView[] = []
    const reports: unknown[] = []
    const manual: Array<{ sessionID: string; enabled: boolean }> = []
    const calls = { status: 0, snapshot: 0 }
    const host: DialogHost = {
        api: fakeApi(),
        route: () => (options.route ?? { type: "session", sessionID: "ses_page" }) as never,
        status: async () => {
            calls.status++
            if (options.statusError) throw options.statusError
            return { ...status, enabled: !options.statusDisabled }
        },
        snapshot: async () => {
            calls.snapshot++
            if (options.snapshotError) throw options.snapshotError
            return snapshot as never
        },
        manual: async (sessionID, enabled) => {
            manual.push({ sessionID, enabled })
            if (options.manualError) throw options.manualError
            return {}
        },
        show: (view) => shown.push(view),
        report: (cause) => reports.push(cause),
    }
    return { host, shown, reports, manual, calls }
}

const flush = () => new Promise((resolve) => setImmediate(resolve))

test("openPage guides to a session before any RPC request", async () => {
    const { host, shown, calls } = fakeHost({ route: { type: "home" } })

    await openPage("panel", host)

    assert.equal(shown.length, 1)
    assert.equal(shown[0].kind, "status")
    assert.equal(shown[0].props.eyebrow, "No session")
    assert.equal(calls.status, 0)
    assert.equal(calls.snapshot, 0)
})

test("openPage shows the disabled dialog without fetching a snapshot", async () => {
    const { host, shown, calls } = fakeHost({ statusDisabled: true })

    await openPage("panel", host)

    assert.equal(shown.length, 1)
    assert.equal(shown[0].kind, "status")
    assert.equal(shown[0].props.eyebrow, "Disabled")
    assert.equal(calls.status, 1)
    assert.equal(calls.snapshot, 0)
})

test("openPage routes to the context page and back to the panel", async () => {
    const { host, shown } = fakeHost()

    await openPage("context", host)

    assert.equal(shown.length, 1)
    assert.equal(shown[0].kind, "context")
    assert.deepEqual(shown[0].props.breakdown, snapshot.context)
    shown[0].props.onBack()
    await flush()
    assert.equal(shown.at(-1)?.kind, "panel")
})

test("openPage routes to the stats page and back to the panel", async () => {
    const { host, shown } = fakeHost()

    await openPage("stats", host)

    assert.equal(shown.length, 1)
    assert.equal(shown[0].kind, "stats")
    assert.deepEqual(shown[0].props.report, snapshot.stats)
    shown[0].props.onBack()
    await flush()
    assert.equal(shown.at(-1)?.kind, "panel")
})

test("openPage renders the panel and wires its view actions", async () => {
    const { host, shown, manual } = fakeHost()

    await openPage("panel", host)

    assert.equal(shown[0].kind, "panel")
    assert.equal(shown[0].props.manualMode, true)
    assert.equal(shown[0].props.canCompress, false)
    assert.equal(shown[0].props.blockedReason, "denied")
    assert.equal(shown[0].props.version, "3.2.2")
    assert.equal(shown[0].props.commit, "abc1234")

    shown[0].props.onContext()
    await flush()
    assert.equal(shown.at(-1)?.kind, "context")

    shown[0].props.onStats()
    await flush()
    assert.equal(shown.at(-1)?.kind, "stats")

    shown[0].props.onManual(true)
    await flush()
    assert.deepEqual(manual, [{ sessionID: "ses_page", enabled: true }])
    assert.equal(shown.at(-1)?.kind, "panel")
})

test("openPage reports a rejected manual toggle", async () => {
    const { host, shown, reports } = fakeHost({ manualError: new Error("manual failed") })

    await openPage("panel", host)
    shown[0].props.onManual(false)
    await flush()

    assert.equal(reports.length, 1)
    assert.equal((reports[0] as Error).message, "manual failed")
})

test("openPage reports status and snapshot failures", async () => {
    const statusFailure = fakeHost({ statusError: new Error("status failed") })
    await openPage("panel", statusFailure.host)
    assert.equal(statusFailure.reports.length, 1)
    assert.equal(statusFailure.shown.length, 0)

    const snapshotFailure = fakeHost({ snapshotError: new Error("snapshot failed") })
    await openPage("panel", snapshotFailure.host)
    assert.equal(snapshotFailure.reports.length, 1)
    assert.equal(snapshotFailure.shown.length, 0)
})
