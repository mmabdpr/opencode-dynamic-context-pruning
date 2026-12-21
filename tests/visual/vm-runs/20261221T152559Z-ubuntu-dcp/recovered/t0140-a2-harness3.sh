#!/usr/bin/env bash
set -u
cd /home/parallels/t0140-src-3ee3601 || exit 1
Xvfb :99 -screen 0 1920x1200x24 -nolisten tcp -ac &
xpid=$!
cleanup() {
    kill "$xpid" 2>/dev/null || true
    wait "$xpid" 2>/dev/null || true
}
trap cleanup EXIT
for _ in $(seq 1 50); do
    if xdpyinfo -display :99 >/dev/null 2>&1; then
        break
    fi
    sleep 0.2
done
env -u WAYLAND_DISPLAY -u XAUTHORITY DISPLAY=:99 \
    DCP_E2E_VM='Parallels Desktop TestVM-Ubuntu26Arm-Clone-dcp' \
    DCP_E2E_OS='Ubuntu 26.04 LTS aarch64 kernel 7.0.0-29-generic' \
    DCP_E2E_DESKTOP='OpenCode Desktop 2.6.4 (opencode-rune 2.6.4 stable) Linux ARM64 AppImage' \
    node scripts/visual/desktop-dcp.e2e.mjs \
    --app /home/parallels/opencode-app-run3/squashfs-root/usr/bin/opencode \
    --plugin /home/parallels/t0140-src-3ee3601 \
    --artifacts /home/parallels/t0140-artifacts/3ee36011a984eafb4f2fcf376b6c460c70552d82/layer-b \
    --widths 768,1128 --height 800 --keep
status=$?
echo "=== harness exit status: $status ==="
exit "$status"
