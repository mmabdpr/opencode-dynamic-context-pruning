import { OobTargetLocationError } from "../compress/oob"

export interface TargetLocation {
    directory?: string
    workspaceID?: string
}

export interface PluginLocation {
    directory: string
    workspaceID?: string
}

/**
 * Reject a target that belongs to another directory or workspace before any
 * permission lookup, lock, or worker launch can use this plugin's rules.
 *
 * A directory is always required on both sides: a record without one is not
 * evidence that the target is local. The host schema marks `workspaceID` as
 * optional on both the plugin location and the session record, and the
 * installed host commonly omits it, so workspace IDs are compared only when
 * both sides carry one. A mismatch between two present IDs is still rejected;
 * an absent ID is never treated as a mismatch.
 */
export function assertTargetLocation(
    target: TargetLocation | undefined,
    plugin: PluginLocation,
): void {
    if (!target?.directory || !plugin.directory || target.directory !== plugin.directory) {
        throw new OobTargetLocationError(
            "The target session is outside this plugin's workspace directory.",
        )
    }
    if (target.workspaceID && plugin.workspaceID && target.workspaceID !== plugin.workspaceID) {
        throw new OobTargetLocationError("The target session belongs to a different workspace.")
    }
}
