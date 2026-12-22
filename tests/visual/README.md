# Desktop GUI screenshot journeys

`desktop-dcp.e2e.mjs` drives the real OpenCode Desktop window over the Rune
inspector socket, captures a PNG and the full element tree at every step, and
fails on panel overflow or clipping. It is the screenshot-backed layer required
by R-0013/R-0014.

## Isolation requirement

Run this harness **only inside the assigned Parallels Desktop VM
`TestVM-Ubuntu26Arm-Clone-dcp`** with a clean OpenCode profile. Do not use any
other virtual machine, do not use QEMU, do not run it against the host desktop,
and never use host screenshots or host-window captures as evidence. The harness
itself creates an isolated `HOME`, `XDG_*`, `RUNE_PREFS_DIR`, and
`OPENCODE_CONFIG_DIR`, but the VM boundary is the evidence boundary.

## Prerequisites in the VM

- OpenCode Desktop installed (macOS: `/Applications/OpenCode.app`; Linux:
  point `--app` at the AppImage executable).
- Node.js 22 available to run the driver.
- A built copy of this plugin with `node_modules` installed next to `gui/`.
- A graphical session for the OpenCode window inside the assigned VM (for
  example Xvfb on Linux).

## Run

From the plugin checkout inside the VM:

```sh
node scripts/visual/desktop-dcp.e2e.mjs
```

The driver creates a temporary fixture package that:

- copies the real `gui/` from the built plugin,
- registers deterministic `dcp.status`, `dcp.snapshot`, `dcp.manual`, and
  `dcp.compress` responses (the snapshot response is delayed so the refresh
  step is observable),
- opens an isolated workspace and profile.

Then it drives 18 retained steps across these journeys at 768 and 1128 logical
pixels (7 `wide-ready-panel` and 11 `chat-switch-no-agent`):

1. `wide-ready-panel` – before / action (Refresh) / after at 768 and 1128, plus
   OOB at 768.
2. `chat-switch-no-agent` – before / action / after / refresh-loading (disabled
   Refresh after clicking Refresh) / refocus (settled warning with Refresh
   enabled) at 768 and 1128, plus OOB at 768, then the extra `oob-banner` frame
   at 768x1200.

Every `before` step drives the panel scroll back to the top with a real wheel
gesture and asserts that the DCP header and Context title are visible, so a
capture never inherits the scroll offset of a previous journey.

The `oob` step scrolls the out-of-band card fully into view at 768 and asserts
that the entire OOB and Manual cards are visible. For the ready panel it proves
Manual mode and out-of-band compression are enabled; for the agentless panel it
proves both are disabled and the missing-agent warning remains present in the
tree. The agentless 768x800 frame scrolls the top `No agent selected` banner out
of view while the warning stays in the tree. The adjacent
`chat-switch-no-agent/768/oob-banner.png` capture uses a 768x1200 window and
asserts that the top `No agent selected` banner, the Manual card, and the OOB
card all share one frame with the same disabled controls; the warning is
visibly captured in that extra `oob-banner` frame. It is an extra frame, not a
replacement, crop, or fabricated composite.

## Current and historical evidence sets

The current retained real-host set is the canonical 84-capture Layer B matrix
at
`tests/visual/artifacts/4dbb6b478082473d69f53f66b03eb3e5cb9a2d4f/layer-b/`
(15 journeys, 42 steps, 768 and 1128 widths), captured in the assigned
`TestVM-Ubuntu26Arm-Clone-dcp` VM at capture commit
`4dbb6b478082473d69f53f66b03eb3e5cb9a2d4f`. The complete R-0016 run is
`tests/visual/vm-runs/20261221T212724Z-ubuntu-dcp/`, including the outer
command records, uploaded guest script, full guest command trace, built-package
build/verification provenance under `layer-b/provenance/`, and retained
Desktop process output and exit under `layer-b/process/`. The appended
`desktop-process-correction` record in `guest-trace/commands.ndjson`
supersedes the original `desktop-process` record's cwd and log paths with the
actual spawn directory and relative paths to those retained Layer B process
logs. The `manifest.json` `head` names the capture commit;
the submitted delivery HEAD is the commit that retains that artifact directory
(a descendant of the capture commit). Full gates and the independent visual
verdict must be recorded at the submitted delivery HEAD, not at the capture
commit alone; a new head requires fresh verifier and independent visual
verdicts, and those records are not edited in place. A retained head directory
is immutable once reviewed; a newer valid head directory supersedes older ones.

