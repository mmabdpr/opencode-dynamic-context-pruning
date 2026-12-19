# Contributing to DCP

Thank you for your interest in contributing to Dynamic Context Pruning (DCP)!

## License and Contributions

This project uses the **GNU Affero General Public License v3.0 (AGPL-3.0)**.

### Contribution Agreement

By submitting a Pull Request to this project, you agree that:

1.  Your contributions are licensed under the **AGPL-3.0**.
2.  You grant the project maintainer(s) a non-exclusive, perpetual, irrevocable, worldwide, royalty-free, transferable license to use, modify, and re-license your contributions under any terms they choose, including commercial or proprietary licenses.

This arrangement ensures the project remains Open Source while providing a path for commercial sustainability.

## Getting Started

1.  Fork the repository.
2.  Create a feature branch.
3.  Implement your changes and add tests if applicable (please NO AI SLOP).
4.  Ensure all tests pass and the code is formatted.
5.  Submit a Pull Request.

## Development Setup

Use Node.js and npm. From your checkout:

```sh
npm ci --legacy-peer-deps
npm run build
```

The install flag allows development against the OpenTUI peer versions required
by the V2 host. This also installs the bundled test logger's dependencies
through the [tests/logger](tests/logger/) npm workspace.

Run the checks relevant to your changes before submitting a pull request:

```sh
npm test                  # DCP and request-logger tests
npm run typecheck         # Source and test TypeScript validation
npm run typecheck:tests   # Test-only TypeScript validation
npm run check:package     # Build and validate the package tarball
npm run format:check      # Formatting
```

`npm run typecheck` type-checks the shipped source and then the test suite
through [tsconfig.test.json](tsconfig.test.json), which covers `tests/**/*.ts`
including the CLI tests. CI runs the same command, so test code cannot drift
untyped.

## Coverage Gate

Every runtime module changed or added by a task must reach 100% line, branch,
function, and statement coverage before review. Coverage comes from unit tests
that inject fakes for filesystem, network, OpenCode SDK, child-process, clock, and
environment access; sandbox and lab runs are supplementary evidence, never
coverage. Refactor for testability instead of weakening the tests.

```sh
npm run test:coverage                    # full report; includes zero-hit files
npm run coverage:check -- 'lib/state/**' # gate one module or glob
npm run test:coverage:strict             # enforce 100% on every included file
```

`npm run test:coverage` writes `coverage/coverage-summary.json`,
`coverage/lcov.info`, and a text table. The `--all` configuration in
[.c8rc.json](.c8rc.json) includes modules that no test imports so untested code
is visible instead of silently absent. `npm run coverage:check -- '<glob>'`
accepts one or more globs (`*`, `**`, `?`), fails when a pattern matches no file
or when any selected file is below 100% on any of the four metrics, and prints
the offending rows.

Type-only modules (`**/types.ts`, `**/*.d.ts`) and generated prompt files
(`lib/prompts/**/*.generated.ts`) are excluded because they contain no runtime
statements. Dev-only tooling (`tests/**`, `scripts/**`) is excluded because it is
never shipped. These are the only exclusions: there are no per-file thresholds,
blanket directory excludes, or coverage ignore pragmas. If an included file
genuinely cannot reach 100%, record the technical reason in [.c8rc.json](.c8rc.json)
and this document instead of hiding statements with a pragma.

CI enforces `npm run test:coverage:strict` on every pull request and every push
to `main`; the step fails the job for any included file below 100% on lines,
branches, functions, or statements. Run it locally before opening a pull
request.

## Compatibility

DCP targets the OpenCode V2 `@opencode/plugin` API only. The legacy V1 host is no
longer supported: V1 hooks, the V1 `plugin` entry, and the V1 `./server` subpath
have been removed from the shipped plugin, so the package exposes only the V2 `.`
and `./tui` entries. A V1 host has no entry point to call and fails closed. V1
code paths must not be reintroduced.

