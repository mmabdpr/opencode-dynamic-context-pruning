import assert from "node:assert/strict"
import type { LayerAMatrixDefinition, LayerAMatrixJourney } from "../matrix.ts"
import { LAYER_A_MATRIX } from "../matrix.ts"
import { byteLength, sha256Hex } from "./artifacts.ts"
import type { ArtifactSink } from "./artifacts.ts"
import { canonicalJson } from "./canonical.ts"
import {
    AGENTLESS_SESSION_B,
    AGENT_SESSION_B,
    emptySnapshotResponse,
    FIXED_CLOCK,
    httpFailureResponse,
    manualResponse,
    planResponse,
    runFailureResponse,
    runResponse,
    SESSION_A,
    snapshotResponse,
    statusResponse,
    type LayerASession,
} from "./fixtures.ts"
import {
    AGENT_WARNING_TEXT,
    DISABLED_TEXT,
    EMPTY_DATA_TEXT,
    IDLE_TEXT,
    LOADING_TEXT,
    NO_SESSION_TEXT,
    type PanelViewModel,
} from "../../../gui/model.ts"
import { OOB_FAILURE_TEXT } from "../../../gui/oob.ts"
import { RPC_MESSAGES } from "../../../gui/rpc.ts"
import { createLayerAHost } from "./host.ts"
import type { HostRenderResult, LayerAHost, PendingRpc, RpcCallRecord } from "./host.ts"
import { treeTexts, walkNodes } from "./tree.ts"
import type { LayerANode, LayerATreeNode } from "./tree.ts"
import {
    layerAMatrixDigest,
    layerAMatrixShape,
    layerAStepPaths,
    validateGeometry,
    validateManifest,
    validateMatrix,
    validateSemanticTokens,
    type GeometryReport,
    type LayerAManifest,
    type ManifestFile,
    type ManifestStep,
    type TokenReport,
} from "./validators.ts"

export const LAYER_A_NOTE =
    "Layer A supporting-only: deterministic per-step view/tree captures from the real GUI wiring over an injected host and a fixed clock. Not R-0013 or R-0014 evidence; real-host VM screenshots and the review-hash gate are out of scope."

export interface RpcExpectation {
    rpcId?: string
    method: string
    input?: unknown
    options?: unknown
}

export function assertRpcCall(
    call: Pick<RpcCallRecord, "rpcId" | "method" | "input" | "options">,
    expected: RpcExpectation,
): void {
    assert.equal(call.rpcId, expected.rpcId ?? "dcp", `unexpected rpcId for ${expected.method}`)
    assert.equal(call.method, expected.method, "unexpected RPC method")
    if ("input" in expected) {
        assert.deepEqual(call.input, expected.input, `unexpected input for RPC ${expected.method}`)
    }
    if ("options" in expected) {
        assert.deepEqual(
            call.options,
            expected.options,
            `unexpected options for RPC ${expected.method}`,
        )
    }
}

function targetOptions(session: LayerASession): { server: string; directory: string } {
    return { server: session.serverId, directory: session.directory }
}

function compressOptions(session: LayerASession): {
    server: string
    directory: string
    timeout: number
} {
    return { server: session.serverId, directory: session.directory, timeout: 300 }
}

function compressRequest(
    session: LayerASession,
    dryRun: boolean,
    instruction?: string,
): Record<string, unknown> {
    const input: Record<string, unknown> = {
        sessionID: session.id,
        timeoutMinutes: 4,
        dryRun,
    }
    if (instruction !== undefined) input.instruction = instruction
    return input
}

function mustNode(node: LayerANode | undefined, label: string): LayerANode {
    if (node === undefined) throw new Error(`missing rendered node: ${label}`)
    return node
}

function findByKey(root: LayerANode, key: string): LayerANode {
    return mustNode(
        walkNodes(root).find((node) => node.props.key === key),
        `key ${key}`,
    )
}

function findButtonByKey(root: LayerANode, key: string): LayerANode {
    return mustNode(
        walkNodes(root).find((node) => node.kind === "button" && node.props.key === key),
        `button key ${key}`,
    )
}

function findButtonByText(root: LayerANode, text: string): LayerANode {
    return mustNode(
        walkNodes(root).find((node) => node.kind === "button" && node.props.text === text),
        `button text ${text}`,
    )
}

function findSwitchByLabel(root: LayerANode, label: string): LayerANode {
    return mustNode(
        walkNodes(root).find((node) => node.kind === "switch" && node.props.label === label),
        `switch label ${label}`,
    )
}

function findCollapsibleByKey(root: LayerANode, key: string): LayerANode {
    return mustNode(
        walkNodes(root).find((node) => node.kind === "collapsible" && node.props.key === key),
        `collapsible key ${key}`,
    )
}

function handler(node: LayerANode, prop: string): (...args: unknown[]) => unknown {
    const value = node.props[prop]
    if (typeof value !== "function") throw new Error(`${node.kind} is missing handler ${prop}`)
    return value as (...args: unknown[]) => unknown
}

function pressEnabledButton(node: LayerANode): void {
    assert.equal(
        node.props.disabled,
        false,
        `button ${String(node.props.key ?? node.props.text)} should be enabled`,
    )
    handler(node, "onPress")({ kind: "press" })
}

function pressButton(node: LayerANode): void {
    assert.notEqual(
        node.props.disabled,
        true,
        `button ${String(node.props.key ?? node.props.text)} should not be disabled`,
    )
    handler(node, "onPress")({ kind: "press" })
}

function toggleSwitch(node: LayerANode, checked: boolean): void {
    assert.equal(node.props.disabled, false, `switch ${String(node.props.label)} should be enabled`)
    handler(node, "onChange")({ kind: "change", checked })
}

function toggleCollapsible(node: LayerANode, open: boolean): void {
    handler(node, "onToggle")({ kind: "change", open })
}

type PanelView = PanelViewModel
type LoadingBody = Extract<PanelView["body"], { kind: "loading" }>
type MessageBody = Extract<PanelView["body"], { kind: "message" }>
type DataBody = Extract<PanelView["body"], { kind: "data" }>

function expectLoading(view: PanelView): LoadingBody {
    assert.equal(view.body.kind, "loading")
    if (view.body.kind !== "loading") throw new Error("expected loading body")
    return view.body
}

function expectMessage(view: PanelView): MessageBody {
    assert.equal(view.body.kind, "message")
    if (view.body.kind !== "message") throw new Error("expected message body")
    return view.body
}

function expectData(view: PanelView): DataBody {
    assert.equal(view.body.kind, "data")
    if (view.body.kind !== "data") throw new Error("expected data body")
    return view.body
}

function expectTexts(step: CapturedStep, expected: readonly string[]): void {
    const texts = treeTexts(step.json)
    for (const text of expected) {
        assert.ok(texts.includes(text), `missing text ${JSON.stringify(text)} in ${step.step}`)
    }
}

export interface CapturedStep {
    journey: string
    width: number
    step: string
    node: LayerANode
    json: LayerATreeNode
    view: PanelViewModel
    geometry: GeometryReport
    tokens: TokenReport
}

interface Ledger {
    steps: ManifestStep[]
    files: ManifestFile[]
}

