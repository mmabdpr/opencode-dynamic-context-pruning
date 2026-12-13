/**
 * Publication refusal shared by the state layer and the out-of-band engine.
 *
 * This module has no imports so state persistence can depend on the error
 * without pulling in the OOB graph (and creating a module cycle). The OOB
 * module re-exports the class so existing callers keep `instanceof` identity.
 */
export class OobPublicationBlockedError extends Error {
    readonly reason: "validation-timeout" | "validation-failed"

    constructor(reason: "validation-timeout" | "validation-failed") {
        super("The compressed session state could not be published.")
        this.name = "OobPublicationBlockedError"
        this.reason = reason
    }
}
