import test from "node:test"
import assert from "node:assert/strict"
import {
    canPreviewOob,
    canRequestOobRun,
    canRunOob,
    createOobState,
    DEFAULT_OOB_TIMEOUT_SECONDS,
    MAX_OOB_TIMEOUT_SECONDS,
    normalizeOobInstruction,
    OOB_FAILURE_TEXT,
    OOB_STOP_TEXT,
    oobBlockedReason,
    oobFailure,
    oobFailureTone,
    oobStopTone,
    resolveOobTimeout,
} from "../gui/oob.ts"
import type { OobFailureKind, OobGate, OobPreview, OobState } from "../gui/oob.ts"
import type { CompressStopReason } from "../gui/rpc.ts"

function gate(overrides: Partial<OobGate> = {}): OobGate {
    return {
        ready: true,
        hasTarget: true,
        hasSnapshot: true,
        agentMissing: false,
        refreshing: false,
        stale: false,
        canCompress: true,
        blockedReason: null,
        ...overrides,
    }
}

function preview(overrides: Partial<OobPreview> = {}): OobPreview {
    return {
        instruction: "Keep the API notes",
        timeoutMinutes: 4,
        permission: "allow",
        before: 12000,
        ...overrides,
    }
}

function oob(overrides: Partial<OobState> = {}): OobState {
    return { ...createOobState(), ...overrides }
}

test("createOobState starts empty with the capped default timeout", () => {
    assert.deepEqual(createOobState(), {
        instruction: "",
        timeout: String(DEFAULT_OOB_TIMEOUT_SECONDS),
        inputError: null,
        preview: null,
        previewPending: false,
        previewFailure: null,
        confirmPending: false,
        runPending: false,
        failure: null,
        result: null,
    })
    assert.equal(DEFAULT_OOB_TIMEOUT_SECONDS, 240)
    assert.equal(MAX_OOB_TIMEOUT_SECONDS, 240)
})

test("resolveOobTimeout treats blank as the default and accepts whole seconds only", () => {
    assert.deepEqual(resolveOobTimeout(""), { ok: true, seconds: 240, minutes: 4 })
    assert.deepEqual(resolveOobTimeout("   "), { ok: true, seconds: 240, minutes: 4 })
    assert.deepEqual(resolveOobTimeout(" 120 "), { ok: true, seconds: 120, minutes: 2 })
    assert.deepEqual(resolveOobTimeout("1"), { ok: true, seconds: 1, minutes: 1 / 60 })
    assert.deepEqual(resolveOobTimeout("240"), { ok: true, seconds: 240, minutes: 4 })

    const message = "Enter a whole number of seconds from 1 to 240."
    for (const raw of ["0", "241", "-1", "1.5", "4m", "abc"]) {
        assert.deepEqual(resolveOobTimeout(raw), { ok: false, message })
    }
})

test("normalizeOobInstruction trims the caller text", () => {
    assert.equal(normalizeOobInstruction("  keep secrets  "), "keep secrets")
    assert.equal(normalizeOobInstruction("   "), "")
})

test("oobBlockedReason names each unavailable state distinctly", () => {
    assert.equal(
        oobBlockedReason(gate({ ready: false })),
        "Open a session with DCP available to compress out of band.",
    )
    assert.equal(
        oobBlockedReason(gate({ hasTarget: false })),
        "Open a session with DCP available to compress out of band.",
    )
    assert.equal(
        oobBlockedReason(gate({ hasSnapshot: false })),
        "Open a session with DCP available to compress out of band.",
    )
    assert.equal(
        oobBlockedReason(gate({ agentMissing: true })),
        "Select an agent to compress out of band.",
    )
    assert.equal(oobBlockedReason(gate({ refreshing: true })), "Refreshing DCP stats…")
    assert.equal(
        oobBlockedReason(gate({ stale: true })),
        "Refresh DCP stats before compressing out of band.",
    )
    assert.equal(
        oobBlockedReason(gate({ canCompress: false })),
        "Out-of-band compression is unavailable for this session.",
    )
    assert.equal(
        oobBlockedReason(gate({ canCompress: false, blockedReason: "  waiting for input  " })),
        "Out-of-band compression is unavailable for this session: waiting for input",
    )
    assert.equal(
        oobBlockedReason(gate({ blockedReason: "locked elsewhere" })),
        "Out-of-band compression is unavailable for this session: locked elsewhere",
    )
    assert.equal(oobBlockedReason(gate({ blockedReason: "   " })), null)
    assert.equal(oobBlockedReason(gate()), null)
})

