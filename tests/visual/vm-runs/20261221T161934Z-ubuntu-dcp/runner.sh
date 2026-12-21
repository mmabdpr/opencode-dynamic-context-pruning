#!/usr/bin/env bash
set -u

RUN_ID="20261221T161934Z-ubuntu-dcp"
SRC="/home/parallels/t0140-src-7db4ce9"
APP="/home/parallels/opencode-app-run5/squashfs-root/usr/bin/opencode"
ART="/home/parallels/t0140-artifacts/7db4ce9caf00e48b3eaa6b8625d1d66dabce90f4/layer-b"
LOGROOT="/home/parallels/t0140-vm-logs-${RUN_ID}"

echo "=== runner start UTC $(date -u +%Y-%m-%dT%H:%M:%SZ) ==="
echo "=== runner source: $0 sha256 $(sha256sum "$0" | awk '{print $1}') ==="

pkill -f '[o]pencode-app-run' 2>/dev/null || true
pkill -f '[o]pencode-cli serve' 2>/dev/null || true
pkill -f '[X]vfb :99' 2>/dev/null || true
sleep 1
rm -rf /tmp/dcp-e2e-home-* /tmp/dcp-e2e-fixture-* /tmp/dcp-e2e-* /tmp/t0140-test-* 2>/dev/null || true
rm -rf "$LOGROOT" "$ART"
mkdir -p "$LOGROOT"

cd "$SRC" || exit 2
echo "=== guest cwd: $(pwd) ==="
echo "=== source HEAD: $(git rev-parse HEAD) ==="

xvfb_pid=""
cleanup() {
    if [ -n "${xvfb_pid:-}" ]; then
        kill "$xvfb_pid" 2>/dev/null || true
        wait "$xvfb_pid" 2>/dev/null || true
        xvfb_pid=""
    fi
}
trap cleanup EXIT

Xvfb :99 -screen 0 1920x1200x24 -nolisten tcp -ac \
    >"$LOGROOT/xvfb.stdout.log" 2>"$LOGROOT/xvfb.stderr.log" &
xvfb_pid=$!
ready=0
for _ in $(seq 1 50); do
    if xdpyinfo -display :99 >/dev/null 2>&1; then
        ready=1
        break
    fi
    sleep 0.2
done
if [ "$ready" -ne 1 ]; then
    echo "Xvfb :99 did not become ready" >&2
    exit 2
fi
# xdpyinfo disconnects and can trigger an X server reset; give Xvfb time to
# settle before starting Desktop so its first xcb_connect succeeds.
sleep 2

env -u WAYLAND_DISPLAY -u XAUTHORITY DISPLAY=:99 \
    DCP_E2E_VM='Parallels Desktop TestVM-Ubuntu26Arm-Clone-dcp' \
    DCP_E2E_OS='Ubuntu 26.04 LTS aarch64 kernel 7.0.0-29-generic' \
    DCP_E2E_DESKTOP='OpenCode Desktop 2.6.4 (opencode-rune 2.6.4 stable) Linux ARM64 AppImage' \
    node scripts/visual/desktop-dcp.e2e.mjs \
    --app "$APP" --plugin "$SRC" --artifacts "$ART" \
    --widths 768,1128 --height 800 --keep
status=$?
echo "=== harness exit status: $status ==="

pkill -f '[o]pencode-app-run5' 2>/dev/null || true
pkill -f '[o]pencode-cli serve' 2>/dev/null || true
sleep 2
cleanup

home=$(ls -td /tmp/dcp-e2e-home-* 2>/dev/null | head -n 1)
final_status=$status
if [ -z "$home" ] || [ ! -f "$home/opencode.log" ]; then
    echo "=== opencode.log missing (profile=${home:-none}) ===" >&2
    final_status=3
else
    cp "$home/opencode.log" "$LOGROOT/opencode.log"
    echo "=== profile: $home ==="
fi

for f in opencode.log xvfb.stdout.log xvfb.stderr.log; do
    path="$LOGROOT/$f"
    if [ -f "$path" ]; then
        bytes=$(wc -c <"$path" | tr -d ' ')
        echo "=== full stream: $path ($bytes bytes) ==="
        cat "$path"
        echo "=== end stream: $path ==="
    else
        echo "=== stream absent: $path ==="
        final_status=3
    fi
done

echo "=== runner finish UTC $(date -u +%Y-%m-%dT%H:%M:%SZ) status $final_status ==="
exit "$final_status"
