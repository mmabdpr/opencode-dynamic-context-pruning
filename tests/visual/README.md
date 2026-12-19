# Desktop GUI screenshot journeys

`desktop-dcp.e2e.mjs` drives the real OpenCode Desktop window over the Rune
inspector socket, captures a PNG and the full element tree at every step, and
fails on panel overflow or clipping. It is the screenshot-backed layer required
by R-0013/R-0014.

## Isolation requirement

Run this harness **inside an isolated Parallels or QEMU virtual machine** with a
clean OpenCode profile. Do not run it against the host desktop and do not use
host screenshots as evidence. The harness itself creates an isolated `HOME`,
`XDG_*`, `RUNE_PREFS_DIR`, and `OPENCODE_CONFIG_DIR`, but the VM boundary is the
evidence boundary.

## Prerequisites in the VM

- OpenCode Desktop installed (macOS: `/Applications/OpenCode.app`; Linux:
  point `--app` at the AppImage executable).
- Node.js 22 available to run the driver.
- A built copy of this plugin with `node_modules` installed next to `gui/`.
- A graphical session for the OpenCode window (macOS Parallels guest, or Xvfb
  on Linux).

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

Then it drives these journeys at 768 and 1128 logical pixels by default:

1. `wide-ready-panel` – before / action (Refresh) / after.
2. `chat-switch-no-agent` – first session, second (agentless) session, warning
   and enabled Refresh, then refresh recovery.

The full acceptance matrix also includes 320 and 480 logical pixels. Pass
`--widths 320,480,768,1128` on a host that keeps the plugin panel mounted below 768. OpenCode Desktop 2.6.4 on Linux clamps a requested 320px window to 420px
and zeroes the side, split, and bottom panel regions in its narrow layout, so
it cannot produce those two captures. The narrow-mode evidence is recorded in
`narrow-limitation/`; do not substitute a wider capture for a missing width.

Artifacts are written to:

```text
tests/visual/artifacts/<head>/layer-b/<journey>/<width>/<step>.png
tests/visual/artifacts/<head>/layer-b/<journey>/<width>/<step>.tree.json
tests/visual/artifacts/<head>/layer-b/manifest.json
```

An independent reviewer must inspect every `.png` and record the verdict
against the submitted head. The generated `artifacts/` directory is ignored by
git; retain the PNGs from the reviewed run in the review record or CI artifact
store.

## Geometry checks

Every captured step is rejected when:

- any descendant of `dcp-panel` extends outside the panel horizontally, or
- a clipping container under the panel clips a child horizontally, or clips a
  child vertically outside an explicit scroll owner, or
- a node has an invalid or negative rectangle.

`--check <tree.json>` runs the same checks against an existing capture without
launching the app.