Use [package.json](package.json) for dependency requirements and
[the lab Dockerfile](tests/lab/Dockerfile) for pinned integration-test versions.
The V2 entry lives in [index.ts](index.ts), [tui.tsx](tui.tsx), and
[lib/v2/](lib/v2/).

V2 uses `@4@` message IDs and `@b1@` summary IDs. Compression inputs include the
whole marker; range summaries use `@b1@` placeholders for nested summaries.
Message-mode priority labels look like `@4@ [high]`; `@blocked@` marks content
that cannot be selected. Custom prompt overrides must describe this V2 ID format.

## Local Installation

DCP is distributed as source checkouts and GitHub release assets, not through the npm
registry. Build from your checkout:

```sh
npm ci --legacy-peer-deps
npm run build
```

Then install the complete package into the global plugin directory:

```sh
node scripts/install-local.mjs
```

The installer copies `package.json`, `dist/`, `gui/`, `README.md`, and `LICENSE`,
installs the runtime dependencies, writes the
`node_modules/@mmabdpr/opencode-dcp -> ../..` self-link, and verifies that
`@mmabdpr/opencode-dcp/gui-experimental` resolves from the installed directory. It
defaults to `~/.config/opencode/plugins/opencode-dcp`
(`$XDG_CONFIG_HOME/opencode/plugins/opencode-dcp` when `XDG_CONFIG_HOME` is set), and
`OPENCODE_PLUGIN_DIR` or `--target <dir>` overrides it. A partial copy, such as `dist/`
present but `gui/` missing, cannot load the GUI.

Add the installed directory to your OpenCode V2 `plugins` configuration using its
absolute path as the `package` value (for example
`/home/you/.config/opencode/plugins/opencode-dcp`). Point it at the installed
directory, not at the repository checkout.

Each GitHub release provides a `mmabdpr-opencode-dcp-<version>.tgz` tarball asset. To
install that tarball into the same plugin directory:

```sh
mkdir -p ~/.config/opencode/plugins/opencode-dcp
tar -xzf mmabdpr-opencode-dcp-<version>.tgz \
    -C ~/.config/opencode/plugins/opencode-dcp --strip-components=1
cd ~/.config/opencode/plugins/opencode-dcp
npm install --omit=dev --legacy-peer-deps
```

Register the extracted directory in your `plugins` configuration as described above.
`--omit=dev` installs only production dependencies, and `--legacy-peer-deps` avoids
resolving the `@opencode/plugin` peer dependency because OpenCode supplies that peer
itself; do not install `@opencode/plugin` manually.

Adding or updating the plugin directory requires a full OpenCode Desktop restart. Quit
OpenCode Desktop completely and reopen it: `/reload` restarts the session but not the
plugin process, and a failed GUI resolution stays cached for the lifetime of that
process. Configuration option changes inside `dcp.jsonc` still apply live; use `/reload`
for those.

The legacy V1 `plugin` entry and `tui.json` installation are removed; V1 hosts are
not supported.

## Manual Sandbox