interface JourneyContext {
    readonly host: LayerAHost
    readonly width: number
    readonly journey: LayerAMatrixJourney
    setPanelProps(sessionId: string, directory: string): void
    render(): HostRenderResult
    capture(stepId: string): Promise<CapturedStep>
    nextRpc(method?: string): Promise<PendingRpc>
    assertRpc(
        call: Pick<RpcCallRecord, "rpcId" | "method" | "input" | "options">,
        expected: RpcExpectation,
    ): void
    assertNoPendingRpc(): void
    assertComplete(): void
    ledger(): Ledger
}

async function createJourneyContext(options: {
    host: LayerAHost
    journey: LayerAMatrixJourney
    width: number
    sink: ArtifactSink
    allowlist: ReadonlySet<string>
}): Promise<JourneyContext> {
    const { host, journey, width, sink, allowlist } = options
    let panelSessionId = SESSION_A.id
    let panelDirectory = SESSION_A.directory
    let nextStepIndex = 0
    const ledger: Ledger = { steps: [], files: [] }

    const render = (): HostRenderResult =>
        host.render({ width, sessionId: panelSessionId, directory: panelDirectory })

    const capture = async (stepId: string): Promise<CapturedStep> => {
        const expected = journey.steps[nextStepIndex]
        if (expected === undefined) {
            throw new Error(
                `Journey ${journey.id}/${width}: unexpected extra step capture ${stepId}`,
            )
        }
        if (expected.id !== stepId) {
            throw new Error(
                `Journey ${journey.id}/${width}: expected step ${expected.id}, got ${stepId}`,
            )
        }
        const rendered = render()
        const geometry = validateGeometry(rendered.json, width)
        if (!geometry.ok) {
            throw new Error(
                `Geometry failure at ${journey.id}/${width}/${stepId}: ${geometry.failures.join("; ")}`,
            )
        }
        const tokens = validateSemanticTokens(rendered.json, allowlist)
        if (!tokens.ok) {
            throw new Error(
                `Semantic token failure at ${journey.id}/${width}/${stepId}: ${tokens.failures.join("; ")}`,
            )
        }
        assert.ok(
            typeof rendered.version === "string" && rendered.version.startsWith("dcp:"),
            `panel memo version must start with dcp: (${String(rendered.version)})`,
        )
        const paths = layerAStepPaths(journey.id, width, stepId)
        const viewText = `${canonicalJson(rendered.view)}\n`
        const treeText = `${canonicalJson(rendered.json)}\n`
        await sink.write(paths.view, viewText)
        await sink.write(paths.tree, treeText)
        ledger.files.push(
            {
                path: paths.view,
                kind: "view",
                sha256: sha256Hex(viewText),
                bytes: byteLength(viewText),
            },
            {
                path: paths.tree,
                kind: "tree",
                sha256: sha256Hex(treeText),
                bytes: byteLength(treeText),
            },
        )
        const manifestStep: ManifestStep = {
            journey: journey.id,
            width,
            step: stepId,
            states: [...expected.states],
            skipped: false,
            view: paths.view,
            tree: paths.tree,
            geometry,
            tokens,
        }
        ledger.steps.push(manifestStep)
        nextStepIndex += 1
        return {
            journey: journey.id,
            width,
            step: stepId,
            node: rendered.node,
            json: rendered.json,
            view: rendered.view,
            geometry,
            tokens,
        }
    }

    const nextRpc = (method?: string): Promise<PendingRpc> => host.rpc.next(method)
    const assertNoPendingRpc = (): void => {
        const pending = host.rpc.pending()
        if (pending.length > 0) {
            throw new Error(
                `Journey ${journey.id}/${width}: pending RPC not settled: ${pending
                    .map((call) => call.method)
                    .join(", ")}`,
            )
        }
    }
    const assertComplete = (): void => {
        if (nextStepIndex !== journey.steps.length) {
            const remaining = journey.steps.slice(nextStepIndex).map((step) => step.id)
            throw new Error(
                `Journey ${journey.id}/${width}: matrix steps not captured: ${remaining.join(", ")}`,
            )
        }
        assertNoPendingRpc()
    }

    return {
        host,
        width,
        journey,
        setPanelProps(sessionId, directory) {
            panelSessionId = sessionId
            panelDirectory = directory
        },
        render,
        capture,
        nextRpc,
        assertRpc: assertRpcCall,
        assertNoPendingRpc,
        assertComplete,
        ledger: () => ledger,
    }
}

function focusSession(ctx: JourneyContext, session: LayerASession): void {
    ctx.host.sessions.setKnown(session)
    ctx.setPanelProps(session.id, session.directory)
    ctx.host.focus({ sessionId: session.id, directory: session.directory, width: ctx.width })
}

function expectDisabledStatus(view: PanelView): void {
    assert.deepEqual(view.header.badge, { text: "Controls disabled", tone: "warning" })
}

async function settleReady(
    ctx: JourneyContext,
    session: LayerASession,
    options: { snapshot?: Parameters<typeof snapshotResponse>[0]; liveTotal?: number } = {},
): Promise<void> {
    const host = ctx.host
    const statusCall = await ctx.nextRpc("status")
    assertRpcCall(statusCall, {
        rpcId: "dcp",
        method: "status",
        input: {},
        options: targetOptions(session),
    })
    statusCall.respond(statusResponse())
    const snapshotCall = await ctx.nextRpc("snapshot")
    assertRpcCall(snapshotCall, {
        rpcId: "dcp",
        method: "snapshot",
        input: { sessionID: session.id },
        options: targetOptions(session),
    })
    const snapshot = options.snapshot ?? {}
    if (options.liveTotal !== undefined) {
        snapshot.context = { ...(snapshot.context ?? {}), liveTotal: options.liveTotal }
    }
    snapshotCall.respond(snapshotResponse(snapshot))
    await host.waitFor(() => {
        const state = host.controller.getState()
        return state.phase === "ready" && !state.refreshing && !state.manualPending
    }, "ready panel")
}

async function startReady(
    ctx: JourneyContext,
    session: LayerASession = SESSION_A,
    options: { snapshot?: Parameters<typeof snapshotResponse>[0]; liveTotal?: number } = {},
): Promise<void> {
    focusSession(ctx, session)
    await settleReady(ctx, session, options)
}

async function preparePreview(
    ctx: JourneyContext,
    session: LayerASession = SESSION_A,
): Promise<HostRenderResult> {
    const host = ctx.host
    await startReady(ctx, session)
    host.editors.instruction.setText("summarize stale tool output")
    const before = ctx.render()
    pressEnabledButton(findButtonByKey(before.node, "oob-preview"))
    const dryRun = await ctx.nextRpc("compress")
    assertRpcCall(dryRun, {
        rpcId: "dcp",
        method: "compress",
        input: compressRequest(session, true, "summarize stale tool output"),
        options: compressOptions(session),
    })
    dryRun.respond(planResponse())
    await host.waitFor(() => {
        const state = host.controller.getState()
        return state.oob.preview !== null && !state.oob.previewPending
    }, "oob preview")
    return ctx.render()
}

function openConfirm(ctx: JourneyContext, preview: { node: LayerANode }): HostRenderResult {
    pressEnabledButton(findButtonByKey(preview.node, "oob-run"))
    return ctx.render()
}

async function startConfirmedRun(
    ctx: JourneyContext,
    confirm: { node: LayerANode },
    session: LayerASession = SESSION_A,
): Promise<PendingRpc> {
    pressEnabledButton(findButtonByKey(confirm.node, "oob-confirm"))
    const runCall = await ctx.nextRpc("compress")
    assertRpcCall(runCall, {
        rpcId: "dcp",
        method: "compress",
        input: compressRequest(session, false, "summarize stale tool output"),
        options: compressOptions(session),
    })
    return runCall
}

