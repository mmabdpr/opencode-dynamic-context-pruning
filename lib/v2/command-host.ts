import { resolve } from "node:path"
import type { CommandHost } from "../hooks"

const hosts = new Map<string, CommandHost>()

export function registerV2CommandHost(directory: string, host: CommandHost | undefined): void {
    const key = resolve(directory)
    if (host) {
        hosts.set(key, host)
        return
    }
    hosts.delete(key)
}

export function getV2CommandHost(directory: string): CommandHost | undefined {
    return hosts.get(resolve(directory))
}

/**
 * V1's command hook has no out-of-band runtime of its own. Delegate to the V2
 * host registered for the same directory when OpenCode runs both interfaces.
 */
export function createV1CommandHost(directory: string): CommandHost {
    return {
        runOutOfBand: async (input) => {
            const host = getV2CommandHost(directory)
            if (!host?.runOutOfBand) {
                throw new Error(
                    "DCP: out-of-band compression requires the OpenCode 2 command host, which is not registered for this directory.",
                )
            }
            return host.runOutOfBand(input)
        },
    }
}