The sandbox requires Docker, Node/npm, and saved OpenCode authentication.
The request logger is included in [tests/logger](tests/logger/); only the DCP
checkout is needed. Complete [Development Setup](#development-setup), then run:

```sh
npm run sandbox                 # OpenCode V2
```

Each launch uses the latest stable V2 OpenCode release, rebuilds local DCP and the
test logger, and prepares a clean Docker image. Run `npm run sandbox -- --help` for
available options and defaults. Each launch copies the saved V2 credential records
and account selections. OpenCode handles provider authentication normally inside
the container; copied credentials can be refreshed there without writing back to
the host.

V2's database is located with `opencode2 debug paths db`, or the standard data
directory when that command is unavailable. Set `DCP_AUTH_PATH` to select a
different V2 database. Credentials embedded in host configuration or environment
variables are not copied. Custom provider definitions can be added to
`opencode.json` in the sandbox's scratch workspace.

The sandbox has its own sessions, scratch workspace, and configuration under
`~/.local/state/dcp-sandbox/`. Your host project and normal OpenCode configuration
are not mounted. Try `/dcp` for the panel or `/dcp-compress` for a compression pass.

```sh
npm run sandbox -- --fresh                 # New profile; keep old runs
npm run sandbox -- --logs                  # Latest log paths and capture counts
npm run sandbox -- --path                  # Current profile's host directory
npm run sandbox -- -- --continue           # Resume a session
npm run sandbox -- --opencode VERSION      # Use an exact release for this launch
npm run sandbox -- --transport http        # Select V2's transport
npm run sandbox -- --model PROVIDER/MODEL   # Select a model available to your account
```

Replace `VERSION`, `PROVIDER`, and `MODEL` with the release and model you want to test.
Without a saved model choice, OpenCode selects its default. A transport override
applies to the selected model.
Model and transport choices persist. An exact OpenCode version override applies only to
that launch; otherwise the latest stable release is selected. `--fresh` selects a new
profile for subsequent launches. Each launch rebuilds DCP from the local checkout. To
test a GitHub release, install its tarball into the global plugin directory as described
in [Local Installation](#local-installation).
You can edit `dcp.jsonc` and CLI preferences; `opencode.json` is launcher-managed.
Set `DCP_SANDBOX_DIR` to choose another state directory.

For a shortcut on Linux, run from the checkout:

```sh
mkdir -p ~/.local/bin
ln -s "$PWD/scripts/sandbox.mjs" ~/.local/bin/dcp-sandbox
dcp-sandbox
```

### Request Logs

The logger is development-only tooling and is excluded from the DCP release
tarball. Each launch has `raw/` and `readable/` directories under its timestamped log folder.
The launcher manages the WebSocket relay and readable-log watcher. Requests appear
as they are sent; assembled responses appear when they finish, while the session
stays open. `--logs` only shows paths and capture counts.

Start at `readable/index.json`, then a session's numbered request folders:

```text
readable/<session>/0001_primary_websocket/
  request.json       # Pretty-printed body actually sent
  response.json      # Assistant content, parsed tool calls, token totals, errors
  meta.json          # Timing, completion, transport, raw source, continuation ID
```

V2's full pre-transport snapshots are in each session's `context/` directory.
WebSocket continuation requests remain deltas with `previous_response_id`.
Partial and failed responses are marked in metadata. Full provider metadata,
original HTTP bytes, and WebSocket frames remain available in `raw/`.

## Integration Tests

The containerized lab exercises the packed plugin, including saved-auth
copying, HTTP and WebSocket compression, commands, permissions, concurrent sessions,
persistence, and native compaction. It uses a local mock provider without live credentials.

After [Development Setup](#development-setup), build
[tests/lab/Dockerfile](tests/lab/Dockerfile) using the image tag expected by
[scripts/lab.mjs](scripts/lab.mjs), then run:

```sh
node scripts/lab.mjs
```

The runner prints its output directory under `/tmp/opencode/dcp-lab/`. Set
`DCP_LAB_DIR` to override it. Add `--built` to reuse an existing DCP build.
For real-provider checks, `node scripts/lab.mjs --live` uses the current build and
saved V2 authentication. Its OpenAI Responses scenarios require access to the model
configured in [tests/lab/live.mjs](tests/lab/live.mjs).

Inspect capture summaries without opening large transcripts:

```sh
node tests/lab/inspect.mjs <log-directory>
```

Terminal-panel checks require `uv` and reuse a completed lab run:

```sh
uv run --with pexpect --with pyte tests/lab/ui.py <lab-output-directory> v2
```

These check the panel, Context, Stats, persisted manual-mode toggle, and closing
the dialog. They also check mouse-wheel scrolling and resizing down to 20 rows,
with back/close buttons remaining visible. Terminal transcripts and screen
snapshots are saved in the lab output.

To check another V2 release, build the lab image with `--build-arg V2=VERSION`
and pass that image's tag as the final argument to `ui.py`. Use a separate copy of
the lab output when testing different releases so their databases stay independent.
