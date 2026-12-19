import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import {
    createJourneyHarness,
    findKey,
    findKind,
    flush,
    flatten,
    pluginHalf,
    treeJson,
} from "./helpers/gui-journey.ts"
import type { JourneyCapture, JourneyHarness } from "./helpers/gui-journey.ts"
import { AGENT_WARNING_TEXT } from "../gui/model.ts"

const WIDTHS = [320, 480, 768, 1128]

function head(): string {
    try {
        return execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim()
    } catch {
        return "unknown"
    }
}

const artifactRoot = path.join("tests", "visual", "artifacts", head(), "layer-a")

function capture(
    harness: JourneyHarness,
    journey: string,
    width: number,
    step: string,
    sessionId = "ses_a",
    directory = "/work/a",
): JourneyCapture {
    const captured = harness.capture(step, width, sessionId, directory)
    const directoryPath = path.join(artifactRoot, journey, String(width))
    mkdirSync(directoryPath, { recursive: true })
    writeFileSync(
        path.join(directoryPath, `${step}.view.json`),
        `${JSON.stringify(captured.view, null, 2)}\n`,
    )
    writeFileSync(
        path.join(directoryPath, `${step}.tree.json`),
        `${JSON.stringify(treeJson(captured.tree), null, 2)}\n`,
    )
    return captured
}

function assertContained(captured: JourneyCapture): void {
    assert.equal(captured.tree.props.key, "dcp-panel")
    assert.equal(captured.tree.props.minW, 0)
    assert.equal(captured.tree.props.shrink, true)
    if (captured.view.body.kind === "data") {
        for (const key of ["context-card", "session-stats-card", "manual-card", "oob-card"]) {
            const card = findKey(captured.tree, key)
            assert.ok(card, `${key} is rendered`)
            assert.equal(card.props.minW, 0, `${key} cannot force horizontal overflow`)
            assert.equal(card.props.shrink, true, `${key} shrinks with the panel`)
        }
    }
    for (const node of flatten(captured.tree)) {
        if (node.kind !== "text") {
            continue
        }
        if (node.props.wrap === true) {
            assert.equal(
                node.props.w,
                "full",
                `wrapped copy "${String(node.content)}" spans its card`,
            )
        }
        if (node.props.mono === true) {
            assert.equal(node.props.shrink, true, `mono value "${String(node.content)}" shrinks`)
            assert.equal(node.props.minW, 0, `mono value "${String(node.content)}" has minW 0`)
            assert.equal(
                node.props.noWrap,
                true,
                `mono value "${String(node.content)}" is one line`,
            )
            assert.equal(
                node.props.truncate,
                true,
                `mono value "${String(node.content)}" truncates`,
            )
        }
    }
}

function assertReadyData(captured: JourneyCapture, liveTotal: number): void {
    assert.equal(captured.view.body.kind, "data")
    if (captured.view.body.kind !== "data") {
        throw new Error("expected a data body")
    }
    assert.ok(captured.texts.includes("This session"))
    assert.equal(captured.view.body.context.headline.includes("~"), true)
    const snapshotText = `~${liveTotal.toLocaleString("en-US")} tokens · current estimate`
    assert.ok(captured.texts.includes(snapshotText), `headline ${snapshotText}`)
}

test("journey layer A drives a real window through the ready panel at every width", async () => {
    for (const width of WIDTHS) {
        const harness = createJourneyHarness()
        harness.setup()
        const session = {
            id: "ses_a",
            serverId: "srv-a",
            directory: "/work/a",
            agent: "build",
        }
        harness.sessions.getResult = session

        const before = capture(harness, "wide-ready-panel", width, "before")
        assert.equal(before.view.body.kind, "message")
        assert.ok(before.texts.includes("Select a session to see DCP stats."))
        assertContained(before)

        harness.server.queueStatus()
        harness.server.queueSnapshot()
        harness.panel().onFocus({ sessionId: "ses_a", directory: "/work/a", width, height: 600 })
        const action = capture(harness, "wide-ready-panel", width, "action")
        assert.ok(["loading", "message"].includes(action.view.body.kind))
        assertContained(action)

        await flush()
        const after = capture(harness, "wide-ready-panel", width, "after")
        assertReadyData(after, 1500)
        assert.equal(after.view.header.badge?.text, "DCP available")
        assert.equal(after.view.canRefresh, true)
        assert.equal(after.view.agentWarning, null)
        assert.equal(findKind(after.tree, "switch")[0]?.props.disabled, false)
        assertContained(after)

        assert.deepEqual(
            harness.server.calls.map((call) => call.method),
            ["status", "snapshot"],
        )
        assert.deepEqual(harness.server.calls[1]?.input, { sessionID: "ses_a" })
        assert.equal(harness.sessions.getCalls[0], "ses_a")
        assert.equal(harness.sessions.routedCalls, 0)
    }
})

