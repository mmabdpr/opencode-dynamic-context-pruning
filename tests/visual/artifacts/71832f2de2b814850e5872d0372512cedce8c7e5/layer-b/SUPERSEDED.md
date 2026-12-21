# Superseded historical evidence

This directory is retained unchanged as historical evidence from task T-0142's
first real-host capture. Its `manifest.json` intentionally preserves the
original `head` label
`71832f2de2b814850e5872d0372512cedce8c7e5`, the capture commit that was the
parent of the first delivery commit
`1506b0eff7b6bdc358db3b821ad888df6cdb5104`.

Functional review blocked that delivery: the agentless-ready assertions were
static and its disabled OOB controls were below the recorded viewport, refresh
and manual verification did not require changed fixture estimates or an observed
verification RPC, manifest validation trusted manifest-supplied geometry/token
requirements, and the associated `20261221T183357Z-ubuntu-dcp` run lacked the
uploaded script and guest command trace.

Do not present this directory as the current Layer B matrix. The current valid
real-host capture is
`tests/visual/artifacts/0591e5e284239e0a36a87648e7d0109da983f561/layer-b/`,
captured at commit `0591e5e284239e0a36a87648e7d0109da983f561` and retained by
the submitted delivery HEAD (the commit that adds that artifact directory and
this supersession note). Full gates and the independent visual verdict are
recorded at that submitted delivery HEAD, not at the older capture or delivery
commit.