async function settlePostRunRefresh(
    ctx: JourneyContext,
    session: LayerASession,
    liveTotal?: number,
): Promise<void> {
    const host = ctx.host
    const statusCall = await ctx.nextRpc("status")
    assertRpcCall(statusCall, {
        rpcId: "dcp",
        method: "status",
        input: {},
        options: targetOptions(session),
    })
    statusCall.respond(statusResponse())
    const snapshotCall = await ctx.nextRpc("snapshot")
    assertRpcCall(snapshotCall, {
        rpcId: "dcp",
        method: "snapshot",
        input: { sessionID: session.id },
        options: targetOptions(session),
    })
    const snapshot: Parameters<typeof snapshotResponse>[0] = {}
    if (liveTotal !== undefined) snapshot.context = { liveTotal }
    snapshotCall.respond(snapshotResponse(snapshot))
    await host.waitFor(() => {
        const state = host.controller.getState()
        return state.phase === "ready" && !state.refreshing && !state.oob.runPending
    }, "post-run ready panel")
}

type JourneyScript = (ctx: JourneyContext) => Promise<void>

const JOURNEY_SCRIPTS: Record<string, JourneyScript> = {
    "ready-connected": async (ctx) => {
        const host = ctx.host
        const session = SESSION_A
        focusSession(ctx, session)
        const statusCall = await ctx.nextRpc("status")
        assertRpcCall(statusCall, {
            rpcId: "dcp",
            method: "status",
            input: {},
            options: targetOptions(session),
        })
        assert.deepEqual(
            host.rpc.pending().map((call) => call.method),
            ["status"],
        )
        const loading = await ctx.capture("loading")
        const loadingBody = expectLoading(loading.view)
        assert.equal(loadingBody.text, LOADING_TEXT)
        assert.equal(loading.view.header.badge, null)
        assert.equal(loading.view.header.secondary, null)
        assert.equal(loading.view.canRefresh, false)
        assert.equal(loading.view.agentWarning, null)
        expectTexts(loading, [LOADING_TEXT])
        assert.equal(findButtonByText(loading.node, "Refresh").props.disabled, true)
        statusCall.respond(statusResponse())
        const snapshotCall = await ctx.nextRpc("snapshot")
        assertRpcCall(snapshotCall, {
            rpcId: "dcp",
            method: "snapshot",
            input: { sessionID: session.id },
            options: targetOptions(session),
        })
        snapshotCall.respond(snapshotResponse())
        await host.waitFor(() => {
            const state = host.controller.getState()
            return state.phase === "ready" && !state.refreshing
        }, "ready panel")
        const ready = await ctx.capture("ready")
        assert.deepEqual(ready.view.header.badge, { text: "DCP available", tone: "success" })
        assert.equal(ready.view.header.secondary, "v4.0.0 · abcdef1")
        assert.equal(ready.view.staleLabel, null)
        assert.equal(ready.view.notice, null)
        assert.equal(ready.view.agentWarning, null)
        assert.equal(ready.view.canRefresh, true)
        assert.equal(ready.view.allTimeOpen, false)
        const data = expectData(ready.view)
        assert.equal(data.context.headline, "~1,500 tokens · current estimate")
        assert.equal(data.context.systemNote, null)
        assert.equal(data.context.reportedLabel, "Last API report: ~1,200 tokens")
        assert.equal(
            data.context.historyLabel,
            "In analyzed history: ~700 tokens pruned · 2 tool calls · 1 messages",
        )
        assert.deepEqual(data.context.toolCounts, {
            inContextLabel: "In-context tool calls",
            inContextValue: "4",
            seenLabel: "Tool calls seen",
            seenValue: "6",
        })
        assert.equal(data.stats.tokens, "~700")
        assert.equal(data.stats.summaryTokens, "~500")
        assert.equal(data.stats.tools, "2")
        assert.equal(data.stats.messages, "1")
        assert.equal(data.stats.duration, "2.5 s")
        assert.deepEqual(data.stats.allTime, {
            tokens: "~9,000",
            tools: "18",
            messages: "7",
            sessions: "3",
        })
        assert.deepEqual(data.manual, {
            checked: false,
            stateText: "Off",
            disabled: false,
            pending: false,
            failure: null,
            help: data.manual.help,
        })
        assert.equal(data.oob.blockedText, null)
        assert.equal(data.oob.inputsDisabled, false)
        assert.equal(data.oob.canPreview, true)
        assert.equal(data.oob.preview, null)
        assert.equal(data.oob.canRequestRun, false)
        assert.equal(data.oob.result, null)
        assert.equal(data.compressionNote, null)
        assert.equal(data.emptyMessage, null)
        findByKey(ready.node, "context-card")
        findByKey(ready.node, "session-stats-card")
        findByKey(ready.node, "manual-card")
        findByKey(ready.node, "oob-card")
        findByKey(ready.node, "all-time")
        assert.equal(findButtonByText(ready.node, "Refresh").props.disabled, false)
        assert.equal(findSwitchByLabel(ready.node, "Manual mode").props.disabled, false)
        assert.equal(findButtonByKey(ready.node, "oob-preview").props.disabled, false)
        assert.equal(findButtonByKey(ready.node, "oob-run").props.disabled, true)
        assert.equal(findByKey(ready.node, "oob-instruction").props.disabled, false)
        assert.equal(findByKey(ready.node, "oob-timeout").props.disabled, false)
        expectTexts(ready, [
            "DCP",
            "Context",
            "This session",
            "Manual mode",
            "Compress out of band",
        ])
        assert.equal(findButtonByKey(ready.node, "oob-preview").props.text, "Preview")
        assert.equal(findButtonByKey(ready.node, "oob-run").props.text, "Run compression")
        assert.equal(findByKey(ready.node, "all-time").props.title, "All-time DCP stats")
        ctx.assertNoPendingRpc()
    },

    "no-session": async (ctx) => {
        const idle = await ctx.capture("idle")
        const idleBody = expectMessage(idle.view)
        assert.equal(idleBody.tone, "neutral")
        assert.equal(idleBody.text, IDLE_TEXT)
        assert.equal(idle.view.header.badge, null)
        assert.equal(idle.view.header.secondary, null)
        assert.equal(idle.view.canRefresh, false)
        assert.equal(idle.view.agentWarning, null)
        expectTexts(idle, [IDLE_TEXT])
        assert.equal(ctx.host.rpc.calls.length, 0)
        ctx.host.sessions.route(null)
        await ctx.host.waitFor(
            () => ctx.host.controller.getState().phase === "no-session",
            "no-session phase",
        )
        const noSession = await ctx.capture("no-session")
        const noSessionBody = expectMessage(noSession.view)
        assert.equal(noSessionBody.tone, "neutral")
        assert.equal(noSessionBody.text, NO_SESSION_TEXT)
        assert.equal(noSession.view.header.badge, null)
        assert.equal(noSession.view.canRefresh, false)
        expectTexts(noSession, [NO_SESSION_TEXT])
        assert.equal(ctx.host.rpc.calls.length, 0)
        assert.equal(
            walkNodes(noSession.node).some((node) => node.props.key === "manual-card"),
            false,
        )
    },

    "no-agent": async (ctx) => {
        const host = ctx.host
        const session = AGENTLESS_SESSION_B
        focusSession(ctx, session)
        const statusCall = await ctx.nextRpc("status")
        assertRpcCall(statusCall, {
            rpcId: "dcp",
            method: "status",
            input: {},
            options: targetOptions(session),
        })
        const loading = await ctx.capture("loading")
        expectLoading(loading.view)
        assert.equal(loading.view.agentWarning, AGENT_WARNING_TEXT)
        assert.equal(loading.view.header.badge, null)
        assert.equal(loading.view.canRefresh, false)
        expectTexts(loading, [AGENT_WARNING_TEXT, LOADING_TEXT])
        findByKey(loading.node, "agent-warning")
        statusCall.respond(statusResponse())
        const snapshotCall = await ctx.nextRpc("snapshot")
        assertRpcCall(snapshotCall, {
            rpcId: "dcp",
            method: "snapshot",
            input: { sessionID: session.id },
            options: targetOptions(session),
        })
        snapshotCall.respond(snapshotResponse())
        await host.waitFor(() => {
            const state = host.controller.getState()
            return state.phase === "ready" && !state.refreshing
        }, "agentless ready panel")
        const ready = await ctx.capture("ready")
        assert.deepEqual(ready.view.header.badge, { text: "DCP available", tone: "success" })
        assert.equal(ready.view.agentWarning, AGENT_WARNING_TEXT)
        assert.equal(ready.view.canRefresh, true)
        const data = expectData(ready.view)
        assert.equal(data.manual.disabled, true)
        assert.equal(data.manual.checked, false)
        assert.equal(data.oob.blockedText, "Select an agent to compress out of band.")
        assert.equal(data.oob.inputsDisabled, true)
        assert.equal(data.oob.canPreview, false)
        assert.equal(data.oob.canRequestRun, false)
        expectTexts(ready, [AGENT_WARNING_TEXT, "Select an agent to compress out of band."])
        assert.equal(findSwitchByLabel(ready.node, "Manual mode").props.disabled, true)
        assert.equal(findButtonByKey(ready.node, "oob-preview").props.disabled, true)
        assert.equal(findButtonByKey(ready.node, "oob-run").props.disabled, true)
        assert.equal(findByKey(ready.node, "oob-instruction").props.disabled, true)
        assert.equal(findByKey(ready.node, "oob-timeout").props.disabled, true)
        ctx.assertNoPendingRpc()
    },

    "chat-switch": async (ctx) => {
        const host = ctx.host
        focusSession(ctx, SESSION_A)
        await settleReady(ctx, SESSION_A)
        const before = await ctx.capture("before")
        assert.equal(expectData(before.view).context.headline, "~1,500 tokens · current estimate")
        assert.equal(before.view.agentWarning, null)
        assert.equal(findSwitchByLabel(before.node, "Manual mode").props.disabled, false)

        host.sessions.setKnown(AGENTLESS_SESSION_B)
        ctx.setPanelProps(AGENTLESS_SESSION_B.id, AGENTLESS_SESSION_B.directory)
        host.sessions.route(AGENTLESS_SESSION_B)
        const switchStatus = await ctx.nextRpc("status")
        assertRpcCall(switchStatus, {
            rpcId: "dcp",
            method: "status",
            input: {},
            options: targetOptions(AGENTLESS_SESSION_B),
        })
        const action = await ctx.capture("action")
        expectLoading(action.view)
        assert.equal(action.view.agentWarning, AGENT_WARNING_TEXT)
        assert.equal(action.view.header.badge, null)
        assert.equal(action.view.canRefresh, false)
        expectTexts(action, [LOADING_TEXT, AGENT_WARNING_TEXT])
        switchStatus.respond(statusResponse())
        const switchSnapshot = await ctx.nextRpc("snapshot")
        assertRpcCall(switchSnapshot, {
            rpcId: "dcp",
            method: "snapshot",
            input: { sessionID: AGENTLESS_SESSION_B.id },
            options: targetOptions(AGENTLESS_SESSION_B),
        })
        switchSnapshot.respond(snapshotResponse({ context: { liveTotal: 2222 } }))
        await host.waitFor(() => {
            const state = host.controller.getState()
            return state.phase === "ready" && !state.refreshing
        }, "second chat ready")
        const after = await ctx.capture("after")
        const afterData = expectData(after.view)
        assert.equal(afterData.context.headline, "~2,222 tokens · current estimate")
        assert.equal(after.view.agentWarning, AGENT_WARNING_TEXT)
        assert.equal(afterData.manual.disabled, true)
        assert.equal(afterData.oob.blockedText, "Select an agent to compress out of band.")
        assert.equal(afterData.oob.canPreview, false)
        expectTexts(after, [AGENT_WARNING_TEXT])

        host.sessions.setKnown(AGENT_SESSION_B)
        host.sessions.setRoutedSilently(AGENT_SESSION_B)
        host.render({
            width: ctx.width,
            sessionId: AGENT_SESSION_B.id,
            directory: AGENT_SESSION_B.directory,
        })
        await host.waitFor(() => !host.controller.getState().agentMissing, "agent recovery started")
        const recoveryStatus = await ctx.nextRpc("status")
        assertRpcCall(recoveryStatus, {
            rpcId: "dcp",
            method: "status",
            input: {},
            options: targetOptions(AGENT_SESSION_B),
        })
        recoveryStatus.respond(statusResponse())
        const recoverySnapshot = await ctx.nextRpc("snapshot")
        assertRpcCall(recoverySnapshot, {
            rpcId: "dcp",
            method: "snapshot",
            input: { sessionID: AGENT_SESSION_B.id },
            options: targetOptions(AGENT_SESSION_B),
        })
        recoverySnapshot.respond(snapshotResponse({ context: { liveTotal: 3333 } }))
        await host.waitFor(() => {
            const state = host.controller.getState()
            return state.phase === "ready" && !state.refreshing && !state.agentMissing
        }, "second chat agent recovery")
        const agentAppears = await ctx.capture("agent-appears")
        const recoveredData = expectData(agentAppears.view)
        assert.equal(recoveredData.context.headline, "~3,333 tokens · current estimate")
        assert.equal(agentAppears.view.agentWarning, null)
        assert.equal(recoveredData.manual.disabled, false)
        assert.equal(recoveredData.oob.blockedText, null)
        assert.equal(recoveredData.oob.canPreview, true)
        assert.equal(findButtonByKey(agentAppears.node, "oob-preview").props.disabled, false)
        assert.equal(findSwitchByLabel(agentAppears.node, "Manual mode").props.disabled, false)
        assert.deepEqual(
            host.rpc.calls.map((call) => call.method),
            ["status", "snapshot", "status", "snapshot", "status", "snapshot"],
        )
        ctx.assertNoPendingRpc()
    },

    disabled: async (ctx) => {
        const host = ctx.host
        const session = SESSION_A
        focusSession(ctx, session)
        const statusCall = await ctx.nextRpc("status")
        assertRpcCall(statusCall, {
            rpcId: "dcp",
            method: "status",
            input: {},
            options: targetOptions(session),
        })
        const loading = await ctx.capture("loading")
        expectLoading(loading.view)
        assert.equal(loading.view.canRefresh, false)
        statusCall.respond(statusResponse({ enabled: false }))
        await host.waitFor(() => {
            const state = host.controller.getState()
            return state.phase === "disabled" && !state.refreshing
        }, "disabled phase")
        const disabled = await ctx.capture("disabled")
        expectDisabledStatus(disabled.view)
        assert.equal(disabled.view.header.secondary, "v4.0.0 · abcdef1")
        const body = expectMessage(disabled.view)
        assert.equal(body.tone, "warning")
        assert.equal(body.text, DISABLED_TEXT)
        assert.equal(disabled.view.canRefresh, true)
        assert.equal(disabled.view.staleLabel, null)
        assert.equal(disabled.view.notice, null)
        assert.equal(disabled.view.agentWarning, null)
        expectTexts(disabled, [DISABLED_TEXT])
        assert.equal(
            walkNodes(disabled.node).some((node) => node.props.key === "manual-card"),
            false,
        )
        assert.deepEqual(
            host.rpc.calls.map((call) => call.method),
            ["status"],
        )
        ctx.assertNoPendingRpc()
    },

    "connection-lost": async (ctx) => {
        const host = ctx.host
        const session = SESSION_A
        await startReady(ctx, session)
        const connected = await ctx.capture("connected")
        assert.deepEqual(connected.view.header.badge, { text: "DCP available", tone: "success" })
        expectData(connected.view)
        assert.equal(connected.view.canRefresh, true)
        assert.equal(connected.view.notice, null)
        assert.equal(connected.view.staleLabel, null)

        host.server.connect(false)
        await host.waitFor(() => host.controller.getState().phase === "offline", "offline phase")
        const offline = await ctx.capture("offline")
        assert.deepEqual(offline.view.header.badge, { text: "DCP unavailable", tone: "danger" })
        assert.equal(offline.view.header.secondary, "v4.0.0 · abcdef1")
        expectData(offline.view)
        assert.deepEqual(offline.view.notice, { tone: "danger", text: RPC_MESSAGES.offline })
        assert.equal(offline.view.staleLabel, "Last updated 22:13:20 UTC · stale")
        assert.equal(offline.view.canRefresh, true)
        const offlineData = expectData(offline.view)
        assert.equal(offlineData.manual.disabled, true)
        assert.equal(
            offlineData.oob.blockedText,
            "Open a session with DCP available to compress out of band.",
        )
        expectTexts(offline, [RPC_MESSAGES.offline, "Last updated 22:13:20 UTC · stale"])
        findByKey(offline.node, "panel-notice")

        host.server.connect(true)
        const reconnectStatus = await ctx.nextRpc("status")
        assertRpcCall(reconnectStatus, {
            rpcId: "dcp",
            method: "status",
            input: {},
            options: targetOptions(session),
        })
        const reconnecting = await ctx.capture("reconnecting")
        assert.deepEqual(reconnecting.view.header.badge, {
            text: "DCP unavailable",
            tone: "danger",
        })
        assert.equal(reconnecting.view.canRefresh, false)
        assert.equal(reconnecting.view.staleLabel, "Last updated 22:13:20 UTC · stale")
        assert.deepEqual(reconnecting.view.notice, { tone: "danger", text: RPC_MESSAGES.offline })
        assert.equal(expectData(reconnecting.view).manual.disabled, true)
        reconnectStatus.respond(statusResponse())
        const reconnectSnapshot = await ctx.nextRpc("snapshot")
        assertRpcCall(reconnectSnapshot, {
            rpcId: "dcp",
            method: "snapshot",
            input: { sessionID: session.id },
            options: targetOptions(session),
        })
        reconnectSnapshot.respond(snapshotResponse({ context: { liveTotal: 3300 } }))
        await host.waitFor(() => {
            const state = host.controller.getState()
            return state.phase === "ready" && !state.refreshing
        }, "reconnected panel")
        const reconnected = await ctx.capture("reconnected")
        assert.deepEqual(reconnected.view.header.badge, {
            text: "DCP available",
            tone: "success",
        })
        assert.equal(reconnected.view.notice, null)
        assert.equal(reconnected.view.staleLabel, null)
        assert.equal(reconnected.view.canRefresh, true)
        const recovered = expectData(reconnected.view)
        assert.equal(recovered.context.headline, "~3,300 tokens · current estimate")
        assert.equal(recovered.manual.disabled, false)
        assert.equal(recovered.oob.blockedText, null)
        assert.equal(recovered.oob.canPreview, true)
        assert.deepEqual(
            host.rpc.calls.map((call) => call.method),
            ["status", "snapshot", "status", "snapshot"],
        )
        ctx.assertNoPendingRpc()
    },

    "status-error": async (ctx) => {
        const host = ctx.host
        const session = SESSION_A
        focusSession(ctx, session)
        const statusCall = await ctx.nextRpc("status")
        assertRpcCall(statusCall, {
            rpcId: "dcp",
            method: "status",
            input: {},
            options: targetOptions(session),
        })
        const loading = await ctx.capture("loading")
        expectLoading(loading.view)
        statusCall.respond(httpFailureResponse(500))
        await host.waitFor(() => {
            const state = host.controller.getState()
            return state.phase === "error" && !state.refreshing
        }, "error phase")
        const error = await ctx.capture("error")
        assert.deepEqual(error.view.header.badge, { text: "DCP unavailable", tone: "danger" })
        assert.equal(error.view.header.secondary, null)
        const errorBody = expectMessage(error.view)
        assert.equal(errorBody.tone, "danger")
        assert.equal(errorBody.text, "DCP request failed (HTTP 500).")
        assert.equal(error.view.canRefresh, true)
        assert.equal(error.view.notice, null)
        assert.equal(error.view.staleLabel, null)
        expectTexts(error, ["DCP request failed (HTTP 500)."])
        findByKey(error.node, "panel-message")
        assert.ok(
            host.diagnostics.some(
                (entry) => entry.level === "warn" && entry.text.includes("dcp.gui.refresh"),
            ),
            "failed refresh should emit a warn diagnostic",
        )
        assert.equal(host.diagnostics.filter((entry) => entry.level === "warn").length, 1)

        pressEnabledButton(findButtonByText(error.node, "Refresh"))
        const retryStatus = await ctx.nextRpc("status")
        assertRpcCall(retryStatus, {
            rpcId: "dcp",
            method: "status",
            input: {},
            options: targetOptions(session),
        })
        retryStatus.respond(statusResponse())
        const retrySnapshot = await ctx.nextRpc("snapshot")
        assertRpcCall(retrySnapshot, {
            rpcId: "dcp",
            method: "snapshot",
            input: { sessionID: session.id },
            options: targetOptions(session),
        })
        retrySnapshot.respond(snapshotResponse({ context: { liveTotal: 1234 } }))
        await host.waitFor(() => {
            const state = host.controller.getState()
            return state.phase === "ready" && !state.refreshing
        }, "recovered phase")
        const recovered = await ctx.capture("recovered")
        assert.deepEqual(recovered.view.header.badge, {
            text: "DCP available",
            tone: "success",
        })
        assert.equal(recovered.view.header.secondary, "v4.0.0 · abcdef1")
        assert.equal(recovered.view.notice, null)
        assert.equal(recovered.view.canRefresh, true)
        const recoveredData = expectData(recovered.view)
        assert.equal(recoveredData.context.headline, "~1,234 tokens · current estimate")
        assert.equal(recoveredData.manual.disabled, false)
        assert.equal(recoveredData.oob.blockedText, null)
        assert.deepEqual(
            host.rpc.calls.map((call) => call.method),
            ["status", "status", "snapshot"],
        )
        ctx.assertNoPendingRpc()
    },

    refresh: async (ctx) => {
        const host = ctx.host
        const session = SESSION_A
        await startReady(ctx, session)
        const before = await ctx.capture("before")
        assert.equal(expectData(before.view).context.headline, "~1,500 tokens · current estimate")
        pressEnabledButton(findButtonByText(before.node, "Refresh"))
        const refreshStatus = await ctx.nextRpc("status")
        assertRpcCall(refreshStatus, {
            rpcId: "dcp",
            method: "status",
            input: {},
            options: targetOptions(session),
        })
        const loading = await ctx.capture("loading")
        assert.equal(loading.view.canRefresh, false)
        const loadingData = expectData(loading.view)
        assert.equal(loadingData.context.headline, "~1,500 tokens · current estimate")
        assert.equal(loadingData.manual.disabled, true)
        assert.equal(loadingData.oob.blockedText, "Refreshing DCP stats…")
        assert.equal(loadingData.oob.inputsDisabled, true)
        assert.equal(loadingData.oob.canPreview, false)
        assert.equal(findButtonByText(loading.node, "Refresh").props.disabled, true)
        assert.equal(findSwitchByLabel(loading.node, "Manual mode").props.disabled, true)
        refreshStatus.respond(statusResponse())
        const refreshSnapshot = await ctx.nextRpc("snapshot")
        assertRpcCall(refreshSnapshot, {
            rpcId: "dcp",
            method: "snapshot",
            input: { sessionID: session.id },
            options: targetOptions(session),
        })
        refreshSnapshot.respond(snapshotResponse({ context: { liveTotal: 2500 } }))
        await host.waitFor(() => {
            const state = host.controller.getState()
            return state.phase === "ready" && !state.refreshing
        }, "refreshed panel")
        const after = await ctx.capture("after")
        assert.deepEqual(after.view.header.badge, { text: "DCP available", tone: "success" })
        assert.equal(after.view.canRefresh, true)
        assert.equal(after.view.staleLabel, null)
        assert.equal(after.view.notice, null)
        const afterData = expectData(after.view)
        assert.equal(afterData.context.headline, "~2,500 tokens · current estimate")
        assert.equal(afterData.manual.disabled, false)
        assert.equal(afterData.oob.blockedText, null)
        assert.equal(afterData.oob.canPreview, true)
        assert.deepEqual(
            host.rpc.calls.map((call) => call.method),
            ["status", "snapshot", "status", "snapshot"],
        )
        ctx.assertNoPendingRpc()
    },

    "stats-empty": async (ctx) => {
        const host = ctx.host
        const session = SESSION_A
        focusSession(ctx, session)
        const statusCall = await ctx.nextRpc("status")
        assertRpcCall(statusCall, {
            rpcId: "dcp",
            method: "status",
            input: {},
            options: targetOptions(session),
        })
        const loading = await ctx.capture("loading")
        expectLoading(loading.view)
        statusCall.respond(statusResponse())
        const snapshotCall = await ctx.nextRpc("snapshot")
        assertRpcCall(snapshotCall, {
            rpcId: "dcp",
            method: "snapshot",
            input: { sessionID: session.id },
            options: targetOptions(session),
        })
        snapshotCall.respond(emptySnapshotResponse())
        await host.waitFor(() => {
            const state = host.controller.getState()
            return state.phase === "ready" && !state.refreshing
        }, "empty stats ready panel")
        const empty = await ctx.capture("empty")
        assert.deepEqual(empty.view.header.badge, { text: "DCP available", tone: "success" })
        const data = expectData(empty.view)
        assert.equal(data.context.headline, "~0 tokens · current estimate")
        assert.equal(data.context.reportedLabel, null)
        assert.equal(data.context.historyLabel, null)
        assert.equal(data.context.systemNote, null)
        assert.ok(data.context.bars.every((bar) => bar.percent === null))
        assert.ok(data.context.bars.every((bar) => bar.valueText === "~0"))
        assert.equal(data.stats.tokens, "~0")
        assert.equal(data.stats.summaryTokens, "~0")
        assert.equal(data.stats.duration, "0 ms")
        assert.deepEqual(data.stats.allTime, {
            tokens: "~0",
            tools: "0",
            messages: "0",
            sessions: "0",
        })
        assert.equal(data.emptyMessage, EMPTY_DATA_TEXT)
        assert.equal(data.compressionNote, null)
        assert.equal(data.manual.disabled, false)
        assert.equal(data.oob.canPreview, true)
        expectTexts(empty, [EMPTY_DATA_TEXT, "~0 tokens · current estimate"])
        findByKey(empty.node, "empty-data")
        ctx.assertNoPendingRpc()
    },

    "manual-mode": async (ctx) => {
        const host = ctx.host
        const session = SESSION_A
        await startReady(ctx, session)
        const off = await ctx.capture("off")
        const offData = expectData(off.view)
        assert.deepEqual(offData.manual, {
            checked: false,
            stateText: "Off",
            disabled: false,
            pending: false,
            failure: null,
            help: offData.manual.help,
        })
        const offSwitch = findSwitchByLabel(off.node, "Manual mode")
        assert.equal(offSwitch.props.checked, false)
        assert.equal(offSwitch.props.disabled, false)
        toggleSwitch(offSwitch, true)

        const manualCall = await ctx.nextRpc("manual")
        assertRpcCall(manualCall, {
            rpcId: "dcp",
            method: "manual",
            input: { sessionID: session.id, enabled: true },
            options: targetOptions(session),
        })
        const saving = await ctx.capture("saving")
        assert.equal(saving.view.canRefresh, false)
        const savingData = expectData(saving.view)
        assert.equal(savingData.manual.pending, true)
        assert.equal(savingData.manual.disabled, true)
        assert.equal(savingData.manual.checked, false)
        assert.equal(savingData.manual.stateText, "Off")
        expectTexts(saving, ["Saving…"])
        const savingSwitch = findSwitchByLabel(saving.node, "Manual mode")
        assert.equal(savingSwitch.props.disabled, true)
        manualCall.respond(manualResponse())
        const verifySnapshot = await ctx.nextRpc("snapshot")
        assertRpcCall(verifySnapshot, {
            rpcId: "dcp",
            method: "snapshot",
            input: { sessionID: session.id },
            options: targetOptions(session),
        })
        const verifying = await ctx.capture("verifying")
        assert.equal(verifying.view.canRefresh, false)
        const verifyingData = expectData(verifying.view)
        assert.equal(verifyingData.manual.pending, true)
        assert.equal(verifyingData.manual.disabled, true)
        assert.equal(verifyingData.manual.checked, false)
        expectTexts(verifying, ["Saving…"])
        assert.equal(findSwitchByLabel(verifying.node, "Manual mode").props.disabled, true)
        verifySnapshot.respond(snapshotResponse({ manualMode: true }))
        await host.waitFor(() => {
            const state = host.controller.getState()
            return state.phase === "ready" && !state.manualPending && !state.refreshing
        }, "manual verified")
        const on = await ctx.capture("on")
        assert.equal(on.view.canRefresh, true)
        const onData = expectData(on.view)
        assert.equal(onData.manual.checked, true)
        assert.equal(onData.manual.stateText, "On")
        assert.equal(onData.manual.disabled, false)
        assert.equal(onData.manual.pending, false)
        assert.equal(onData.manual.failure, null)
        assert.equal(treeTexts(on.json).includes("Saving…"), false)
        const onSwitch = findSwitchByLabel(on.node, "Manual mode")
        assert.equal(onSwitch.props.checked, true)
        assert.equal(onSwitch.props.disabled, false)
        assert.deepEqual(
            host.rpc.calls.map((call) => call.method),
            ["status", "snapshot", "manual", "snapshot"],
        )
        ctx.assertNoPendingRpc()
    },

    "oob-preview-cancel": async (ctx) => {
        const host = ctx.host
        const session = SESSION_A
        await startReady(ctx, session)
        const off = await ctx.capture("off")
        const offData = expectData(off.view)
        assert.equal(offData.oob.blockedText, null)
        assert.equal(offData.oob.inputsDisabled, false)
        assert.equal(offData.oob.canPreview, true)
        assert.equal(offData.oob.preview, null)
        assert.equal(offData.oob.canRequestRun, false)
        assert.equal(findButtonByKey(off.node, "oob-preview").props.disabled, false)
        assert.equal(findButtonByKey(off.node, "oob-run").props.disabled, true)
        assert.equal(findByKey(off.node, "oob-instruction").props.disabled, false)
        assert.equal(findByKey(off.node, "oob-timeout").props.disabled, false)

        host.editors.instruction.setText("summarize stale tool output")
        pressEnabledButton(findButtonByKey(off.node, "oob-preview"))
        const previewCall = await ctx.nextRpc("compress")
        assertRpcCall(previewCall, {
            rpcId: "dcp",
            method: "compress",
            input: compressRequest(session, true, "summarize stale tool output"),
            options: compressOptions(session),
        })
        const previewPending = await ctx.capture("preview-pending")
        const pendingData = expectData(previewPending.view)
        assert.equal(pendingData.oob.previewPending, true)
        assert.equal(pendingData.oob.inputsDisabled, true)
        assert.equal(pendingData.oob.canPreview, false)
        assert.equal(pendingData.oob.preview, null)
        assert.equal(pendingData.oob.canRequestRun, false)
        expectTexts(previewPending, ["Resolving the compression plan…"])
        assert.equal(findButtonByKey(previewPending.node, "oob-preview").props.disabled, true)
        previewCall.respond(planResponse())
        await host.waitFor(() => {
            const state = host.controller.getState()
            return state.oob.preview !== null && !state.oob.previewPending
        }, "preview loaded")
        const preview = await ctx.capture("preview")
        const previewData = expectData(preview.view)
        assert.deepEqual(previewData.oob.preview, {
            instruction: "summarize stale tool output",
            timeout: "4m 0s",
            permission: "allow",
            permissionText: "Permission: allow — this panel can start a run after confirmation.",
            before: "~1,500",
        })
        assert.equal(previewData.oob.previewPending, false)
        assert.equal(previewData.oob.previewFailure, null)
        assert.equal(previewData.oob.canRequestRun, true)
        assert.equal(previewData.oob.confirmPending, false)
        assert.equal(previewData.oob.canRun, false)
        assert.equal(findButtonByKey(preview.node, "oob-preview").props.disabled, false)
        assert.equal(findButtonByKey(preview.node, "oob-run").props.disabled, false)
        assert.equal(
            walkNodes(preview.node).some((node) => node.props.key === "oob-confirm"),
            false,
        )
        findByKey(preview.node, "oob-preview-details")
        expectTexts(preview, [
            "Preview only — nothing has run yet.",
            "Resolved instruction: summarize stale tool output",
            "Timeout: 4m 0s",
            "Projected context before: ~1,500",
            "Permission: allow — this panel can start a run after confirmation.",
        ])

        pressEnabledButton(findButtonByKey(preview.node, "oob-run"))
        const confirm = await ctx.capture("confirm")
        const confirmData = expectData(confirm.view)
        assert.equal(confirmData.oob.confirmPending, true)
        assert.equal(confirmData.oob.canRequestRun, false)
        assert.equal(confirmData.oob.canRun, true)
        assert.equal(findButtonByKey(confirm.node, "oob-confirm").props.disabled, false)
        assert.equal(findButtonByKey(confirm.node, "oob-confirm").props.text, "Confirm run")
        assert.equal(findButtonByKey(confirm.node, "oob-confirm-back").props.text, "Back")
        assert.equal(
            walkNodes(confirm.node).some((node) => node.props.key === "oob-run"),
            false,
        )

        pressButton(findButtonByKey(confirm.node, "oob-confirm-back"))
        const cancel = await ctx.capture("cancel")
        const cancelData = expectData(cancel.view)
        assert.equal(cancelData.oob.confirmPending, false)
        assert.equal(cancelData.oob.canRequestRun, true)
        assert.equal(cancelData.oob.canRun, false)
        assert.equal(cancelData.oob.preview !== null, true)
        assert.equal(findButtonByKey(cancel.node, "oob-run").props.disabled, false)
        assert.equal(
            walkNodes(cancel.node).some((node) => node.props.key === "oob-confirm"),
            false,
        )
        assert.deepEqual(
            host.rpc.calls.map((call) => call.method),
            ["status", "snapshot", "compress"],
        )
        assert.equal(host.rpc.calls.filter((call) => call.method === "compress").length, 1)
        ctx.assertNoPendingRpc()
    },

    "oob-run-success": async (ctx) => {
        const host = ctx.host
        const session = SESSION_A
        const preview = await preparePreview(ctx, session)
        const confirmTree = openConfirm(ctx, preview)
        const confirm = await ctx.capture("confirm")
        assert.equal(expectData(confirm.view).oob.confirmPending, true)
        assert.equal(findButtonByKey(confirmTree.node, "oob-confirm").props.disabled, false)
        assert.equal(findButtonByKey(confirm.node, "oob-confirm").props.disabled, false)
        const runCall = await startConfirmedRun(ctx, confirm, session)
        const running = await ctx.capture("running")
        const runningData = expectData(running.view)
        assert.equal(runningData.oob.runPending, true)
        assert.equal(runningData.oob.confirmPending, false)
        assert.equal(runningData.oob.inputsDisabled, true)
        assert.equal(runningData.oob.canPreview, false)
        assert.equal(runningData.oob.canRequestRun, false)
        assert.equal(runningData.oob.canRun, false)
        assert.equal(runningData.oob.result, null)
        assert.equal(runningData.oob.failure, null)
        const progress = findByKey(running.node, "oob-progress")
        assert.equal(progress.kind, "progressBar")
        assert.equal(progress.props.label, "Out-of-band compression running")
        expectTexts(running, [
            "Compression is running. No phase or round detail is streamed, and this panel cannot cancel the run.",
        ])
        assert.equal(findButtonByKey(running.node, "oob-preview").props.disabled, true)

        runCall.respond(runResponse())
        await settlePostRunRefresh(ctx, session, 900)
        const success = await ctx.capture("success")
        const successData = expectData(success.view)
        assert.deepEqual(successData.oob.result, {
            stopText: "Completed",
            tone: "success",
            before: "~1,500",
            after: "~900",
            delta: "−600 tokens",
            rounds: "1",
            chunks: "3",
        })
        assert.equal(successData.oob.runPending, false)
        assert.equal(successData.oob.preview, null)
        assert.equal(successData.oob.previewPending, false)
        assert.equal(successData.oob.failure, null)
        assert.equal(successData.oob.confirmPending, false)
        assert.equal(successData.oob.canPreview, true)
        assert.equal(successData.oob.canRequestRun, false)
        assert.equal(successData.oob.canRun, false)
        assert.equal(successData.context.headline, "~900 tokens · current estimate")
        findByKey(success.node, "oob-result")
        assert.equal(
            walkNodes(success.node).some(
                (node) =>
                    node.kind === "text" &&
                    node.content === "Completed" &&
                    node.props.label === "Stop reason",
            ),
            true,
        )
        expectTexts(success, [
            "Last out-of-band result",
            "Completed",
            "Context before",
            "~1,500",
            "Context after",
            "~900",
            "Token delta",
            "−600 tokens",
            "Rounds",
            "Chunks",
            "The context snapshot is refreshed separately after a run.",
        ])
        assert.deepEqual(
            host.rpc.calls.map((call) => call.method),
            ["status", "snapshot", "compress", "compress", "status", "snapshot"],
        )
        assert.deepEqual(
            host.rpc.calls
                .filter((call) => call.method === "compress")
                .map((call) => (call.input as { dryRun?: boolean }).dryRun),
            [true, false],
        )
        ctx.assertNoPendingRpc()
    },

    "oob-run-error": async (ctx) => {
        const host = ctx.host
        const session = SESSION_A
        const preview = await preparePreview(ctx, session)
        const confirmTree = openConfirm(ctx, preview)
        const runCall = await startConfirmedRun(ctx, confirmTree, session)
        const running = await ctx.capture("running")
        assert.equal(expectData(running.view).oob.runPending, true)
        assert.equal(findByKey(running.node, "oob-progress").kind, "progressBar")
        runCall.respond(runFailureResponse())
        await settlePostRunRefresh(ctx, session)
        const error = await ctx.capture("error")
        const errorData = expectData(error.view)
        assert.deepEqual(errorData.oob.failure, {
            kind: "run-failed",
            tone: "danger",
            message: OOB_FAILURE_TEXT["run-failed"],
        })
        assert.equal(errorData.oob.runPending, false)
        assert.equal(errorData.oob.preview, null)
        assert.equal(errorData.oob.result, null)
        assert.equal(errorData.oob.confirmPending, false)
        assert.equal(errorData.oob.canPreview, true)
        assert.equal(errorData.oob.canRequestRun, false)
        expectTexts(error, [OOB_FAILURE_TEXT["run-failed"]])
        assert.deepEqual(
            host.rpc.calls.map((call) => call.method),
            ["status", "snapshot", "compress", "compress", "status", "snapshot"],
        )
        ctx.assertNoPendingRpc()
    },

    "oob-outcome-unknown": async (ctx) => {
        const host = ctx.host
        const session = SESSION_A
        const preview = await preparePreview(ctx, session)
        const confirmTree = openConfirm(ctx, preview)
        const runCall = await startConfirmedRun(ctx, confirmTree, session)
        const running = await ctx.capture("running")
        assert.equal(expectData(running.view).oob.runPending, true)
        runCall.reject(new Error("transport connection lost"))
        await settlePostRunRefresh(ctx, session)
        const unknown = await ctx.capture("outcome-unknown")
        const unknownData = expectData(unknown.view)
        assert.deepEqual(unknownData.oob.failure, {
            kind: "unknown-outcome",
            tone: "warning",
            message: OOB_FAILURE_TEXT["unknown-outcome"],
        })
        assert.equal(unknownData.oob.runPending, false)
        assert.equal(unknownData.oob.preview, null)
        assert.equal(unknownData.oob.result, null)
        assert.equal(unknownData.oob.canPreview, true)
        expectTexts(unknown, [OOB_FAILURE_TEXT["unknown-outcome"]])
        assert.deepEqual(
            host.rpc.calls.map((call) => call.method),
            ["status", "snapshot", "compress", "compress", "status", "snapshot"],
        )
        ctx.assertNoPendingRpc()
    },

    "all-time": async (ctx) => {
        const host = ctx.host
        const session = SESSION_A
        await startReady(ctx, session)
        const closed = await ctx.capture("closed")
        assert.equal(closed.view.allTimeOpen, false)
        const closedData = expectData(closed.view)
        assert.deepEqual(closedData.stats.allTime, {
            tokens: "~9,000",
            tools: "18",
            messages: "7",
            sessions: "3",
        })
        const collapsible = findCollapsibleByKey(closed.node, "all-time")
        assert.equal(collapsible.props.title, "All-time DCP stats")
        assert.equal(collapsible.props.open, false)
        expectTexts(closed, [
            "Estimated tokens pruned",
            "Tools pruned",
            "Messages pruned",
            "Sessions with recorded pruning",
            "~9,000",
            "18",
            "7",
            "3",
        ])

        toggleCollapsible(collapsible, true)
        const open = await ctx.capture("open")
        assert.equal(open.view.allTimeOpen, true)
        const openData = expectData(open.view)
        assert.deepEqual(openData.stats.allTime, closedData.stats.allTime)
        const openCollapsible = findCollapsibleByKey(open.node, "all-time")
        assert.equal(openCollapsible.props.open, true)
        assert.equal(openCollapsible.props.title, "All-time DCP stats")
        assert.deepEqual(
            host.rpc.calls.map((call) => call.method),
            ["status", "snapshot"],
        )
        ctx.assertNoPendingRpc()
    },
}

