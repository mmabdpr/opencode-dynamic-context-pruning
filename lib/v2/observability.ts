import {
    OobPermissionDeniedError,
    OobPersistenceError,
    OobPublicationBlockedError,
    OobTargetLocationError,
    OobWriteRevokedError,
    type OutOfBandResult,
} from "../compress/oob"
import { OobLockedError } from "../compress/oob-lock"
import {
    DCP_EVENTS,
    type DcpEventFields,
    type DcpEventName,
    type LogOutcome,
    type LogReason,
    type StructuredLogger,
} from "../logging"

/**
 * Boundary instrumentation for the RPC, compression, and lock call sites.
 *
 * The production `StructuredLogger` satisfies this narrow view structurally;
 * tests inject fakes that record, ignore, or throw. Every helper here is
 * synchronous and enqueue-only: it never awaits, never takes a lock, and never
 * enters the per-session serial queue. Exceptions from an injected logger are
 * swallowed so diagnostics can never change a product result, lock decision,
 * publication order, or exit code.
 */
export type BoundaryLogger = Pick<
    StructuredLogger,
    "isEnabled" | "error" | "warn" | "info" | "debug"
>

type BoundaryLevel = "error" | "warn" | "info" | "debug"

/**
 * Fixed internal RPC operation labels. They use the `op-` identifier shape
 * the metadata serializer validates, carry no caller text, and are the only
 * per-method attribution available in the fixed record schema.
 */
export const RPC_OP_LABELS = {
    status: "op-rpc-status",
    snapshot: "op-rpc-snapshot",
    manual: "op-rpc-manual",
    compress: "op-rpc-compress",
} as const

export type RpcMethod = keyof typeof RPC_OP_LABELS

/** The bounded outcome/reason pair recorded for an out-of-band run. */
export interface OobLogOutcome {
    outcome: LogOutcome
    reason?: LogReason
}

function emit(
    logger: BoundaryLogger | undefined,
    level: BoundaryLevel,
    event: DcpEventName,
    fields?: DcpEventFields,
): void {
    if (!logger) {
        return
    }
    try {
        if (!logger.isEnabled(level)) {
            return
        }
        logger[level](event, fields)
    } catch {
        // Observability is best-effort: never let a logger or sink failure
        // escape into a product path.
    }
}

/** Whole, non-negative milliseconds between two clock reads. */
export function elapsedMs(now: () => number, startedAt: number): number {
    return Math.max(0, Math.round(now() - startedAt))
}

/** Record one completed RPC method boundary. */
export function logRpcComplete(
    logger: BoundaryLogger | undefined,
    method: RpcMethod,
    outcome: LogOutcome,
    durationMs: number,
    sessionId?: string,
    reason?: LogReason,
): void {
    emit(logger, "info", DCP_EVENTS.rpcComplete, {
        opId: RPC_OP_LABELS[method],
        sessionId,
        outcome,
        reason,
        durationMs,
    })
}

/**
 * Map a `compress` RPC handler result onto a non-completed boundary outcome.
 * Refusals are returned to the host as failure values (`alreadyRunning`,
 * `permissionDenied`, `runFailed`), so without this they would be recorded as
 * `dcp.rpc.complete outcome=completed`. A successful envelope has no `type`
 * and keeps the default completion.
 */
export function compressRpcOutcome(result: unknown): OobLogOutcome | undefined {
    if (typeof result !== "object" || result === null) {
        return undefined
    }
    switch ((result as { type?: unknown }).type) {
        case "alreadyRunning":
            return { outcome: "skipped", reason: "conflict" }
        case "permissionDenied":
            return { outcome: "skipped", reason: "permission" }
        case "runFailed":
            return { outcome: "failed", reason: "internal" }
        default:
            return undefined
    }
}

/**
 * Observe one RPC method call. The wrapped handler's result and rejection are
 * returned unchanged; only the boundary metadata is recorded. A handler that
 * reports refusals as returned values (rather than rejections) can pass
 * `outcomeForResult` so the boundary event reflects the refusal instead of
 * counting it as a completion.
 */
