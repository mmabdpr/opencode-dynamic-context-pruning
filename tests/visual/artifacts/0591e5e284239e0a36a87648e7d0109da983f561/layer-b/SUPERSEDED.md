# Superseded real-host capture

This directory is retained unchanged as historical evidence from the
`0591e5e284239e0a36a87648e7d0109da983f561` capture (R-0016 run
`20261221T203745Z-ubuntu-dcp`), which was the current Layer B set before the
attempt-3 fixes.

Functional review found that this evidence set was incomplete: the geometry
checks accepted partial left/top overflow, OOB success/failure/unknown
journeys accepted an always-present `Refresh` label without proving the
post-run snapshot acknowledgement or changed estimate, the driver/runner did
not retain Desktop process stdout/stderr/exit or the guest `pgrep` command
records, and the guest script neither built nor verified the plugin package at
the capture commit.

Do not present this directory as the current Layer B matrix. The current
valid real-host capture is
`tests/visual/artifacts/4dbb6b478082473d69f53f66b03eb3e5cb9a2d4f/layer-b/`,
captured at commit `4dbb6b478082473d69f53f66b03eb3e5cb9a2d4f` with complete
R-0016 run `tests/visual/vm-runs/20261221T212724Z-ubuntu-dcp/`. Existing
files in this historical directory were not modified, truncated, or
overwritten; this supersession note is the only added file. Full gates and
the independent visual verdict are recorded at the submitted delivery HEAD,
not at this older capture.
