import { defineConfig } from "tsup"

export default defineConfig({
    entry: ["index.ts", "cli/main.ts"],
    format: ["esm"],
    dts: false,
    clean: true,
    sourcemap: true,
    noExternal: ["jsonc-parser"], // Bundle this to fix its broken ESM imports
})
