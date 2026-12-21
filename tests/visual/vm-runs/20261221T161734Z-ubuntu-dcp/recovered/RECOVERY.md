# Recovered evidence for run 20261221T161734Z-ubuntu-dcp

Recovery run: `20261221T163520Z-ubuntu-dcp-recovery` on
`TestVM-Ubuntu26Arm-Clone-dcp` (recovery entries 5, 10, 11).

Command 004 redirected `/tmp/t0140-test-xvfb.out` and
`/tmp/t0140-test-xvfb.err` for Xvfb and `/tmp/t0140-test-app.out` for the
Desktop process, and read the Desktop log before stopping that process.

Recovery verified all of `/tmp/t0140-test-xvfb.out`,
`/tmp/t0140-test-xvfb.err`, `/tmp/t0140-test-app.out`, and
`/tmp/t0140-test-home` are absent: `/tmp` is tmpfs, and later runner cleanup
also removed `/tmp/t0140-test-*`. Existing command 004 stdout retains only the
pre-stop Desktop log excerpt; the complete original streams are not recoverable
and were not fabricated.

Fresh complete run `20261221T161934Z-ubuntu-dcp` command 010 stdout embeds all
three guest streams byte-for-byte and its `guest-logs/*.log` files are tracked.

The historical `commands.ndjson` and stdout/stderr records are unchanged.
