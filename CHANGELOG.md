# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [4.0.0] - 2026-12-14

This release makes DCP a standalone TypeScript package for OpenCode V2. The
legacy V1 plugin path is removed, the package identity is
`@mmabdpr/opencode-dcp`, and every supported entry point is built from
TypeScript sources.

### Added

- Standalone `@mmabdpr/opencode-dcp` package identity, shipping the OpenCode V2
  plugin, the `dcp` RPC domain, the V2 TUI, and the `dcp-compress` CLI from one
  package.
- OpenCode V2 plugin entry built with the `@opencode/plugin` API, exposing the
  `compress` tool, DCP commands, session hooks, and the plugin RPC surface.
- `dcp-compress` standalone CLI that drives out-of-band compression through the
  plugin's `dcp.compress` RPC, with server discovery, Basic authentication,
  `--dry-run`, `--json`, timeout control, progress streaming, and documented
  exit codes.
- Out-of-band compression engine that runs workers in fresh child sessions
  against bounded `dcp_oob_*` tools, so oversized target context is never sent
  to the model while the parent session stays untouched by worker output.
- Per-session cross-process compression lock with owner-only acquisition and
  serialized out-of-band and in-band runs. A second out-of-band request fails
  immediately instead of queueing or taking over an existing lock.
- Guarded atomic state publication for compression saves and fork migration,
  including publication-guard ordering, atomic adapter writes, and refusal of
  inconclusive marker reads.
- V2 TUI entry with the DCP panel for context, stats, and manual-mode controls.
- 100% line, branch, function, and statement coverage enforcement in CI,
  alongside format, typecheck, build, package verification, cold-install smoke,
  and dependency audit checks.
- Node.js 22 packaging with ESM build outputs for `dist/index.js`,
  `dist/tui.js`, and `dist/cli/main.js`, bundled declaration files, a
  `dcp-compress` bin entry, and a verified publishable tarball.

### Changed

- Compression state publication and fork migration now run against the V2
  runtime with the publication guard and storage adapter used by the plugin.
- In-band compression joins the same per-session queue as out-of-band work, and
  the two paths cannot interleave.
- Configuration gains `compress.outOfBand`, `compress.outOfBandChunkTokens`,
  `compress.outOfBandMaxChunks`, `compress.outOfBandTool`, and
  `compress.outOfBandAgent` controls for autonomous and tool-triggered
  compression.
- Packaging builds only `dist/` from the TypeScript entry points; source files
  are no longer shipped in the tarball.

### Removed

- Legacy V1 plugin hooks, command-host bridge, adapters, and the
  `@opencode-ai/plugin` runtime path.
- V1 sandbox flags and outdated V1 documentation.
