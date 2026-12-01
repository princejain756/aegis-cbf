#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

python3 - "$@" <<'PY'
import argparse
from decimal import Decimal, ROUND_HALF_UP
import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile

EXPECTED_NATIVE_SOURCES = {
    "include/aegis_protocol.h",
    "include/authority_fsm.h",
    "include/cbf_math.h",
    "include/trained_policy_weights.h",
    "src/common/authority_fsm.c",
    "src/common/cbf_math.c",
    "src/drv_pci_stage/main.c",
    "src/safety_arbiter/main.c",
    "src/ai_planner/main.c",
    "src/supervisor_d/main.c",
    "src/telemetry_gw/main.c",
    "qnx/policy/aegis.secpol",
}

EXPECTED_BUILD_INPUTS = {
    "Makefile",
    "scripts/build-qnx.sh",
    "scripts/merge-secpol.sh",
    "scripts/run-qemu.sh",
    "scripts/verify-gates.sh",
    "scripts/verify-evidence.sh",
    "scripts/capture-evidence.mjs",
    "tests/unit/test_invariants.c",
}

EXPECTED_QNX_ARTIFACTS = {
    "build/qnx/supervisor_d",
    "build/qnx/drv_pci_stage",
    "build/qnx/safety_arbiter",
    "build/qnx/ai_planner",
    "build/qnx/telemetry_gw",
    "build/qnx/aegis.secpol.bin",
    "qemu-vm/output/ifs.bin",
}

EXPECTED_PREBOOT_DISKS = {
    "qemu-vm/output/disk-qemu.vmdk",
    "qemu-vm/output/disk-qemu",
}

EXPECTED_HOST_IMAGE_INPUTS = {
    "merged.secpol",
    "qemu-vm/local/options",
    "qemu-vm/output/build/secpol.bin",
}

EXPECTED_SCREENSHOTS = {
    "mockups/live_flagship_01_daylight.png": "01_daylight",
    "mockups/live_flagship_02_dark_fault.png": "02_dark_fault",
    "mockups/live_flagship_03_rearm.png": "03_rearm",
}

EXPECTED_GATES = ["Gate 1", "Gate 2", "Gate 3", "Gate 4", "Gate 4b", "Gate 5", "Gate 5b"]

EXPECTED_PUBLIC_TOTAL = 27
EXPECTED_RECEIPT_TOTAL = 32
EXPECTED_SNAPSHOT_TOTAL = 3
EXPECTED_GATES_TOTAL = 7
EXPECTED_QNX_LOCAL_BASE = 10
EXPECTED_QNX_LOCAL_STRICT = 12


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


def format_clearance_mm(val) -> str:
    d = Decimal(str(val))
    fmt = Decimal("0.001") if abs(d - Decimal("2.0")) < Decimal("0.05") else Decimal("0.01")
    return f"{d.quantize(fmt, rounding=ROUND_HALF_UP)} mm"


def format_margin_mm(val) -> str:
    h = Decimal(str(val))
    if h == 0:
        return "+0.00 mm"
    ah = abs(h)
    fmt = Decimal("0.001") if ah < Decimal("0.05") else Decimal("0.01")
    sign = "-" if h < 0 else "+"
    return f"{sign}{ah.quantize(fmt, rounding=ROUND_HALF_UP)} mm"


def expected_witness_pill(pkt: dict) -> str:
    shaft = float(pkt["shaft_clearance_mm"])
    tip = float(pkt["tip_clearance_mm"])
    prefix = "Shaft d" if (shaft + 0.005 < tip) else "Tip d"
    return f"{prefix}(x): {format_clearance_mm(pkt['signed_dist_mm'])}"


def expected_header_epoch(pkt: dict) -> str:
    auth_ep = pkt["authority_epoch"]
    rev_ep = pkt["revoked_epoch"]
    if pkt["motion_mode"] == "MOTION_INHIBITED":
        return f"E{auth_ep} HELD \u00b7 E{rev_ep} REVOKED" if rev_ep > 0 else f"E{auth_ep} HELD"
    return f"EPOCH {auth_ep} ACTIVE"