test("journey layer A keeps agentless chat switches visible and recovers on refocus", async () => {
    for (const width of WIDTHS) {
        const harness = createJourneyHarness()
        harness.setup()
        const sessionA = {
            id: "ses_a",
            serverId: "srv-a",
            directory: "/work/a",
            agent: "build",
        }
        const sessionB = {
            id: "ses_b",
            serverId: "srv-b",
            directory: "/work/b",
        }
        const sessionBWithAgent = { ...sessionB, agent: "build" }

        harness.sessions.getResult = sessionA
        harness.server.queueStatus()
        harness.server.queueSnapshot({ context: { ...snapshotFixtureContext(), liveTotal: 1111 } })
        harness.panel().onFocus({ sessionId: "ses_a", directory: "/work/a", width, height: 600 })
        await flush()
        const before = capture(harness, "chat-switch-no-agent", width, "before")
        assertReadyData(before, 1111)

        harness.server.queueStatus()
        harness.server.queueSnapshot({ context: { ...snapshotFixtureContext(), liveTotal: 2222 } })
        harness.sessions.getResult = sessionB
        harness.sessions.route(sessionB)
        const action = capture(harness, "chat-switch-no-agent", width, "action", "ses_b", "/work/b")
        assert.equal(action.view.body.kind, "loading")
        assert.equal(action.view.canRefresh, false)
        assertContained(action)

        await flush()
        const after = capture(harness, "chat-switch-no-agent", width, "after", "ses_b", "/work/b")
        assertReadyData(after, 2222)
        assert.equal(after.view.agentWarning, AGENT_WARNING_TEXT)
        assert.ok(after.texts.includes(AGENT_WARNING_TEXT))
        assert.equal(after.view.canRefresh, true)
        assert.equal(findKind(after.tree, "switch")[0]?.props.disabled, true)
        assert.equal(findKey(after.tree, "oob-instruction")?.props.disabled, true)
        assert.equal(findKey(after.tree, "oob-preview")?.props.disabled, true)
        assertContained(after)

        harness.server.queueStatus()
        harness.server.queueSnapshot({ context: { ...snapshotFixtureContext(), liveTotal: 3333 } })
        harness.sessions.route(sessionBWithAgent)
        await flush()
        const agentAppeared = capture(
            harness,
            "chat-switch-no-agent",
            width,
            "agent-appears",
            "ses_b",
            "/work/b",
        )
        assertReadyData(agentAppeared, 3333)
        assert.equal(agentAppeared.view.agentWarning, null)
        assert.equal(findKind(agentAppeared.tree, "switch")[0]?.props.disabled, false)
        assertContained(agentAppeared)

        harness.server.queueStatus()
        harness.server.queueSnapshot({ context: { ...snapshotFixtureContext(), liveTotal: 4444 } })
        harness.sessions.getResult = sessionBWithAgent
        harness.panel().onFocus({ sessionId: "ses_b", directory: "/work/b", width, height: 600 })
        await flush()
        const refocus = capture(
            harness,
            "chat-switch-no-agent",
            width,
            "refocus",
            "ses_b",
            "/work/b",
        )
        assertReadyData(refocus, 4444)
        assert.equal(refocus.view.agentWarning, null)
        assert.equal(harness.sessions.getCalls.at(-1), "ses_b")

        harness.sessions.getResult = sessionA
        harness.server.queueStatus()
        harness.server.queueSnapshot({ context: { ...snapshotFixtureContext(), liveTotal: 5555 } })
        harness.sessions.route(sessionA)
        await flush()
        const switchedBack = capture(
            harness,
            "chat-switch-no-agent",
            width,
            "switch-back",
            "ses_a",
            "/work/a",
        )
        await flush()
        assertReadyData(switchedBack, 5555)
        assert.equal(switchedBack.view.agentWarning, null)
        assert.equal(
            (harness.server.calls.at(-1)?.input as { sessionID: string } | undefined)?.sessionID,
            "ses_a",
        )
        assert.equal(switchedBack.texts.includes(AGENT_WARNING_TEXT), false)

        harness.server.queueStatus()
        harness.server.queueSnapshot({ context: { ...snapshotFixtureContext(), liveTotal: 5555 } })
        harness.sessions.connect(false)
        await flush()
        const offline = capture(
            harness,
            "chat-switch-no-agent",
            width,
            "offline",
            "ses_a",
            "/work/a",
        )
        assert.equal(offline.view.canRefresh, true)
        assert.equal(offline.view.header.badge?.text, "DCP unavailable")

        harness.server.queueStatus()
        harness.server.queueSnapshot({ context: { ...snapshotFixtureContext(), liveTotal: 5555 } })
        harness.sessions.connect(true)
        await flush()
        const online = capture(
            harness,
            "chat-switch-no-agent",
            width,
            "reconnect",
            "ses_a",
            "/work/a",
        )
        assertReadyData(online, 5555)
        assert.equal(online.view.header.badge?.text, "DCP available")
        assertContained(online)
    }

    assert.equal(pluginHalf.kind, "half")
    assert.equal(typeof pluginHalf.setup, "function")

    const manifestPath = path.join(artifactRoot, "manifest.json")
    mkdirSync(path.dirname(manifestPath), { recursive: true })
    writeFileSync(
        manifestPath,
        `${JSON.stringify(
            {
                layer: "A",
                head: head(),
                widths: WIDTHS,
                journeys: ["wide-ready-panel", "chat-switch-no-agent"],
                steps: ["before", "action", "after"],
                note: "Deterministic view-model/tree captures from the real gui/init.ts, controller and renderer through an injected host. Layer A cannot prove geometry and does not satisfy the R-0013 screenshot gate.",
            },
            null,
            2,
        )}\n`,
    )
})

function snapshotFixtureContext(): {
    system: number
    user: number
    assistant: number
    tools: number
    summaries: number
    toolCount: number
    toolsInContextCount: number
    prunedTokens: number
    prunedToolCount: number
    prunedMessageCount: number
    total: number
    reportedTotal: number
    liveTotal: number
    systemKnown: boolean
    reportedFresh: boolean
} {
    return {
        system: 100,
        user: 200,
        assistant: 300,
        tools: 400,
        summaries: 500,
        toolCount: 6,
        toolsInContextCount: 4,
        prunedTokens: 700,
        prunedToolCount: 2,
        prunedMessageCount: 1,
        total: 999,
        reportedTotal: 1200,
        liveTotal: 1500,
        systemKnown: true,
        reportedFresh: true,
    }
}
