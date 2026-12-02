#!/bin/bash
set -euo pipefail

cd "$(dirname "$0")/../.."
export MEDIFLOW_DATA_DIR="$(mktemp -d /private/tmp/wul-1029-paired-replay.XXXXXX)"
export MEDIFLOW_E2E_DISABLE_LEGACY_COPY=1
export MF_BRIDGE_PORT_FILE="$MEDIFLOW_DATA_DIR/port"

node --import ./scripts/register-strip-types-loader.mjs scripts/native-paired-create-test-server.mjs &
bridge_pid=$!
cleanup() {
    kill "$bridge_pid" 2>/dev/null || true
    wait "$bridge_pid" 2>/dev/null || true
    rm -rf "$MEDIFLOW_DATA_DIR"
}
trap cleanup EXIT

for ((step=0; step<120; step++)); do
    [[ -s "$MF_BRIDGE_PORT_FILE" ]] && break
    kill -0 "$bridge_pid"
    sleep 0.25
done
MF_BRIDGE_PORT="$(cat "$MF_BRIDGE_PORT_FILE")"
export MF_BRIDGE_PORT
swift test --package-path native/MediFlowMac --filter PairedCreateReplayTests
