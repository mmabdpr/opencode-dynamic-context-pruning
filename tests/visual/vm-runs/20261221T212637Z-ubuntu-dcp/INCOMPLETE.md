# Incomplete capture attempt

This run directory is preserved unchanged as historical R-0016 evidence from
the attempt-3 capture at commit
`4dbb6b478082473d69f53f66b03eb3e5cb9a2d4f`. The guest started the required
`npm run verify:package` at the capture commit but the VM `/tmp` tmpfs was
exhausted by stale e2e profile directories, so the capture driver did not
start and no PNG/tree/manifest was produced.

It is superseded by complete run
`tests/visual/vm-runs/20261221T212724Z-ubuntu-dcp/` at the same capture commit,
which cleared stale e2e temp state, built and verified the package, and
captured the full matrix. Existing files here were not modified, truncated,
or overwritten.
