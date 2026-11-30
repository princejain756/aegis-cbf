#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
QNX_IMAGE_DIR="${QNX_IMAGE_DIR:-$ROOT_DIR/qemu-vm/output}"
AEGIS_TELEMETRY_PORT="${AEGIS_TELEMETRY_PORT:-28080}"
AEGIS_SERIAL_PORT="${AEGIS_SERIAL_PORT:-22223}"
QEMU_MEM="${QEMU_MEM:-1G}"
QEMU_SMP="${QEMU_SMP:-2}"
BACKGROUND=0
STDOUT_LOG="${AEGIS_QEMU_LOG:-/tmp/aegis_qemu_stdout.log}"

usage() {
  cat <<'EOF'
Usage: scripts/run-qemu.sh [options]

Boots a QNX Neutrino RTOS 8.0 x86_64 QEMU target with virtio-net-pci,
PCI EDU hardware (-device edu), virtio-rng-pci, TCP serial console, and
host port forwarding for NDJSON telemetry.

Options:
  --background         Detach QEMU in background via setsid/nohup
  -h, --help           Show this help message

Environment variables:
  QNX_IMAGE_DIR         Directory containing ifs.bin and disk-qemu.vmdk (default: ./qemu-vm/output)
  AEGIS_TELEMETRY_PORT  Host port mapped to guest TCP :8080 (default: 28080)
  AEGIS_SERIAL_PORT     Host TCP serial console port (default: 22223)
  QEMU_MEM              Guest RAM size (default: 1G)
  QEMU_SMP              Guest vCPU count (default: 2)
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --background)
      BACKGROUND=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if ! command -v qemu-system-x86_64 >/dev/null 2>&1; then
  echo "Error: qemu-system-x86_64 not found in PATH." >&2
  exit 1
fi

IFS_BIN="$QNX_IMAGE_DIR/ifs.bin"
DISK_IMG="$QNX_IMAGE_DIR/disk-qemu.vmdk"

if [[ ! -f "$IFS_BIN" || ! -f "$DISK_IMG" ]]; then
  echo "Error: expected ifs.bin and disk-qemu.vmdk inside QNX_IMAGE_DIR='$QNX_IMAGE_DIR'." >&2
  exit 1
fi

QEMU_CMD=(
  qemu-system-x86_64
  --cpu max
  -smp "$QEMU_SMP"
  -m "$QEMU_MEM"
  -kernel "$IFS_BIN"
  -drive "file=$DISK_IMG,if=ide,id=drv0"
  -netdev "user,id=n0,hostfwd=tcp:127.0.0.1:${AEGIS_TELEMETRY_PORT}-:8080"
  -device "virtio-net-pci,netdev=n0,mac=52:54:00:9f:5f:13"
  -device edu
  -object rng-random,filename=/dev/urandom,id=rng0
  -device virtio-rng-pci,rng=rng0
  -display none
  -serial "tcp:127.0.0.1:${AEGIS_SERIAL_PORT},server,nowait"
)

echo "[run-qemu] Image dir: $QNX_IMAGE_DIR"
echo "[run-qemu] Serial console: 127.0.0.1:${AEGIS_SERIAL_PORT}"
echo "[run-qemu] Telemetry forward: 127.0.0.1:${AEGIS_TELEMETRY_PORT} -> guest :8080"

if [[ "$BACKGROUND" -eq 1 ]]; then
  nohup "${QEMU_CMD[@]}" > "$STDOUT_LOG" 2>&1 < /dev/null &
  QEMU_PID=$!
  echo "[run-qemu] Started QEMU PID $QEMU_PID (log: $STDOUT_LOG)"
else
  exec "${QEMU_CMD[@]}"
fi
