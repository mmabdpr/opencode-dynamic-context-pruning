# Layer B real-host capture provenance

- Capture commit: `4dbb6b478082473d69f53f66b03eb3e5cb9a2d4f`
  (`manifest.json` `head`; an ancestor of the submitted delivery commit that
  retains this artifact directory).
- VM: `Parallels Desktop TestVM-Ubuntu26Arm-Clone-dcp`, Ubuntu 26.04 LTS
  aarch64 kernel 7.0.0-29-generic, OpenCode Desktop 2.6.4 (`opencode-rune`
  2.6.4 stable) Linux ARM64 AppImage.
- Scope: 15 journeys, 42 canonical steps, 768 and 1128 widths, 84 PNG/tree
  capture pairs plus `manifest.json`. 320 and 480 remain Layer A only.
- Fresh temporary OpenCode profile and the fixture RPC plugin over the real
  Desktop UI. The fixture plugin is loaded from the captured source tree; the
  surrounding DCP package was built and verified from the same source tarball
  before the driver started.

## Built-package provenance

The complete R-0016 run is
`tests/visual/vm-runs/20261221T212724Z-ubuntu-dcp/`. Its guest script uploaded
with the run extracted the source tarball whose SHA-256 matches the host
`source-tar.sha256` (`88017ecd…d63be32d`), linked only the reused dependency
tree, and ran these recorded commands in the capture checkout:

- `npm run build` — exit 0, stdout/stderr and full command record retained.
- `npm run verify:package` — exit 0, output
  `package verification passed for @mmabdpr/opencode-dcp@4.0.0` and
  `packed dcp-compress --help passed`.
- `sha256sum` over `package.json`, every GUI source file, and every built
  `dist/**` entry; output retained in `provenance/package-hashes.sha256`.

The retained copies live under `provenance/` (`build.stdout`,
`build.stderr`, `build.json`, `verify-package.stdout`, `verify-package.stderr`,
`verify-package.json`, `package-hashes.sha256`, `provenance.json`). The driver
refuses to compose the fixture if `package.json` is not the DCP package or if
the built `dist` entry points are absent.

## R-0016 process evidence

The run's outer `commands.ndjson` records the VM status check, guest script and
tarball transfers, the guest capture command, and artifact/trace retrieval.
`guest-trace/commands.ndjson` retains the full guest commands with UTC
timestamps, VM, argv, cwd, exit code, and stdout/stderr files, including:

- the managed-service `pgrep` invocations emitted by the driver
  (`recordedBy: "desktop-driver"`), with full command, cwd, exit, and output;
- the captured Desktop process record (`seq: "desktop-process"`), its full
  argv/cwd, termination (`SIGTERM:process-group`, signal `SIGTERM`), and
  retained `process/desktop.stdout.log` and `process/desktop.stderr.log`
  files in both the artifact directory and guest trace.

## Refresh and geometry proof

The success, failure, and unknown-outcome OOB captures each require a
post-run `dcp.snapshot` acknowledgement with `hold: false` and
`liveTotal: 39000`, and each capture requires the resulting
`~39,000 tokens · current estimate` while forbidding the stale
`~31,500 tokens · current estimate`. The manifest assertion records include
that acknowledgement evidence. Geometry validation recomputes panel bounds
and rejects partial left and top overflow in both the live driver check and
manifest validation.

## Supersession and gaps

This set supersedes the `0591e5e284239e0a36a87648e7d0109da983f561` capture and
its `20261221T203745Z-ubuntu-dcp` run, retained unchanged as historical
evidence because review found partial left/top geometry overflow acceptance,
missing post-run refresh proof, missing Desktop process/pgrep records, and no
built-package provenance. Earlier failed attempt runs
`20261221T211932Z-ubuntu-dcp` and `20261221T212637Z-ubuntu-dcp` are also
retained unchanged with their failure notes. The older incomplete first run
`20261221T183357Z-ubuntu-dcp` remains explicitly incomplete: a search for
`*183357*` under `/home/parallels` recorded in this run returned no files, so
its missing uploaded script and guest trace could not be recovered and are
documented in this run's `RECOVERY-NOTE.md`.

The submitted delivery HEAD is the commit that retains this directory (a
child of the capture commit). Full gate results and the independent visual
verdict are recorded at that submitted delivery HEAD, not at the capture
commit alone; a new head requires fresh verification and visual review.