export interface GenerateLayerAMatrixOptions {
    head: string
    sink: ArtifactSink
    allowlist: ReadonlySet<string>
    matrix?: LayerAMatrixDefinition
    now?: number
}

export async function generateLayerAMatrix(
    options: GenerateLayerAMatrixOptions,
): Promise<LayerAManifest> {
    const matrix = options.matrix ?? LAYER_A_MATRIX
    const matrixReport = validateMatrix(matrix)
    if (!matrixReport.ok) {
        throw new Error(`invalid Layer A matrix: ${matrixReport.failures.join("; ")}`)
    }
    const steps: ManifestStep[] = []
    const files: ManifestFile[] = []
    for (const journey of matrix.journeys) {
        const script = JOURNEY_SCRIPTS[journey.id]
        if (script === undefined) {
            throw new Error(`No Layer A driver for matrix journey ${journey.id}`)
        }
        for (const width of matrix.widths) {
            const host = createLayerAHost({ now: options.now ?? FIXED_CLOCK })
            host.setup()
            const context = await createJourneyContext({
                host,
                journey,
                width,
                sink: options.sink,
                allowlist: options.allowlist,
            })
            await script(context)
            context.assertComplete()
            steps.push(...context.ledger().steps)
            files.push(...context.ledger().files)
        }
    }
    files.sort((left, right) => left.path.localeCompare(right.path))
    const shape = layerAMatrixShape(matrix)
    const manifest: LayerAManifest = {
        schemaVersion: 1,
        layer: "A",
        satisfiesVisualGate: false,
        supportingOnly: true,
        evidenceScope: "supporting-only",
        note: LAYER_A_NOTE,
        head: options.head,
        matrixDigest: layerAMatrixDigest(matrix),
        widths: shape.widths,
        requiredStates: shape.requiredStates,
        journeys: shape.journeys,
        steps,
        files,
    }
    const validation = await validateManifest(manifest, {
        matrix,
        store: options.sink,
        allowlist: options.allowlist,
        expectedHead: options.head,
    })
    if (!validation.ok) {
        throw new Error(
            `generated Layer A manifest failed validation: ${validation.failures.join("; ")}`,
        )
    }
    await options.sink.write("manifest.json", `${canonicalJson(manifest)}\n`)
    return manifest
}
