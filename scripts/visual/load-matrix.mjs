import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"

const MATRIX_URL = new URL("../../tests/visual/matrix.ts", import.meta.url)
const require = createRequire(import.meta.url)

function transpileMatrix(source) {
    let typescript
    try {
        typescript = require("typescript")
    } catch {
        throw new Error(
            "Node cannot import tests/visual/matrix.ts directly and the typescript package is unavailable",
        )
    }
    return typescript.transpileModule(source, {
        compilerOptions: {
            module: typescript.ModuleKind.ESNext,
            target: typescript.ScriptTarget.ES2022,
        },
        fileName: "matrix.ts",
    }).outputText
}

/**
 * Load the canonical Layer A/B matrix on the host Node version or a Node 22
 * VM runtime that cannot import TypeScript natively.
 */
export async function loadMatrix() {
    try {
        return (await import(MATRIX_URL.href)).LAYER_A_MATRIX
    } catch (error) {
        if (error?.code !== "ERR_UNKNOWN_FILE_EXTENSION") throw error
        const source = readFileSync(fileURLToPath(MATRIX_URL), "utf8")
        const output = transpileMatrix(source)
        const encoded = Buffer.from(output, "utf8").toString("base64")
        const module = await import(`data:text/javascript;base64,${encoded}`)
        return module.LAYER_A_MATRIX
    }
}
