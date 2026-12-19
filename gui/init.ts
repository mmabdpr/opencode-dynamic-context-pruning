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
    const diagnostics = createHostConsoleAdapter({
        level: DEFAULT_HOST_CONSOLE_LEVEL,
        console: globalThis.console,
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
    const sessionFor = (props: PanelProps): Session => {
        const session = sessions.Get(props.sessionId)
        if (session !== null) return session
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
            const target = `${props.sessionId}\u0000${props.directory}`
            if (renderedTarget !== null && renderedTarget !== target) {
                // Switching sessions can leave the side panel mounted without
                // a focus event; the new props are the only reliable signal.
                // Only the host's session for this id may be used: borrowing
                // the routed session would leak another session's agent state.
                // RoutedChanged usually activates the same target first; do not
                // fetch it twice when the controller is already on it.
                const current = controller.getState().target
                const alreadyActive =
                    current !== null &&
                    current.sessionId === props.sessionId &&
                    current.directory === props.directory
                if (!alreadyActive) {
                    const session = sessions.Get(props.sessionId)
                    if (session !== null) void activateSession(session)
                }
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
