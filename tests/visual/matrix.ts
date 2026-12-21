export interface LayerAMatrixStep {
    readonly id: string
    readonly description: string
    readonly states: readonly string[]
}

export interface LayerAMatrixJourney {
    readonly id: string
    readonly description: string
    readonly steps: readonly LayerAMatrixStep[]
}

export interface LayerAMatrixDefinition {
    readonly widths: readonly number[]
    readonly requiredStates: readonly string[]
    readonly journeys: readonly LayerAMatrixJourney[]
}

export const LAYER_A_WIDTHS = [320, 480, 768, 1128] as const

export const LAYER_A_REQUIRED_STATES = [
    "ready/connected",
    "no-session",
    "no-agent",
    "chat-switch",
    "disabled",
    "connection-lost",
    "status/error",
    "stats-loading",
    "stats-empty",
    "manual-on",
    "manual-off",
    "oob-off",
    "oob-preview",
    "oob-confirm",
    "oob-running",
    "oob-success",
    "oob-error",
    "oob-outcome-unknown",
    "oob-cancel",
    "refresh",
    "all-time-open",
    "all-time-closed",
] as const

export const LAYER_A_MATRIX: LayerAMatrixDefinition = {
    widths: LAYER_A_WIDTHS,
    requiredStates: LAYER_A_REQUIRED_STATES,
    journeys: [
        {
            id: "ready-connected",
            description: "Initial loading state settles into a connected, ready session panel.",
            steps: [
                {
                    id: "loading",
                    description: "Status and snapshot RPCs are deferred while the panel loads.",
                    states: ["stats-loading"],
                },
                {
                    id: "ready",
                    description: "Status and snapshot settle into the ready panel.",
                    states: ["ready/connected", "manual-off", "oob-off", "all-time-closed"],
                },
            ],
        },
        {
            id: "no-session",
            description: "Panel without a routed or focused session.",
            steps: [
                {
                    id: "idle",
                    description: "Panel renders before any session is selected.",
                    states: ["idle"],
                },
                {
                    id: "no-session",
                    description: "Routing clears to no session.",
                    states: ["no-session"],
                },
            ],
        },
        {
            id: "no-agent",
            description:
                "Agentless session keeps stats visible while agent-gated controls stay disabled.",
            steps: [
                {
                    id: "loading",
                    description: "Agentless session is still loading its status and snapshot.",
                    states: ["stats-loading", "no-agent"],
                },
                {
                    id: "ready",
                    description: "Agentless session is ready with the missing-agent warning.",
                    states: ["ready/connected", "no-agent"],
                },
            ],
        },
        {
            id: "chat-switch",
            description:
                "Switching chats loads another session, then recovers when its agent appears.",
            steps: [
                {
                    id: "before",
                    description: "First chat is ready with its agent.",
                    states: ["ready/connected"],
                },
                {
                    id: "action",
                    description:
                        "Switch routes to an agentless chat while its fresh refresh is pending.",
                    states: ["chat-switch", "stats-loading"],
                },
                {
                    id: "after",
                    description: "Second chat is ready without an agent.",
                    states: ["chat-switch", "ready/connected", "no-agent"],
                },
                {
                    id: "agent-appears",
                    description:
                        "Re-render recovers the route once the second chat gains an agent.",
                    states: ["chat-switch", "ready/connected"],
                },
            ],
        },
        {
            id: "disabled",
            description: "DCP status reports disabled and no snapshot is fetched.",
            steps: [
                {
                    id: "loading",
                    description: "Status RPC is pending.",
                    states: ["stats-loading"],
                },
                {
                    id: "disabled",
                    description: "Disabled status settles without a snapshot.",
                    states: ["disabled"],
                },
            ],
        },
        {
            id: "connection-lost",
            description: "Server connection drops and returns, refreshing the panel.",
            steps: [
                {
                    id: "connected",
                    description: "Connected panel is ready.",
                    states: ["ready/connected"],
                },
                {
                    id: "offline",
                    description: "Connection drops offline while retaining stale snapshot data.",
                    states: ["connection-lost"],
                },
                {
                    id: "reconnecting",
                    description: "Connection returns and the refresh RPCs are pending.",
                    states: ["connection-lost", "stats-loading"],
                },
                {
                    id: "reconnected",
                    description: "Refresh settles back into a fresh ready panel.",
                    states: ["connection-lost", "ready/connected"],
                },
            ],
        },
        {
            id: "status-error",
            description: "Status RPC failure surfaces an error and recovers on refresh.",
            steps: [
                {
                    id: "loading",
                    description: "Initial status RPC is pending.",
                    states: ["stats-loading"],
                },
                {
                    id: "error",
                    description: "Status RPC fails with a server error.",
                    states: ["status/error"],
                },
                {
                    id: "recovered",
                    description: "Refresh succeeds and restores the ready panel.",
                    states: ["status/error", "ready/connected"],
                },
            ],
        },
        {
            id: "refresh",
            description: "Refresh action disables controls while status and snapshot reload.",
            steps: [
                {
                    id: "before",
                    description: "Ready panel before Refresh is pressed.",
                    states: ["ready/connected"],
                },
                {
                    id: "loading",
                    description: "Refresh status RPC is pending.",
                    states: ["refresh", "stats-loading"],
                },
                {
                    id: "after",
                    description: "Refresh settles with the new snapshot.",
                    states: ["refresh", "ready/connected"],
                },
            ],
        },
        {
            id: "stats-empty",
            description: "Zeroed snapshot renders the empty evidence state.",
            steps: [
                {
                    id: "loading",
                    description: "Status RPC is pending for an empty stats session.",
                    states: ["stats-loading"],
                },
                {
                    id: "empty",
                    description: "Empty snapshot renders the empty-data message.",
                    states: ["stats-empty"],
                },
            ],
        },
        {
            id: "manual-mode",
            description: "Manual mode toggles on, waits for RPC and verification snapshot.",
            steps: [
                {
                    id: "off",
                    description: "Manual mode starts off.",
                    states: ["manual-off", "ready/connected"],
                },
                {
                    id: "saving",
                    description: "Manual RPC is pending with the switch disabled.",
                    states: ["manual-off", "manual-pending"],
                },
                {
                    id: "verifying",
                    description: "Manual RPC succeeded and the verification snapshot is pending.",
                    states: ["manual-pending"],
                },
                {
                    id: "on",
                    description: "Verification snapshot reports manual mode on.",
                    states: ["manual-on", "ready/connected"],
                },
            ],
        },
        {
            id: "oob-preview-cancel",
            description: "Out-of-band preview flows from off to preview, confirmation and cancel.",
            steps: [
                {
                    id: "off",
                    description: "Out-of-band card is idle and enabled.",
                    states: ["oob-off", "ready/connected"],
                },
                {
                    id: "preview-pending",
                    description: "Dry-run preview RPC is pending.",
                    states: ["oob-preview"],
                },
                {
                    id: "preview",
                    description: "Dry-run plan is rendered without running compression.",
                    states: ["oob-preview"],
                },
                {
                    id: "confirm",
                    description: "Run action asks for explicit confirmation.",
                    states: ["oob-confirm"],
                },
                {
                    id: "cancel",
                    description: "Back cancels confirmation without sending a run RPC.",
                    states: ["oob-cancel"],
                },
            ],
        },
        {
            id: "oob-run-success",
            description: "Confirmed out-of-band run completes and refreshes the snapshot.",
            steps: [
                {
                    id: "confirm",
                    description: "Preview is awaiting confirmation before running.",
                    states: ["oob-confirm"],
                },
                {
                    id: "running",
                    description: "Confirmed compression RPC is pending.",
                    states: ["oob-running"],
                },
                {
                    id: "success",
                    description: "Completed run result renders after the refresh settles.",
                    states: ["oob-success"],
                },
            ],
        },
        {
            id: "oob-run-error",
            description: "Confirmed out-of-band run fails and reports the failure.",
            steps: [
                {
                    id: "running",
                    description: "Confirmed compression RPC is pending.",
                    states: ["oob-running"],
                },
                {
                    id: "error",
                    description: "Run failure is rendered after the refresh settles.",
                    states: ["oob-error"],
                },
            ],
        },
        {
            id: "oob-outcome-unknown",
            description:
                "Confirmed out-of-band run loses its response and reports unknown outcome.",
            steps: [
                {
                    id: "running",
                    description: "Confirmed compression RPC is pending.",
                    states: ["oob-running"],
                },
                {
                    id: "outcome-unknown",
                    description: "Transport failure renders the unknown-outcome state.",
                    states: ["oob-outcome-unknown"],
                },
            ],
        },
        {
            id: "all-time",
            description: "All-time stats collapsible opens from its closed state.",
            steps: [
                {
                    id: "closed",
                    description: "All-time stats collapsible is closed.",
                    states: ["all-time-closed", "ready/connected"],
                },
                {
                    id: "open",
                    description: "All-time stats collapsible is open.",
                    states: ["all-time-open"],
                },
            ],
        },
    ],
}
