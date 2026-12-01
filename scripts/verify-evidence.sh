#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

python3 - "$@" <<'PY'
import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile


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


def parse_display_mm(text: str):
    m = re.search(r"([+-]?\d+(?:\.\d+)?)\s*mm", text)
    assert m, f"Could not parse mm measurement from {text!r}"
    val_str = m.group(1)
    decimals = len(val_str.split(".")[1]) if "." in val_str else 0
    tol = 0.55 * (10.0 ** (-decimals))
    return float(val_str), tol


def verify_all(root_dir: str, manifest_rel: str, check_qnx_artifacts: bool, image_dir: str, policy_path: str, strict_preboot_disk: bool) -> dict:
    manifest_path = os.path.join(root_dir, manifest_rel)
    with open(manifest_path, "r", encoding="utf-8") as f:
        manifest = json.load(f)

    checked_public = 0
    for section in ("native_sources_sha256", "build_inputs_sha256"):
        entries = manifest.get(section, {})
        assert entries, f"Missing section {section} in {manifest_rel}"
        for rel_path, expected in entries.items():
            full_path = os.path.join(root_dir, rel_path)
            assert os.path.isfile(full_path), f"Missing file listed in {section}: {rel_path}"
            actual = sha256_file(full_path)
            assert actual == expected, f"SHA-256 mismatch for {rel_path}: actual={actual} expected={expected}"
            checked_public += 1

    shots = manifest.get("screenshots_1440x900", {})
    assert len(shots) == 3, f"Expected 3 screenshots in {manifest_rel}, got {len(shots)}"
    shot_sessions = set()
    for rel_path, meta in shots.items():
        full_path = os.path.join(root_dir, rel_path)
        assert os.path.isfile(full_path), f"Missing screenshot: {rel_path}"
        actual = sha256_file(full_path)
        expected = meta["sha256"]
        assert actual == expected, f"Screenshot SHA-256 mismatch for {rel_path}: actual={actual} expected={expected}"
        shot_sessions.add(norm_session(meta["boot_session"]))
        checked_public += 1

    gate_session = norm_session(manifest.get("qnx_live_gates", {}).get("boot_session", ""))
    assert len(shot_sessions) == 1, f"Screenshots do not share one unified boot_session: {sorted(shot_sessions)}"
    shot_session = next(iter(shot_sessions))
    assert shot_session == gate_session, f"Screenshot boot_session {shot_session} != qnx_live_gates.boot_session {gate_session}"

    snap_rel = manifest.get("unified_telemetry_snapshots_file", "docs/evidence/unified-telemetry-snapshots.json")
    snap_expected_sha = manifest.get("unified_telemetry_snapshots_sha256", "")
    assert snap_expected_sha, "Missing unified_telemetry_snapshots_sha256 in manifest.json"
    snap_path = os.path.join(root_dir, snap_rel)
    assert os.path.isfile(snap_path), f"Missing exported telemetry file: {snap_rel}"
    snap_actual_sha = sha256_file(snap_path)
    assert snap_actual_sha == snap_expected_sha, f"Telemetry snapshot SHA-256 mismatch: actual={snap_actual_sha} expected={snap_expected_sha}"
    checked_public += 1

    with open(snap_path, "r", encoding="utf-8") as f:
        snaps = json.load(f)
    assert norm_session(snaps.get("boot_session", "")) == gate_session, f"Top-level boot_session mismatch in {snap_rel}"

    shot_key_map = {
        "mockups/live_flagship_01_daylight.png": "01_daylight",
        "mockups/live_flagship_02_dark_fault.png": "02_dark_fault",
        "mockups/live_flagship_03_rearm.png": "03_rearm",
    }
    for shot_rel, snap_key in shot_key_map.items():
        meta = shots[shot_rel]
        assert snap_key in snaps and isinstance(snaps[snap_key], dict), f"Missing snapshot {snap_key} in {snap_rel}"
        pkt = snaps[snap_key]
        s_sess = norm_session(pkt.get("boot_session", ""))
        assert s_sess == gate_session, f"Snapshot {snap_key} boot_session {s_sess} != {gate_session}"
        assert "actuated_seq" in meta and isinstance(meta["actuated_seq"], int), f"Missing integer actuated_seq in manifest for {shot_rel}"
        assert pkt.get("last_actuated_seq") == meta["actuated_seq"], (
            f"Exact-frame sequence mismatch for {snap_key}: snapshot={pkt.get('last_actuated_seq')} manifest={meta['actuated_seq']}"
        )

        # Match displayed epoch, driver PID, clearance, CBF margin, and secpol count strictly
        if "HOLD" in meta["epoch"] or "HELD" in meta["epoch"]:
            assert pkt.get("motion_mode") == "MOTION_INHIBITED", f"{snap_key} expected MOTION_INHIBITED, got {pkt.get('motion_mode')}"
            m_ep = re.search(r"E(\d+)\s+HELD\s*·\s*E(\d+)\s+REVOKED", meta["epoch"])
            assert m_ep, f"Unexpected held epoch label {meta['epoch']}"
            assert pkt.get("authority_epoch") == int(m_ep.group(1)), f"{snap_key} epoch mismatch: {pkt.get('authority_epoch')}"
            assert pkt.get("revoked_epoch") == int(m_ep.group(2)), f"{snap_key} revoked_epoch mismatch: {pkt.get('revoked_epoch')}"
            expected_drv = meta["driver_pid_restored"]
        else:
            m_ep = re.search(r"EPOCH\s+(\d+)\s+ACTIVE", meta["epoch"])
            assert m_ep, f"Unexpected active epoch label {meta['epoch']}"
            assert pkt.get("authority_epoch") == int(m_ep.group(1)), f"{snap_key} epoch mismatch: {pkt.get('authority_epoch')}"
            expected_drv = meta.get("driver_pid_restored", meta.get("driver_pid"))
        assert pkt.get("driver_pid") == expected_drv, f"{snap_key} driver_pid {pkt.get('driver_pid')} != {expected_drv}"

        dx_disp, dx_tol = parse_display_mm(meta["clearance_dx"])
        hx_disp, hx_tol = parse_display_mm(meta["margin_hx"])
        assert abs(float(pkt["signed_dist_mm"]) - dx_disp) <= dx_tol, (
            f"{snap_key} d(x) mismatch: packet={pkt['signed_dist_mm']} displayed={dx_disp}"
        )
        assert abs(float(pkt["cbf_h_mm"]) - hx_disp) <= hx_tol, (
            f"{snap_key} h(x) mismatch: packet={pkt['cbf_h_mm']} displayed={hx_disp}"
        )
        if "secpol_denials" in meta:
            assert pkt.get("secpol_denials_count") == meta["secpol_denials"], (
                f"{snap_key} secpol_denials mismatch: packet={pkt.get('secpol_denials_count')} manifest={meta['secpol_denials']}"
            )

    receipt_rel = manifest.get("qnx_build_receipt", {}).get("build_receipt_file", "docs/evidence/qnx-build-receipt.txt")
    receipt_path = os.path.join(root_dir, receipt_rel)
    assert os.path.isfile(receipt_path), f"Missing build receipt: {receipt_rel}"
    with open(receipt_path, "r", encoding="utf-8") as f:
        receipt_txt = f.read()

    # Strictly parse `<64-hex>  <path>` lines rather than scanning unstructured substrings
    receipt_map = {}
    for line in receipt_txt.splitlines():
        m = re.match(r"^([0-9a-f]{64})\s{2}(.+)$", line.strip())
        if m:
            digest, rpath = m.group(1), m.group(2).strip()
            if rpath in receipt_map:
                assert receipt_map[rpath] == digest, f"Conflicting receipt entries for {rpath}"
            receipt_map[rpath] = digest

    receipt_checks = 0
    for group_name, entries in (
        ("native_sources_sha256", manifest.get("native_sources_sha256", {})),
        ("build_inputs_sha256", manifest.get("build_inputs_sha256", {})),
        ("artifacts_sha256", manifest.get("artifacts_sha256", {})),
        ("pre_boot_disk_artifacts_sha256", manifest.get("pre_boot_disk_artifacts_sha256", {})),
        ("qnx_build_receipt.host_image_inputs_sha256", manifest.get("qnx_build_receipt", {}).get("host_image_inputs_sha256", {})),
    ):
        for key, expected_digest in entries.items():
            if key == "note":
                continue
            matches = [rp for rp in receipt_map if rp == key or rp.endswith("/" + key)]
            assert len(matches) == 1, f"Receipt path binding ambiguous or missing for {group_name}[{key}]: matches={matches}"
            actual_digest = receipt_map[matches[0]]
            assert actual_digest == expected_digest, (
                f"Receipt digest mismatch for {group_name}[{key}] ({matches[0]}): receipt={actual_digest} manifest={expected_digest}"
            )
            receipt_checks += 1
    assert f"# unified_boot_session: {gate_session}" in receipt_txt, f"Unified boot_session {gate_session} header missing in {receipt_rel}"

    for doc_rel in ("docs/evidence/native-qnx-gates.txt", "docs/qnx-evidence.md"):
        doc_path = os.path.join(root_dir, doc_rel)
        assert os.path.isfile(doc_path), f"Missing provenance document: {doc_rel}"
        with open(doc_path, "r", encoding="utf-8") as f:
            txt = f.read()
        assert gate_session in txt, f"Unified boot_session {gate_session} missing from {doc_rel}"

    native_commit = manifest.get("qnx_build_receipt", {}).get("native_sources_commit", "")
    assert native_commit, "Missing qnx_build_receipt.native_sources_commit"
    if os.path.isdir(os.path.join(root_dir, ".git")):
        has_commit = subprocess.run(
            ["git", "-C", root_dir, "cat-file", "-e", f"{native_commit}^{{commit}}"],
            capture_output=True,
        ).returncode == 0
        if has_commit:
            diff_out = subprocess.check_output(
                ["git", "-C", root_dir, "diff", "--name-only", f"{native_commit}..HEAD"],
                text=True,
            ).splitlines()
            pinned_keys = set(manifest["native_sources_sha256"].keys()) | set(manifest["build_inputs_sha256"].keys())
            overlap = sorted(pinned_keys.intersection(diff_out))
            assert not overlap, f"Pinned native/build files changed after native_sources_commit {native_commit}: {overlap}"

    checked_qnx_files = 0
    if check_qnx_artifacts:
        for rel_art, expected_digest in manifest.get("artifacts_sha256", {}).items():
            if rel_art.startswith("qemu-vm/"):
                assert image_dir, f"Missing --image-dir for {rel_art}"
                local_art = os.path.join(image_dir, rel_art[len("qemu-vm/"):])
            else:
                local_art = os.path.join(root_dir, rel_art)
            assert os.path.isfile(local_art), f"Missing local QNX artifact: {local_art}"
            actual = sha256_file(local_art)
            assert actual == expected_digest, f"Local QNX artifact mismatch for {local_art}: actual={actual} expected={expected_digest}"
            checked_qnx_files += 1

        host_inputs = manifest.get("qnx_build_receipt", {}).get("host_image_inputs_sha256", {})
        for key, expected_digest in host_inputs.items():
            if key == "merged.secpol":
                assert policy_path, "Missing --policy for merged.secpol"
                local_in = policy_path
            elif key.startswith("qemu-vm/"):
                assert image_dir, f"Missing --image-dir for {key}"
                local_in = os.path.join(image_dir, key[len("qemu-vm/"):])
            else:
                local_in = os.path.join(root_dir, key)
            assert os.path.isfile(local_in), f"Missing local QNX host image input: {local_in}"
            actual = sha256_file(local_in)
            assert actual == expected_digest, f"Local QNX image input mismatch for {local_in}: actual={actual} expected={expected_digest}"
            checked_qnx_files += 1

        if strict_preboot_disk:
            for key, expected_digest in manifest.get("pre_boot_disk_artifacts_sha256", {}).items():
                if key == "note":
                    continue
                assert image_dir and key.startswith("qemu-vm/"), f"Cannot locate pre-boot disk artifact {key}"
                local_disk = os.path.join(image_dir, key[len("qemu-vm/"):])
                assert os.path.isfile(local_disk), f"Missing pre-boot disk artifact: {local_disk}"
                actual = sha256_file(local_disk)
                assert actual == expected_digest, f"Pre-boot disk mismatch for {local_disk}: actual={actual} expected={expected_digest}"
                checked_qnx_files += 1

    return {
        "checked_public": checked_public,
        "receipt_checks": receipt_checks,
        "checked_qnx_files": checked_qnx_files,
        "boot_session": gate_session,
    }