The previous canonical set at
`tests/visual/artifacts/0591e5e284239e0a36a87648e7d0109da983f561/layer-b/`
and its run `tests/visual/vm-runs/20261221T203745Z-ubuntu-dcp/` are retained
unchanged as superseded historical evidence, each marked by a `SUPERSEDED.md`.
Functional review found that set accepted partial left/top geometry overflow,
did not prove the OOB post-run snapshot acknowledgement/refreshed estimate,
omitted Desktop process output/exit and guest `pgrep` command records, and
lacked built-package provenance at the capture commit. Two failed attempts
during the current fix (`20261221T211932Z-ubuntu-dcp` at `c74de44` and
`20261221T212637Z-ubuntu-dcp` at `4dbb6b4`) are also retained unchanged with
`INCOMPLETE.md` markers; neither produced a manifest.

The historical canonical attempt at
`tests/visual/artifacts/71832f2de2b814850e5872d0372512cedce8c7e5/`
was captured at `71832f2` (parent of prior delivery `1506b0e`) and is marked
superseded by its `SUPERSEDED.md` and
`tests/visual/vm-runs/20261221T183357Z-ubuntu-dcp/SUPERSEDED.md`. Functional
review blocked it because agentless OOB disabled controls were below the
viewport, refresh/manual verification did not prove changed state or an
observed held RPC, manifest validation trusted manifest-supplied checks, and
the run omitted the uploaded script and guest command trace. Its original
manifest label and files are preserved unchanged as historical evidence; do not
present it as current. The failed intermediate capture run
`20261221T203351Z-ubuntu-dcp` is also retained unchanged as historical evidence
and produced no manifest. The superseded `20261221T203745Z-ubuntu-dcp`
`SUPERSEDED.md` records that the older first run remains incomplete; its
missing uploaded script and guest trace were searched for in the VM during the
current run (`find /home/parallels -maxdepth 3 -name '*183357*'` returned
nothing), are not covered by the historical-evidence exception, and could not
be recovered without fabrication. The current run's `RECOVERY-NOTE.md` records
that exact gap.

The earlier 19-capture 768/1128 matrix (the legacy 18-step set plus the
labeled `oob-banner` frame) at
`tests/visual/artifacts/7db4ce9caf00e48b3eaa6b8625d1d66dabce90f4/layer-b/`
is a superseded historical set. Its ready-panel action frame at each width
shows the visible `Refreshing DCP stats…` loading state, and its chat-switch
`refresh-loading` frames at each width show the disabled Refresh control after
the agentless Refresh click before the settled warning frame. The historical
`555b076` 16-step set under
`tests/visual/artifacts/555b0769980e9f9fdc9617b9de638f75f866c3ba/` is also
superseded. The historical `e0ca142` set under
`tests/visual/artifacts/e0ca142996185620d04399b3acd24fa0bbe4fe0e/` contains 14
PNGs from an earlier matrix and the narrow-width limitation probes. Do not cite
those older PNG counts as the current matrix.

The user granted an explicit historical-evidence exception for the affected
earlier runs; see `tests/visual/vm-runs/HISTORICAL-EVIDENCE-EXCEPTION.md`.
The exception applies only to those historical records and does not alter
R-0016 or R-0014 for future runs.

Real-host screenshots are supported at 768 and 1128 only. The 320 and 480
matrix points are covered by the Layer A journey driver
(`tests/gui-journeys.test.ts`). OpenCode Desktop 2.6.4 on Linux clamps a
requested 320px window to 420px and zeroes the side, split, and bottom panel
regions below its 768px narrow breakpoint, so the DCP panel cannot be mounted at
those widths. The reproducible evidence is retained in
`tests/visual/artifacts/e0ca142996185620d04399b3acd24fa0bbe4fe0e/layer-b/narrow-limitation/`
(`HOST-ATTEMPTS.md` and `REPORT.md`). Do not substitute a wider capture for a
missing width, and do not attempt to fabricate 320/480 real-host images.

Artifacts are written to:

```text
tests/visual/artifacts/<head>/layer-b/<journey>/<width>/<step>.png
tests/visual/artifacts/<head>/layer-b/<journey>/<width>/<step>.tree.json
tests/visual/artifacts/<head>/layer-b/manifest.json
```

An independent reviewer must inspect every `.png` and record the verdict
against the submitted head. The generated `artifacts/` directory is ignored by
git; each reviewed run is retained by force-adding the reviewed head directory
to the task commit so garbage collection cannot erase the R-0013 evidence.

## Layer B canonical real-host journey matrix

The current canonical runner drives all 15 journeys and 42 steps from
`tests/visual/matrix.ts` at both 768 and 1128 logical pixels (84 PNG/tree
capture pairs) in the assigned `TestVM-Ubuntu26Arm-Clone-dcp` VM. It uses a
fresh profile and the fixture plugin's `dcp.status`, `dcp.snapshot`,
`dcp.manual`, and `dcp.compress` RPC handlers, coordinated by a per-run control
file (`DCP_E2E_CONTROL_FILE`). The control file holds transient replies until
the matching loading, pending, running, or confirmation state has been captured
and supports normal, disabled, empty, HTTP failure, typed compression failure,
and completed responses. The legacy two-journey runner remains in the driver
for the historical evidence sets, but the canonical runner is the current
real-host coverage for the Desktop panel.

