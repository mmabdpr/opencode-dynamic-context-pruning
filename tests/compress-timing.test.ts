import assert from "node:assert/strict"
import test from "node:test"
import {
    applyPendingCompressionDurations,
    buildCompressionTimingKey,
    consumeCompressionStart,
    resolveCompressionDuration,
    type PendingCompressionDuration,
} from "../lib/compress/timing"
import type { SessionState } from "../lib/state/types"

type Block = {
    id: string
    compressMessageId?: string
    compressCallId?: string
    durationMs?: number
}

function stateWith(
    options: {
        starts?: Array<[string, number]>
        pending?: Array<[string, PendingCompressionDuration]>
        blocks?: Block[]
    } = {},
): SessionState {
    return {
        compressionTiming: {
            startsByCallId: new Map(options.starts ?? []),
            pendingByCallId: new Map(options.pending ?? []),
        },
        prune: {
            messages: {
                blocksById: new Map((options.blocks ?? []).map((block) => [block.id, block])),
            },
        },
    } as unknown as SessionState
}

test("buildCompressionTimingKey composes the message and call IDs", () => {
    assert.equal(buildCompressionTimingKey("m1", "c1"), "m1:c1")
})

test("consumeCompressionStart returns and removes a recorded start exactly once", () => {
    const state = stateWith({ starts: [["m1:c1", 1234]] })
    assert.equal(consumeCompressionStart(state, "m1", "c1"), 1234)
    assert.equal(state.compressionTiming.startsByCallId.has("m1:c1"), false)
    assert.equal(consumeCompressionStart(state, "m1", "c1"), undefined)
})

test("resolveCompressionDuration prefers the pending-to-running interval", () => {
    // A finite part.start is the running timestamp; it wins over the tool span.
    assert.equal(resolveCompressionDuration(100, 999, { start: 250, end: 400 }), 150)
    // Without a part.start, the event timestamp is the running timestamp.
    assert.equal(resolveCompressionDuration(100, 250, { start: Infinity, end: 400 }), 150)
    // Non-numeric part.start falls back to the event timestamp as well.
    assert.equal(resolveCompressionDuration(100, 260, { start: "later" }), 160)
    // Clock skew clamps to zero instead of producing a negative duration.
    assert.equal(resolveCompressionDuration(500, 400, undefined), 0)
})

test("resolveCompressionDuration falls back to the tool runtime span", () => {
    assert.equal(resolveCompressionDuration(undefined, undefined, { start: 10, end: 25 }), 15)
    assert.equal(resolveCompressionDuration(undefined, 900, { start: 10, end: 25 }), 15)
    // Inverted or missing tool timestamps yield no duration.
    assert.equal(resolveCompressionDuration(undefined, undefined, { start: 40, end: 10 }), 0)
    assert.equal(resolveCompressionDuration(undefined, undefined, { start: 10 }), undefined)
    assert.equal(
        resolveCompressionDuration(undefined, undefined, { start: NaN, end: 10 }),
        undefined,
    )
    assert.equal(resolveCompressionDuration(undefined, undefined, undefined), undefined)
})

test("applyPendingCompressionDurations attaches durations to matching blocks", () => {
    const first: Block = { id: "b1", compressMessageId: "m1", compressCallId: "c1" }
    const second: Block = { id: "b2", compressMessageId: "m1", compressCallId: "c1" }
    const other: Block = { id: "b3", compressMessageId: "m9", compressCallId: "c9" }
    const state = stateWith({
        pending: [["m1:c1", { messageId: "m1", callId: "c1", durationMs: 12 }]],
        blocks: [first, second, other],
    })

    assert.equal(applyPendingCompressionDurations(state), 2)
    assert.equal(first.durationMs, 12)
    assert.equal(second.durationMs, 12)
    assert.equal(other.durationMs, undefined)
    assert.equal(state.compressionTiming.pendingByCallId.size, 0)
})

test("applyPendingCompressionDurations retains durations without a matching block", () => {
    const pending = { messageId: "m2", callId: "c2", durationMs: 7 }
    const state = stateWith({ pending: [["m2:c2", pending]] })
    assert.equal(applyPendingCompressionDurations(state), 0)
    assert.equal(state.compressionTiming.pendingByCallId.get("m2:c2"), pending)
})

test("applyPendingCompressionDurations retains non-finite durations for a later retry", () => {
    const nonNumeric = stateWith({
        pending: [
            [
                "m3:c3",
                {
                    messageId: "m3",
                    callId: "c3",
                    durationMs: undefined as unknown as number,
                },
            ],
        ],
        blocks: [{ id: "b4", compressMessageId: "m3", compressCallId: "c3" }],
    })
    assert.equal(applyPendingCompressionDurations(nonNumeric), 0)
    assert.equal(nonNumeric.compressionTiming.pendingByCallId.size, 1)

    const notFinite = stateWith({
        pending: [["m4:c4", { messageId: "m4", callId: "c4", durationMs: Number.NaN }]],
        blocks: [{ id: "b5", compressMessageId: "m4", compressCallId: "c4" }],
    })
    assert.equal(applyPendingCompressionDurations(notFinite), 0)
    assert.equal(notFinite.compressionTiming.pendingByCallId.size, 1)
})

test("applyPendingCompressionDurations is a no-op for empty pending state", () => {
    const state = stateWith({ blocks: [{ id: "b6" }] })
    assert.equal(applyPendingCompressionDurations(state), 0)
})
