import plugin from "@opencode/plugin"
import ui from "@opencode/ui"
import { createController } from "./controller"
import type { Activation, PanelController } from "./controller"
import { createHostConsoleAdapter, DEFAULT_HOST_CONSOLE_LEVEL } from "./host-console"
import { buildPanelViewModel } from "./model"
import { DEFAULT_OOB_TIMEOUT_SECONDS } from "./oob"
import { renderPanel } from "./render"
import type { GuiUi, PanelActions, PanelEditors } from "./render"

/** The runtime a window half builds; returned so tests can inspect its controller. */
export interface WindowRuntime {
    controller: PanelController
}

export function setupWindow(ctx: WindowContext): WindowRuntime {
    const sessions = ctx.GetService("Sessions")
    const server = ctx.GetService("Server")
    const layout = ctx.GetService("Layout")
    const system = ctx.GetService("System")
    const updates = ctx.CreateSignal<[]>()
    // The plugin sandbox exposes `console` but not `globalThis`.
    const diagnostics = createHostConsoleAdapter({
        level: DEFAULT_HOST_CONSOLE_LEVEL,
        console,
    })
    const controller = createController({
        now: () => system.Now(),
        onChange: () => {
            updates.Fire()
        },
        diagnostics,
    })
    const instructionEditor = ctx.CreateEditor("")
    const timeoutEditor = ctx.CreateEditor(String(DEFAULT_OOB_TIMEOUT_SECONDS))
    const editors: PanelEditors = { instruction: instructionEditor, timeout: timeoutEditor }
    const syncOobInputs = (): void => {
        controller.setOobInputs(instructionEditor.Text(), timeoutEditor.Text())
    }
    instructionEditor.Changed.Connect(syncOobInputs)
    timeoutEditor.Changed.Connect(syncOobInputs)
    const actions: PanelActions = {
        refresh: () => controller.refresh(),
        setManualMode: (enabled) => controller.setManualMode(enabled),
        previewOob: () => controller.previewOob(),
        requestOobRun: () => {
            controller.requestOobRun()
        },
        cancelOobConfirm: () => {
            controller.cancelOobConfirm()
        },
        runOob: () => controller.runOob(),
        setAllTimeOpen: (open) => {
            controller.setAllTimeOpen(open)
        },
    }
    const activateSession = (session: Session | null | undefined): Promise<void> => {
        if (session == null) {
            return controller.activate(null)
        }
        const activation: Activation = {
            target: {
                server: session.serverId,
                directory: session.directory,
                sessionId: session.id,
            },
            server,
            agentMissing: !session.agent,
        }
        const activated = controller.activate(activation)
        // Activation resets the controller inputs; the host owns the visible
        // editor text, so make the controller agree with what the user sees.
        syncOobInputs()
        return activated
    }
    const knownSessionFor = (props: PanelProps): Session | null => {
        // The routed session is authoritative only when it is the panel's own
        // target. Reading it for another id would leak that session's agent.
        const routed = sessions.Routed()
        if (
            routed !== null &&
            routed.id === props.sessionId &&
            routed.directory === props.directory
        ) {
            return routed
        }
        return sessions.Get(props.sessionId)
    }
    const sessionFor = (props: PanelProps): Session => {
        const known = knownSessionFor(props)
        if (known !== null) return known
        // A panel for a known session id must never borrow another session's
        // state. The id and directory are enough to fetch status and snapshot;
        // an unknown agent stays a warning until the host session arrives.
        return {
            id: props.sessionId,
            serverId: "local",
            directory: props.directory,
            title: "",
            busy: false,
            version: 0,
            messagesVersion: 0,
            cost: 0,
        }
    }
    const focus = (props: PanelProps): void => {
        void activateSession(sessionFor(props))
    }
    let renderedTarget: string | null = null
    ctx.AddPanel({
        id: "main",
        title: "DCP",
        description: "Dynamic context pruning stats and controls",
        render(view, props) {
            // The panel can be mounted without a focus event, and the host
            // session can arrive after a synthetic activation. Recover when the
            // target changes, or when a synthetic activation is still missing
            // its agent; never re-activate an already-correct target.
            // Only the host's session for this id may be used: borrowing the
            // routed session would leak another session's agent state.
            const target = `${props.sessionId}\u0000${props.directory}`
            const targetChanged = renderedTarget !== null && renderedTarget !== target
            const current = controller.getState()
            const alreadyActive =
                current.target !== null &&
                current.target.sessionId === props.sessionId &&
                current.target.directory === props.directory
            if (targetChanged && !alreadyActive) {
                const session = knownSessionFor(props)
                if (session !== null) void activateSession(session)
            } else if (alreadyActive && current.agentMissing) {
                // A synthetic activation can precede the host session. Clear
                // the warning as soon as the host reports this session's agent.
                const session = knownSessionFor(props)
                if (session !== null && session.agent) void activateSession(session)
            }
            renderedTarget = target
            const state = controller.getState()
            const version = `dcp:${props.sessionId}:${props.directory}:${props.width}:${state.generation}:${updates.Version()}`
            return view.Memo("dcp-panel", version, () => {
                const current = controller.getState()
                return renderPanel(
                    // The renderer stays host-free for unit tests; the contract
                    // test checks its factories and props against these typings.
                    ui as unknown as GuiUi,
                    buildPanelViewModel(current),
                    actions,
                    editors,
                    props.width,
                ) as UiNode
            })
        },
        onFocus(props) {
            focus(props)
        },
    })

    sessions.RoutedChanged.Connect((session) => {
        void activateSession(session)
    })

    server.Connected.Connect((connected) => {
        void controller.connectionChanged(connected)
    })

    ctx.AddCommand({
        id: "open",
        title: "DCP: Open panel",
        description: "Open the DCP side panel",
        slash: { name: "dcp-panel" },
        requiresSession: true,
        run() {
            layout.OpenPanel("main")
        },
    })

    return { controller }
}

export default plugin.defineWindow((ctx) => {
    setupWindow(ctx)
})
