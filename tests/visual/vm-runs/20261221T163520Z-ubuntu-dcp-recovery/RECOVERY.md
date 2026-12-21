# VM evidence recovery run

- Run ID: `20261221T163520Z-ubuntu-dcp-recovery`
- VM: `TestVM-Ubuntu26Arm-Clone-dcp` (the only VM used)
- Task / trigger commit: `T-0140` / `c206d1d712bb6d2cf4da5ba477e4c0dbc94f5317`
- Purpose: recover prior VM evidence and verify what no longer exists. No product, harness, or artifact code changed.
- Command log: `commands.ndjson` contains 12 records. Every record has full stdout/stderr paths in this directory. The transient VM credential was substituted and redacted from recorded argv and output.

## Commands performed

1. Named `prlctl list --info --json TestVM-Ubuntu26Arm-Clone-dcp` lookup (stopped).
2. Named `prlctl start TestVM-Ubuntu26Arm-Clone-dcp`.
3. Initial key-install `prlctl exec` (transient session-open failure, exit 255).
4. Retried key install with the restored authorized-key line, exit 0.
5. Guest inventory: verified host, UTC time, absent and present files.
6. Deeper guest search for old logs and temp profiles.
7. Copied guest `/home/parallels/t0140-a2-harness3.sh` into `recovered/20261221T152559Z-runner-a2-harness3.sh`.
8. Copied guest log directory `/home/parallels/t0140-vm-logs-20261221T161337Z-ubuntu-dcp` into `recovered/20261221T161337Z-logs/`.
9. Copied guest log directory `/home/parallels/t0140-vm-logs-20261221T161934Z-ubuntu-dcp` into `recovered/20261221T161934Z-logs/`.
10. Verified guest source hashes and explicit absence of old `/tmp` logs and profiles.
11. Verified no OpenCode/Xvfb processes remained and `/tmp` is tmpfs.
12. Named `prlctl stop TestVM-Ubuntu26Arm-Clone-dcp`.

## Recovered evidence added to prior runs

- `20261221T152559Z-ubuntu-dcp`: exact runner source recovered from guest
  `/home/parallels/t0140-a2-harness3.sh` into
  `20261221T152559Z-ubuntu-dcp/recovered/t0140-a2-harness3.sh`
  (1020 bytes, SHA-256 `6c96561b8292a06243aa39c1fe05af51f19028424b7ab31e646e2a0338c7e570`;
  recovery entries 7 and 10). The guest `opencode.log` for profile
  `/tmp/dcp-e2e-home-5985` is verified absent because `/tmp` is tmpfs and the
  profile was cleared (recovery entries 5, 10, 11). Existing command 010
  stdout/stderr already retain the harness output and 396 bytes of Xvfb
  warnings; the missing `opencode.log` is not recoverable and was not
  fabricated. Fresh complete run `20261221T161934Z-ubuntu-dcp` command 010
  stdout embeds all three guest streams byte-for-byte and its
  `guest-logs/*.log` files are tracked.
- `20261221T143422Z-ubuntu-dcp`: the combined AppImage extraction log
  `/tmp/appimage-extract.log` is verified empty at command 026 time and is
  appended as the zero-byte file `recovered/appimage-extract.log`. Proof:
  command 026 stdout starts with `extract_exit=0` followed immediately by the
  next listing with zero bytes from `tail -5 /tmp/appimage-extract.log`, and in
  fresh run `20261221T161934Z-ubuntu-dcp` entry 8 an unredirected extraction
  emitted only the separate SHA-256 and version output, zero extraction bytes.
  The command 042 `/tmp/t0140-xvfb.log` is verified absent (recovery entries 5,
  10, 11) and has no retained stream, so it is not fabricated; fresh complete
  run `20261221T161934Z-ubuntu-dcp` command 010 stdout embeds the complete Xvfb
  output and tracks the standalone `guest-logs/*.log` files.
- `20261221T161734Z-ubuntu-dcp`: `/tmp/t0140-test-xvfb.out`,
  `/tmp/t0140-test-xvfb.err`, `/tmp/t0140-test-app.out`, and
  `/tmp/t0140-test-home` are verified absent (recovery entries 5, 10, 11;
  `/tmp` is tmpfs and later runner cleanup also removed `/tmp/t0140-test-*`).
  Existing command 004 stdout retains only the pre-stop Desktop log excerpt;
  the complete original streams are not recoverable and were not fabricated.
  Fresh complete run `20261221T161934Z-ubuntu-dcp` has complete streams embedded
  in command 010 stdout and tracked in `guest-logs/`.
- `20261221T161337Z-ubuntu-dcp`: recovered guest logs are copied to
  `guest-logs/` (opencode 357 bytes, Xvfb stderr 990 bytes, Xvfb stdout 0
  bytes); its runner source was already tracked.
- `20261221T161934Z-ubuntu-dcp`: its `guest-logs/opencode.log`,
  `guest-logs/xvfb.stderr.log`, and `guest-logs/xvfb.stdout.log` are now tracked
  standalone; `guest-logs/xvfb.stdout.log` is a verified empty stream and
  command 010 stdout embeds all three streams byte-for-byte.

All prior `commands.ndjson` and stdout/stderr files in those run directories are
byte-for-byte unchanged; recovery evidence was added only as new files.
