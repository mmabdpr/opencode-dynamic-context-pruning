import { defineConfig } from "tsup"

export default defineConfig({
    // Plugin, standalone CLI, and TUI are separate host entry points.
    entry: ["index.ts", "cli/main.ts", "tui.tsx"],
    format: ["esm"],
    platform: "node",
    target: "node22",
    // Declarations are bundled from the public entries, so the package ships
    // `dist/index.d.ts`, `dist/tui.d.ts`, and `dist/cli/main.d.ts` instead of a
    // `dist/lib/**` mirror of the internal source tree.
    dts: {
        compilerOptions: {
            // tsup's declaration builder injects `baseUrl: "."` into its
            // internal tsconfig; TypeScript 6 reports that as deprecated.
            ignoreDeprecations: "6.0",
        },
    },
    clean: true,
    sourcemap: true,
    noExternal: ["jsonc-parser"], // Bundle this to fix its broken ESM imports
})
