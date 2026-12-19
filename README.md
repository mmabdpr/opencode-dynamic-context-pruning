# opencode-dcp

`@mmabdpr/opencode-dcp` is a standalone, V2-only dynamic context pruning plugin for
OpenCode. It reduces token usage by pruning stale, duplicate, and errored tool output from
the context sent to the model, and by letting the model compress closed conversation
stretches into high-fidelity technical summaries.

The plugin provides:

- Automatic deduplication and error-purging strategies for tool output.
- A model-callable `compress` tool with `range` and `message` compression modes, plus
  context-limit nudges and protected-content controls.
- `/dcp` and `/dcp-compress` commands, manual mode, and a TUI panel with context and
  statistics dialogs.
- An experimental OpenCode Desktop GUI panel with session context, pruning statistics,
  manual-mode controls, and refresh support.
- Out-of-band compression that runs in fresh child worker sessions through
  `/dcp-compress --oob`, the optional `compress_oob` tool, the `dcp.compress` plugin RPC,
  or the standalone `dcp-compress` CLI.

The package is distributed as source checkouts and GitHub release assets. It is not
published to npm.

## Requirements

- OpenCode V2. The package declares a peer dependency on `@opencode/plugin >= 2.0.29`.
  Permission mode `ask` also requires OpenCode 2.0.29 or newer.
- Node.js 22 or newer.

## Installation

The package is not available through the npm registry. Build it from a local checkout or
install a prebuilt tarball from the latest GitHub release.

### Build from a checkout

```bash
git clone https://github.com/mmabdpr/opencode-dynamic-context-pruning.git
cd opencode-dynamic-context-pruning
npm ci --legacy-peer-deps
npm run build
```

The build produces `dist/index.js` (the V2 plugin entry), `dist/tui.js` (the TUI
entry), and `dist/cli/main.js` (the `dcp-compress` executable), together with their
declaration files. The experimental OpenCode Desktop GUI part lives in `gui/` and is
loaded by Desktop directly from that folder.

### Point OpenCode at the checkout

Add the checkout's absolute path to the `plugins` list in your OpenCode V2 configuration
(`opencode.jsonc`):

```jsonc
{
    "$schema": "https://opencode.ai/config.json",
    "plugins": [
        {
            "package": "/absolute/path/to/opencode-dynamic-context-pruning",
        },
    ],
    "permissions": [
        {
            "action": "compress",
            "resource": "*",
            "effect": "allow",
        },
    ],
}
```

The `permissions` entry allows the `compress` tool; adjust it to fit your policy.

### Install into the global plugin directory

Build the package and run the local installer. It copies a complete package (`package.json`,
`dist/`, `gui/`, `README.md`, `LICENSE`), installs the runtime dependencies, writes the
scoped self-link, and verifies that the `./gui-experimental` export resolves from the
installed directory:

```bash
npm run build
node scripts/install-local.mjs
```

