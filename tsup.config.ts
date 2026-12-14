import { defineConfig } from "tsup"

export default defineConfig({
    // Plugin, standalone CLI, and TUI are separate host entry points.
    entry: ["index.ts", "cli/main.ts", "tui.tsx"],
    format: ["esm"],
    platform: "node",
    target: "node22",
    dts: false,
    clean: true,
    sourcemap: true,
    noExternal: ["jsonc-parser"], // Bundle this to fix its broken ESM imports
})