def verify_all(
    root_dir: str,
    manifest_rel: str,
    check_qnx_artifacts: bool,
    image_dir: str,
    policy_path: str,
    strict_preboot_disk: bool,
    require_git: bool = True,
) -> dict:
    manifest_path = os.path.join(root_dir, manifest_rel)
    with open(manifest_path, "r", encoding="utf-8") as f:
        manifest = json.load(f)

    # 1. Fixed key-set coverage & SHA-256 verification for public files
    checked_public = 0
    for section, expected_keys in (
        ("native_sources_sha256", EXPECTED_NATIVE_SOURCES),
        ("build_inputs_sha256", EXPECTED_BUILD_INPUTS),
    ):
        entries = manifest.get(section, {})
        assert isinstance(entries, dict) and set(entries.keys()) == expected_keys, (
            f"Exact key-set mismatch in {section}: missing={sorted(expected_keys - set(entries.keys()))} "
            f"extra={sorted(set(entries.keys()) - expected_keys)}"
        )
        for rel_path, expected in entries.items():
            full_path = os.path.join(root_dir, rel_path)
            assert os.path.isfile(full_path), f"Missing file listed in {section}: {rel_path}"
            actual = sha256_file(full_path)
            assert actual == expected, f"SHA-256 mismatch for {rel_path}: actual={actual} expected={expected}"
            checked_public += 1

    artifacts_entries = manifest.get("artifacts_sha256", {})
    assert isinstance(artifacts_entries, dict) and set(artifacts_entries.keys()) == EXPECTED_QNX_ARTIFACTS, (
        f"Exact key-set mismatch in artifacts_sha256: {sorted(artifacts_entries.keys())}"
    )

    preboot_entries = manifest.get("pre_boot_disk_artifacts_sha256", {})
    preboot_keys = {k for k in preboot_entries.keys() if k != "note"}
    assert preboot_keys == EXPECTED_PREBOOT_DISKS, (
        f"Exact key-set mismatch in pre_boot_disk_artifacts_sha256: {sorted(preboot_keys)}"
    )

    host_in_entries = manifest.get("qnx_build_receipt", {}).get("host_image_inputs_sha256", {})
    assert isinstance(host_in_entries, dict) and set(host_in_entries.keys()) == EXPECTED_HOST_IMAGE_INPUTS, (
        f"Exact key-set mismatch in host_image_inputs_sha256: {sorted(host_in_entries.keys())}"
    )

    shots = manifest.get("screenshots_1440x900", {})
    assert isinstance(shots, dict) and set(shots.keys()) == set(EXPECTED_SCREENSHOTS.keys()), (
        f"Exact key-set mismatch in screenshots_1440x900: {sorted(shots.keys())}"
    )
    shot_sessions = set()
    for rel_path, meta in shots.items():
        full_path = os.path.join(root_dir, rel_path)
        assert os.path.isfile(full_path), f"Missing screenshot: {rel_path}"
        actual = sha256_file(full_path)
        expected = meta["sha256"]
        assert actual == expected, f"Screenshot SHA-256 mismatch for {rel_path}: actual={actual} expected={expected}"
        shot_sessions.add(norm_session(meta["boot_session"]))
        checked_public += 1

    gates_meta = manifest.get("qnx_live_gates", {})
    gate_session = norm_session(gates_meta.get("boot_session", ""))
    assert len(shot_sessions) == 1, f"Screenshots do not share one unified boot_session: {sorted(shot_sessions)}"
    assert next(iter(shot_sessions)) == gate_session, (
        f"Screenshot boot_session {next(iter(shot_sessions))} != qnx_live_gates.boot_session {gate_session}"
    )
    assert gates_meta.get("gates_passed") == EXPECTED_GATES, (
        f"gates_passed mismatch: {gates_meta.get('gates_passed')}"
    )

    # 2. Exported telemetry snapshots + atomic DOM captures
    snap_rel = manifest.get("unified_telemetry_snapshots_file", "docs/evidence/unified-telemetry-snapshots.json")
    snap_expected_sha = manifest.get("unified_telemetry_snapshots_sha256", "")
    assert snap_expected_sha, "Missing unified_telemetry_snapshots_sha256 in manifest.json"
    snap_path = os.path.join(root_dir, snap_rel)
    assert os.path.isfile(snap_path), f"Missing exported telemetry file: {snap_rel}"
    snap_actual_sha = sha256_file(snap_path)
    assert snap_actual_sha == snap_expected_sha, (
        f"Telemetry snapshot SHA-256 mismatch: actual={snap_actual_sha} expected={snap_expected_sha}"
    )
    checked_public += 1

    with open(snap_path, "r", encoding="utf-8") as f:
        snaps = json.load(f)
    assert norm_session(snaps.get("boot_session", "")) == gate_session, f"Top-level boot_session mismatch in {snap_rel}"

    dom_captures = snaps.get("dom_captures", {})
    assert isinstance(dom_captures, dict) and set(dom_captures.keys()) == set(EXPECTED_SCREENSHOTS.values()), (
        f"Missing or incomplete dom_captures in {snap_rel}: {sorted(dom_captures.keys()) if isinstance(dom_captures, dict) else None}"
    )

    checked_snapshots = 0
    shot_drv_pids = {}
    for shot_rel, snap_key in EXPECTED_SCREENSHOTS.items():
        meta = shots[shot_rel]
        assert snap_key in snaps and isinstance(snaps[snap_key], dict), f"Missing snapshot {snap_key} in {snap_rel}"
        pkt = snaps[snap_key]
        dom = dom_captures[snap_key]

        assert norm_session(pkt.get("boot_session", "")) == gate_session, f"{snap_key} packet boot_session mismatch"
        assert pkt.get("source") == meta.get("source") == "qnx_8_0_qemu_target", f"{snap_key} source mismatch"
        assert meta.get("overflow_x") is False and dom.get("overflow_x") is False, f"{snap_key} overflow_x detected"
        assert meta.get("overflow_y") is False and dom.get("overflow_y") is False, f"{snap_key} overflow_y detected"
        assert dom.get("atomic_dom_match") is True, f"{snap_key} dom_captures missing atomic_dom_match=true"
        assert dom.get("feed_live") is True, f"{snap_key} dom_captures shows non-live feed"
        assert dom.get("viewport_width") == 1440 and dom.get("viewport_height") == 900, f"{snap_key} viewport != 1440x900"
        assert meta.get("theme") == dom.get("theme"), f"{snap_key} theme mismatch: manifest={meta.get('theme')} dom={dom.get('theme')}"
        assert "QNX 8.0 QEMU Target" in (dom.get("source_badge") or ""), f"{snap_key} DOM source badge mismatch: {dom.get('source_badge')}"

        assert type(meta.get("actuated_seq")) is int, f"Missing integer actuated_seq in manifest for {shot_rel}"
        assert pkt.get("last_actuated_seq") == meta["actuated_seq"], (
            f"Exact-frame sequence mismatch for {snap_key}: snapshot={pkt.get('last_actuated_seq')} manifest={meta['actuated_seq']}"
        )
        exp_loopback = f"#{meta['actuated_seq']} Held" if pkt.get("motion_mode") == "MOTION_INHIBITED" else f"#{meta['actuated_seq']} OK"
        assert dom.get("cmd_loopback_text") == exp_loopback, (
            f"{snap_key} DOM Cmd loopback mismatch: dom={dom.get('cmd_loopback_text')!r} expected={exp_loopback!r}"
        )

        exp_ep = expected_header_epoch(pkt)
        assert meta.get("epoch") == exp_ep == dom.get("header_epoch_badge"), (
            f"{snap_key} epoch mismatch: manifest={meta.get('epoch')!r} pkt={exp_ep!r} dom={dom.get('header_epoch_badge')!r}"
        )
        assert type(meta.get("revoked_epoch")) is int and meta["revoked_epoch"] == pkt.get("revoked_epoch"), (
            f"{snap_key} revoked_epoch mismatch: manifest={meta.get('revoked_epoch')!r} pkt={pkt.get('revoked_epoch')!r}"
        )

        exp_drv = meta.get("driver_pid_restored", meta.get("driver_pid"))
        assert type(exp_drv) is int and pkt.get("driver_pid") == exp_drv, (
            f"{snap_key} driver_pid mismatch: pkt={pkt.get('driver_pid')} manifest={exp_drv}"
        )
        assert dom.get("pci_driver_pid_text") == f"PID {exp_drv}", (
            f"{snap_key} DOM driver PID mismatch: dom={dom.get('pci_driver_pid_text')!r} expected=PID {exp_drv}"
        )
        shot_drv_pids[snap_key] = exp_drv

        if snap_key == "01_daylight":
            assert meta.get("driver_pid_prev", exp_drv) == exp_drv and pkt.get("prev_driver_pid") == exp_drv
        else:
            prev_drv = meta.get("driver_pid_prev")
            assert type(prev_drv) is int and pkt.get("prev_driver_pid") == prev_drv and prev_drv != exp_drv, (
                f"{snap_key} driver_pid_prev mismatch: manifest={prev_drv} pkt={pkt.get('prev_driver_pid')} cur={exp_drv}"
            )
            assert f"prev {prev_drv}" in (dom.get("pci_driver_status_text") or ""), (
                f"{snap_key} DOM prev PID missing: {dom.get('pci_driver_status_text')!r}"
            )

        dx_disp, dx_tol = parse_display_mm(meta["clearance_dx"])
        hx_disp, hx_tol = parse_display_mm(meta["margin_hx"])
        assert abs(float(pkt["signed_dist_mm"]) - dx_disp) <= dx_tol, f"{snap_key} numeric d(x) mismatch"
        assert abs(float(pkt["cbf_h_mm"]) - hx_disp) <= hx_tol, f"{snap_key} numeric h(x) mismatch"
        assert meta["clearance_dx"] == format_clearance_mm(pkt["signed_dist_mm"]) == dom.get("clearance_dx_text"), (
            f"{snap_key} clearance_dx string mismatch: manifest={meta['clearance_dx']!r} "
            f"fmt={format_clearance_mm(pkt['signed_dist_mm'])!r} dom={dom.get('clearance_dx_text')!r}"
        )
        assert meta["margin_hx"] == format_margin_mm(pkt["cbf_h_mm"]) == dom.get("margin_hx_text"), (
            f"{snap_key} margin_hx string mismatch: manifest={meta['margin_hx']!r} "
            f"fmt={format_margin_mm(pkt['cbf_h_mm'])!r} dom={dom.get('margin_hx_text')!r}"
        )
        exp_pill = expected_witness_pill(pkt)
        assert meta.get("witness_pill") == exp_pill == dom.get("witness_pill"), (
            f"{snap_key} witness_pill mismatch: manifest={meta.get('witness_pill')!r} pkt={exp_pill!r} dom={dom.get('witness_pill')!r}"
        )

        assert type(meta.get("secpol_denials")) is int and meta["secpol_denials"] == pkt.get("secpol_denials_count"), (
            f"{snap_key} secpol_denials mismatch: manifest={meta.get('secpol_denials')!r} pkt={pkt.get('secpol_denials_count')!r}"
        )
        exp_secpol_badge = f"secpol {pkt['secpol_denials_count']} EPERM \u00b7 role {pkt['arbiter_role_denials_count']}"
        assert dom.get("secpol_badge_text") == exp_secpol_badge, (
            f"{snap_key} DOM secpol badge mismatch: dom={dom.get('secpol_badge_text')!r} expected={exp_secpol_badge!r}"
        )
        assert type(pkt.get("invalid_mode_rejections")) is int and pkt["invalid_mode_rejections"] == 0, (
            f"{snap_key} invalid_mode_rejections invalid: {pkt.get('invalid_mode_rejections')!r}"
        )

        if snap_key == "03_rearm":
            assert dom.get("drawer_open") is True, "03_rearm Diagnostics drawer must be open"
            assert norm_session(dom.get("drawer_boot_session", "")) == gate_session, (
                f"03_rearm drawer boot_session mismatch: {dom.get('drawer_boot_session')!r}"
            )
            assert dom.get("drawer_revoked_epoch") == f"Epoch {meta['revoked_epoch']}", (
                f"03_rearm drawer revoked_epoch mismatch: {dom.get('drawer_revoked_epoch')!r}"
            )
            assert (
                f"E{meta['revoked_epoch']} revoked" in (dom.get("drawer_epoch_chain") or "")
                and f"E{pkt['authority_epoch']} granted" in (dom.get("drawer_epoch_chain") or "")
            ), f"03_rearm drawer epoch chain mismatch: {dom.get('drawer_epoch_chain')!r}"
            assert dom.get("drawer_plan_act_seq") == f"#{pkt['last_planner_seq']} \u2192 #{pkt['last_actuated_seq']}", (
                f"03_rearm drawer Plan->Act seq mismatch: {dom.get('drawer_plan_act_seq')!r}"
            )
        checked_snapshots += 1

    # 3. Build receipt SHA-256 + 32/32 structured `<64-hex>  <path>` bindings
    receipt_meta = manifest.get("qnx_build_receipt", {})
    receipt_rel = receipt_meta.get("build_receipt_file", "docs/evidence/qnx-build-receipt.txt")
    receipt_expected_sha = receipt_meta.get("build_receipt_sha256", "")
    assert receipt_expected_sha, "Missing qnx_build_receipt.build_receipt_sha256 in manifest.json"
    receipt_path = os.path.join(root_dir, receipt_rel)
    assert os.path.isfile(receipt_path), f"Missing build receipt: {receipt_rel}"
    assert sha256_file(receipt_path) == receipt_expected_sha, f"SHA-256 mismatch for {receipt_rel}"
    checked_public += 1

    with open(receipt_path, "r", encoding="utf-8") as f:
        receipt_txt = f.read()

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
        ("native_sources_sha256", manifest["native_sources_sha256"]),
        ("build_inputs_sha256", manifest["build_inputs_sha256"]),
        ("artifacts_sha256", artifacts_entries),
        ("pre_boot_disk_artifacts_sha256", preboot_entries),
        ("qnx_build_receipt.host_image_inputs_sha256", host_in_entries),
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
    assert receipt_checks == EXPECTED_RECEIPT_TOTAL, f"Receipt bindings count {receipt_checks} != {EXPECTED_RECEIPT_TOTAL}"
    assert f"# unified_boot_session: {gate_session}" in receipt_txt, f"Unified boot_session {gate_session} header missing in {receipt_rel}"

    # 4. Native QNX gate transcript + structured gate result JSON hashes & parsed values
    transcript_rel = gates_meta.get("transcript_file", "docs/evidence/native-qnx-gates.txt")
    transcript_expected_sha = gates_meta.get("transcript_sha256", "")
    assert transcript_expected_sha, "Missing qnx_live_gates.transcript_sha256 in manifest.json"
    transcript_path = os.path.join(root_dir, transcript_rel)
    assert os.path.isfile(transcript_path), f"Missing transcript file: {transcript_rel}"
    assert sha256_file(transcript_path) == transcript_expected_sha, f"SHA-256 mismatch for {transcript_rel}"
    checked_public += 1

    res_json_rel = gates_meta.get("result_json_file", "docs/evidence/native-qnx-gates-result.json")
    res_json_expected_sha = gates_meta.get("result_json_sha256", "")
    assert res_json_expected_sha, "Missing qnx_live_gates.result_json_sha256 in manifest.json"
    res_json_path = os.path.join(root_dir, res_json_rel)
    assert os.path.isfile(res_json_path), f"Missing structured gate result file: {res_json_rel}"
    assert sha256_file(res_json_path) == res_json_expected_sha, f"SHA-256 mismatch for {res_json_rel}"
    checked_public += 1

    with open(res_json_path, "r", encoding="utf-8") as f:
        gate_res = json.load(f)

    assert gate_res.get("schema") == 1 and gate_res.get("all_gates_passed") is True, "Gate result JSON failed all_gates_passed"
    assert norm_session(gate_res.get("boot_session", "")) == gate_session, "Gate result JSON boot_session mismatch"
    assert gate_res.get("reuse_session") is True, "Gate result JSON did not use --reuse-session unified boot"
    assert gate_res.get("gates_passed") == EXPECTED_GATES, f"Gate result JSON gates_passed mismatch: {gate_res.get('gates_passed')}"
    for fld in (
        "pci_edu_bar0_id",
        "pci_edu_liveness",
        "msi_irq_vector",
        "gate4_mode1_frame_seq",
        "gate4_mode1_post_ack_projections",
        "gate4_mode3_rejected_seq",
        "gate4_mode3_post_ack_rejections",
        "gate4b_pre_freeze_act_seq",
        "gate4b_final_pre_freeze_act_seq",
        "gate4b_pre_freeze_lease_ms",
        "gate4b_lease_expired_delta_ms",
        "gate4b_revoked_epoch",
        "gate4b_post_sigcont_mode0_rejections",
        "gate4b_planner_sigstop_pid",
        "lost_encoder_steps",
    ):
        assert gate_res.get(fld) == gates_meta.get(fld), (
            f"Gate result JSON mismatch for {fld}: json={gate_res.get(fld)!r} manifest={gates_meta.get(fld)!r}"
        )
    assert gate_res.get("gate4b_invalid_mode_rejections") == 0, (
        f"Gate 4b invalid_mode_rejections != 0: {gate_res.get('gate4b_invalid_mode_rejections')!r}"
    )
    assert gate_res.get("lost_encoder_steps") == 0, "lost_encoder_steps != 0"
    assert gate_res.get("gate5_driver_pid_before") == shot_drv_pids["02_dark_fault"], (
        f"Gate 5 before PID {gate_res.get('gate5_driver_pid_before')} != 02_dark_fault driver PID {shot_drv_pids['02_dark_fault']}"
    )
    assert gate_res.get("gate5b_driver_pid") == gate_res.get("gate5_driver_pid_after"), "Gate 5b PID != Gate 5 respawn PID"
    assert gate_res.get("gate5b_pre_laser_mw", 0) > 0 and gate_res.get("gate5b_post_laser_mw") == 0, "Gate 5b mW transition invalid"
    assert [
        shot_drv_pids["01_daylight"],
        shot_drv_pids["02_dark_fault"],
        gate_res["gate5_driver_pid_after"],
    ] == gates_meta.get("sigsegv_respawn_pids"), (
        f"sigsegv_respawn_pids mismatch against screenshot/Gate5 PIDs: {gates_meta.get('sigsegv_respawn_pids')}"
    )

    with open(transcript_path, "r", encoding="utf-8") as f:
        transcript_txt = f.read()

    assert "QNX noname 8.0.0" in transcript_txt, "QNX 8.0.0 uname -a missing in native-qnx-gates.txt"
    assert "BAR0 ID=0x010000ED Liveness=0x5AA50FF0 irq_vector=259" in transcript_txt, "PCI BAR0/MSI line missing in native-qnx-gates.txt"
    assert "[verify-gates] ALL LIVE QNX 8.0 GATES PASSED." in transcript_txt, "ALL LIVE QNX 8.0 GATES PASSED marker missing"
    assert f"aegis_drv_pci.{gate_res['gate5b_driver_pid']}" in transcript_txt and "AUTONOMOUS_LEASE_INHIBIT" in transcript_txt, (
        "Gate 5b AUTONOMOUS_LEASE_INHIBIT slog2info missing"
    )

    m12 = re.search(rf"^\[PASS\] Gate 1 & Gate 2: QNX 8\.0 processes \(session={re.escape(gate_session)}\)", transcript_txt, re.M)
    m3 = re.search(r"^\[PASS\] Gate 3: Negative secpol EPERM matrix .* verified$", transcript_txt, re.M)
    m4 = re.search(
        r"^\[PASS\] Gate 4: Mode-1 CBF projection \(frame seq=(\d+) mode=1, \+(\d+) post-ack mode_cbf_projections\[1\], breaches=0\) "
        r"\+ Mode-3 stale replay \(rejected seq=(\d+) mode=3 epoch=\d+ cur_epoch=\d+, last_actuated_seq=\d+ < \d+, \+(\d+) post-ack mode_stale_rejections\[3\]\) verified$",
        transcript_txt,
        re.M,
    )
    m4b = re.search(
        r"^\[PASS\] Gate 4b: Frame receipt \(pre_seq=(\d+) final_seq=(\d+) mode=0 epoch=(\d+), lease=(\d+)ms\) -> "
        r"OS SIGSTOP \(pid=(\d+), rc=0\) -> LEASE_EXPIRED hold \(\+(\d+)ms, revoked_epoch=(\d+)==\d+, 0 mW confirmed\) -> "
        r"SIGCONT \(rc=0, \+(\d+) resumed mode=0 proposals rejected while held\)$",
        transcript_txt,
        re.M,
    )
    m5 = re.search(r"^\[PASS\] Gate 5: SIGSEGV pid (\d+) -> (\d+), (\d+) lost steps, CRC valid, held until rearm$", transcript_txt, re.M)
    m5b = re.search(
        r"^\[PASS\] Gate 5b: Autonomous driver lease watchdog \(drv pid=(\d+)\) inhibited (\d+) mW -> 0 mW while safety_arbiter pid=\d+ was SIGSTOPped$",
        transcript_txt,
        re.M,
    )
    assert all((m12, m3, m4, m4b, m5, m5b)), "One or more [PASS] Gate lines failed strict parsing in native-qnx-gates.txt"
    assert int(m4.group(1)) == gates_meta["gate4_mode1_frame_seq"]
    assert int(m4.group(2)) == gates_meta["gate4_mode1_post_ack_projections"]
    assert int(m4.group(3)) == gates_meta["gate4_mode3_rejected_seq"]
    assert int(m4.group(4)) == gates_meta["gate4_mode3_post_ack_rejections"]
    assert int(m4b.group(1)) == gates_meta["gate4b_pre_freeze_act_seq"]
    assert int(m4b.group(2)) == gates_meta["gate4b_final_pre_freeze_act_seq"]
    assert int(m4b.group(4)) == gates_meta["gate4b_pre_freeze_lease_ms"]
    assert int(m4b.group(5)) == gates_meta["gate4b_planner_sigstop_pid"]
    assert int(m4b.group(6)) == gates_meta["gate4b_lease_expired_delta_ms"]
    assert int(m4b.group(7)) == gates_meta["gate4b_revoked_epoch"] == int(m4b.group(3))
    assert int(m4b.group(8)) == gates_meta["gate4b_post_sigcont_mode0_rejections"]
    assert int(m5.group(1)) == gate_res["gate5_driver_pid_before"]
    assert int(m5.group(2)) == gate_res["gate5_driver_pid_after"]
    assert int(m5.group(3)) == 0
    assert int(m5b.group(1)) == gate_res["gate5b_driver_pid"]
    assert int(m5b.group(2)) == gate_res["gate5b_pre_laser_mw"]
    checked_gates = 7

    with open(os.path.join(root_dir, "docs/qnx-evidence.md"), "r", encoding="utf-8") as f:
        assert gate_session in f.read(), f"Unified boot_session {gate_session} missing from docs/qnx-evidence.md"

    # 5. Fail-closed git ancestry check
    native_commit = receipt_meta.get("native_sources_commit", "")
    assert native_commit, "Missing qnx_build_receipt.native_sources_commit"
    if require_git:
        assert os.path.isdir(os.path.join(root_dir, ".git")), "Missing .git directory for fail-closed native commit ancestry check"
        chk = subprocess.run(["git", "-C", root_dir, "cat-file", "-e", f"{native_commit}^{{commit}}"], capture_output=True)
        assert chk.returncode == 0, f"Pinned native_sources_commit {native_commit} missing from local git history (use full checkout fetch-depth: 0)"
        anc = subprocess.run(["git", "-C", root_dir, "merge-base", "--is-ancestor", native_commit, "HEAD"], capture_output=True)
        assert anc.returncode == 0, f"Pinned native_sources_commit {native_commit} is not an ancestor of HEAD"
        diff_out = subprocess.check_output(
            ["git", "-C", root_dir, "diff", "--name-only", f"{native_commit}..HEAD"],
            text=True,
        ).splitlines()
        pinned_keys = EXPECTED_NATIVE_SOURCES | EXPECTED_BUILD_INPUTS
        overlap = sorted(pinned_keys.intersection(diff_out))
        assert not overlap, f"Pinned native/build files changed after native_sources_commit {native_commit}: {overlap}"

    # 6. Optional local licensed QNX ELF/IFS/secpol check
    checked_qnx_files = 0
    expected_qnx_total = 0
    if check_qnx_artifacts:
        expected_qnx_total = EXPECTED_QNX_LOCAL_STRICT if strict_preboot_disk else EXPECTED_QNX_LOCAL_BASE
        for rel_art, expected_digest in artifacts_entries.items():
            if rel_art.startswith("qemu-vm/"):
                assert image_dir, f"Missing --image-dir for {rel_art}"
                local_art = os.path.join(image_dir, rel_art[len("qemu-vm/"):])
            else:
                local_art = os.path.join(root_dir, rel_art)
            assert os.path.isfile(local_art), f"Missing local QNX artifact: {local_art}"
            actual = sha256_file(local_art)
            assert actual == expected_digest, f"Local QNX artifact mismatch for {local_art}: actual={actual} expected={expected_digest}"
            checked_qnx_files += 1

        for key, expected_digest in host_in_entries.items():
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
            for key in EXPECTED_PREBOOT_DISKS:
                expected_digest = preboot_entries[key]
                assert image_dir and key.startswith("qemu-vm/"), f"Cannot locate pre-boot disk artifact {key}"
                local_disk = os.path.join(image_dir, key[len("qemu-vm/"):])
                assert os.path.isfile(local_disk), f"Missing pre-boot disk artifact: {local_disk}"
                actual = sha256_file(local_disk)
                assert actual == expected_digest, f"Pre-boot disk mismatch for {local_disk}: actual={actual} expected={expected_digest}"
                checked_qnx_files += 1
        assert checked_qnx_files == expected_qnx_total

    assert checked_public == EXPECTED_PUBLIC_TOTAL, f"Public digest count {checked_public} != {EXPECTED_PUBLIC_TOTAL}"
    assert checked_snapshots == EXPECTED_SNAPSHOT_TOTAL
    assert checked_gates == EXPECTED_GATES_TOTAL

    return {
        "checked_public": checked_public,
        "expected_public": EXPECTED_PUBLIC_TOTAL,
        "receipt_checks": receipt_checks,
        "expected_receipt": EXPECTED_RECEIPT_TOTAL,
        "checked_snapshots": checked_snapshots,
        "expected_snapshots": EXPECTED_SNAPSHOT_TOTAL,
        "checked_gates": checked_gates,
        "expected_gates": EXPECTED_GATES_TOTAL,
        "checked_qnx_files": checked_qnx_files,
        "expected_qnx_total": expected_qnx_total,
        "boot_session": gate_session,
    }


