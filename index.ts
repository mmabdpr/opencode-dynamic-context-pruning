import { Plugin } from "@opencode/plugin"
import { setup, type SetupOptions } from "./lib/v2"

export interface V2EntryDependencies {
    /**
     * Injects the V2 setup seam. Production uses the real `setup`; unit tests
     * replace it to observe the cleanup contract without booting the runtime.
     */
    setup?: (
        context: Plugin.Context,
        options?: SetupOptions,
    ) => Promise<Plugin.Cleanup | void> | Plugin.Cleanup | void
    /** Injects V2 setup options (config, logger, prompts, storage) for tests. */
    options?: SetupOptions
}

/**
 * Build the V2 plugin entry. The host invokes `setup` once and later disposes
 * the returned cleanup; the guard keeps that cleanup single-shot even if the
 * host disposes twice, and preserves setup's void result for a disabled plugin.
 */
export function createV2Plugin(deps: V2EntryDependencies = {}): Plugin.Plugin {
    const runSetup = deps.setup ?? setup
    return Plugin.define({
        id: "opencode-dcp",
        async setup(context) {
            const cleanup = await runSetup(context, deps.options)
            let disposed = false
            return () => {
                if (disposed) return
                disposed = true
                return cleanup?.()
            }
        },
    })
}

export default createV2Plugin()
