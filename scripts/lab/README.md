# CLI sandbox smoke

Proves the packed plugin + built thin CLI against a **real OpenCode server**,
including the per-session out-of-band lock:

1. the server starts with the plugin loaded in an isolated `HOME`/`XDG_*` tree
   and a local Basic-auth token;
2. `dist/cli/main.js <session>` exits `0` and reports a completed compression
   with at least one block written;
3. while that run holds
   `$XDG_DATA_HOME/opencode/storage/plugin/dcp/locks/<encoded-session>.lock`,
   a second CLI invocation exits `5` with
   `An out-of-band compression is already running for session <id>.`;
4. the contender creates no second lock file, does not queue, and the winner
   removes its lock when it finishes.

No credentials beyond `DCP_SMOKE_TOKEN` (a local server password) are used. The
provider is a local mock speaking the OpenAI Responses SSE protocol, so the run
is offline and deterministic.

## Offline fixture (no Docker, no OpenCode binary)

This is a **fixture**, not a live server. It uses the real
`createCompressRpcHandler` and `createOobSessionLock` from this checkout and the
built CLI over real HTTP, but the OpenCode session endpoints and the compression
worker are simulated. It proves the CLI's exit-code/lock wiring only.

```sh
npm ci --legacy-peer-deps
npm run build
node --import tsx tests/lab/cli-fixture.mjs
```

Expected tail:

```json
"winner": { "exitCode": 0, "result": { "stopped": "completed", "blocks": 1 } },
"contender": {
  "exitCode": 5,
  "stderr": "dcp: An out-of-band compression is already running for session ses_fixture."
},
"lock": { "filesDuring": ["ses_fixture.lock"], "filesAfter": [] }
```

## Live server in the lab container (recommended)

Build the pinned V2 image once (same Dockerfile used by `scripts/lab.mjs`):

```sh
docker build -t dcp-lab:2.0.4 tests/lab
```

Then run the orchestrator. It rebuilds DCP, packs it, installs the tarball in
the container, and starts `opencode2 serve` with an isolated data dir:

```sh
node scripts/lab/cli-smoke.mjs
```

Pass `--built` to reuse an existing `dist/`, `--keep` to retain the temporary
artifacts, or `--image TAG` for another lab image.

Container command executed by the orchestrator (for auditability):

```sh
npm install --prefix /lab/plugins --omit=dev --ignore-scripts --no-audit --no-fund /artifacts/tarquinen-opencode-dcp-<version>.tgz &&
DCP_SMOKE_OPENCODE_BIN=/opt/v2/node_modules/.bin/opencode2 \
DCP_SMOKE_CLI=/lab/plugins/node_modules/@tarquinen/opencode-dcp/dist/cli/main.js \
DCP_SMOKE_PLUGIN=/lab/plugins/node_modules/@tarquinen/opencode-dcp \
DCP_SMOKE_ROOT=/lab/run \
node /test/cli-smoke.mjs
```

## Live server on the host (no Docker)

The runner refuses to guess an OpenCode binary. Point it at an OpenCode 2
executable you are allowed to run:

```sh
DCP_SMOKE_OPENCODE_BIN=/absolute/path/to/opencode2 \
  node scripts/lab/cli-smoke.mjs --host
```

## Expected result

`tests/lab/cli-smoke.mjs` prints one JSON object with, among others:

```json
{
    "mode": "live",
    "winner": { "exitCode": 0, "result": { "stopped": "completed", "blocks": 1 } },
    "contender": {
        "exitCode": 5,
        "stderr": "dcp: An out-of-band compression is already running for session ses_…"
    },
    "lock": { "filesDuring": ["ses_….lock"], "filesAfter": [] },
    "blocks": 1
}
```

The isolated root is removed on success. Set `DCP_SMOKE_KEEP=1` (or `--keep`) to
keep it for inspection. On failure the root is always kept and printed.

## Environment

| Variable                 | Meaning                                             |
| ------------------------ | --------------------------------------------------- |
| `DCP_SMOKE_OPENCODE_BIN` | OpenCode 2 binary (host path)                       |
| `DCP_SMOKE_CLI`          | built thin CLI entry (`dist/cli/main.js`)           |
| `DCP_SMOKE_PLUGIN`       | installed plugin package directory                  |
| `DCP_SMOKE_ROOT`         | isolated root (default `/lab/cli-smoke`)            |
| `DCP_SMOKE_TOKEN`        | local server Basic-auth password                    |
| `DCP_SMOKE_HOLD_MS`      | first OOB response delay / lock hold (default 15 s) |
| `DCP_SMOKE_KEEP`         | `1` keeps the isolated root                         |

## Known environment block

The repository worker that added this harness runs with:

- Docker unavailable (`docker: command not found`), so the existing
  containerized lab cannot start a real server; and
- Fleet policy forbidding the worker itself from invoking the OpenCode CLI.

The live runner above is therefore committed but was **not executed** in that
environment. The offline fixture was executed and passes; it is clearly labeled
and does not claim to prove real-server compression.