export async function observeRpcCall<Result>(
    logger: BoundaryLogger | undefined,
    method: RpcMethod,
    now: () => number,
    run: () => Promise<Result>,
    sessionId?: string,
    outcomeForResult?: (result: Result) => OobLogOutcome | undefined,
): Promise<Result> {
    const startedAt = now()
    try {
        const result = await run()
        const classified = outcomeForResult?.(result)
        logRpcComplete(
            logger,
            method,
            classified?.outcome ?? "completed",
            elapsedMs(now, startedAt),
            sessionId,
            classified?.reason,
        )
        return result
    } catch (error) {
        logRpcComplete(logger, method, "failed", elapsedMs(now, startedAt), sessionId, "internal")
        throw error
    }
}

/** Record that a compression entry point was refused before a run started. */
export function logCompressionSkipped(
    logger: BoundaryLogger | undefined,
    sessionId: string,
    reason: LogReason,
): void {
    emit(logger, "info", DCP_EVENTS.compressionSkipped, {
        sessionId,
        outcome: "skipped",
        reason,
    })
}

/**
 * Observe one in-band compression execution. Start/end bracket only the
 * compression work; the caller's admission release stays in its own finally.
 */
export async function observeCompressionRun<Result>(
    logger: BoundaryLogger | undefined,
    sessionId: string,
    now: () => number,
    run: () => Promise<Result>,
): Promise<Result> {
    emit(logger, "info", DCP_EVENTS.compressionStart, {
        sessionId,
        outcome: "started",
    })
    const startedAt = now()
    try {
        const result = await run()
        emit(logger, "info", DCP_EVENTS.compressionEnd, {
            sessionId,
            outcome: "completed",
            durationMs: elapsedMs(now, startedAt),
        })
        return result
    } catch (error) {
        emit(logger, "info", DCP_EVENTS.compressionEnd, {
            sessionId,
            outcome: "failed",
            reason: "internal",
            durationMs: elapsedMs(now, startedAt),
        })
        throw error
    }
}

/** Map the runner's terminal stop reason onto the fixed log vocabulary. */
export function oobOutcomeForStopped(stopped: OutOfBandResult["stopped"]): OobLogOutcome {
    switch (stopped) {
        case "completed":
            return { outcome: "completed" }
        case "timeout":
            return { outcome: "failed", reason: "timeout" }
        case "budget":
        case "no-progress":
            return { outcome: "failed", reason: "limit_reached" }
        case "failed":
            return { outcome: "failed", reason: "internal" }
    }
}

/** Map a typed out-of-band rejection onto a fixed error category. */
export function oobErrorReason(error: unknown): LogReason {
    if (error instanceof OobLockedError || error instanceof OobWriteRevokedError) {
        return "conflict"
    }
    if (error instanceof OobPermissionDeniedError) {
        return "permission"
    }
    if (error instanceof OobPersistenceError) {
        return "write_failed"
    }
    if (error instanceof OobTargetLocationError) {
        return "not_found"
    }
    if (error instanceof OobPublicationBlockedError) {
        return "unavailable"
    }
    return "internal"
}

/**
 * Observe one out-of-band run while its per-session lock is held. Start/end
 * bracket exactly the runner call: the caller's lock release and publication
 * ordering are untouched, and the returned result or rejection is unchanged.
 */
export async function observeOobRun(
    logger: BoundaryLogger | undefined,
    sessionId: string,
    now: () => number,
    run: () => Promise<OutOfBandResult>,
): Promise<OutOfBandResult> {
    emit(logger, "info", DCP_EVENTS.oobStart, {
        sessionId,
        outcome: "started",
    })
    const startedAt = now()
    try {
        const result = await run()
        const mapped = oobOutcomeForStopped(result.stopped)
        emit(logger, "info", DCP_EVENTS.oobEnd, {
            sessionId,
            runId: result.runId,
            outcome: mapped.outcome,
            reason: mapped.reason,
            durationMs: elapsedMs(now, startedAt),
            counts: { afterTokens: result.after },
        })
        return result
    } catch (error) {
        emit(logger, "info", DCP_EVENTS.oobEnd, {
            sessionId,
            outcome: "failed",
            reason: oobErrorReason(error),
            durationMs: elapsedMs(now, startedAt),
        })
        throw error
    }
}
