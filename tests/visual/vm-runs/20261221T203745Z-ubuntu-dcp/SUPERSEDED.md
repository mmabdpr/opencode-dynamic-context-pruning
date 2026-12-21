# Superseded R-0016 capture run

This run directory is preserved unchanged as historical evidence. It recorded
the canonical 84-capture Layer B run at capture commit
`0591e5e284239e0a36a87648e7d0109da983f561`, but the capture was superseded
because the reviewed harness did not reject partial left/top overflow, did not
prove the OOB post-run refreshed snapshot/estimate, did not retain Desktop
process output/exit or guest `pgrep` command records, and did not build or
verify the plugin package at the capture commit.

Do not treat this run as the current evidence. The current complete R-0016 run
is `tests/visual/vm-runs/20261221T212724Z-ubuntu-dcp/`, paired with capture
commit `4dbb6b478082473d69f53f66b03eb3e5cb9a2d4f`. Existing files in this
historical run directory were not modified, truncated, or overwritten.