def run_self_test(root_dir: str, manifest_rel: str) -> None:
    with tempfile.TemporaryDirectory() as tmp:
        # Copy only needed files (no .git needed)
        with open(os.path.join(root_dir, manifest_rel), "r", encoding="utf-8") as f:
            manifest = json.load(f)
        needed = (
            list(manifest["native_sources_sha256"].keys())
            + list(manifest["build_inputs_sha256"].keys())
            + list(manifest["screenshots_1440x900"].keys())
            + [
                manifest_rel,
                manifest.get("unified_telemetry_snapshots_file", "docs/evidence/unified-telemetry-snapshots.json"),
                manifest.get("qnx_build_receipt", {}).get("build_receipt_file", "docs/evidence/qnx-build-receipt.txt"),
                "docs/evidence/native-qnx-gates.txt",
                "docs/qnx-evidence.md",
            ]
        )
        for rel in set(needed):
            src = os.path.join(root_dir, rel)
            dst = os.path.join(tmp, rel)
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            shutil.copy2(src, dst)

        # Baseline must pass inside clean isolated copy
        verify_all(tmp, manifest_rel, False, "", "", False)

        # Case 1: Swapped receipt filename->digest mapping (substring occurrence unchanged, binding broken)
        def m_swap_receipt(d: str) -> None:
            rp = os.path.join(d, manifest.get("qnx_build_receipt", {}).get("build_receipt_file", "docs/evidence/qnx-build-receipt.txt"))
            lines = open(rp, "r", encoding="utf-8").read().splitlines()
            h_idxs = [i for i, l in enumerate(lines) if re.match(r"^[0-9a-f]{64}\s{2}", l)]
            assert len(h_idxs) >= 2
            d0, p0 = lines[h_idxs[0]].split("  ", 1)
            d1, p1 = lines[h_idxs[1]].split("  ", 1)
            lines[h_idxs[0]] = f"{d1}  {p0}"
            lines[h_idxs[1]] = f"{d0}  {p1}"
            open(rp, "w", encoding="utf-8").write("\n".join(lines) + "\n")

        # Case 2: +1 off-by-one actuated sequence in telemetry snapshot
        def m_off_by_one_seq(d: str) -> None:
            sp = os.path.join(d, manifest.get("unified_telemetry_snapshots_file", "docs/evidence/unified-telemetry-snapshots.json"))
            data = json.load(open(sp, "r", encoding="utf-8"))
            data["01_daylight"]["last_actuated_seq"] = int(data["01_daylight"]["last_actuated_seq"]) + 1
            open(sp, "w", encoding="utf-8").write(json.dumps(data, indent=2))
            mp = os.path.join(d, manifest_rel)
            mdata = json.load(open(mp, "r", encoding="utf-8"))
            mdata["unified_telemetry_snapshots_sha256"] = sha256_file(sp)
            open(mp, "w", encoding="utf-8").write(json.dumps(mdata, indent=2))

        # Case 3: Altered boot_session inside one snapshot
        def m_bad_session(d: str) -> None:
            sp = os.path.join(d, manifest.get("unified_telemetry_snapshots_file", "docs/evidence/unified-telemetry-snapshots.json"))
            data = json.load(open(sp, "r", encoding="utf-8"))
            data["03_rearm"]["boot_session"] = "0xDEADBEEF1234"
            open(sp, "w", encoding="utf-8").write(json.dumps(data, indent=2))
            mp = os.path.join(d, manifest_rel)
            mdata = json.load(open(mp, "r", encoding="utf-8"))
            mdata["unified_telemetry_snapshots_sha256"] = sha256_file(sp)
            open(mp, "w", encoding="utf-8").write(json.dumps(mdata, indent=2))

        # Case 4: Tampered manifest source digest
        def m_bad_source_hash(d: str) -> None:
            mp = os.path.join(d, manifest_rel)
            mdata = json.load(open(mp, "r", encoding="utf-8"))
            mdata["native_sources_sha256"]["src/safety_arbiter/main.c"] = "0" * 64
            open(mp, "w", encoding="utf-8").write(json.dumps(mdata, indent=2))

        # Clean copy subdirectory isolation for self-test
        for case_name, fn in (
            ("case_1", m_swap_receipt),
            ("case_2", m_off_by_one_seq),
            ("case_3", m_bad_session),
            ("case_4", m_bad_source_hash),
        ):
            case_dir = os.path.join(tmp, case_name)
            for rel in set(needed):
                src = os.path.join(tmp, rel)
                dst = os.path.join(case_dir, rel)
                os.makedirs(os.path.dirname(dst), exist_ok=True)
                shutil.copy2(src, dst)
            fn(case_dir)
            threw = False
            try:
                verify_all(case_dir, manifest_rel, False, "", "", False)
            except AssertionError:
                threw = True
            assert threw, f"Self-test failed to reject tampered case: {case_name}"