The installer defaults to `~/.config/opencode/plugins/opencode-dcp`
(`$XDG_CONFIG_HOME/opencode/plugins/opencode-dcp` when `XDG_CONFIG_HOME` is set;
`OPENCODE_PLUGIN_DIR` or `--target <dir>` overrides it). Register that directory in your
OpenCode V2 `plugins` configuration (see
[Point OpenCode at the checkout](#point-opencode-at-the-checkout)).

Keep the installed `package.json` exactly as shipped. OpenCode resolves the experimental
Desktop GUI as `<package name>/gui-experimental` from the plugin directory, so the installed
manifest must keep the package name `@mmabdpr/opencode-dcp` and the
`node_modules/@mmabdpr/opencode-dcp -> ../..` self-link that the installer writes. Renaming the
installed package to an unscoped name is not a supported fix; a refresh from source overwrites
`package.json` and the mismatch returns.

The directory should contain `package.json`, `dist/`, `gui/`, `README.md`, `LICENSE`, and
the installed production dependencies in `node_modules/`. The build externalizes the package's
runtime dependencies (`zod`, `@opentui/core`, `@opentui/solid`, `solid-js`,
`@anthropic-ai/tokenizer`, and `@opencode-ai/sdk`), while `jsonc-parser` is bundled into
the output, so the dependency install must run in the directory that contains `package.json`.
`--omit=dev` installs production dependencies, and `--legacy-peer-deps` prevents npm from
resolving the host-supplied `@opencode/plugin` peer; do not install `@opencode/plugin`
manually.

A partial copy, such as `dist/` present but `gui/` not copied yet, cannot load the GUI.
OpenCode logs `ignoring invalid ./gui-experimental export` with a reason of
`Cannot find package '@mmabdpr/opencode-dcp'` for that state and keeps the failed resolution
for the lifetime of the running server. Install the complete package before OpenCode starts,
and use `node scripts/install-local.mjs --verify-only` to check an existing install without
changing it.

### Install from a GitHub release

Each GitHub release provides a `mmabdpr-opencode-dcp-<version>.tgz` tarball asset built with
`npm pack`. Download that asset and extract it into
`~/.config/opencode/plugins/opencode-dcp/`, install its runtime dependencies there, and
register that directory in your OpenCode V2 `plugins` configuration:

```bash
mkdir -p ~/.config/opencode/plugins/opencode-dcp
tar -xzf mmabdpr-opencode-dcp-<version>.tgz \
    -C ~/.config/opencode/plugins/opencode-dcp --strip-components=1
cd ~/.config/opencode/plugins/opencode-dcp
npm install --omit=dev --legacy-peer-deps
```

The tarball stores `package.json`, `dist/`, `gui/`, `README.md`, and `LICENSE` under a
top-level `package/` directory, so `--strip-components=1` places them directly inside the
plugin directory. For either installation method, add the installed directory's absolute path as a
`package` entry in your OpenCode V2 `plugins` list (for example
`/home/you/.config/opencode/plugins/opencode-dcp`). After extracting a tarball, verify the
installed package from a checkout of this repository:

```bash
node scripts/install-local.mjs --verify-only --target ~/.config/opencode/plugins/opencode-dcp
```

Adding or updating the plugin directory requires a full OpenCode Desktop restart. Quit
OpenCode Desktop completely and reopen it: `/reload` restarts the session but not the plugin
process, and a failed GUI resolution stays cached for the lifetime of that process. After the
restart, open Settings > Extensions > Plugins for the `DCP` card, or run `/dcp-panel` in a
session. Configuration option changes inside `dcp.jsonc` still apply live; use `/reload` for
those. Try `/dcp` to open the TUI panel.

## Configuration

DCP reads its own JSON-with-comments configuration files, searched and merged in this
order:

1. Global: `$XDG_CONFIG_HOME/opencode/dcp.jsonc` (or `dcp.json`), defaulting to
   `~/.config/opencode/dcp.jsonc`
2. Config directory: `$OPENCODE_CONFIG_DIR/dcp.jsonc` (or `dcp.json`) when
   `OPENCODE_CONFIG_DIR` is set
3. Project: `.opencode/dcp.jsonc` (or `dcp.json`) in the nearest `.opencode` directory
   found from the session directory upward

Later layers override earlier ones. Scalar values override, `protectedTools` and
`protectedFilePatterns` arrays are combined with earlier layers, and
`modelMaxLimits`/`modelMinLimits` maps replace the earlier map when provided. On first run,
DCP creates `$XDG_CONFIG_HOME/opencode/dcp.jsonc` with a `$schema` reference, or
`~/.config/opencode/dcp.jsonc` when `XDG_CONFIG_HOME` is unset. Unknown keys and type errors
are reported with a warning toast. Configuration changes apply live; use `/reload` to force
a reload.

### Top-level options

| Key                              | Default      | Values / description                                                                |
| -------------------------------- | ------------ | ----------------------------------------------------------------------------------- |
| `enabled`                        | `true`       | Enable the plugin. When `false`, DCP registers no tools, commands, or TUI entry.    |
| `autoUpdate`                     | `true`       | Accepted for config compatibility; this standalone build has no remote update step. |
| `debug`                          | `false`      | Write debug logs, context dumps, and request details under the DCP log directory.   |
| `pruneNotification`              | `"detailed"` | `"off"`, `"minimal"`, or `"detailed"` notification level.                           |
| `pruneNotificationType`          | `"chat"`     | `"chat"` (conversation message) or `"toast"` (system toast).                        |
| `protectedFilePatterns`          | `[]`         | Glob patterns for file paths protected from pruning and preserved in summaries.     |
| `commands.enabled`               | `true`       | Register `/dcp` and `/dcp-compress` and the TUI palette entry.                      |
| `commands.protectedTools`        | defaults     | Tool names or wildcard patterns protected from `/dcp sweep`.                        |
| `manualMode.enabled`             | `false`      | Start new sessions in manual mode; tools run only via explicit DCP commands.        |
| `manualMode.automaticStrategies` | `true`       | Keep deduplication and error purging active while manual mode is on.                |
| `turnProtection.enabled`         | `false`      | Protect recent turns from pruning.                                                  |
| `turnProtection.turns`           | `4`          | Number of recent turns to protect (must be at least 1).                             |
| `experimental.allowSubAgents`    | `false`      | Allow DCP processing and out-of-band compression in subagent sessions.              |
| `experimental.customPrompts`     | `false`      | Enable user-editable prompt overrides under `dcp-prompts` directories.              |

`commands.protectedTools` defaults to `task`, `skill`, `todowrite`, `todoread`,
`compress`, `batch`, `plan_enter`, `plan_exit`, `write`, and `edit`. All `protectedTools`
arrays support `*` and `?` wildcards, and the V2 runtime also adds the aliases `subagent`
for `task`, `shell` for `bash`, and `patch` for `apply_patch` to each list.

### Logging

DCP writes metadata-only NDJSON logs. Records carry event names, fixed outcomes, ids,
durations, and aggregate counts, and never contain prompts, message text, tool I/O,
summaries, or other conversation content. Enable a local debug session in
`~/.config/opencode/dcp.jsonc`:

```jsonc
{
    "logging": { "level": "debug" },
}
```

`DCP_LOG_LEVEL` overrides the configured level and `DCP_LOG_DIR` overrides
`logging.dir`. The default directory is
`${XDG_STATE_HOME:-$HOME/.local/state}/opencode/dcp/logs`; the active segment is
`server-<timestamp>-<pid>-<token>.ndjson.open` and is renamed to `.ndjson` only when it
seals, so the watch glob includes both names. Segments rotate at 8 MiB or one hour and
are retained for 7 days under a 128 MiB budget. Follow them with:

```bash
LOG_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/opencode/dcp/logs"
tail -F "$LOG_DIR"/server-*.ndjson* | jq -c '{ts, level, event, outcome, reason, durationMs}'
```

The level defaults to `warn`; the legacy `debug: true` flag maps to debug when no level
is set. Use `"level": "off"` to disable logging. See [docs/logging.md](docs/logging.md)
for the full schema, retention and queue budgets, and the fail-open behavior.

### `compress`

| Key                       | Default       | Description                                                                                                                   |
| ------------------------- | ------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `mode`                    | `"range"`     | `"range"` compresses contiguous spans into block summaries; `"message"` compresses individual raw messages.                   |
| `permission`              | `"allow"`     | `"allow"`, `"ask"`, or `"deny"`. `deny` prevents the `compress` tool from being registered.                                   |
| `showCompression`         | `false`       | Include compression summaries in notifications.                                                                               |
| `summaryBuffer`           | `true`        | Active summary tokens extend the effective `maxContextLimit` used for context-limit nudges.                                   |
| `maxContextLimit`         | `100000`      | Soft upper threshold; above it DCP sends strong compression nudges. Accepts a number or a percentage like `"80%"`.            |
| `minContextLimit`         | `50000`       | Soft lower threshold for turn/iteration reminders. Accepts a number or a percentage.                                          |
| `modelMaxLimits`          | unset         | Per-model overrides for `maxContextLimit`, keyed by exact `provider/model`. Accepts numbers or percentages.                   |
| `modelMinLimits`          | unset         | Per-model overrides for `minContextLimit`, keyed by exact `provider/model`. Accepts numbers or percentages.                   |
| `nudgeFrequency`          | `5`           | How often the context-limit nudge fires above `maxContextLimit` (`1` = every fetch).                                          |
| `iterationNudgeThreshold` | `15`          | Messages to wait after a user message before adding compression reminders.                                                    |
| `nudgeForce`              | `"soft"`      | `"strong"` or `"soft"`; controls how likely compression is after user messages.                                               |
| `protectedTools`          | defaults      | Tool names or wildcard patterns whose completed outputs are appended to compression summaries.                                |
| `protectTags`             | `false`       | Preserve text wrapped in `<protect>...</protect>` when compressed.                                                            |
| `protectUserMessages`     | `false`       | Keep user messages verbatim during compression.                                                                               |
| `outOfBand`               | `"ask"`       | Out-of-band mode: `"off"`, `"ask"`, `"allow"`, or `"always"`. See below.                                                      |
| `outOfBandChunkTokens`    | `200000`      | Suggested token size of candidate ranges shown to a worker, capped by the model limit (positive integer).                     |
| `outOfBandMaxChunks`      | `40`          | Global maximum successful compression writes across fresh worker rounds (positive integer; each round is capped at 4 writes). |
| `outOfBandAgent`          | session agent | Optional agent name for each fresh out-of-band worker.                                                                        |
| `outOfBandTool`           | `false`       | Expose the model-callable `compress_oob` tool.                                                                                |

`compress.protectedTools` defaults to `task`, `skill`, `todowrite`, and `todoread`.

Out-of-band modes:

- `"ask"` (default): when the live context exceeds 90% of the model limit, DCP warns and
  suggests `/dcp-compress --oob` instead of starting a run automatically.
- `"allow"`: runs out-of-band automatically when the live context exceeds 90% of the model
  limit.
- `"always"`: uses out-of-band compression for every compress command.
- `"off"`: keeps normal in-session compression even over the model limit.

An explicit `--oob` (or `--out-of-band`) flag on `/dcp-compress` forces an out-of-band run in
any mode. Out-of-band runs require `compress.permission` to resolve to `"allow"`. The
`/dcp-compress` command path (including `/dcp compress --oob`) additionally requires
`compress.mode` to be `"range"`; the `dcp.compress` RPC, the `dcp-compress` CLI, and the
`compress_oob` tool do not enforce that mode restriction.

Setting `compress.outOfBandTool` to `true` registers `compress_oob` for the model. The tool
takes an optional free-form `instruction` passed to each worker; omitting it uses the
plugin's standard instruction. It runs only when the effective compress permission is
`allow` and `outOfBand` is `allow` or `always`. With `ask` it returns approval instructions
for `/dcp-compress --oob`; with `off` or with permission other than `allow` it refuses
without running.

### `strategies`

- `strategies.deduplication.enabled` (default `true`): remove older tool calls that repeat
  the same tool and arguments, keeping only the most recent output.
- `strategies.deduplication.protectedTools` (default `[]`): tool names or wildcards excluded
  from deduplication.
- `strategies.purgeErrors.enabled` (default `true`): prune inputs from errored tool calls
  after a configurable number of turns while preserving the error message.
- `strategies.purgeErrors.turns` (default `4`, minimum `1`): number of turns before errored
  tool inputs are pruned.
- `strategies.purgeErrors.protectedTools` (default `[]`): tool names or wildcards excluded
  from error purging.

### Prompt overrides

With `experimental.customPrompts` enabled, DCP writes its managed default prompts to
`~/.config/opencode/dcp-prompts/defaults/`, together with a `README.md` describing them. Add
a file with the same name under an overrides directory to customize a prompt:

1. `.opencode/dcp-prompts/overrides/` (project)
2. `$OPENCODE_CONFIG_DIR/dcp-prompts/overrides/` (config directory)
3. `~/.config/opencode/dcp-prompts/overrides/` (global)

Editable prompts are `system`, `compress-range`, `compress-message`, `context-limit-nudge`,
`turn-nudge`, and `iteration-nudge`. Delete an override file to restore the default.

## Commands and permissions

When `commands.enabled` is `true`, DCP registers two slash commands:

- `/dcp` — in the TUI with no arguments, opens the DCP panel with Context, Stats, and
  manual-mode controls. With arguments, forwards to the server command.
- `/dcp-compress [focus]` — asks the model to run one compression pass, following the
  active `compress.mode`. Optional focus text directs what to compress.

Server-side `/dcp` subcommands:

- `/dcp context` — show the token usage breakdown for the current session.
- `/dcp stats` — show DCP pruning statistics.
- `/dcp manual [on|off]` — toggle or set manual mode.
- `/dcp sweep [count]` — prune tool output since the previous user message, or the last
  `count` tools, respecting `commands.protectedTools` and `protectedFilePatterns`.
- `/dcp compress [focus]` — trigger compression.
- `/dcp decompress <n>` — restore a selected compression.
- `/dcp recompress <n>` — re-apply a user-decompressed compression.
- `/dcp help` — show available commands.

`/dcp-compress --oob [instruction]` (alias `--out-of-band`) starts autonomous out-of-band
compression. The plugin launches fresh child worker sessions that see the target session
only through bounded `dcp_oob_*` tools, follow your instruction verbatim, and end each round
with `DCP-OOB: DONE` or `DCP-OOB: CONTINUE`. The plugin starts another fresh worker when
asked or when a worker exhausts its per-round write budget after making progress. Only one
out-of-band run may be active per session; duplicate requests are rejected while a worker
is running, and an identical request is briefly ignored after a completed run. Workers are
isolated child sessions and never send the target session's oversized context to the model.

### Permission modes

`compress.permission` controls the `compress` tool and compression commands:

- `allow` (default): the tool is registered and runs without prompting. Out-of-band runs
  are permitted when `outOfBand` is `allow` or `always`.
- `ask`: the tool prompts through OpenCode's permission API (`compress` / `*`) before
  compressing. If the host does not provide `permission.assert` (OpenCode older than
  2.0.29), compression is refused. Out-of-band commands still require `allow`.
- `deny`: the `compress` tool is not registered, and server-side `/dcp`/`/dcp-compress`
  commands do nothing.

OpenCode's own permission rules can tighten the effective permission further: a rule whose
`action` matches `compress` and whose `resource` is `*` for the active agent or session
with effect `ask` or `deny` downgrades the resolved permission, and
`compress.permission: "deny"` always wins. Subagent sessions are refused unless
`experimental.allowSubAgents` is enabled.

## TUI panel

The package's `./tui` entry registers the `DCP` command in the TUI command palette and as
the `/dcp` slash command. With no arguments it opens an xlarge dialog showing:

- Status/error views when no session is open or the plugin RPC fails.
- A panel with manual-mode toggle, compress eligibility, version and commit information, and
  navigation to Context and Stats pages.
- Context: token breakdown for the current session.
- Stats: DCP pruning statistics.

The TUI entry registers nothing when `enabled` or `commands.enabled` is `false`.

## OpenCode Desktop GUI panel

The package also ships an experimental OpenCode Desktop GUI plugin part in `gui/`. The
package export `./gui-experimental` points at `gui/plugin.toml` (plugin id `dcp`, contract
`1.22`), so OpenCode Desktop's experimental GUI plugin loader can load the GUI from the
installed plugin package or checkout. It is not a legacy Electron entry and has no `.cjs`
build; Desktop loads the `gui/` TypeScript folder directly, so keep `gui/` when installing
from a checkout, global plugin directory, or GitHub release tarball. The GUI declares only
the `server-rpc` capability and calls the existing DCP `status`, `snapshot`, `manual`, and
`compress` RPC methods. It makes no server-side changes. It can preview and start a bounded
out-of-band compression run through `dcp.compress`, but it cannot cancel a run and does not
subscribe to advisory progress events: the direct RPC response is authoritative.

Desktop resolves the GUI export by package name from the installed plugin directory. The
installed `package.json` must keep the name `@mmabdpr/opencode-dcp` and export
`./gui-experimental` as `./gui/plugin.toml`, and `gui/plugin.toml` plus `gui/init.ts` must be
present; `scripts/install-local.mjs` prepares exactly that shape and verifies it. If the export
target is missing, Desktop logs `ignoring invalid ./gui-experimental export` with
`Cannot find package '@mmabdpr/opencode-dcp'` and omits the DCP card, `/dcp-panel`, and the
side-panel item. The loader caches that failed resolution, so reinstall the complete package,
quit OpenCode Desktop completely, and reopen it; `/reload` is not enough.

### Desktop host contract

The declarations in `gui/host-plugin.d.ts` and `gui/host-ui.d.ts` target Desktop GUI
Contract `1.22`. They were checked on 2026-12-18 against the published generated host
contract: the [GUI plugin guide](https://opencode.ai/docs/build/plugins/gui),
`packages/desktop/crates/opencode-plugin-spec/docs/api.md`, `plugins/opencode.d.ts`, and
`plugins/types/ui.d.ts` from the OpenCode Desktop source. The covered subset is the
`ui.box`/`ui.row`/`ui.col`/`ui.text`/`ui.badge`/`ui.button`/`ui.switch`/`ui.progressBar`/
`ui.collapsible` factories, the `checked` and `open` fields of the `UiEvent` handler
payloads, `Session.serverId`, `Sessions.Get`/`Routed`/`RoutedChanged`,
`Server.RpcAsync`/`Connected`, `Layout.OpenPanel`, `System.Now`, and the panel and command
specs. `tests/gui-host-contract.test.ts` fails if a factory, prop, or handler payload
drifts from those declarations.

Caveat: this repository and its CI do not install `@opencode/ui` or run a Desktop 1.22
host, so the check is source-level against the published contract rather than a live host
smoke run. If a Desktop release changes the experimental GUI contract, update both
declaration files and that test together; the host only warns and falls back for unknown
optional props, so drift must be caught here.

Open the `DCP` panel from the side-panel launcher, or use the command palette entry
`DCP: Open panel` (also available as `/dcp-panel`; it requires a session). The command calls
`OpenPanel` so invoking it again focuses the DCP panel instead of closing it. The panel does
not add a `/dcp` alias or pass `/dcp` arguments; use the existing in-band `/dcp` command for
those server-side actions.

The panel is a single scrollable column that adapts to narrow widths by hiding secondary
detail:

- Header: status (`DCP available`, `Controls disabled`, or `DCP unavailable`),
  `version` and short commit, and a Refresh button.
- Context: a current estimate headline (`~N tokens · current estimate` from the live
  context total), separate System/User/Assistant/Tools/Summaries bars scaled to that live
  estimate rather than model capacity, a partial-estimate warning when the system prompt
  size is unknown, in-context tool call count and tool calls seen, and a separate `Last API
report` line when available (marked stale when not fresh). Older analyzed history counts
  are labeled separately from the live context.
- This session: estimated tokens pruned, active summary tokens, tools pruned, messages
  pruned, and compression time. An `All-time DCP stats` section is collapsed by default and
  shows total tokens, tools, and messages plus sessions with recorded pruning. The panel
  intentionally does not show a model-capacity gauge, savings percentage, cost estimate, or
  trend chart.
- Manual mode: an explicit on/off switch backed by the session snapshot. It sends the
  desired value, re-reads the snapshot before displaying the new state, and keeps the last
  confirmed value if the write or verification fails. The help text is: "Pauses automatic
  compression nudges for this session. Other automatic pruning may still run." The switch
  is not limited by compression eligibility and does not claim out-of-band compression is
  disabled.
- Compress out of band: a bounded workflow separate from manual mode and from the host's
  own compaction action. It offers an optional instruction and a timeout of 1 to 240
  seconds (blank uses 240), previews the plan with a dry run, requires an explicit
  confirmation, and reports the direct result or a distinct failure. The section below
  documents the safety boundaries.
- States: loading placeholders, offline, plugin-not-loaded, request failure, disabled
  controls (without claiming pruning is off), no session, and missing agent guidance are
  shown distinctly. A session with a valid all-zero snapshot shows an empty-data message
  instead of invented values. When a refresh fails after data was loaded, same-session data
  remains visible marked `Last updated … · stale` and mutations stay disabled until a
  verified refresh succeeds.

The panel refreshes when it gains focus, when the visible session changes, when the server
reconnects, on Refresh, and after a manual-mode write. Requests are scoped to the captured
server, directory, and session; stale responses from old sessions or generations are
discarded, and repeated refresh requests collapse into one trailing refresh. There is no
polling loop and no timer in the panel.

### Out-of-band compression from the panel

The panel starts out-of-band compression only through the existing `dcp.compress` RPC.
It never starts its own worker, lock, queue, or timer, and it does not change the DCP
server.

- Eligibility: the workflow is available only for a ready snapshot with `canCompress` true
  and no known block. `canCompress` is not the out-of-band permission check.
- Inputs: an optional instruction and a timeout in seconds. A blank timeout uses 240
  seconds; any other value must be a whole number from 1 to 240. The panel always sends an
  explicit `timeoutMinutes`, because the plugin's server default is 30 minutes while the
  Desktop `RpcAsync` request bound is 300 seconds. A panel-started run is therefore capped
  at four minutes; longer runs remain available through the CLI and tool entry points.
- Preview: Preview calls `dcp.compress` with `dryRun: true` and shows the resolved
  instruction, timeout, permission, and projected context before the run. Editing the
  instruction or timeout, or switching sessions, invalidates the preview and any pending
  confirmation.
- Run and confirm: Run is enabled only when the snapshot still allows compression and the
  preview permission is `allow`. Pressing Run shows an explicit Confirm run step; `ask` and
  `deny` cannot be overridden from the panel. Nothing is queued, auto-retried, reclaimed,
  or unlocked with a Force unlock action.
- Progress: while the request is in flight the panel shows an indeterminate progress bar.
  It does not invent phases or rounds. Contract `1.22` exposes `Server.OnEvent` for
  `rpc.dcp.*`, but the panel deliberately relies only on the authoritative direct response
  instead of advisory progress events.
- Failures: `permissionDenied`, `alreadyRunning`, and `runFailed` map to distinct messages.
  A lost, thrown, or timed-out response is reported as `Outcome unknown`, never as failed
  or cancelled, and is never resubmitted automatically; the run may still be active.
- Results: a direct result shows context before and after, the token delta, and rounds and
  chunks only when they were actually returned. The stop reason is explicit, including
  partial results for `timeout` and `budget`.
- Refresh and cancellation: after a run the panel refreshes the snapshot separately with a
  normal status/snapshot read. It does not poll. The host/RPC cannot cancel an
  out-of-band run, so the panel does not offer or advertise a cancel action.
- Host compaction: the host's own session compact action is a separate server-write
  operation. The panel does not invoke it and does not treat DCP's out-of-band run as the
  host's compaction.

## Standalone CLI (`dcp-compress`)

The built package ships a `dcp-compress` executable (`package.json` maps the
`dcp-compress` bin to `dist/cli/main.js`). It is a thin client of the plugin's
`dcp.compress` RPC: the CLI resolves the OpenCode server, target session, DCP config, and
target, then asks the running OpenCode server to run compression inside the DCP plugin
process. It never starts its own worker, session state, or lock. The OpenCode server that
owns the target session must have DCP loaded; the CLI operates on an existing session and
does not create one. The usage banner inside `--help` uses the shorter `dcp` name.

There are no subcommands; the CLI takes one session ID and options.

### Invocation from the built package

From the checkout after `npm ci --legacy-peer-deps && npm run build`:

```bash
node dist/cli/main.js --help
node dist/cli/main.js --version
node dist/cli/main.js <session-id> --dry-run
```

The build script marks `dist/cli/main.js` executable and it begins with a Node shebang, so
you can also invoke it directly or expose the package's `dcp-compress` bin on your `PATH`
(symlink or wrapper). Run it from a directory with the package's dependencies installed
(the checkout after `npm ci`, or an installed plugin directory with its dependencies).

`--help` and `--version` do not read DCP config, discover a server, or touch session state.
Options accept both `--flag value` and `--flag=value`; `--` ends option parsing.

### Usage

```text
dcp-compress <session-id> [options]
```

| Option                  | Description                                                                                                                                |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `--instruction <text>`  | Instruction for the compression agent. Default: the plugin's standard out-of-band instruction.                                             |
| `--json`                | Print machine-readable JSON on stdout and JSON errors on stderr (except the missing-session-ID error, which prints plain text plus usage). |
| `--server <url>`        | OpenCode server URL; overrides environment and discovery.                                                                                  |
| `--directory <path>`    | Directory used to resolve the DCP config. Defaults to the session's directory.                                                             |
| `--timeout-minutes <n>` | Overall deadline in minutes (default `30`, maximum `35791`; the plugin enforces the deadline).                                             |
| `--dry-run`             | Resolve config and target, print the plan, and change nothing. No RPC run and no state writes.                                             |
| `--verbose`             | Stream plugin progress to stderr.                                                                                                          |
| `-h`, `--help`          | Show usage.                                                                                                                                |
| `--version`             | Show the CLI version.                                                                                                                      |

Examples:

```bash
node dist/cli/main.js ses_abc123 --dry-run
node dist/cli/main.js ses_abc123 --instruction "Compress the completed refactor work"
node dist/cli/main.js ses_abc123 --json --timeout-minutes 10
node dist/cli/main.js ses_abc123 --verbose
```

Replace `node dist/cli/main.js` with `dcp-compress` if the bin is on your `PATH`.

A dry run prints the resolved session, agent, directory, message count, projected context
tokens, compress permission, timeout, and instruction; with `--json` it prints those fields
with `dryRun: true`. A live run prints context before/after tokens, blocks, rounds, write
count, run ID, and elapsed time; `--json` also includes `blocksBefore`, `childSessionID`,
and `chunks`. If DCP is disabled for the project, or no compressible messages exist, the
CLI reports a no-target no-op and exits `0`.

### Server discovery and authentication

Discovery precedence, highest first:

1. `--server <url>`
2. `OPENCODE_SERVER_URL`
3. `$XDG_STATE_HOME/opencode/service.json` (default:
   `~/.local/state/opencode/service.json`)

A locally discovered service registration is health-checked before use. Authentication
uses HTTP Basic with `OPENCODE_SERVER_USERNAME` (default `opencode`) and
`OPENCODE_SERVER_PASSWORD`. A discovered local service may provide its own password in
`service.json`; explicit `--server` and environment URLs only take a password from the
environment, so a discovered local password is never sent to an arbitrary host. Credentials
are never printed.

### Exit codes

| Code | Meaning                                                                         |
| ---- | ------------------------------------------------------------------------------- |
| `0`  | Completed, including a legitimate no-target no-op, a dry run, help, or version. |
| `2`  | Partial: the write budget was exhausted or a round made no progress.            |
| `3`  | Timeout: the plugin's deadline was reached.                                     |
| `4`  | Usage, config, permission, discovery, or runtime/RPC failure.                   |
| `5`  | Another out-of-band compression already holds this session's lock.              |

A live run requires the target session's effective compress permission to be `allow`; if it
is `ask` or `deny`, the CLI exits `4` without prompting. With `--json` it emits a
`permission-denied` error object on stderr; in human mode it prints a plain sentence
requiring the `"allow"` compress permission and does not include the code. With `--json`,
other errors are emitted on stderr as JSON objects, except that a missing session ID always
prints `dcp: missing session ID` plus the usage banner as plain text and exits `4`.

### One run per session

At most one out-of-band compression may be active for a session. The plugin holds a
per-session, cross-process lock for the whole run, records the active run identity in a
persisted `<encoded-session-id>.active.json` file beside the lock, and the CLI never
creates a second lock or queues a request. A second invocation returns exit code `5`
immediately with a generic already-running message. The lock and active-run record are
fail-closed: if either already exists, the plugin refuses to take it over, so a crashed
run or an undisposed `dcpOob` child can leave them behind. A persisted active-run record
rejects with an error naming its `<encoded-session-id>.active.json` path. Recovery is
manual: confirm that no compression or `dcpOob` child is running for that session, then
delete both
`$XDG_DATA_HOME/opencode/storage/plugin/dcp/locks/<encoded-session-id>.lock` and
`$XDG_DATA_HOME/opencode/storage/plugin/dcp/locks/<encoded-session-id>.active.json` when
present (default:
`~/.local/share/opencode/storage/plugin/dcp/locks/<encoded-session-id>.lock` and
`~/.local/share/opencode/storage/plugin/dcp/locks/<encoded-session-id>.active.json`) and
retry.

## Plugin RPC

The V2 plugin registers the `dcp` RPC domain with `status`, `snapshot`, `manual`, and
`compress` methods. `dcp.compress` runs out-of-band compression inside the plugin process,
so workers share the plugin's runtime and per-session lock.

Request fields for `dcp.compress`:

- `sessionID` (required) — target session.
- `instruction` (optional) — free-form instruction passed to each worker; omitted or blank
  uses the plugin's standard instruction.
- `timeoutMinutes` (optional) — one monotonic deadline for the whole request. Non-positive
  or non-finite values fall back to 30 minutes; larger values are clamped to the Node timer
  limit (35,791 minutes).
- `dryRun` (optional) — when `true`, resolve the target and return a plan without acquiring
  the lock, starting a worker, or persisting anything.

A dry run returns `{ sessionID, dryRun: true, plan }` where `plan` contains `sessionID`,
`instruction`, `timeoutMinutes`, `permission`, and `before`. A live run requires effective
permission `allow`; `ask` and `deny` return the `permissionDenied` error. Subagent targets
are refused unless `experimental.allowSubAgents` is enabled, and targets outside the
plugin's directory are refused before any lock or worker starts. A second concurrent run
returns `alreadyRunning` immediately and is never queued.

A live run returns `{ sessionID, dryRun: false, stopped, chunks, rounds, before, after,
blocks, blocksBefore, runId, childSessionID }`, where `stopped` is one of `completed`,
`timeout`, `budget`, `no-progress`, or `failed`. A timeout returns a partial result with
`stopped: "timeout"` and the last verified numbers. Failures are reported as the
`runFailed` error. Typed errors are `alreadyRunning`, `permissionDenied`, and `runFailed`.

Progress events (`compressProgress`, `compressRound`, `compressResult`, `compressError`)
are advisory and delivered over the RPC transport; the direct result or typed error is
authoritative.

## Impact on prompt caching

LLM providers cache prompts by exact prefix. When DCP prunes or compresses content, it
changes messages and invalidates cached prefixes from that point forward. Pruning reduces
context size but can increase cache misses, so the balance depends on your conversation,
compression frequency, and provider pricing. Request-based billing and providers that
charge cached and uncached tokens at the same rate are unaffected by cache misses.

## Development

```bash
npm ci --legacy-peer-deps
npm run build
npm test
npm run typecheck
npm run test:coverage:strict
npm run format:check
npm run verify:package
```

- `npm ci --legacy-peer-deps` installs dependencies and the `tests/logger` workspace. The
  legacy peer flag is required for the OpenTUI versions used by the V2 host.
- `npm run build` cleans `dist/` and bundles the plugin, TUI, and CLI ESM entries with tsup,
  then marks `dist/cli/main.js` executable.
- `npm test` runs the DCP test suite and the request-logger workspace tests.
- `npm run typecheck` type-checks the shipped source, the experimental Desktop GUI sources
  (`gui/tsconfig.json`), the test suite, and the logger workspace; `npm run typecheck:tests`
  checks only tests.
- `npm run test:coverage` writes coverage reports; `npm run coverage:check -- '<glob>'`
  gates selected modules; `npm run test:coverage:strict` enforces 100% line, branch,
  function, and statement coverage per included file. Coverage includes unimported modules
  via the `--all` setting in `.c8rc.json`; only type-only modules, generated prompt files,
  and dev-only test/script directories are excluded. The include list lives only in
  `.c8rc.json` and covers `lib/`, the TUI entries, `cli/`, and `gui/`, so the strict gate
  enforces 100% on every Desktop GUI runtime module too. CI runs the strict gate on every
  pull request and on `main`.
- `npm run format` writes Prettier formatting; `npm run format:check` verifies it.
- `npm run verify:package` validates the built package contents, exports (including the
  experimental `./gui-experimental` entry), declarations, the Desktop GUI manifest and
  entry, CLI bin shebang and executable bit, and dependency import interop. Run
  `npm run build` first, or use `npm run check:package`, which runs the build followed by
  verification.
- `npm run verify:cold-install` packs the package and smoke-tests installing and loading it
  in a temporary project. None of these verification commands publishes anything.

See [CONTRIBUTING.md](CONTRIBUTING.md) for contribution terms and additional sandbox,
integration, and lab tooling. The compatibility target is the OpenCode V2 `@opencode/plugin`
API only; the V2 source entries are `index.ts`, `tui.tsx`, and `lib/v2/`.

## License

AGPL-3.0-or-later. See [LICENSE](LICENSE).