def run_self_test(root_dir: str, manifest_rel: str) -> None:
    with tempfile.TemporaryDirectory() as tmp:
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
                manifest.get("qnx_live_gates", {}).get("transcript_file", "docs/evidence/native-qnx-gates.txt"),
                manifest.get("qnx_live_gates", {}).get("result_json_file", "docs/evidence/native-qnx-gates-result.json"),
                "docs/qnx-evidence.md",
            ]
        )
        for rel in set(needed):
            src = os.path.join(root_dir, rel)
            dst = os.path.join(tmp, rel)
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            shutil.copy2(src, dst)

        verify_all(tmp, manifest_rel, False, "", "", False, require_git=False)

        def m_swap_receipt(d: str) -> None:
            rp = os.path.join(d, manifest["qnx_build_receipt"]["build_receipt_file"])
            lines = open(rp, "r", encoding="utf-8").read().splitlines()
            h_idxs = [i for i, l in enumerate(lines) if re.match(r"^[0-9a-f]{64}\s{2}", l)]
            assert len(h_idxs) >= 2
            d0, p0 = lines[h_idxs[0]].split("  ", 1)
            d1, p1 = lines[h_idxs[1]].split("  ", 1)
            lines[h_idxs[0]] = f"{d1}  {p0}"
            lines[h_idxs[1]] = f"{d0}  {p1}"
            open(rp, "w", encoding="utf-8").write("\n".join(lines) + "\n")
            mp = os.path.join(d, manifest_rel)
            mdata = json.load(open(mp, "r", encoding="utf-8"))
            mdata["qnx_build_receipt"]["build_receipt_sha256"] = sha256_file(rp)
            open(mp, "w", encoding="utf-8").write(json.dumps(mdata, indent=2))

        def m_off_by_one_seq(d: str) -> None:
            sp = os.path.join(d, manifest["unified_telemetry_snapshots_file"])
            data = json.load(open(sp, "r", encoding="utf-8"))
            data["01_daylight"]["last_actuated_seq"] = int(data["01_daylight"]["last_actuated_seq"]) + 1
            open(sp, "w", encoding="utf-8").write(json.dumps(data, indent=2))
            mp = os.path.join(d, manifest_rel)
            mdata = json.load(open(mp, "r", encoding="utf-8"))
            mdata["unified_telemetry_snapshots_sha256"] = sha256_file(sp)
            open(mp, "w", encoding="utf-8").write(json.dumps(mdata, indent=2))

        def m_bad_session(d: str) -> None:
            sp = os.path.join(d, manifest["unified_telemetry_snapshots_file"])
            data = json.load(open(sp, "r", encoding="utf-8"))
            data["03_rearm"]["boot_session"] = "0xDEADBEEF1234"
            open(sp, "w", encoding="utf-8").write(json.dumps(data, indent=2))
            mp = os.path.join(d, manifest_rel)
            mdata = json.load(open(mp, "r", encoding="utf-8"))
            mdata["unified_telemetry_snapshots_sha256"] = sha256_file(sp)
            open(mp, "w", encoding="utf-8").write(json.dumps(mdata, indent=2))

        def m_bad_source_hash(d: str) -> None:
            mp = os.path.join(d, manifest_rel)
            mdata = json.load(open(mp, "r", encoding="utf-8"))
            mdata["native_sources_sha256"]["src/safety_arbiter/main.c"] = "0" * 64
            open(mp, "w", encoding="utf-8").write(json.dumps(mdata, indent=2))

        def m_drop_build_input_key(d: str) -> None:
            mp = os.path.join(d, manifest_rel)
            mdata = json.load(open(mp, "r", encoding="utf-8"))
            mdata["build_inputs_sha256"].pop("tests/unit/test_invariants.c")
            open(mp, "w", encoding="utf-8").write(json.dumps(mdata, indent=2))

        def m_tamper_gate_transcript(d: str) -> None:
            tp = os.path.join(d, manifest["qnx_live_gates"]["transcript_file"])
            txt = open(tp, "r", encoding="utf-8").read()
            m_rev = re.search(r"revoked_epoch=(\d+)==(\d+)", txt)
            assert m_rev
            wrong = int(m_rev.group(1)) + 9
            txt2 = txt.replace(f"revoked_epoch={m_rev.group(1)}=={m_rev.group(2)}", f"revoked_epoch={wrong}=={m_rev.group(2)}", 1)
            open(tp, "w", encoding="utf-8").write(txt2)
            mp = os.path.join(d, manifest_rel)
            mdata = json.load(open(mp, "r", encoding="utf-8"))
            mdata["qnx_live_gates"]["transcript_sha256"] = sha256_file(tp)
            open(mp, "w", encoding="utf-8").write(json.dumps(mdata, indent=2))

        def m_tamper_dom_capture(d: str) -> None:
            sp = os.path.join(d, manifest["unified_telemetry_snapshots_file"])
            data = json.load(open(sp, "r", encoding="utf-8"))
            data["dom_captures"]["03_rearm"]["witness_pill"] = "Tip d(x): 9.99 mm"
            open(sp, "w", encoding="utf-8").write(json.dumps(data, indent=2))
            mp = os.path.join(d, manifest_rel)
            mdata = json.load(open(mp, "r", encoding="utf-8"))
            mdata["unified_telemetry_snapshots_sha256"] = sha256_file(sp)
            open(mp, "w", encoding="utf-8").write(json.dumps(mdata, indent=2))

        def m_missing_git_commit(d: str) -> None:
            subprocess.run(["git", "-C", d, "init", "-q"], check=True)
            subprocess.run(["git", "-C", d, "add", "."], check=True)
            subprocess.run(
                ["git", "-C", d, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "init"],
                check=True,
            )
            mp = os.path.join(d, manifest_rel)
            mdata = json.load(open(mp, "r", encoding="utf-8"))
            mdata["qnx_build_receipt"]["native_sources_commit"] = "f" * 40
            open(mp, "w", encoding="utf-8").write(json.dumps(mdata, indent=2))

        cases = (
            ("case_1_swap_receipt", m_swap_receipt, False),
            ("case_2_off_by_one_seq", m_off_by_one_seq, False),
            ("case_3_bad_session", m_bad_session, False),
            ("case_4_bad_source_hash", m_bad_source_hash, False),
            ("case_5_drop_build_input", m_drop_build_input_key, False),
            ("case_6_tamper_gate_transcript", m_tamper_gate_transcript, False),
            ("case_7_tamper_dom_capture", m_tamper_dom_capture, False),
            ("case_8_missing_git_commit", m_missing_git_commit, True),
        )
        for case_name, fn, need_git in cases:
            case_dir = os.path.join(tmp, case_name)
            for rel in set(needed):
                src = os.path.join(tmp, rel)
                dst = os.path.join(case_dir, rel)
                os.makedirs(os.path.dirname(dst), exist_ok=True)
                shutil.copy2(src, dst)
            fn(case_dir)
            threw = False
            try:
                verify_all(case_dir, manifest_rel, False, "", "", False, require_git=need_git)
            except AssertionError:
                threw = True
            assert threw, f"Self-test failed to reject tampered case: {case_name}"


