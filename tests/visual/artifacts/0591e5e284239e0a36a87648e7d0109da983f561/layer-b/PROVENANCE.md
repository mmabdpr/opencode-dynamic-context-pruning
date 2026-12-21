# Layer B real-host capture provenance

- Capture commit: `0591e5e284239e0a36a87648e7d0109da983f561`
  (`manifest.json` `head`; parent of the submitted delivery commit that adds
  this retained artifact directory).
- VM: `Parallels Desktop TestVM-Ubuntu26Arm-Clone-dcp`, Ubuntu 26.04 LTS
  aarch64 kernel 7.0.0-29-generic, OpenCode Desktop 2.6.4 (`opencode-rune`
  2.6.4 stable) Linux ARM64 AppImage.
- Plugin: source built from the capture commit, fresh temporary OpenCode
  profile, Rune inspector capture over the real Desktop UI.
- Scope: 15 journeys, 42 canonical steps, 768 and 1128 widths, 84 PNG/tree
  capture pairs plus `manifest.json`. 320 and 480 remain Layer A only.
- Complete R-0016 run:
  `tests/visual/vm-runs/20261221T203745Z-ubuntu-dcp/` contains outer
  `commands.ndjson`, the exact uploaded `guest/run.mjs`, and
  `guest-trace/commands.ndjson` with per-command stdout/stderr files and
  cwd/exit/environment records.
- Earlier attempt: the failed capture under
  `tests/visual/artifacts/93eb5f5c8fcde3f6739309c42e998500929c95e3` and run
  `20261221T203351Z-ubuntu-dcp` are retained as historical evidence only; they
  stopped at agentless-ready input assertion and produced no manifest.

The submitted delivery HEAD is the commit that retains this directory (a child
of the capture commit). Full gate results and the independent visual verdict
are recorded at that submitted delivery HEAD, not at the capture commit alone.