The runner validates every capture before writing `manifest.json`: canonical
journey/step/state keys, duplicate and missing keys, requested and actual
viewport widths, panel geometry, PNG dimensions against the staged inspector
snapshot, required/forbidden visible tokens, required state coverage, and
present PNG and tree files. Canonical per-step token requirements live in
`scripts/visual/layer-b-validators.mjs`, and manifest validation recomputes
panel geometry and visible-token scope from each captured tree rather than
trusting manifest-supplied `geometry.ok` or token arrays. Both the live driver
check and manifest recomputation reject partial left and top overflow in
addition to right/bottom overflow and clipping-container escapes. The canonical
viewport height is at least 1200px so the agentless-ready frame visibly
includes the disabled Manual and out-of-band controls. The fixture writes an
acknowledgement record (including the section's `liveTotal`) to
`<DCP_E2E_CONTROL_FILE>.acks.ndjson` when each RPC handler enters, so manual
verification is captured only after observing the held verification snapshot
RPC (no sleep as proof). Refresh and manual verification require distinct
fixture estimates (`~42,000` and `~36,000` tokens) in their resulting captures.
OOB success, failure, and unknown-outcome captures additionally require a
post-run `dcp.snapshot` acknowledgement with `hold: false` and `liveTotal:
39000`, render `~39,000 tokens · current estimate`, and forbid the stale
`~31,500` estimate; the captured assertions record that acknowledgement. The
`no-session` journey records `idle` from the real post-reload idle panel and
`no-session` as a full-viewport capture with an explicit no-panel assertion
because OpenCode Desktop 2.6.4 unmounts the DCP panel on the home page.
`tests/visual/layer-b-matrix.test.ts` unit-tests the matrix, manifest, PNG
geometry, partial left/top overflow regression, token, refreshed-OOB estimate,
and absence validators with injected memory I/O; run it with
`node --import tsx --test tests/visual/layer-b-matrix.test.ts`.

On Node 22, where direct `.ts` imports are unavailable, `scripts/visual/load-matrix.mjs`
transpiles `tests/visual/matrix.ts` with the `typescript` package from the
plugin `node_modules` before importing it, so the dependency-free driver still
runs in the VM after the plugin source and dependencies are present. The driver
refuses a plugin tree without the built `dist/` entry points, and the guest
capture script builds (`npm run build`) and verifies (`npm run verify:package`)
the package at the capture commit before launching the driver, retaining the
command output and source/built-package SHA-256 hashes under the artifact
`provenance/` directory. Every VM command for a capture run must be retained
under `tests/visual/vm-runs/<run-id>/` per R-0016: the outer host commands in
`commands.ndjson`, the exact uploaded guest script under `guest/`, and the
guest `commands.ndjson` plus per-command stdout/stderr files under
`guest-trace/`. Driver-level `pgrep` commands and the Desktop process record
append full records to the guest `commands.ndjson`; Desktop process
stdout/stderr and exit are retained in `layer-b/process/`, and each guest
trace stores the full stdout/stderr under unique, non-overwriting
`guest-trace/output/` names with record paths relative to the NDJSON directory,
appended after both files exist. Prior run directories are append-only/immutable and must never be
truncated or overwritten. The current complete run is
`tests/visual/vm-runs/20261221T212724Z-ubuntu-dcp/`; its manifest matches the
capture commit `4dbb6b478082473d69f53f66b03eb3e5cb9a2d4f`, while full-gate
verification and independent visual review must be recorded at the submitted
delivery commit that retains the artifact directory (fresh verifier and visual
verdicts are required whenever the head changes).

## Head-scoped Layer B review gate

`scripts/visual/layer-b-review-check.mjs` exports the pure
`checkLayerBReview(io, matrix)` checker and the CLI composition root. The
composition root wires `node:fs` and the PNG header/dimension reader into
`ReviewIO` (`readJson`, `readBytes`, `listHeads`, `listFiles`); there is no git
port and commit SHAs are recorded, never resolved. Squash merges and deleted
delivery branches erase ancestry, so staleness is decided by content digests
instead.

```sh
npm run test:visual:layer-b
npm run validate:visual:layer-b
```

Both commands run in PR Checks after the Layer A steps, and they are the
guardrail. The unit tests in `tests/visual/layer-b-review.test.ts` use injected
memory I/O with fake artifacts and cover every failure mode, a passing review,
unresolvable 40-hex SHAs, CLI exit codes, and a structural smoke check of the
real 84-step retained set; none of them fabricate a committed verdict or PNG.
The structural smoke check derives the expected capture head from the newest
unmarked artifacts directory via the checker selection and matches it against
the manifest head, so new captures need no test edit. CI needs no git history
for the checker.

The reviewed set is the newest artifact head directory that contains
`layer-b/manifest.json` and no root-level `SUPERSEDED`/`SUPERSEDED.md` or
`INCOMPLETE`/`INCOMPLETE.md` marker. Newest is ordered by the manifest
`finishedAt` timestamp, with invalid timestamps failing closed as newest. The
head directory name, `manifest.head`, and `verdict.captureHead` must match. The
checker validates the manifest with the canonical matrix and committed
PNG/tree bytes through `validateRunManifest`, then verifies the independent
visual verdict at `tests/visual/artifacts/<head>/layer-b/review/verdict.json`:

```json
{
    "reviewer": "independent visual reviewer",
    "reviewedAt": "2026-12-21T23:30:00.000Z",
    "captureHead": "<40-hex manifest.head and head directory>",
    "reviewedHead": "<40-hex informational delivery commit; never resolved>",
    "matrixDigest": "<canonical tests/visual/matrix.ts digest>",
    "evidenceDigest": "<sha256 of sorted path:sha256 lines>",
    "pngSha256": {
        "ready-connected/768/loading.png": "<64-hex sha256>"
    },
    "steps": [{ "journey": "ready-connected", "step": "loading", "width": 768, "verdict": "pass" }]
}
```

`evidenceDigest` is the SHA-256 of the newline-joined sorted
`<path>:<sha256>` lines for every file under `layer-b/` except `review/`, where
`path` is relative to `layer-b/` with `/` separators and no trailing newline is
added. The checker fails on a missing journey or step versus `matrix.ts`, a
missing PNG or tree, a missing or malformed verdict, a missing or non-`pass`
step verdict, a PNG without a recorded verdict (R-0013), any PNG hash drift,
`matrixDigest` or `evidenceDigest` mismatch, or a head mismatch. `reviewedHead`
is only checked as 40-hex provenance; changing `matrix.ts` or any evidence file
forces a fresh review.

The retained real-host set at
`tests/visual/artifacts/4dbb6b478082473d69f53f66b03eb3e5cb9a2d4f/layer-b/`
requires the independent reviewer's `review/verdict.json` for
`npm run validate:visual:layer-b` and the PR Checks gate to pass. Because
`artifacts/` is ignored by git, force-add the verdict file when committing it:

```sh
git add -f tests/visual/artifacts/<head>/layer-b/review/verdict.json
```

Never fabricate a verdict or screenshot to make the gate green.

## Layer A canonical journey matrix (supporting only)

`tests/visual/matrix.ts` is the sole canonical journey/state matrix for the
Desktop GUI: ready/connected, no-session, no-agent, chat-switch, disabled,
connection-lost, status/error, stats loading/empty, manual on/off, out-of-band
off/preview/confirm/running/success/error/outcome-unknown/cancel, refresh, and
all-time open/closed at 320, 480, 768, and 1128 logical pixels.

`tests/layer-a-matrix.test.ts` drives real `gui/init.ts`, controller, and
renderer wiring through an injected `LayerAHost` (`tests/visual/layer-a/host.ts`)
with a fixed clock and deferred fake RPCs. Each step captures the full view and
tree at `tests/visual/artifacts/<head>/layer-a-matrix/<journey>/<width>/<step>.{
view,tree}.json` and records geometry, semantic-token, skip, and SHA-256 checks
in `manifest.json` (explicit `layer: "A"`, `satisfiesVisualGate: false`,
`supportingOnly: true`, `evidenceScope: "supporting-only"`).

These deterministic in-process captures are supporting-only and are **not**
R-0013/R-0014 evidence: they do not replace real-host VM screenshots, visual
review, or the head-scoped review gate. No PNG or screenshot is fabricated.
The canonical gate derives the head from the current checkout and runs in PR
Checks:

```sh
npm run test:visual:layer-a
npm run validate:visual:layer-a
```

The generated `artifacts/` directory is ignored by git. The canonical output is
isolated under `layer-a-matrix/` because legacy journey tests may write partial
`layer-a/` artifact directories.

## Geometry checks

Every captured step is rejected when:

- any descendant of `dcp-panel` extends outside the panel horizontally, or
- a clipping container under the panel clips a child horizontally, or clips a
  child vertically outside an explicit scroll owner, or
- a node has an invalid or negative rectangle.

`--check <tree.json>` runs the same checks against an existing capture without
launching the app.
