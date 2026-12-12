#!/usr/bin/env node
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { createSdkClient, probeServerHealth } from "./client"
import { createCliConfigLoader } from "./config"
import { resolveServer } from "./discovery"
import { runProbe, type ProbeDependencies } from "./probe-run"
import { defaultInitializeSessionState } from "./target"
import type { ReadFileSystem } from "./types"

// Composition root: only real-I/O adapters live here. All logic is injected so
// unit tests can run without a server or a filesystem.
const fs: ReadFileSystem = { readFile: readFile as ReadFileSystem["readFile"] }
const env = process.env
const homeDir = homedir()

const deps: ProbeDependencies = {
    env,
    fs,
    homeDir,
    stdout: process.stdout.write.bind(process.stdout),
    stderr: process.stderr.write.bind(process.stderr),
    resolveServer,
    createClient: createSdkClient,
    // The loader resolves the project config from the session directory.
    loadConfig: createCliConfigLoader({ fs, env, homeDir }),
    initializeState: defaultInitializeSessionState,
    healthCheck: probeServerHealth,
}

const exitCode = await runProbe(process.argv.slice(2), deps)
process.exitCode = exitCode
