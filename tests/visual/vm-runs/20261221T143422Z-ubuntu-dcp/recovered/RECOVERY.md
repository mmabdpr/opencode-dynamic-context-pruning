# Recovered evidence for run 20261221T143422Z-ubuntu-dcp

Recovery run: `20261221T163520Z-ubuntu-dcp-recovery` on
`TestVM-Ubuntu26Arm-Clone-dcp` (recovery entries 5, 6, 10, 11).

- `recovered/appimage-extract.log` is the verified-empty combined output of
  command 026's AppImage extraction (`/tmp/appimage-extract.log`). Proof:
  command 026 stdout starts with `extract_exit=0` followed immediately by the
  `AppRun` listing, with zero bytes from `tail -5 /tmp/appimage-extract.log`
  between them. In the fresh complete run `20261221T161934Z-ubuntu-dcp` entry 8,
  an unredirected `--appimage-extract` emitted zero extraction bytes (its
  stdout contains only the separate SHA-256 and `opencode-rune 2.6.4 (stable)`
  output). The original guest file is gone because `/tmp` is tmpfs (recovery
  entries 5, 10, 11).
- Command 042's Xvfb output `/tmp/t0140-xvfb.log` is verified absent (recovery
  entries 5, 10, 11) and no retained stream exists, so it is not fabricated.
  Fresh complete run `20261221T161934Z-ubuntu-dcp` command 010 stdout embeds the
  complete Xvfb output and tracks the standalone `guest-logs/*.log` files.

The historical `commands.ndjson` and stdout/stderr records are unchanged.
