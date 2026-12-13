import { resolve } from "node:path"
import type { OutOfBandResult } from "../compress/oob"

/**
 * V2 command host published for a plugin directory. The V2 runtime no longer
 * borrows the legacy hook CommandHost shape: commands are registered and
 * executed through the native command domain, and this host exists only to
 * expose the out-of-band runner to process-local callers (and tests).
 */
export interface V2CommandHost {
    runOutOfBand?: (input: {
        sessionID: string
        instruction: string
        /** Accepted for callers that build a command-shaped request. */
        messages?: unknown[]
    }) => Promise<OutOfBandResult | undefined>
}

const hosts = new Map<string, V2CommandHost>()

/**
 * Publish a V2 command host for a directory and return its disposer.
 *
 * The disposer is identity-conditional: an older setup's cleanup must not
 * remove the host a newer setup published for the same directory. Without
 * that check, disposing the first plugin instance after a second instance
 * registered would leave the directory with no host at all.
 */
export function registerV2CommandHost(directory: string, host: V2CommandHost): () => void {
    const key = resolve(directory)
    hosts.set(key, host)
    return () => {
        if (hosts.get(key) === host) {
            hosts.delete(key)
        }
    }
}

/**
 * Test support: look up the host published for a directory so unit tests can
 * drive the process-local out-of-band entry point directly. Production callers
 * register a host but never read it back; the runtime drives commands through
 * the native command domain instead.
 */
export function getV2CommandHost(directory: string): V2CommandHost | undefined {
    return hosts.get(resolve(directory))
}
