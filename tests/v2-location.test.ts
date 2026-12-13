import assert from "node:assert/strict"
import test from "node:test"
import { OobTargetLocationError } from "../lib/compress/oob"
import { assertTargetLocation, type PluginLocation, type TargetLocation } from "../lib/v2/location"

const DIRECTORY = "/repo/project"
const PLUGIN: PluginLocation = { directory: DIRECTORY }

function accepted(target: TargetLocation | undefined, plugin: PluginLocation = PLUGIN): void {
    assert.doesNotThrow(() => assertTargetLocation(target, plugin))
}

function rejected(
    target: TargetLocation | undefined,
    plugin: PluginLocation = PLUGIN,
): OobTargetLocationError {
    let thrown: unknown
    assert.throws(
        () => assertTargetLocation(target, plugin),
        (error: unknown) => {
            thrown = error
            return error instanceof OobTargetLocationError
        },
    )
    return thrown as OobTargetLocationError
}

test("accepts a same-directory target when both workspace IDs are absent", () => {
    // The installed host omits workspaceID on both the plugin location and the
    // session record; the directory comparison is the effective guard.
    accepted({ directory: DIRECTORY })
    accepted({ directory: DIRECTORY, workspaceID: undefined })
})

test("accepts a same-directory target when only the target carries a workspace ID", () => {
    accepted({ directory: DIRECTORY, workspaceID: "ws-target" })
})

test("accepts a same-directory target when only the plugin carries a workspace ID", () => {
    accepted({ directory: DIRECTORY }, { directory: DIRECTORY, workspaceID: "ws-plugin" })
})

test("accepts a same-directory target when both workspace IDs are present and equal", () => {
    accepted(
        { directory: DIRECTORY, workspaceID: "ws-1" },
        { directory: DIRECTORY, workspaceID: "ws-1" },
    )
})

test("rejects two present but different workspace IDs", () => {
    const error = rejected(
        { directory: DIRECTORY, workspaceID: "ws-2" },
        { directory: DIRECTORY, workspaceID: "ws-1" },
    )
    assert.equal(error.message, "The target session belongs to a different workspace.")
})

test("rejects a target in another directory with and without workspace IDs", () => {
    const noWorkspace = rejected({ directory: "/repo/other" })
    assert.equal(
        noWorkspace.message,
        "The target session is outside this plugin's workspace directory.",
    )
    rejected({ directory: "/repo/other", workspaceID: "ws-1" })
    rejected(
        { directory: "/repo/other", workspaceID: "ws-1" },
        { directory: DIRECTORY, workspaceID: "ws-1" },
    )
    rejected(
        { directory: "/repo/other", workspaceID: "ws-2" },
        {
            directory: DIRECTORY,
            workspaceID: "ws-1",
        },
    )
})

test("requires a real directory on both sides", () => {
    rejected(undefined)
    rejected({})
    rejected({ workspaceID: "ws-1" })
    rejected({ directory: DIRECTORY }, { directory: "", workspaceID: "ws-1" })
})

test("compares directories exactly rather than by prefix", () => {
    rejected({ directory: `${DIRECTORY}/nested` })
    rejected({ directory: "/repo/projec" })
})
