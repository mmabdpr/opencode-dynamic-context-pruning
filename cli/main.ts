#!/usr/bin/env node
/**
 * `dcp` command entrypoint.
 *
 * Only the real I/O adapters are wired here. All command logic lives in
 * `command.ts` and the plugin RPC transport in `rpc-client.ts`, so unit tests
 * can run the command in-process with injected fakes.
 */

import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { CLI_VERSION, noopInitializeState, runCli, type CommandDependencies } from "./command"
import { createSdkClient, probeServerHealth } from "./client"
import { createCliConfigLoader, createCliLoggingRuntime } from "./config"
import { resolveServer } from "./discovery"
import { createDefaultTransport } from "./rpc-client"
import { fetchSession, loadTarget } from "./target"
import { createNodeLogScheduler } from "../lib/logging/adapters"
import type { ReadFileSystem } from "./types"

const fs: ReadFileSystem = { readFile: readFile as ReadFileSystem["readFile"] }
const env = process.env
const homeDir = homedir()

const deps: CommandDependencies = {
    env,
    fs,
    homeDir,
    stdout: process.stdout.write.bind(process.stdout),
    stderr: process.stderr.write.bind(process.stderr),
    resolveServer,
    createClient: createSdkClient,
    // The loader resolves the project config from the session directory.
    loadConfig: createCliConfigLoader({ fs, env, homeDir }),
    loadSession: fetchSession,
    loadTarget,
    initializeState: noopInitializeState,
    createTransport: createDefaultTransport,
    healthCheck: probeServerHealth,
    logging: {
        create: createCliLoggingRuntime,
        scheduler: createNodeLogScheduler(),
    },
    version: CLI_VERSION,
}

const exitCode = await runCli(process.argv.slice(2), deps)
process.exitCode = exitCode
