import plugin from "@opencode/plugin"
import ui from "@opencode/ui"
import { createController } from "./controller"
import type { Activation } from "./controller"
import { buildPanelViewModel } from "./model"
import { renderPanel } from "./render"
import type { GuiUi, PanelActions } from "./render"

interface SessionLike {
    id: string
    serverId: string
    directory: string
    agent?: string
}

export default plugin.defineWindow((ctx) => {
    const sessions = ctx.GetService("Sessions")
    const server = ctx.GetService("Server")
    const layout = ctx.GetService("Layout")
    const system = ctx.GetService("System")
    const updates = ctx.CreateSignal<[]>()
    const controller = createController({
        now: () => system.Now(),
        onChange: () => {
            updates.Fire()
        },
    })
    const actions: PanelActions = {
        refresh: () => controller.refresh(),
        setManualMode: (enabled) => controller.setManualMode(enabled),
        setAllTimeOpen: (open) => {
            controller.setAllTimeOpen(open)
        },
    }
    const activateSession = (session: SessionLike | null | undefined): Promise<void> => {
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
        return controller.activate(activation)
    }
    const focus = (props: { sessionId: string; directory: string }): void => {
        const session = sessions.Get(props.sessionId) ?? sessions.Routed()
        void activateSession(session)
    }

    ctx.AddPanel({
        id: "main",
        title: "DCP",
        description: "Dynamic context pruning stats and controls",
        render(view, props) {
            const state = controller.getState()
            const version = `dcp:${props.sessionId}:${props.directory}:${props.width}:${state.generation}:${updates.Version()}`
            return view.Memo("dcp-panel", version, () => {
                const current = controller.getState()
                return renderPanel(
                    ui as unknown as GuiUi,
                    buildPanelViewModel(current),
                    actions,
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
})
