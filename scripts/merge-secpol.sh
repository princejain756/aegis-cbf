#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BASE_POLICY=""
IMAGE_DIR=""
OUT_POLICY="$ROOT_DIR/build/qnx/merged.secpol"

usage() {
  cat <<'EOF'
Usage: scripts/merge-secpol.sh [options]

Combines a base QNX 8.0 mkqnximage security policy with qnx/policy/aegis.secpol
into a merged plain-text policy ready for:
  mkqnximage --type=qemu --arch=x86_64 --secpol=secure --policy=<out> --build

Options:
  --base <path>       Path to base QNX secpol text file (from --secpol=open export)
  --image-dir <path>  Optional mkqnximage working dir to search for base secpol.txt
  --out <path>        Output merged policy path (default: build/qnx/merged.secpol)
  -h, --help          Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --base)
      BASE_POLICY="${2:-}"
      shift 2
      ;;
    --image-dir)
      IMAGE_DIR="${2:-}"
      shift 2
      ;;
    --out)
      OUT_POLICY="${2:-}"
      shift 2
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

if [[ -z "$BASE_POLICY" && -n "$IMAGE_DIR" ]]; then
  for cand in \
    "$IMAGE_DIR/local/secpol.txt" \
    "$IMAGE_DIR/secpol.txt" \
    "$IMAGE_DIR/base.secpol"; do
    if [[ -f "$cand" ]]; then
      BASE_POLICY="$cand"
      break
    fi
  done
fi

if [[ -z "$BASE_POLICY" && -n "${QNX_TARGET:-}" ]]; then
  for cand in \
    "$QNX_TARGET/etc/system/config/secpol.txt" \
    "$QNX_TARGET/x86_64/etc/system/config/secpol.txt"; do
    if [[ -f "$cand" ]]; then
      BASE_POLICY="$cand"
      break
    fi
  done
fi

if [[ -z "$BASE_POLICY" || ! -f "$BASE_POLICY" ]]; then
  echo "Error: base QNX QEMU policy text file not found." >&2
  echo "Generate one once from a booted --secpol=open QEMU VM or pass --base <path>." >&2
  echo "Hint: after booting a --secpol=open guest with SSH forwarded on 127.0.0.1:22222, run:" >&2
  echo "  ssh -p 22222 root@127.0.0.1 'cat /dev/secpolgenerate/policy' > /tmp/aegis-qemu/base.secpol" >&2
  exit 1
fi

mkdir -p "$(dirname "$OUT_POLICY")"
AEGIS_FRAGMENT="$ROOT_DIR/qnx/policy/aegis.secpol"

python3 - "$BASE_POLICY" "$AEGIS_FRAGMENT" "$OUT_POLICY" <<'PY'
import sys
from pathlib import Path

base_path, frag_path, out_path = [Path(p) for p in sys.argv[1:4]]
base_lines = base_path.read_text().splitlines()
frag_lines = frag_path.read_text().splitlines()

declared_types = []
seen_types = set()
body_lines = []

for line in base_lines:
    stripped = line.strip()
    if stripped.startswith("type ") and stripped.endswith(";"):
        if stripped not in seen_types:
            seen_types.add(stripped)
            declared_types.append(stripped)
    else:
        body_lines.append(line)

aegis_types = [
    "type aegis_sup_t;",
    "type aegis_drv_t;",
    "type aegis_arb_t;",
    "type aegis_ai_t;",
    "type aegis_net_t;",
    "type aegis_sup_t__aegis_drv_t;",
    "type aegis_sup_t__aegis_arb_t;",
    "type aegis_sup_t__aegis_ai_t;",
    "type aegis_sup_t__aegis_net_t;",
    "type random_t;",
]
for t in aegis_types:
    if t not in seen_types:
        seen_types.add(t)
        declared_types.append(t)

aegis_body = []
for line in frag_lines:
    stripped = line.strip()
    if stripped.startswith("type ") and stripped.endswith(";"):
        continue
    aegis_body.append(line)

derive_block = [
    "",
    "# AEGIS-CBF derived types under aegis_sup_t",
    "derive_type aegis_sup_t aegis_drv_t aegis_sup_t__aegis_drv_t;",
    "derive_type aegis_sup_t aegis_arb_t aegis_sup_t__aegis_arb_t;",
    "derive_type aegis_sup_t aegis_ai_t aegis_sup_t__aegis_ai_t;",
    "derive_type aegis_sup_t aegis_net_t aegis_sup_t__aegis_net_t;",
]

merged = "\n".join(declared_types + [""] + body_lines + [""] + aegis_body + derive_block) + "\n"
out_path.write_text(merged)
print(f"[merge-secpol] Wrote {out_path} ({len(merged.splitlines())} lines)")
PY

if command -v secpolcompile >/dev/null 2>&1; then
  TMP_BIN="$(mktemp /tmp/aegis-secpol-XXXXXX.bin)"
  trap 'rm -f "$TMP_BIN"' EXIT
  secpolcompile -m -o "$TMP_BIN" "$OUT_POLICY"
  echo "[merge-secpol] Verified binary policy compilation cleanly via secpolcompile -m."
fi
