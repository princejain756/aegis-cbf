#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
IMAGE_DIR=""
SKIP_HOST_TEST=0

usage() {
  cat <<'EOF'
Usage: scripts/build-qnx.sh [options]

Cross-compiles AEGIS-CBF binaries and secpol policy for QNX Neutrino RTOS 8.0 (x86_64).

Options:
  --image-dir <path>   Copy built binaries into <path>/local/files/system/bin/ and secpol into <path>/
  --skip-host-test     Skip host C11 invariant test suite before QNX cross-compile
  -h, --help           Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --image-dir)
      IMAGE_DIR="${2:-}"
      [[ -n "$IMAGE_DIR" ]] || { echo "Error: --image-dir requires a path" >&2; exit 2; }
      shift 2
      ;;
    --skip-host-test)
      SKIP_HOST_TEST=1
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

if [[ -z "${QNX_HOST:-}" || -z "${QNX_TARGET:-}" ]]; then
  echo "Error: QNX SDP 8.0 environment is not sourced (\$QNX_HOST / \$QNX_TARGET unset)." >&2
  echo "Run: source ~/qnx800/qnxsdp-env.sh" >&2
  exit 1
fi

for tool in qcc secpolcompile; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "Error: required QNX toolchain binary '$tool' not found in PATH." >&2
    exit 1
  fi
done

cd "$ROOT_DIR"

if [[ "$SKIP_HOST_TEST" -eq 0 ]]; then
  echo "[build-qnx] Running C11 host invariant suite..."
  make host-test
fi

echo "[build-qnx] Compiling QNX 8.0 security policy (secpolcompile -m)..."
make secpol

echo "[build-qnx] Cross-compiling QNX 8.0 x86_64 ELF targets..."
make qnx

echo "[build-qnx] Built QNX artifacts:"
for bin in aegis.secpol.bin drv_pci_stage safety_arbiter ai_planner supervisor_d telemetry_gw; do
  path="$ROOT_DIR/build/qnx/$bin"
  if [[ ! -f "$path" ]]; then
    echo "Error: missing expected artifact $path" >&2
    exit 1
  fi
  ls -lh "$path"
done

if [[ -n "$IMAGE_DIR" ]]; then
  mkdir -p "$IMAGE_DIR/local/files/system/bin"
  for bin in drv_pci_stage safety_arbiter ai_planner supervisor_d telemetry_gw; do
    cp -f "$ROOT_DIR/build/qnx/$bin" "$IMAGE_DIR/local/files/system/bin/$bin"
    chmod 0755 "$IMAGE_DIR/local/files/system/bin/$bin"
  done
  cp -f "$ROOT_DIR/qnx/policy/aegis.secpol" "$IMAGE_DIR/aegis.secpol"
  echo "[build-qnx] Staged binaries into $IMAGE_DIR/local/files/system/bin/."
  echo "[build-qnx] Merge your base QEMU policy and rebuild the QEMU image:"
  echo "  ./scripts/merge-secpol.sh --base /path/to/base.secpol --out $IMAGE_DIR/merged.secpol"
  echo "  (cd $IMAGE_DIR && mkqnximage --type=qemu --arch=x86_64 --secpol=secure --policy=$IMAGE_DIR/merged.secpol --build)"
fi
