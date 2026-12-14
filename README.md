# opencode-dcp

Dynamic context pruning plugin for OpenCode.

[![npm version](https://img.shields.io/npm/v/@mmabdpr/opencode-dcp.svg)](https://www.npmjs.com/package/@mmabdpr/opencode-dcp)

Automatically reduces token usage in OpenCode by managing conversation context.

![DCP in action](assets/images/dcp-demo9.png)

## Installation

DCP requires Node.js 22 or newer.

Install from the OpenCode V2 CLI:

```bash
opencode plugin add @mmabdpr/opencode-dcp@latest
```

This installs the package and adds it to your global OpenCode config.

## Standalone CLI

The package also ships a `dcp-compress` executable. It is a thin client of the
plugin's `dcp.compress` RPC: the CLI resolves the server, session, DCP config,
and target, then asks the running OpenCode server to run the compression inside
the DCP plugin process. It does not start its own worker, session state, or
lock, so the plugin remains the single authority for a session. The usage banner
inside `--help` uses the shorter `dcp` name.

The OpenCode server that owns the target session must have the DCP plugin
loaded. The CLI does not create an OpenCode session; it operates on an existing
one.

### Install

```bash
npm install -g @mmabdpr/opencode-dcp
dcp-compress --help
```

Or run the packaged bin without a global install:

```bash
npm exec --package @mmabdpr/opencode-dcp -- dcp-compress --help
```

`--help` and `--version` do not read DCP config, discover a server, or touch
session state, so they work from a clean environment.

### Usage

```bash
dcp-compress <session-id> [options]
```

Options:

- `--instruction <text>` — focus text passed to the compression agent. When
  omitted, the plugin's standard out-of-band instruction is used.
- `--json` — print machine-readable JSON on stdout and errors on stderr.
- `--server <url>` — override server discovery.
- `--directory <path>` — directory used to resolve the DCP config. Defaults to
  the session's directory.
- `--timeout-minutes <n>` — overall deadline for the plugin run (default 30,
  capped at the Node timer limit).
- `--dry-run` — resolve config and target, print the plan, and change nothing.
  No RPC run and no state writes.
- `--verbose` — stream plugin progress to stderr.
- `-h`, `--help` — show usage.
- `--version` — show the CLI version.

Examples:

```bash
dcp-compress ses_abc123 --dry-run
dcp-compress ses_abc123 --instruction "Compress the completed migration work"
dcp-compress ses_abc123 --json --timeout-minutes 10
dcp-compress ses_abc123 --verbose
```

### Server discovery and authentication

Discovery precedence, highest first:

1. `--server <url>`
2. `OPENCODE_SERVER_URL`
3. `$XDG_STATE_HOME/opencode/service.json` (default:
   `~/.local/state/opencode/service.json`)

Authentication uses HTTP Basic with `OPENCODE_SERVER_USERNAME` (default
`opencode`) and `OPENCODE_SERVER_PASSWORD`. A locally discovered service may
provide its own password in `service.json`. Credentials are never printed.
An explicit URL or environment URL only uses a password from the environment,
so a discovered local password is never sent to an arbitrary host.

### Exit codes

| Code | Meaning                                                              |
| ---- | -------------------------------------------------------------------- |
| `0`  | Success, including a legitimate no-target no-op and a dry run.       |
| `2`  | Partial: the write budget was exhausted or a round made no progress. |
| `3`  | Timeout: the plugin's deadline was reached.                          |
| `4`  | Usage, config, permission, discovery, or RPC/run failure.            |
| `5`  | Another out-of-band compression already holds this session's lock.   |

### One run per session

At most one out-of-band compression may be active for a session. The plugin
holds the per-session, cross-process lock for the whole run, and the CLI never
creates a second lock or queues a request. A second CLI invocation returns exit
code `5` immediately with a generic already-running message; the CLI does not
receive or print the lock path. Only the plugin acquires and releases the lock;
a crashed run can leave one behind. Recovery is manual: confirm that no
compression is running for that session, then delete
`<data dir>/opencode/storage/plugin/dcp/locks/<session>.lock` (for example
`~/.local/share/opencode/...` on Linux) and retry.

## How It Works

DCP reduces context size through a compress tool and automatic cleanup. Your session history is never modified — DCP replaces pruned content with placeholders before sending requests to your LLM.

### Compress

Compress is a tool exposed to your model that replaces closed, stale conversation content with high-fidelity technical summaries. You can think of this as a much smarter version of Opencode's compaction process. Instead of triggering statically when your session reaches its maximum context and on the entire coding session, Compress allows the model to pick when to activate based on task completion, and to only compress the specific messages that are no longer needed verbatim.

DCP supports two compression modes:

- `range` mode compresses contiguous spans of conversation into one or more summaries.
- `message` mode (experimental) compresses individual raw messages independently, letting the model manage context much more surgically.

In `range` mode, when a new compression overlaps an earlier one, the earlier summary is nested inside the new one so information is preserved through layers of compression rather than diluted away. In both modes, protected tool outputs (such as subagents and skills) and protected file patterns are kept in compression summaries, ensuring that the most important information is never lost. You can also enable `protectUserMessages` to preserve your messages verbatim during compression, though note that large prompts (e.g. copy-pasting log files in the prompt) will then never be compressed away.

### Deduplication

Identifies repeated tool calls (same tool, same arguments) and keeps only the most recent output. Recalculated when the compress tool runs, so prompt cache is only impacted alongside compression.

### Purge Errors

Prunes inputs from errored tool calls after a configurable number of turns. Error messages are preserved; only the potentially large input content is removed. Recalculated on compress tool use.

## Configuration

DCP uses its own config file, searched in order:

1. Global: `~/.config/opencode/dcp.jsonc` (or `dcp.json`), created automatically on first run
2. Custom config directory: `$OPENCODE_CONFIG_DIR/dcp.jsonc` (or `dcp.json`), if `OPENCODE_CONFIG_DIR` is set
3. Project: `.opencode/dcp.jsonc` (or `dcp.json`) in your project's `.opencode` directory

Each level overrides the previous, so project settings take priority over global. Restart OpenCode after making config changes.

> [!NOTE]
> If your model has a smaller context window, lower `compress.minContextLimit` and `compress.maxContextLimit` in your configuration to match the available context.

> [!IMPORTANT]
> Defaults are applied automatically. Expand this if you want to review or override settings.

<details>
<summary><strong>Default Configuration</strong> (click to expand)</summary>

```jsonc
{
    "$schema": "https://raw.githubusercontent.com/mmabdpr/opencode-dynamic-context-pruning/main/dcp.schema.json",
    // Enable or disable the plugin
    "enabled": true,
    // Automatically update npm-installed DCP when a newer npm latest is available.
    // Version-locked plugin specs are not updated.
    "autoUpdate": true,
    // Enable debug logging to ~/.config/opencode/logs/dcp/
    "debug": false,
    // Notification display: "off", "minimal", or "detailed"
    "pruneNotification": "detailed",
    // Notification type: "chat" (in-conversation) or "toast" (system toast)
    "pruneNotificationType": "chat",
    // Slash commands configuration
    "commands": {
        "enabled": true,
        // Additional tools to protect from pruning via commands (e.g., /dcp sweep)
        "protectedTools": [],
    },
    // Manual mode: disables autonomous context management,
    // tools only run when explicitly triggered via /dcp commands
    "manualMode": {
        "enabled": false,
        // When true, automatic cleanup (deduplication, purgeErrors)
        // still runs even in manual mode
        "automaticStrategies": true,
    },
    // Protect from pruning for <turns> message turns past tool invocation
    "turnProtection": {
        "enabled": false,
        "turns": 4,
    },
    // Experimental settings
    "experimental": {
        // Allow DCP processing in subagent sessions
        "allowSubAgents": false,
        // Enable user-editable prompt overrides under dcp-prompts directories
        // When false (default), prompt override files/directories are ignored
        "customPrompts": false,
    },
    // Protect file operations from pruning via glob patterns
    // Patterns match tool parameters.filePath (e.g. read/write/edit)
    "protectedFilePatterns": [],
    // Unified context compression tool and behavior settings
    "compress": {
        // Compression mode: "range" (compress spans into block summaries)
        // or experimental "message" (compress individual raw messages)
        "mode": "range",
        // Permission mode: "allow" (no prompt), "ask" (prompt), "deny" (tool not registered)
        "permission": "allow",
        // Show compression content in a chat notification
        "showCompression": false,
        // Let active summary tokens extend the effective maxContextLimit
        "summaryBuffer": true,
        // Soft upper threshold: above this, DCP keeps injecting strong
        // compression nudges (based on nudgeFrequency), so compression is
        // much more likely. Accepts: number or "X%" of model context window.
        "maxContextLimit": 100000,
        // Soft lower threshold for reminder nudges: below this, turn/iteration
        // reminders are off (compression less likely). At/above this, reminders
        // are on. Accepts: number or "X%" of model context window.
        "minContextLimit": 50000,
        // Optional per-model override for maxContextLimit by providerID/modelID.
        // If present, this wins over the global maxContextLimit.
        // Accepts: number or "X%".
        // Example:
        // "modelMaxLimits": {
        //     "provider/model": "80%"
        // },
        // Optional per-model override for minContextLimit.
        // If present, this wins over the global minContextLimit.
        // "modelMinLimits": {
        //     "provider/model": "25%"
        // },
        // How often the context-limit nudge fires (1 = every fetch, 5 = every 5th)
        "nudgeFrequency": 5,
        // Start adding compression reminders after this many
        // messages have happened since the last user message
        "iterationNudgeThreshold": 15,
        // Controls how likely compression is after user messages
        // ("strong" = more likely, "soft" = less likely)
        "nudgeForce": "soft",
        // Tool names whose completed outputs are appended to the compression
        "protectedTools": [],
        // Preserve text wrapped in <protect>...</protect> when compressed
        "protectTags": false,
        // Preserve your messages during compression.
        // Warning: large copy-pasted prompts will never be compressed away
        "protectUserMessages": false,
        // Out-of-band compression: "off" | "ask" | "allow" | "always"
        // "ask" (default) warns when the live context exceeds the model limit
        // and suggests `/dcp-compress --oob`; "allow" runs it automatically;
        // "always" uses out-of-band compression for every compress command;
        // "off" keeps the original in-session compression behavior, even when
        // over the model limit; `--oob` still forces an out-of-band run.
        // The child agent follows your instruction; the plugin does not parse
        // free-form text into a hard-coded target ratio.
        "outOfBand": "ask",
        // Suggested token size for candidate ranges shown to the child agent;
        // capped by the model limit. Smaller ranges mean more tool calls.
        "outOfBandChunkTokens": 200000,
        // Global maximum successful compression writes across all fresh worker
        // rounds. Each round is capped at 4 writes; this is a safety budget, not
        // a target: the agent decides what and how much to compress, and the
        // plugin reports when the budget is exhausted.
        "outOfBandMaxChunks": 40,
        // Optional agent for each fresh out-of-band compression worker.
        // Defaults to the session's current agent.
        // "outOfBandAgent": "build",
        // Expose the model-callable `compress_oob` tool. When false (default)
        // the tool is not registered at all. The tool runs OOB only when
        // `compress.permission` is "allow" and `outOfBand` is "allow" or
        // "always"; with "ask" it returns approval instructions for
        // `/dcp-compress --oob`, and with "off" it refuses.
        "outOfBandTool": false,
    },
    // Automatic pruning strategies
    "strategies": {
        // Remove duplicate tool calls (same tool with same arguments)
        "deduplication": {
            "enabled": true,
            // Additional tools to protect from pruning
            "protectedTools": [],
        },
        // Prune tool inputs for errored tools after X turns
        "purgeErrors": {
            "enabled": true,
            // Number of turns before errored tool inputs are pruned
            "turns": 4,
            // Additional tools to protect from pruning
            "protectedTools": [],
        },
    },
}
```

</details>

### Commands

DCP provides a TUI panel and one prompt-producing slash command:

- `/dcp` — Opens the DCP panel with context, stats, and manual-mode controls.
- `/dcp-compress [focus]` — Asks the model to run one compression pass. Optional focus text directs what content to compress, following the active `compress.mode`.
- `/dcp-compress --oob [instruction]` — Starts autonomous out-of-band compression workers in fresh child sessions, so the target session's oversized context is never sent to the model. Each worker sees the target through bounded `dcp_oob_*` tools, receives your free-form instruction verbatim, compresses a bounded amount, and ends with `DCP-OOB: DONE` or `DCP-OOB: CONTINUE`; the plugin starts another fresh worker when asked, or when a worker exhausts its per-round write budget after making progress. The plugin enforces lifecycle, authorization, and resource budgets; it does not parse your instruction into a hard-coded target. Workers are isolated child sessions (not nested task subagents, which would wake and pollute the target). Duplicate compression requests are rejected while a worker is running, and an identical request is ignored briefly after a completed run. `--out-of-band` is an alias.

Forked sessions inherit the parent's compression state when the fork boundary maps cleanly, so a fork does not reload the parent's full uncompressed history.

### Out-of-band compression tool

Setting `compress.outOfBandTool` to `true` exposes `compress_oob` to the model, so it can choose out-of-band compression deliberately even below the 90% automatic threshold. The tool takes an optional free-form `instruction` that is passed verbatim to each worker; when omitted, the plugin's standard out-of-band instruction is used. It reuses the same out-of-band engine and per-session lock as `/dcp-compress --oob` and the `dcp.compress` RPC, so at most one run is active per session and a second call fails immediately instead of queueing. An in-band `compress` call joins the same per-session queue and cannot interleave with the worker. The tool runs only when `compress.permission` is `allow` and `compress.outOfBand` is `allow` or `always`; with `ask` it returns instructions to approve the run via `/dcp-compress --oob`, and with `off` it refuses without running.

### Plugin RPC

The V2 plugin registers the `dcp` RPC domain. In addition to `status`, `snapshot`, and `manual`, it exposes `dcp.compress`, which runs out-of-band compression inside the plugin process. Worker write tools therefore resolve against the same runtime and per-session lock as the V2 plugin tools, instead of a separate CLI process.

Request fields:

- `sessionID` (required) — the target session.
- `instruction` (optional) — free-form focus text passed to each worker. When omitted or blank, the plugin's standard out-of-band instruction is used.
- `timeoutMinutes` (optional) — one monotonic deadline for the whole request: target loads, lock acquisition, worker rounds, cleanup, and release. Non-positive or non-finite values fall back to 30 minutes; larger values are clamped to the Node timer limit (35,791 minutes).
- `dryRun` (optional) — when `true`, resolve the target and return a plan without acquiring the compression lock, starting a worker, or persisting anything.

The effective `compress` permission is resolved from `compress.permission` and the last matching agent/session `compress` rule for the target. A live run requires `allow`; `ask` and `deny` return the `permissionDenied` error, and the RPC never prompts on the caller's behalf. Subagent targets are refused unless `experimental.allowSubAgents` is enabled, and a target outside the plugin's directory is refused before any lock or worker starts. Only one out-of-band run may be active per session: a caller that loses the shared lock gets the `alreadyRunning` error immediately and is never queued. The lock is owner-only: if a lock file already exists, acquisition fails closed and the plugin never takes it over, even when its recorded run looks stale. A crashed run can therefore leave a lock behind. The `alreadyRunning` error is generic and does not include the lock path, so recovery is manual: confirm that no compression is running for that session, then delete `<data dir>/opencode/storage/plugin/dcp/locks/<session>.lock` (for example `~/.local/share/opencode/...` on Linux) and retry.

A dry run returns `{ sessionID, dryRun: true, plan }`, where `plan` is `{ sessionID, instruction, timeoutMinutes, permission, before }`. A live run returns `{ sessionID, dryRun: false, stopped, chunks, rounds, before, after, blocks, blocksBefore, runId, childSessionID }`; `stopped` is one of `completed`, `timeout`, `budget`, `no-progress`, or `failed`. A failed run is reported as the `runFailed` error rather than a success result. When the deadline expires, the call returns a partial result with `stopped: "timeout"` and the last verified context numbers, and performs no handler-side save.

Typed errors are `alreadyRunning`, `permissionDenied`, and `runFailed` (load failure, moved target, publication or persistence failure, or a failed worker run).

Progress is advisory and delivered over the same RPC transport as best-effort events: `compressProgress` (`sessionID`, `phase` — `preparing` or `locked` — and `message`), `compressRound` (`sessionID`, `round`, `runId`, `childSessionID`), `compressResult`, and `compressError` (`sessionID`, `code`, `message`). A rejected, throwing, or never-settling subscriber never delays or fails the run, so callers must treat the direct result or typed error as authoritative. Broadcast results omit the caller's instruction and plan; the dry-run direct response is the only place the resolved plan is returned.

### Prompt Overrides

DCP exposes the following editable prompts:

- `system`
- `compress-range`
- `compress-message`
- `context-limit-nudge`
- `turn-nudge`
- `iteration-nudge`

This feature is disabled by default. Set `experimental.customPrompts` to `true` in your DCP config to activate it.

When enabled, managed defaults are written to `~/.config/opencode/dcp-prompts/defaults/` as plain-text prompt files. A single `README.md` in that directory explains each prompt and how to create overrides.

To customize behavior, add a file with the same name under an overrides directory and edit it as plain text.

To reset an override, delete the matching file from your overrides directory.

### Protected Tools

By default, these tools are always protected from pruning:
`task`, `skill`, `todowrite`, `todoread`, `compress`, `batch`, `plan_enter`, `plan_exit`, `write`, `edit`

The `protectedTools` arrays in `commands` and `strategies` add to this default list.

For the `compress` tool, `compress.protectedTools` ensures specific tool outputs are appended to the compressed summary. By default it includes `task`, `skill`, `todowrite`, and `todoread`.

## Impact on Prompt Caching

LLM providers cache prompts based on exact prefix matching. When DCP prunes content, it changes messages, which invalidates cached prefixes from that point forward.

**Trade-off:** Pruning reduces context size but can increase cache misses. The cost
balance depends on your conversation, compression frequency, and provider pricing.

**No impact for:**

- **Request-based billing** — Some providers charge per request, not tokens.
- **Uniform token pricing** — Providers that bill cached and uncached tokens at the same rate.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for development setup, local installation,
and testing with the OpenCode sandbox.

## License

AGPL-3.0-or-later