parser = argparse.ArgumentParser(description="Verify AEGIS-CBF cryptographic evidence chain and provenance.")
parser.add_argument("--manifest", default="docs/evidence/manifest.json")
parser.add_argument("--qnx-artifacts", action="store_true", help="Also verify local QNX ELF binaries, IFS, and host image inputs against manifest.json")
parser.add_argument("--image-dir", default="", help="Path to local QNX QEMU staging directory (contains output/ifs.bin, local/options, etc.)")
parser.add_argument("--policy", default="", help="Path to merged QNX secpol file (merged.secpol)")
parser.add_argument("--strict-preboot-disk", action="store_true", help="Also verify unbooted disk-qemu and disk-qemu.vmdk digests")
parser.add_argument("--self-test", action="store_true", help="Run negative tamper-rejection suite against an isolated copy")
args = parser.parse_args()

root = os.getcwd()
if args.self_test:
    run_self_test(root, args.manifest)
    print("[PASS] verify-evidence --self-test: 4/4 negative tamper tests rejected fail-closed")
else:
    res = verify_all(
        root,
        args.manifest,
        args.qnx_artifacts,
        args.image_dir,
        args.policy,
        args.strict_preboot_disk,
    )
    extra = f" + {res['checked_qnx_files']}/{res['checked_qnx_files']} local QNX build artifacts" if res["checked_qnx_files"] else ""
    print(
        f"[PASS] verify-evidence: {res['checked_public']}/{res['checked_public']} public SHA-256 + "
        f"{res['receipt_checks']}/{res['receipt_checks']} receipt path->digest bindings + "
        f"3 exact-frame telemetry snapshots{extra} matched unified boot_session={res['boot_session']}"
    )
PY
