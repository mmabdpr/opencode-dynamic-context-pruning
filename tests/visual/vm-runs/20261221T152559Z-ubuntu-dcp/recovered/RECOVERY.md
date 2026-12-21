# Recovered evidence for run 20261221T152559Z-ubuntu-dcp

Recovery run: `20261221T163520Z-ubuntu-dcp-recovery` on
`TestVM-Ubuntu26Arm-Clone-dcp` (recovery entries 7, 10, 11).

- `recovered/t0140-a2-harness3.sh` is the exact runner source copied from guest
  `/home/parallels/t0140-a2-harness3.sh` (1020 bytes, SHA-256
  `6c96561b8292a06243aa39c1fe05af51f19028424b7ab31e646e2a0338c7e570`,
  matching the uploaded runner). Recovery entry 7 copied it and entry 10
  verified its guest hash.
- The guest Desktop log for profile `/tmp/dcp-e2e-home-5985`
  (`/tmp/dcp-e2e-home-5985/opencode.log`) is verified absent because `/tmp` is
  tmpfs and the profile was cleared (recovery entries 5, 10, 11). It is not
  recoverable and was not fabricated. Existing command 010 stdout/stderr
  already retain the harness output and 396 bytes of Xvfb warnings; fresh
  complete run `20261221T161934Z-ubuntu-dcp` command 010 stdout embeds all
  three guest streams byte-for-byte and its `guest-logs/*.log` files are
  tracked.

The historical `commands.ndjson` and stdout/stderr records are unchanged.
