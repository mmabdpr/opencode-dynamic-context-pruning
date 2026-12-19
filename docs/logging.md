# Structured logging

DCP writes a metadata-only NDJSON log. Records describe what the plugin did — boundary
events, outcomes, fixed reason categories, durations, and aggregate counts — and never
carry conversation content.

Every record is one JSON object with `ts`, `level`, `event`, `component`, `role`, `pid`,
`instanceId`, `seq`, and optional fixed fields such as `sessionId`, `opId`, `runId`,
`outcome`, `reason`, `durationMs`, and `counts`. Event names come from a closed catalog
(`dcp.plugin.start`, `dcp.rpc.complete`, `dcp.state.save`, `dcp.oob.end`,
`dcp.logging.dropped`, and so on). Unknown names are dropped instead of written.

The logger never records prompts, message text, reasoning, tool input/output, summaries,
topics, reports, raw errors or stacks, headers, cookies, URLs, absolute paths, raw
configuration, or RPC bodies.

## Enable debug logging locally

Add the `logging` object to `~/.config/opencode/dcp.jsonc` (or the equivalent
`$XDG_CONFIG_HOME/opencode/dcp.jsonc`):

```jsonc
{
    "$schema": "https://raw.githubusercontent.com/mmabdpr/opencode-dynamic-context-pruning/main/dcp.schema.json",
    "logging": {
        "level": "debug",
    },
}
```

The level is resolved with this precedence:

1. `DCP_LOG_LEVEL` in the environment
2. `logging.level` from any merged config layer (global, `OPENCODE_CONFIG_DIR`, project)
3. the legacy `debug: true` flag
4. `warn` by default

Valid levels are `error`, `warn`, `info`, `debug`, and `off`. `debug` admits every
metadata event; `info` covers the plugin, RPC, state, and compression boundaries; `warn`
and `error` only admit their own severities. Use `"level": "off"` or `DCP_LOG_LEVEL=off`
to disable the sink entirely.

`DCP_LOG_DIR` overrides `logging.dir`, which overrides the default directory. The
environment variables are resolved by the V2 plugin setup and the standalone CLI, so a
one-off debug session needs no config edit:

```bash
DCP_LOG_LEVEL=debug DCP_LOG_DIR="$PWD/dcp-logs" opencode
```

## Watch records live

The default directory is
`${XDG_STATE_HOME:-$HOME/.local/state}/opencode/dcp/logs`. The sink writes one active
`<role>-<timestamp>-<pid>-<token>.ndjson.open` segment per process and seals it by
renaming it to `<role>-<timestamp>-<pid>-<token>.ndjson` on rotation or shutdown:

- rotate at `logging.maxFileMB` mebibytes (default `8`) or after one hour,
- delete sealed segments older than `logging.retentionDays` days (default `7`),
- keep sealed segments under `logging.maxTotalMB` mebibytes (default `128`).

```bash
LOG_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/opencode/dcp/logs"
tail -F "$LOG_DIR"/server-*.ndjson* | jq -c '{ts, level, event, outcome, reason, durationMs, counts}'
```

The glob includes the `.ndjson.open` suffix, so a fresh debug run is followed while its
first segment is still active; the seal rename keeps `tail -F` on the same file. A
brand-new segment name created by rotation is not part of the original shell glob, so
re-run the command if you need to follow the next segment.

The CLI writes `cli-*.ndjson*` records into the same directory with its own role prefix.
The plugin and CLI can run at the same time; each process appends to its own segment.

## Budgets and failure behavior

- The in-memory queue is capped by `logging.queueMB` mebibytes (default `4`). Debug and
  info records are shed first; `warn` and `error` keep a reserved tail. Shed records are
  coalesced into a single `dcp.logging.dropped` warning with a `dropped` count.
- Logging is synchronous and enqueue-only on every product path: it never takes a lock,
  awaits, or enters the per-session serial queue.
- The log directory is created with mode `0700` and segments with mode `0600`.
- Sink and writer failures are fail-open. A logging error never changes a product
  result, exit code, lock decision, publication ordering, or state write.
- Logging never writes inside DCP's persisted state directory. A configured directory
  that resolves inside it is refused and the sink stays silent.

## Related configuration

| Key                     | Default | Description                                                   |
| ----------------------- | ------- | ------------------------------------------------------------- |
| `logging.level`         | unset   | `error`, `warn`, `info`, `debug`, or `off`; unset falls back. |
| `logging.dir`           | `null`  | Explicit log directory; `null` uses the XDG state directory.  |
| `logging.retentionDays` | `7`     | Days before sealed segments are deleted.                      |
| `logging.maxFileMB`     | `8`     | Rotate the active segment at this size.                       |
| `logging.maxTotalMB`    | `128`   | Soft total budget for sealed segments.                        |
| `logging.queueMB`       | `4`     | In-memory queue cap before records are dropped.               |

See `dcp.schema.json` for the authoritative schema.