test("preview, request and run gates honor pending state and permission", () => {
    assert.equal(canPreviewOob(oob(), gate()), true)
    assert.equal(canPreviewOob(oob({ previewPending: true }), gate()), false)
    assert.equal(canPreviewOob(oob({ runPending: true }), gate()), false)
    assert.equal(canPreviewOob(oob(), gate({ canCompress: false })), false)

    assert.equal(canRequestOobRun(oob(), gate()), false)
    assert.equal(canRequestOobRun(oob({ preview: preview() }), gate()), true)
    assert.equal(canRequestOobRun(oob({ preview: preview({ permission: "ask" }) }), gate()), false)
    assert.equal(canRequestOobRun(oob({ preview: preview(), confirmPending: true }), gate()), false)

    assert.equal(canRunOob(oob({ preview: preview() }), gate()), false)
    assert.equal(canRunOob(oob({ preview: preview(), confirmPending: true }), gate()), true)
    assert.equal(
        canRunOob(oob({ preview: preview({ permission: "deny" }), confirmPending: true }), gate()),
        false,
    )
})

test("each failure kind has distinct wording and an explicit tone", () => {
    const kinds: OobFailureKind[] = [
        "permission-denied",
        "already-running",
        "run-failed",
        "unknown-outcome",
    ]
    const messages = kinds.map((kind) => oobFailure(kind).message)
    assert.equal(new Set(messages).size, kinds.length)
    for (const kind of kinds) {
        assert.equal(oobFailure(kind).message, OOB_FAILURE_TEXT[kind])
    }
    assert.match(OOB_FAILURE_TEXT["unknown-outcome"], /Outcome unknown/)
    assert.match(OOB_FAILURE_TEXT["unknown-outcome"], /will not retry or resubmit/)
    assert.match(OOB_FAILURE_TEXT["already-running"], /Nothing was queued/)

    assert.deepEqual(oobFailure("not-started"), {
        kind: "not-started",
        message: "Compression did not start.",
    })
    assert.deepEqual(oobFailure("preview-failed"), {
        kind: "preview-failed",
        message: "The compression preview failed.",
    })
    assert.deepEqual(oobFailure("not-started", "DCP is offline."), {
        kind: "not-started",
        message: "DCP is offline.",
    })
    assert.deepEqual(oobFailure("preview-failed", "Bad plan."), {
        kind: "preview-failed",
        message: "Bad plan.",
    })

    assert.equal(oobFailureTone("already-running"), "warning")
    assert.equal(oobFailureTone("unknown-outcome"), "warning")
    assert.equal(oobFailureTone("permission-denied"), "danger")
    assert.equal(oobFailureTone("run-failed"), "danger")
    assert.equal(oobFailureTone("not-started"), "danger")
    assert.equal(oobFailureTone("preview-failed"), "danger")
})

test("stop reasons include explicit partial timeout and budget wording", () => {
    const stops: CompressStopReason[] = ["completed", "timeout", "budget", "no-progress", "failed"]
    for (const stopped of stops) {
        assert.equal(typeof OOB_STOP_TEXT[stopped], "string")
    }
    assert.equal(OOB_STOP_TEXT.completed, "Completed")
    assert.match(OOB_STOP_TEXT.timeout, /partial result/)
    assert.match(OOB_STOP_TEXT.budget, /partial result/)
    assert.equal(OOB_STOP_TEXT["no-progress"], "Stopped with no progress")
    assert.equal(OOB_STOP_TEXT.failed, "Run failed")

    assert.equal(oobStopTone("completed"), "success")
    assert.equal(oobStopTone("timeout"), "warning")
    assert.equal(oobStopTone("budget"), "warning")
    assert.equal(oobStopTone("no-progress"), "warning")
    assert.equal(oobStopTone("failed"), "danger")
})
