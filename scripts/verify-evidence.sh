#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

python3 - <<'PY'
import hashlib
import json
import os
import subprocess

with open("docs/evidence/manifest.json", "r", encoding="utf-8") as f:
    manifest = json.load(f)


def sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            chunk = f.read(65536)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def norm_session(val) -> str:
    if isinstance(val, int):
        return f"0x{val:X}"
    if isinstance(val, str):
        s = val.strip()
        if s.lower().startswith("0x"):
            return "0x" + s[2:].upper()
        if s.isdigit():
            return f"0x{int(s):X}"
    raise AssertionError(f"Invalid boot_session value: {val!r}")


checked = 0
for section in ("native_sources_sha256", "build_inputs_sha256"):
    entries = manifest.get(section, {})
    assert entries, f"Missing section {section} in manifest.json"
    for rel_path, expected in entries.items():
        assert os.path.isfile(rel_path), f"Missing file listed in {section}: {rel_path}"
        actual = sha256_file(rel_path)
        assert actual == expected, f"SHA-256 mismatch for {rel_path}: actual={actual} expected={expected}"
        checked += 1

shots = manifest.get("screenshots_1440x900", {})
assert len(shots) == 3, f"Expected 3 screenshots in manifest.json, got {len(shots)}"
shot_sessions = set()
for rel_path, meta in shots.items():
    assert os.path.isfile(rel_path), f"Missing screenshot: {rel_path}"
    actual = sha256_file(rel_path)
    expected = meta["sha256"]
    assert actual == expected, f"Screenshot SHA-256 mismatch for {rel_path}: actual={actual} expected={expected}"
    shot_sessions.add(norm_session(meta["boot_session"]))
    checked += 1

gate_session = norm_session(manifest.get("qnx_live_gates", {}).get("boot_session", ""))
assert len(shot_sessions) == 1, f"Screenshots do not share one unified boot_session: {sorted(shot_sessions)}"
shot_session = next(iter(shot_sessions))
assert shot_session == gate_session, f"Screenshot boot_session {shot_session} != qnx_live_gates.boot_session {gate_session}"

snap_rel = manifest.get("unified_telemetry_snapshots_file", "docs/evidence/unified-telemetry-snapshots.json")
snap_expected_sha = manifest.get("unified_telemetry_snapshots_sha256", "")
assert snap_expected_sha, "Missing unified_telemetry_snapshots_sha256 in manifest.json"
assert os.path.isfile(snap_rel), f"Missing exported telemetry file: {snap_rel}"
snap_actual_sha = sha256_file(snap_rel)
assert snap_actual_sha == snap_expected_sha, f"Telemetry snapshot SHA-256 mismatch: actual={snap_actual_sha} expected={snap_expected_sha}"
checked += 1

with open(snap_rel, "r", encoding="utf-8") as f:
    snaps = json.load(f)
assert norm_session(snaps.get("boot_session", "")) == gate_session, f"Top-level boot_session mismatch in {snap_rel}"
for snap_key in ("01_daylight", "02_dark_fault", "03_rearm"):
    assert snap_key in snaps and isinstance(snaps[snap_key], dict), f"Missing snapshot {snap_key} in {snap_rel}"
    s_sess = norm_session(snaps[snap_key].get("boot_session", ""))
    assert s_sess == gate_session, f"Snapshot {snap_key} boot_session {s_sess} != {gate_session}"

receipt_rel = manifest.get("qnx_build_receipt", {}).get("build_receipt_file", "docs/evidence/qnx-build-receipt.txt")
assert os.path.isfile(receipt_rel), f"Missing build receipt: {receipt_rel}"
with open(receipt_rel, "r", encoding="utf-8") as f:
    receipt_txt = f.read()

receipt_checks = 0
for group_name, entries in (
    ("native_sources_sha256", manifest.get("native_sources_sha256", {})),
    ("build_inputs_sha256", manifest.get("build_inputs_sha256", {})),
    ("artifacts_sha256", manifest.get("artifacts_sha256", {})),
    ("pre_boot_disk_artifacts_sha256", manifest.get("pre_boot_disk_artifacts_sha256", {})),
    ("qnx_build_receipt.host_image_inputs_sha256", manifest.get("qnx_build_receipt", {}).get("host_image_inputs_sha256", {})),
):
    for key, val in entries.items():
        if key == "note":
            continue
        assert val in receipt_txt, f"Missing {group_name}[{key}] digest {val} in {receipt_rel}"
        receipt_checks += 1
assert gate_session in receipt_txt, f"Unified boot_session {gate_session} missing from {receipt_rel}"

for doc_path in ("docs/evidence/native-qnx-gates.txt", "docs/qnx-evidence.md"):
    assert os.path.isfile(doc_path), f"Missing provenance document: {doc_path}"
    with open(doc_path, "r", encoding="utf-8") as f:
        txt = f.read()
    assert gate_session in txt, f"Unified boot_session {gate_session} missing from {doc_path}"

native_commit = manifest.get("qnx_build_receipt", {}).get("native_sources_commit", "")
assert native_commit, "Missing qnx_build_receipt.native_sources_commit"
if os.path.isdir(".git"):
    has_commit = subprocess.run(["git", "cat-file", "-e", f"{native_commit}^{{commit}}"], capture_output=True).returncode == 0
    if has_commit:
        diff_out = subprocess.check_output(
            ["git", "diff", "--name-only", f"{native_commit}..HEAD"],
            text=True,
        ).splitlines()
        native_keys = set(manifest["native_sources_sha256"].keys())
        overlap = sorted(native_keys.intersection(diff_out))
        assert not overlap, f"Native sources changed after native_sources_commit {native_commit}: {overlap}"

print(
    f"[PASS] verify-evidence: {checked}/{checked} public SHA-256 + {receipt_checks}/{receipt_checks} receipt digests + 3 telemetry snapshots matched unified boot_session={gate_session}"
)
PY
