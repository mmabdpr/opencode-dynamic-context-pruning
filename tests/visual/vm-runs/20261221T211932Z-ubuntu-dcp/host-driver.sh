#!/usr/bin/env bash
set -u
TMP=/private/var/folders/yv/cq6fm3ys5591fcp3gdynxrl00000gn/T
REPO=/Users/mm/p/opencode-dynamic-context-pruning/.fleet/worktrees/T-0142
RUN_ID=20261221T211932Z-ubuntu-dcp
RUN_DIR="$REPO/tests/visual/vm-runs/$RUN_ID"
KEY="$TMP/t0142-vm-key"
HELPER="$TMP/dcp-vm-log.mjs"
HEAD=$(git -C "$REPO" rev-parse HEAD)
TAR="$TMP/t0142-src-$RUN_ID.tgz"
GUEST_SCRIPT="$RUN_DIR/guest/run.mjs"
REMOTE_SCRIPT="/home/parallels/t0142-guest-run-$RUN_ID.mjs"
REMOTE_TAR="/home/parallels/t0142-src-$RUN_ID.tgz"
SSH_OPTS=(-i "$KEY" -o IdentitiesOnly=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR)
VM=TestVM-Ubuntu26Arm-Clone-dcp
VM_DISPLAY='Parallels Desktop TestVM-Ubuntu26Arm-Clone-dcp'

log_vm() {
    local inner="$1"
    shift
    node "$HELPER" --run-dir "$RUN_DIR" --run-id "$RUN_ID" --vm "$VM" --task T-0142 --commit "$HEAD" --cwd "$REPO" --inner "$inner" -- "$@"
}

mkdir -p "$RUN_DIR"
printf '%s\n' "$HEAD" >"$RUN_DIR/source-head.txt"
echo "RUN_ID=$RUN_ID HEAD=$HEAD"
if ! git -C "$REPO" diff --quiet HEAD -- || ! git -C "$REPO" diff --cached --quiet HEAD --; then
    echo "WORKTREE_NOT_CLEAN"
    exit 1
fi
echo "TRACKED_WORKTREE_CLEAN"

log_vm vm-status /usr/local/bin/prlctl list --info --json "$VM" >"$TMP/t0142-vm-status-$RUN_ID.out" || exit 1
echo "VM_STATUS_OK"

tar --exclude=node_modules --exclude=.git --exclude=dist --exclude=coverage --exclude=tests/visual/artifacts --exclude=tests/visual/vm-runs -czf "$TAR" -C "$REPO" .
TAR_SHA=$(shasum -a 256 "$TAR" | awk '{print $1}')
printf '%s  %s\n' "$TAR_SHA" "t0142-src-$RUN_ID.tgz" >"$RUN_DIR/source-tar.sha256"
echo "SRC_TAR_BYTES=$(stat -f%z "$TAR") SRC_TAR_SHA256=$TAR_SHA"

log_vm scp-guest-script scp "${SSH_OPTS[@]}" "$GUEST_SCRIPT" "parallels@10.211.55.13:$REMOTE_SCRIPT" || exit 1
log_vm scp-src-tar scp "${SSH_OPTS[@]}" "$TAR" "parallels@10.211.55.13:$REMOTE_TAR" || exit 1

capture_rc=0
node "$HELPER" --run-dir "$RUN_DIR" --run-id "$RUN_ID" --vm "$VM" --task T-0142 --commit "$HEAD" --cwd "$REPO" --inner vm-capture --timeout-ms 720000 -- ssh "${SSH_OPTS[@]}" parallels@10.211.55.13 "env RUN_ID=$RUN_ID TASK=T-0142 COMMIT=$HEAD VM_NAME='$VM_DISPLAY' node $REMOTE_SCRIPT" >"$TMP/t0142-vm-capture-$RUN_ID.out" 2>&1 || capture_rc=$?
echo "VM_CAPTURE_RC=$capture_rc"

trace_rc=0
log_vm scp-guest-trace scp -r "${SSH_OPTS[@]}" "parallels@10.211.55.13:/home/parallels/t0142-guest-trace-$RUN_ID" "$RUN_DIR/guest-trace" || trace_rc=$?
echo "SCP_GUEST_TRACE_RC=$trace_rc"

mkdir -p "$REPO/tests/visual/artifacts/$HEAD"
artifacts_rc=0
log_vm scp-artifacts scp -r "${SSH_OPTS[@]}" "parallels@10.211.55.13:/home/parallels/t0142-artifacts/$HEAD/layer-b" "$REPO/tests/visual/artifacts/$HEAD/" || artifacts_rc=$?
echo "SCP_ARTIFACTS_RC=$artifacts_rc"

PNGS=$(find "$REPO/tests/visual/artifacts/$HEAD/layer-b" -name '*.png' 2>/dev/null | wc -l | tr -d ' ')
TREES=$(find "$REPO/tests/visual/artifacts/$HEAD/layer-b" -name '*.tree.json' 2>/dev/null | wc -l | tr -d ' ')
MANIFEST=no
if [ -f "$REPO/tests/visual/artifacts/$HEAD/layer-b/manifest.json" ]; then MANIFEST=yes; fi
echo "CAPTURE_ARTIFACTS png=$PNGS tree=$TREES manifest=$MANIFEST"

if [ -f "$TMP/t0142-vm-capture-$RUN_ID.out" ]; then
    tail -40 "$TMP/t0142-vm-capture-$RUN_ID.out" | cut -c1-1200
fi

if [ "$capture_rc" -ne 0 ]; then exit "$capture_rc"; fi
if [ "$trace_rc" -ne 0 ]; then exit "$trace_rc"; fi
if [ "$artifacts_rc" -ne 0 ]; then exit "$artifacts_rc"; fi
if [ "$MANIFEST" != yes ]; then exit 1; fi