parser = argparse.ArgumentParser(description="Verify AEGIS-CBF cryptographic evidence chain and provenance.")
parser.add_argument("--manifest", default="docs/evidence/manifest.json")
parser.add_argument("--qnx-artifacts", action="store_true", help="Also verify local QNX ELF binaries, IFS, and host image inputs against manifest.json")
parser.add_argument("--image-dir", default="", help="Path to local QNX QEMU staging directory (contains output/ifs.bin, local/options, etc.)")
parser.add_argument("--policy", default="", help="Path to merged QNX secpol file (merged.secpol)")
parser.add_argument("--strict-preboot-disk", action="store_true", help="Also verify unbooted disk-qemu and disk-qemu.vmdk digests")
parser.add_argument("--allow-no-git", action="store_true", help="Skip .git ancestry verification when verifying outside a full git clone (for remote build-staging hosts)")
parser.add_argument("--self-test", action="store_true", help="Run 8-case negative tamper-rejection suite against an isolated copy")
args = parser.parse_args()

root = os.getcwd()
if args.self_test:
    run_self_test(root, args.manifest)
    print("[PASS] verify-evidence --self-test: 8/8 negative tamper tests rejected fail-closed")
else:
    res = verify_all(
        root,
        args.manifest,
        args.qnx_artifacts,
        args.image_dir,
        args.policy,
        args.strict_preboot_disk,
        require_git=not args.allow_no_git,
    )
    extra = (
        f" + {res['checked_qnx_files']}/{res['expected_qnx_total']} local QNX build artifacts"
        if res["checked_qnx_files"]
        else ""
    )
    print(
        f"[PASS] verify-evidence: {res['checked_public']}/{res['expected_public']} public SHA-256 + "
        f"{res['receipt_checks']}/{res['expected_receipt']} receipt path->digest bindings + "
        f"{res['checked_snapshots']}/{res['expected_snapshots']} exact-frame DOM+telemetry snapshots + "
        f"{res['checked_gates']}/{res['expected_gates']} parsed QNX gates{extra} matched unified boot_session={res['boot_session']}"
    )
PY
