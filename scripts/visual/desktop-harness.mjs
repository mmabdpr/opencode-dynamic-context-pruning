#!/usr/bin/env node
/**
 * Narrow injectable adapter for the Desktop E2E harness lifecycle.
 *
 * The Desktop runner owns process spawning, inspector readiness checks,
 * filesystem access, cwd/clock/environment snapshots, and trace retention.
 * Keeping those effects behind this adapter lets deterministic unit tests drive
 * the real launch, cleanup, and provenance paths with in-memory fakes instead
 * of spawning a real Desktop, sleeping, or touching the host filesystem.
 */

import { spawn as spawnNode, spawnSync as spawnSyncNode } from "node:child_process"
import {
    appendFileSync,
    closeSync,
    copyFileSync,
    existsSync,
    mkdirSync,
    openSync,
    readFileSync,
    readdirSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs"
import os from "node:os"
import process from "node:process"

export const nodeHarnessFs = {
    appendFileSync,
    closeSync,
    copyFileSync,
    existsSync,
    mkdirSync,
    openSync,
    readFileSync,
    readdirSync,
    rmSync,
    symlinkSync,
    writeFileSync,
}

export function waitForChildExitDefault(child, timeoutMs) {
    if (!child) return Promise.resolve({ timedOut: false })
    if (child.exitCode !== null || child.signalCode !== null) {
        return Promise.resolve({ timedOut: false })
    }
    return new Promise((resolve) => {
        let settled = false
        let timer = null
        const finish = (timedOut) => {
            if (settled) return
            settled = true
            if (timer) clearTimeout(timer)
            child.removeListener("exit", onExit)
            resolve({ timedOut })
        }
        const onExit = () => finish(false)
        child.once("exit", onExit)
        timer = setTimeout(() => finish(true), timeoutMs)
    })
}

export function createNodeDesktopHarness({ connectInspector = null } = {}) {
    return {
        fs: nodeHarnessFs,
        cwd: () => process.cwd(),
        env: () => process.env,
        now: () => new Date(),
        pid: () => process.pid,
        tmpdir: () => os.tmpdir(),
        spawn: (command, args, options) => spawnNode(command, args, options),
        spawnSync: (command, args, options) => spawnSyncNode(command, args, options),
        kill: (pid, signal) => process.kill(pid, signal),
        processGroupAlive: (pgid) => {
            try {
                process.kill(-pgid, 0)
                return true
            } catch (error) {
                if (error?.code === "ESRCH") return false
                return true
            }
        },
        waitForExit: waitForChildExitDefault,
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        connectInspector,
        inspectorTimeoutMs: 30_000,
    }
}
