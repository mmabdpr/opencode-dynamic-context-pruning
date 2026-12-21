# Superseded incomplete R-0016 run

This run directory is preserved unchanged as historical evidence. It recorded
the outer `prlctl`, `scp`, and `ssh` commands for the first T-0142 capture, but
did not retain the uploaded run script body or the guest command trace with
cwd/exit/stdout/stderr, so it is not complete R-0016 provenance.

Do not treat this run as current evidence. The complete R-0016 run for the
current Layer B capture is
`tests/visual/vm-runs/20261221T203745Z-ubuntu-dcp/`, which retains the exact
uploaded guest script, outer `commands.ndjson`, and the full guest trace under
`guest-trace/commands.ndjson` plus per-command stdout/stderr files. Existing
files in this historical directory were not modified, truncated, or
overwritten.
