/**
 * Points the plugin's persisted state at a per-test-file temporary directory so
 * unit tests never touch the real `~/.local/share/opencode` tree and cannot race
 * each other over the same session id.
 *
 * Import this first in a test file: static imports run in order, so the
 * assignment happens before `lib/state` resolves a storage path.
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const testDataHome = mkdtempSync(join(tmpdir(), "dcp-test-home-"))
process.env.XDG_DATA_HOME = testDataHome

process.on("exit", () => {
    rmSync(testDataHome, { recursive: true, force: true })
})
