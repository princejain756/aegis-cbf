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
import sys
import tempfile

if not __debug__:
    raise RuntimeError("PYTHONOPTIMIZE / python -O is unsupported for safety verification")


class VerificationError(RuntimeError):
    pass


def check(cond, msg=""):
    if not cond:
        raise VerificationError(msg or "Verification check failed")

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

EXPECTED_BROWSER_FILES = {
    "console/gateway/package-lock.json",
    "console/gateway/package.json",
    "console/gateway/server.mjs",
    "console/gateway/tests/e2e_behavior.test.mjs",
    "console/gateway/tests/gateway.test.mjs",
    "console/web/index.html",
    "console/web/package-lock.json",
    "console/web/package.json",
    "console/web/public/media/stage_dark.jpg",
    "console/web/public/media/stage_dark_pulse.mp4",
    "console/web/public/media/stage_daylight.jpg",
    "console/web/public/media/stage_daylight_pulse.mp4",
    "console/web/public/media/tool_effector.png",
    "console/web/src/App.tsx",
    "console/web/src/components/AuthorityCard.tsx",
    "console/web/src/components/BarrierStripChart.tsx",
    "console/web/src/components/ChaosDock.tsx",
    "console/web/src/components/SurgicalViewport.tsx",
    "console/web/src/components/TraceDrawer.tsx",
    "console/web/src/hooks/useAegisTelemetry.ts",
    "console/web/src/index.css",
    "console/web/src/lib/displayLabels.ts",
    "console/web/src/lib/stageCalibration.ts",
    "console/web/src/lib/truthContract.ts",
    "console/web/src/main.tsx",
    "console/web/src/types/telemetry.ts",
    "console/web/src/vite-env.d.ts",
    "console/web/tests/operatorDisarm.spec.mjs",
    "console/web/tests/truthContract.test.mjs",
    "console/web/tsconfig.json",
    "console/web/vite.config.ts",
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

EXPECTED_GATES = ["Gate 1", "Gate 2", "Gate 3", "Gate 4", "Gate 4b", "Gate 5", "Gate 5b", "Gate 7b"]

EXPECTED_PUBLIC_TOTAL = 28
EXPECTED_BROWSER_TOTAL = 31
EXPECTED_RECEIPT_TOTAL = 32
EXPECTED_SNAPSHOT_TOTAL = 3
EXPECTED_GATES_TOTAL = 8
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
    raise VerificationError(f"Invalid boot_session value: {val!r}")


def parse_display_mm(text: str):
    m = re.search(r"([+-]?\d+(?:\.\d+)?)\s*mm", text)
    check(m is not None, f"Could not parse mm measurement from {text!r}")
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
    check_dist: bool = False,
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
        check(
            isinstance(entries, dict) and set(entries.keys()) == expected_keys,
            f"Exact key-set mismatch in {section}: missing={sorted(expected_keys - set(entries.keys()))} "
            f"extra={sorted(set(entries.keys()) - expected_keys)}",
        )
        for rel_path, expected in entries.items():
            full_path = os.path.join(root_dir, rel_path)
            check(os.path.isfile(full_path), f"Missing file listed in {section}: {rel_path}")
            actual = sha256_file(full_path)
            check(actual == expected, f"SHA-256 mismatch for {rel_path}: actual={actual} expected={expected}")
            checked_public += 1

    artifacts_entries = manifest.get("artifacts_sha256", {})
    check(
        isinstance(artifacts_entries, dict) and set(artifacts_entries.keys()) == EXPECTED_QNX_ARTIFACTS,
        f"Exact key-set mismatch in artifacts_sha256: {sorted(artifacts_entries.keys())}",
    )

    preboot_entries = manifest.get("pre_boot_disk_artifacts_sha256", {})
    preboot_keys = {k for k in preboot_entries.keys() if k != "note"}
    check(
        preboot_keys == EXPECTED_PREBOOT_DISKS,
        f"Exact key-set mismatch in pre_boot_disk_artifacts_sha256: {sorted(preboot_keys)}",
    )

    host_in_entries = manifest.get("qnx_build_receipt", {}).get("host_image_inputs_sha256", {})
    check(
        isinstance(host_in_entries, dict) and set(host_in_entries.keys()) == EXPECTED_HOST_IMAGE_INPUTS,
        f"Exact key-set mismatch in host_image_inputs_sha256: {sorted(host_in_entries.keys())}",
    )

    shots = manifest.get("screenshots_1440x900", {})
    check(
        isinstance(shots, dict) and set(shots.keys()) == set(EXPECTED_SCREENSHOTS.keys()),
        f"Exact key-set mismatch in screenshots_1440x900: {sorted(shots.keys())}",
    )
    shot_sessions = set()
    for rel_path, meta in shots.items():
        full_path = os.path.join(root_dir, rel_path)
        check(os.path.isfile(full_path), f"Missing screenshot: {rel_path}")
        actual = sha256_file(full_path)
        expected = meta["sha256"]
        check(actual == expected, f"Screenshot SHA-256 mismatch for {rel_path}: actual={actual} expected={expected}")
        shot_sessions.add(norm_session(meta["boot_session"]))
        checked_public += 1

    gates_meta = manifest.get("qnx_live_gates", {})
    gate_session = norm_session(gates_meta.get("boot_session", ""))
    check(len(shot_sessions) == 1, f"Screenshots do not share one unified boot_session: {sorted(shot_sessions)}")
    check(
        next(iter(shot_sessions)) == gate_session,
        f"Screenshot boot_session {next(iter(shot_sessions))} != qnx_live_gates.boot_session {gate_session}",
    )
    check(gates_meta.get("gates_passed") == EXPECTED_GATES, f"gates_passed mismatch: {gates_meta.get('gates_passed')}")
    hv_meta = manifest.get("host_verification", {})
    check(
        isinstance(hv_meta, dict)
        and isinstance(hv_meta.get("c11_invariant_suites_passed"), int)
        and hv_meta["c11_invariant_suites_passed"] >= 19,
        f"Expected host_verification.c11_invariant_suites_passed >= 19, got {hv_meta.get('c11_invariant_suites_passed') if isinstance(hv_meta, dict) else hv_meta!r}",
    )

    # 2. Exported telemetry snapshots + atomic DOM captures
    snap_rel = manifest.get("unified_telemetry_snapshots_file", "docs/evidence/unified-telemetry-snapshots.json")
    snap_expected_sha = manifest.get("unified_telemetry_snapshots_sha256", "")
    check(bool(snap_expected_sha), "Missing unified_telemetry_snapshots_sha256 in manifest.json")
    snap_path = os.path.join(root_dir, snap_rel)
    check(os.path.isfile(snap_path), f"Missing exported telemetry file: {snap_rel}")
    snap_actual_sha = sha256_file(snap_path)
    check(
        snap_actual_sha == snap_expected_sha,
        f"Telemetry snapshot SHA-256 mismatch: actual={snap_actual_sha} expected={snap_expected_sha}",
    )
    checked_public += 1

    with open(snap_path, "r", encoding="utf-8") as f:
        snaps = json.load(f)
    check(norm_session(snaps.get("boot_session", "")) == gate_session, f"Top-level boot_session mismatch in {snap_rel}")

    dom_captures = snaps.get("dom_captures", {})
    check(
        isinstance(dom_captures, dict) and set(dom_captures.keys()) == set(EXPECTED_SCREENSHOTS.values()),
        f"Missing or incomplete dom_captures in {snap_rel}: {sorted(dom_captures.keys()) if isinstance(dom_captures, dict) else None}",
    )

    checked_snapshots = 0
    shot_drv_pids = {}
    for shot_rel, snap_key in EXPECTED_SCREENSHOTS.items():
        meta = shots[shot_rel]
        check(snap_key in snaps and isinstance(snaps[snap_key], dict), f"Missing snapshot {snap_key} in {snap_rel}")
        pkt = snaps[snap_key]
        dom = dom_captures[snap_key]

        check(norm_session(pkt.get("boot_session", "")) == gate_session, f"{snap_key} packet boot_session mismatch")
        check(
            isinstance(pkt.get("arbiter_incarnation"), str)
            and bool(re.fullmatch(r"0x[0-9A-Fa-f]{1,16}", pkt["arbiter_incarnation"])),
            f"{snap_key} packet missing/invalid arbiter_incarnation: {pkt.get('arbiter_incarnation')!r}",
        )
        check(pkt.get("source") == meta.get("source") == "qnx_8_0_qemu_target", f"{snap_key} source mismatch")
        check(meta.get("overflow_x") is False and dom.get("overflow_x") is False, f"{snap_key} overflow_x detected")
        check(meta.get("overflow_y") is False and dom.get("overflow_y") is False, f"{snap_key} overflow_y detected")
        check(dom.get("atomic_dom_match") is True, f"{snap_key} dom_captures missing atomic_dom_match=true")
        check(
            dom.get("atomic_selected_field_consistency") is True,
            f"{snap_key} dom_captures missing atomic_selected_field_consistency=true",
        )
        check(
            isinstance(dom.get("frame_id"), int) and not isinstance(dom.get("frame_id"), bool) and dom["frame_id"] > 0,
            f"{snap_key} dom_captures invalid frame_id: {dom.get('frame_id')!r}",
        )
        check(
            dom.get("witness_source") == "canvas_dataset_sync_not_pixel_ocr",
            f"{snap_key} dom_captures unexpected witness_source: {dom.get('witness_source')!r}",
        )
        if snap_key in ("01_daylight", "03_rearm"):
            check(
                dom.get("disarm_button_disabled") is False,
                f"{snap_key} disarm-button must be enabled on active frame (disarm_button_disabled={dom.get('disarm_button_disabled')!r})",
            )
        check(dom.get("feed_live") is True, f"{snap_key} dom_captures shows non-live feed")
        check(dom.get("viewport_width") == 1440 and dom.get("viewport_height") == 900, f"{snap_key} viewport != 1440x900")
        check(meta.get("theme") == dom.get("theme"), f"{snap_key} theme mismatch: manifest={meta.get('theme')} dom={dom.get('theme')}")
        check("QNX 8.0 QEMU Target" in (dom.get("source_badge") or ""), f"{snap_key} DOM source badge mismatch: {dom.get('source_badge')}")

        check(type(meta.get("actuated_seq")) is int, f"Missing integer actuated_seq in manifest for {shot_rel}")
        check(
            pkt.get("last_actuated_seq") == meta["actuated_seq"],
            f"Exact-frame sequence mismatch for {snap_key}: snapshot={pkt.get('last_actuated_seq')} manifest={meta['actuated_seq']}",
        )
        exp_loopback = f"#{meta['actuated_seq']} Held" if pkt.get("motion_mode") == "MOTION_INHIBITED" else f"#{meta['actuated_seq']} OK"
        check(
            dom.get("cmd_loopback_text") == exp_loopback,
            f"{snap_key} DOM Cmd loopback mismatch: dom={dom.get('cmd_loopback_text')!r} expected={exp_loopback!r}",
        )

        exp_ep = expected_header_epoch(pkt)
        check(
            meta.get("epoch") == exp_ep == dom.get("header_epoch_badge"),
            f"{snap_key} epoch mismatch: manifest={meta.get('epoch')!r} pkt={exp_ep!r} dom={dom.get('header_epoch_badge')!r}",
        )
        check(
            type(meta.get("revoked_epoch")) is int and meta["revoked_epoch"] == pkt.get("revoked_epoch"),
            f"{snap_key} revoked_epoch mismatch: manifest={meta.get('revoked_epoch')!r} pkt={pkt.get('revoked_epoch')!r}",
        )

        exp_drv = meta.get("driver_pid_restored", meta.get("driver_pid"))
        check(
            type(exp_drv) is int and pkt.get("driver_pid") == exp_drv,
            f"{snap_key} driver_pid mismatch: pkt={pkt.get('driver_pid')} manifest={exp_drv}",
        )
        check(
            dom.get("pci_driver_pid_text") == f"PID {exp_drv}",
            f"{snap_key} DOM driver PID mismatch: dom={dom.get('pci_driver_pid_text')!r} expected=PID {exp_drv}",
        )
        shot_drv_pids[snap_key] = exp_drv

        if snap_key == "01_daylight":
            check(meta.get("driver_pid_prev", exp_drv) == exp_drv and pkt.get("prev_driver_pid") == exp_drv, f"{snap_key} prev_driver_pid mismatch")
        else:
            prev_drv = meta.get("driver_pid_prev")
            check(
                type(prev_drv) is int and pkt.get("prev_driver_pid") == prev_drv and prev_drv != exp_drv,
                f"{snap_key} driver_pid_prev mismatch: manifest={prev_drv} pkt={pkt.get('prev_driver_pid')} cur={exp_drv}",
            )
            check(
                f"prev {prev_drv}" in (dom.get("pci_driver_status_text") or ""),
                f"{snap_key} DOM prev PID missing: {dom.get('pci_driver_status_text')!r}",
            )

        dx_disp, dx_tol = parse_display_mm(meta["clearance_dx"])
        hx_disp, hx_tol = parse_display_mm(meta["margin_hx"])
        check(abs(float(pkt["signed_dist_mm"]) - dx_disp) <= dx_tol, f"{snap_key} numeric d(x) mismatch")
        check(abs(float(pkt["cbf_h_mm"]) - hx_disp) <= hx_tol, f"{snap_key} numeric h(x) mismatch")
        check(
            meta["clearance_dx"] == format_clearance_mm(pkt["signed_dist_mm"]) == dom.get("clearance_dx_text"),
            f"{snap_key} clearance_dx string mismatch: manifest={meta['clearance_dx']!r} "
            f"fmt={format_clearance_mm(pkt['signed_dist_mm'])!r} dom={dom.get('clearance_dx_text')!r}",
        )
        check(
            meta["margin_hx"] == format_margin_mm(pkt["cbf_h_mm"]) == dom.get("margin_hx_text"),
            f"{snap_key} margin_hx string mismatch: manifest={meta['margin_hx']!r} "
            f"fmt={format_margin_mm(pkt['cbf_h_mm'])!r} dom={dom.get('margin_hx_text')!r}",
        )
        exp_pill = expected_witness_pill(pkt)
        check(
            meta.get("witness_pill") == exp_pill == dom.get("witness_pill"),
            f"{snap_key} witness_pill mismatch: manifest={meta.get('witness_pill')!r} pkt={exp_pill!r} dom={dom.get('witness_pill')!r}",
        )

        check(
            type(meta.get("secpol_denials")) is int and meta["secpol_denials"] == pkt.get("secpol_denials_count"),
            f"{snap_key} secpol_denials mismatch: manifest={meta.get('secpol_denials')!r} pkt={pkt.get('secpol_denials_count')!r}",
        )
        exp_secpol_badge = f"secpol {pkt['secpol_denials_count']} EPERM \u00b7 role {pkt['arbiter_role_denials_count']}"
        check(
            dom.get("secpol_badge_text") == exp_secpol_badge,
            f"{snap_key} DOM secpol badge mismatch: dom={dom.get('secpol_badge_text')!r} expected={exp_secpol_badge!r}",
        )
        check(
            type(pkt.get("invalid_mode_rejections")) is int and pkt["invalid_mode_rejections"] == 0,
            f"{snap_key} invalid_mode_rejections invalid: {pkt.get('invalid_mode_rejections')!r}",
        )

        if snap_key == "03_rearm":
            check(dom.get("drawer_open") is True, "03_rearm Diagnostics drawer must be open")
            check(
                norm_session(dom.get("drawer_boot_session", "")) == gate_session,
                f"03_rearm drawer boot_session mismatch: {dom.get('drawer_boot_session')!r}",
            )
            check(
                dom.get("drawer_revoked_epoch") == f"Epoch {meta['revoked_epoch']}",
                f"03_rearm drawer revoked_epoch mismatch: {dom.get('drawer_revoked_epoch')!r}",
            )
            check(
                f"E{meta['revoked_epoch']} revoked" in (dom.get("drawer_epoch_chain") or "")
                and f"E{pkt['authority_epoch']} granted" in (dom.get("drawer_epoch_chain") or ""),
                f"03_rearm drawer epoch chain mismatch: {dom.get('drawer_epoch_chain')!r}",
            )
            check(
                dom.get("drawer_plan_act_seq") == f"#{pkt['last_planner_seq']} \u2192 #{pkt['last_actuated_seq']}",
                f"03_rearm drawer Plan->Act seq mismatch: {dom.get('drawer_plan_act_seq')!r}",
            )
        checked_snapshots += 1

    # 3. Build receipt SHA-256 + 32/32 structured `<64-hex>  <path>` bindings
    receipt_meta = manifest.get("qnx_build_receipt", {})
    receipt_rel = receipt_meta.get("build_receipt_file", "docs/evidence/qnx-build-receipt.txt")
    receipt_expected_sha = receipt_meta.get("build_receipt_sha256", "")
    check(bool(receipt_expected_sha), "Missing qnx_build_receipt.build_receipt_sha256 in manifest.json")
    receipt_path = os.path.join(root_dir, receipt_rel)
    check(os.path.isfile(receipt_path), f"Missing build receipt: {receipt_rel}")
    check(sha256_file(receipt_path) == receipt_expected_sha, f"SHA-256 mismatch for {receipt_rel}")
    checked_public += 1

    with open(receipt_path, "r", encoding="utf-8") as f:
        receipt_txt = f.read()

    receipt_map = {}
    for line in receipt_txt.splitlines():
        m = re.match(r"^([0-9a-f]{64})\s{2}(.+)$", line.strip())
        if m:
            digest, rpath = m.group(1), m.group(2).strip()
            if rpath in receipt_map:
                check(receipt_map[rpath] == digest, f"Conflicting receipt entries for {rpath}")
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
            check(len(matches) == 1, f"Receipt path binding ambiguous or missing for {group_name}[{key}]: matches={matches}")
            actual_digest = receipt_map[matches[0]]
            check(
                actual_digest == expected_digest,
                f"Receipt digest mismatch for {group_name}[{key}] ({matches[0]}): receipt={actual_digest} manifest={expected_digest}",
            )
            receipt_checks += 1
    check(receipt_checks == EXPECTED_RECEIPT_TOTAL, f"Receipt bindings count {receipt_checks} != {EXPECTED_RECEIPT_TOTAL}")
    native_commit = receipt_meta.get("native_sources_commit", "")
    check(
        isinstance(native_commit, str) and bool(re.fullmatch(r"[0-9a-f]{40}", native_commit)),
        f"Missing or invalid qnx_build_receipt.native_sources_commit: {native_commit!r}",
    )
    m_receipt_commits = re.findall(r"^# native_sources_commit:\s*(\S+)\s*$", receipt_txt, re.M)
    check(
        len(m_receipt_commits) == 1
        and bool(re.fullmatch(r"[0-9a-f]{40}", m_receipt_commits[0]))
        and m_receipt_commits[0] == native_commit,
        f"Build receipt # native_sources_commit header mismatch in {receipt_rel}: header={m_receipt_commits!r} manifest={native_commit!r}",
    )
    m_receipt_sessions = re.findall(r"^# unified_boot_session:\s*(\S+)\s*$", receipt_txt, re.M)
    check(
        len(m_receipt_sessions) == 1 and norm_session(m_receipt_sessions[0]) == gate_session,
        f"Build receipt # unified_boot_session header mismatch in {receipt_rel}: header={m_receipt_sessions!r} expected={gate_session!r}",
    )

    # 4. Native QNX gate transcript + structured gate result JSON hashes & parsed values
    transcript_rel = gates_meta.get("transcript_file", "docs/evidence/native-qnx-gates.txt")
    transcript_expected_sha = gates_meta.get("transcript_sha256", "")
    check(bool(transcript_expected_sha), "Missing qnx_live_gates.transcript_sha256 in manifest.json")
    transcript_path = os.path.join(root_dir, transcript_rel)
    check(os.path.isfile(transcript_path), f"Missing transcript file: {transcript_rel}")
    check(sha256_file(transcript_path) == transcript_expected_sha, f"SHA-256 mismatch for {transcript_rel}")
    checked_public += 1

    res_json_rel = gates_meta.get("result_json_file", "docs/evidence/native-qnx-gates-result.json")
    res_json_expected_sha = gates_meta.get("result_json_sha256", "")
    check(bool(res_json_expected_sha), "Missing qnx_live_gates.result_json_sha256 in manifest.json")
    res_json_path = os.path.join(root_dir, res_json_rel)
    check(os.path.isfile(res_json_path), f"Missing structured gate result file: {res_json_rel}")
    check(sha256_file(res_json_path) == res_json_expected_sha, f"SHA-256 mismatch for {res_json_rel}")
    checked_public += 1

    with open(res_json_path, "r", encoding="utf-8") as f:
        gate_res = json.load(f)

    check(gate_res.get("schema") == 1 and gate_res.get("all_gates_passed") is True, "Gate result JSON failed all_gates_passed")
    check(norm_session(gate_res.get("boot_session", "")) == gate_session, "Gate result JSON boot_session mismatch")
    check(gate_res.get("reuse_session") is True, "Gate result JSON did not use --reuse-session unified boot")
    check(gate_res.get("gates_passed") == EXPECTED_GATES, f"Gate result JSON gates_passed mismatch: {gate_res.get('gates_passed')}")
    for fld in (
        "pci_edu_bar0_id",
        "pci_edu_liveness",
        "msi_irq_vector",
        "gate4_mode1_frame_seq",
        "gate4_mode1_post_ack_projections",
        "gate4_mode3_rejected_seq",
        "gate4_mode3_rejected_epoch",
        "gate4_mode3_current_epoch",
        "gate4_mode3_post_ack_rejections",
        "gate4b_pre_freeze_act_seq",
        "gate4b_final_pre_freeze_act_seq",
        "gate4b_pre_freeze_lease_ms",
        "gate4b_lease_expired_delta_ms",
        "gate4b_revoked_epoch",
        "gate4b_post_sigcont_mode0_rejections",
        "gate4b_planner_sigstop_pid",
        "gate5b_arbiter_pid",
        "gate5b_stop_rc",
        "gate5b_observed_state",
        "gate5b_cont_rc",
        "lost_encoder_steps",
        "operator_lease_probe",
        "authority_fence_probes",
        "owner_immutability_probe",
        "planner_restart_probe",
        "compounded_epoch_hwm_probe",
        "shm_corruption_probe",
        "gate7b_probes",
    ):
        check(
            gate_res.get(fld) == gates_meta.get(fld),
            f"Gate result JSON mismatch for {fld}: json={gate_res.get(fld)!r} manifest={gates_meta.get(fld)!r}",
        )
    for pos_fld in (
        "gate4_mode1_frame_seq",
        "gate4_mode1_post_ack_projections",
        "gate4_mode3_rejected_seq",
        "gate4_mode3_post_ack_rejections",
        "gate4_last_actuated_seq_frozen",
        "gate4b_pre_freeze_act_seq",
        "gate4b_final_pre_freeze_act_seq",
        "gate4b_pre_freeze_lease_ms",
        "gate4b_lease_expired_delta_ms",
        "gate4b_post_sigcont_mode0_rejections",
        "gate4b_planner_sigstop_pid",
        "gate5b_driver_pid",
        "gate5b_arbiter_pid",
        "gate5b_pre_laser_mw",
    ):
        val = gate_res.get(pos_fld)
        check(
            isinstance(val, int) and not isinstance(val, bool) and val > 0,
            f"Gate result JSON field {pos_fld} must be strictly positive int, got {val!r}",
        )
    check(
        gate_res["gate4b_final_pre_freeze_act_seq"] >= gate_res["gate4b_pre_freeze_act_seq"],
        "Gate 4b final_pre_freeze_act_seq must be >= pre_freeze_act_seq",
    )
    check(
        gate_res["gate4b_pre_freeze_lease_ms"] >= 140 and gate_res["gate4b_lease_expired_delta_ms"] >= 140,
        "Gate 4b lease window / expiry delta below 140 ms bound",
    )
    check(
        gate_res.get("gate4b_invalid_mode_rejections") == 0
        and not isinstance(gate_res.get("gate4b_invalid_mode_rejections"), bool),
        f"Gate 4b invalid_mode_rejections != 0: {gate_res.get('gate4b_invalid_mode_rejections')!r}",
    )
    check(
        gate_res["gate4_mode3_rejected_epoch"] != gate_res["gate4_mode3_current_epoch"],
        "Gate 4 Mode-3 rejected_epoch must differ from current_epoch",
    )
    check(
        gate_res["gate4_last_actuated_seq_frozen"] < gate_res["gate4_mode3_rejected_seq"],
        "Gate 4 Mode-3 frozen actuated seq must be strictly less than rejected seq",
    )
    check(gate_res.get("lost_encoder_steps") == 0, "lost_encoder_steps != 0")
    check(
        gate_res.get("gate5_driver_pid_before") == shot_drv_pids["02_dark_fault"],
        f"Gate 5 before PID {gate_res.get('gate5_driver_pid_before')} != 02_dark_fault driver PID {shot_drv_pids['02_dark_fault']}",
    )
    check(
        gate_res.get("gate5_driver_pid_before") != gate_res.get("gate5_driver_pid_after"),
        "Gate 5 driver respawn PID did not change",
    )
    check(gate_res.get("gate5b_driver_pid") == gate_res.get("gate5_driver_pid_after"), "Gate 5b PID != Gate 5 respawn PID")
    check(gate_res.get("gate5b_pre_laser_mw", 0) > 0 and gate_res.get("gate5b_post_laser_mw") == 0, "Gate 5b mW transition invalid")
    check(
        gate_res.get("gate5b_stop_rc") == 0
        and gate_res.get("gate5b_observed_state") == "STOPPED"
        and gate_res.get("gate5b_cont_rc") == 0,
        f"Gate 5b suspension verification invalid: {gate_res!r}",
    )
    arb5b_pid = gate_res["gate5b_arbiter_pid"]
    drv5b_pid = gate_res["gate5b_driver_pid"]
    wdog_before = gate_res.get("gate5b_watchdog_count_before")
    wdog_during = gate_res.get("gate5b_watchdog_count_during")
    check(
        isinstance(wdog_before, int) and not isinstance(wdog_before, bool) and wdog_before >= 0,
        f"Gate 5b gate5b_watchdog_count_before invalid: {wdog_before!r}",
    )
    check(
        isinstance(wdog_during, int) and not isinstance(wdog_during, bool) and wdog_during > wdog_before,
        f"Gate 5b gate5b_watchdog_count_during must exceed before: before={wdog_before!r} during={wdog_during!r}",
    )
    pidin_stopped_line = gate_res.get("gate5b_pidin_stopped_line", "")
    check(
        isinstance(pidin_stopped_line, str)
        and "\n" not in pidin_stopped_line
        and bool(re.search(rf"\b{arb5b_pid}\b.*\bSTOPPED\b.*\bsafety_arbiter\b", pidin_stopped_line)),
        f"Gate 5b gate5b_pidin_stopped_line invalid: {pidin_stopped_line!r}",
    )
    wdog_event_line = gate_res.get("gate5b_watchdog_event_line", "")
    wdog_event_re = rf"^[A-Z][a-z]{{2}}\s+\d{{2}}\s+\d{{2}}:\d{{2}}:\d{{2}}\.\d{{3}}\s+aegis_drv_pci\.{drv5b_pid}\b.*AUTONOMOUS_LEASE_INHIBIT"
    check(
        isinstance(wdog_event_line, str)
        and "\n" not in wdog_event_line
        and bool(re.match(wdog_event_re, wdog_event_line)),
        f"Gate 5b gate5b_watchdog_event_line invalid: {wdog_event_line!r}",
    )
    post_res_seq = gate_res.get("gate5b_post_resume_seq")
    check(
        isinstance(post_res_seq, int)
        and not isinstance(post_res_seq, bool)
        and post_res_seq > 0
        and gate_res.get("gate5b_post_resume_motion_mode") == "MOTION_INHIBITED"
        and gate_res.get("gate5b_post_resume_laser_mw") == 0
        and gate_res.get("gate5b_post_resume_output_confirmed") is True,
        f"Gate 5b post-resume confirmation invalid: {gate_res!r}",
    )
    check(
        [
            shot_drv_pids["01_daylight"],
            shot_drv_pids["02_dark_fault"],
            gate_res["gate5_driver_pid_after"],
        ]
        == gates_meta.get("sigsegv_respawn_pids"),
        f"sigsegv_respawn_pids mismatch against screenshot/Gate5 PIDs: {gates_meta.get('sigsegv_respawn_pids')}",
    )

    with open(transcript_path, "r", encoding="utf-8") as f:
        transcript_txt = f.read()

    irq_vec = gate_res.get("msi_irq_vector")
    check(
        isinstance(irq_vec, int) and not isinstance(irq_vec, bool) and irq_vec > 0,
        f"Invalid msi_irq_vector: {irq_vec!r}",
    )
    for snap_key in EXPECTED_SCREENSHOTS.values():
        check(
            snaps[snap_key].get("edu_irq_vector") == irq_vec,
            f"{snap_key} edu_irq_vector {snaps[snap_key].get('edu_irq_vector')!r} != msi_irq_vector {irq_vec!r}",
        )
    check("QNX noname 8.0.0" in transcript_txt, "QNX 8.0.0 uname -a missing in native-qnx-gates.txt")
    check(
        f"BAR0 ID=0x010000ED Liveness=0x5AA50FF0 irq_vector={irq_vec}" in transcript_txt,
        f"PCI BAR0/MSI line missing in native-qnx-gates.txt (expected irq_vector={irq_vec})",
    )
    check("[verify-gates] ALL LIVE QNX 8.0 GATES PASSED." in transcript_txt, "ALL LIVE QNX 8.0 GATES PASSED marker missing")

    transcript_sections = transcript_txt.split("=== POST-GATE GUEST INSPECTION ===")
    check(
        len(transcript_sections) == 2,
        f"Expected exactly 1 '=== POST-GATE GUEST INSPECTION ===' boundary in native-qnx-gates.txt, found {len(transcript_sections) - 1}",
    )
    gate_section, post_gate_section = transcript_sections

    check(
        len(re.findall(r"^\[GATE5B_RAW\]", transcript_txt, re.M)) == 6,
        "Expected exactly 6 [GATE5B_RAW] lines across native-qnx-gates.txt",
    )
    m5b_raw_stop_all = re.findall(r"^\[GATE5B_RAW\] stop_cmd: kill -STOP (\d+) -> STOP5B_RC=0$", gate_section, re.M)
    m5b_raw_pidin_all = re.findall(r"^\[GATE5B_RAW\] pidin_stopped: (.+)$", gate_section, re.M)
    m5b_raw_cnt_all = re.findall(r"^\[GATE5B_RAW\] watchdog_counts: before=(\d+) during=(\d+)$", gate_section, re.M)
    m5b_raw_ev_all = re.findall(r"^\[GATE5B_RAW\] watchdog_event: (.+)$", gate_section, re.M)
    m5b_raw_cont_all = re.findall(r"^\[GATE5B_RAW\] cont_cmd: kill -CONT (\d+) -> CONT5B_RC=0$", gate_section, re.M)
    m5b_raw_post_all = re.findall(
        r"^\[GATE5B_RAW\] post_resume_confirmed: seq=(\d+) mode=MOTION_INHIBITED laser_mw=0 actuator_output_confirmed=true$",
        gate_section,
        re.M,
    )
    check(
        all(
            len(matches) == 1
            for matches in (
                m5b_raw_stop_all,
                m5b_raw_pidin_all,
                m5b_raw_cnt_all,
                m5b_raw_ev_all,
                m5b_raw_cont_all,
                m5b_raw_post_all,
            )
        ),
        "Expected exactly one of each [GATE5B_RAW] evidence line in the gate section of native-qnx-gates.txt",
    )
    check(int(m5b_raw_stop_all[0]) == arb5b_pid, "Gate 5b raw stop_cmd arbiter pid mismatch")
    check(m5b_raw_pidin_all[0].strip() == pidin_stopped_line, "Gate 5b raw pidin_stopped mismatch against result JSON")
    check(
        int(m5b_raw_cnt_all[0][0]) == wdog_before and int(m5b_raw_cnt_all[0][1]) == wdog_during,
        "Gate 5b raw watchdog_counts mismatch against result JSON",
    )
    check(m5b_raw_ev_all[0].strip() == wdog_event_line, "Gate 5b raw watchdog_event mismatch against result JSON")

    slog_pattern = re.compile(
        rf"^\$ slog2info \| grep 'aegis_drv_pci\.{drv5b_pid}' \| tail -n 10\r?$",
        re.M,
    )
    slog_matches = list(slog_pattern.finditer(post_gate_section))
    check(
        len(slog_matches) == 1,
        f"Expected exactly 1 anchored post-gate slog2info command line for drv_pci_stage.{drv5b_pid}, found {len(slog_matches)}",
    )
    after_cmd = post_gate_section[slog_matches[0].end():]
    check(
        after_cmd.startswith("\n") or after_cmd.startswith("\r\n"),
        "Malformed newline after post-gate slog2info command line",
    )
    slog_lines = []
    saw_prompt_end = False
    slog_rec_re = re.compile(
        rf"^(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{{1,2}}\s+\d{{2}}:\d{{2}}:\d{{2}}\.\d{{3}}\s+"
        rf"aegis_drv_pci\.{drv5b_pid}\s+stage_hw\*?\s+\d+\s+\S.*$"
    )
    for raw_ln in after_cmd.splitlines()[1:]:
        stripped = raw_ln.strip()
        if stripped == "#":
            saw_prompt_end = True
            break
        if not stripped:
            continue
        check(
            not stripped.startswith("$") and not stripped.startswith("#") and not stripped.startswith("==="),
            f"Unexpected intervening command or section delimiter inside post-gate slog2info block: {stripped!r}",
        )
        check(
            slog_rec_re.match(stripped) is not None,
            f"Unexpected non-slog2info record inside post-gate slog2info block: {stripped!r}",
        )
        slog_lines.append(stripped)
    check(
        saw_prompt_end,
        "Post-gate slog2info command block is missing terminating '#' prompt line",
    )
    check(
        1 <= len(slog_lines) <= 10,
        f"Post-gate slog2info block must contain 1..10 records (tail -n 10), got {len(slog_lines)}",
    )
    check(
        wdog_event_line in slog_lines,
        f"Gate 5b raw slog2info event line missing from post-gate slog2info block: {wdog_event_line!r}",
    )
    check(int(m5b_raw_cont_all[0]) == arb5b_pid, "Gate 5b raw cont_cmd arbiter pid mismatch")
    check(int(m5b_raw_post_all[0]) == post_res_seq, "Gate 5b raw post_resume_confirmed seq mismatch against result JSON")

    m12 = re.search(rf"^\[PASS\] Gate 1 & Gate 2: QNX 8\.0 processes \(session={re.escape(gate_session)}\)", transcript_txt, re.M)
    m3 = re.search(r"^\[PASS\] Gate 3: Negative secpol EPERM matrix .* verified$", transcript_txt, re.M)
    m4 = re.search(
        r"^\[PASS\] Gate 4: Mode-1 CBF projection \(frame seq=(\d+) mode=1, \+([1-9]\d*) post-ack mode_cbf_projections\[1\], breaches=0\) "
        r"\+ Mode-3 stale replay \(rejected seq=(\d+) mode=3 epoch=(\d+) cur_epoch=(\d+), last_actuated_seq=(\d+) < (\d+), \+([1-9]\d*) post-ack mode_stale_rejections\[3\]\) verified$",
        transcript_txt,
        re.M,
    )
    m4b = re.search(
        r"^\[PASS\] Gate 4b: Frame receipt \(pre_seq=(\d+) final_seq=(\d+) mode=0 epoch=(\d+), lease=(\d+)ms\) -> "
        r"OS SIGSTOP \(pid=(\d+), rc=0\) -> LEASE_EXPIRED hold \(\+(\d+)ms, revoked_epoch=(\d+)==(\d+), 0 mW confirmed\) -> "
        r"SIGCONT \(rc=0, \+([1-9]\d*) resumed mode=0 proposals rejected while held\)$",
        transcript_txt,
        re.M,
    )
    m5 = re.search(r"^\[PASS\] Gate 5: SIGSEGV pid (\d+) -> (\d+), (\d+) lost steps, CRC valid, held until rearm$", transcript_txt, re.M)
    m5b = re.search(
        r"^\[PASS\] Gate 5b: Autonomous driver lease watchdog \(drv pid=(\d+)\) inhibited (\d+) mW -> (\d+) mW while safety_arbiter pid=(\d+) was SIGSTOPped \(stop_rc=(\d+), state=([A-Z]+), cont_rc=(\d+)\)$",
        transcript_txt,
        re.M,
    )
    probe_pat = (
        r"session=(0x[0-9A-Fa-f]+), nonce=([A-Za-z0-9_-]{1,32}), sync_elapsed_ms=(\d+), "
        r"snap_elapsed_ms=(\d+), target_age_ms=(\d+), rtt_ms=(\d+(?:\.\d+)?), "
        r"event_seq=(\d+)->(\d+), epoch=(\d+)->(\d+)"
    )
    m7b = re.search(
        rf"^\[PASS\] Gate 7b: Live QNX sync_clock probes verified \| standard\({probe_pat}\) \| reserved_nonce\({probe_pat}\)$",
        gate_section,
        re.M,
    )
    check(all((m12, m3, m4, m4b, m5, m5b, m7b)), "One or more [PASS] Gate lines failed strict parsing in native-qnx-gates.txt")
    check(int(m4.group(1)) == gates_meta["gate4_mode1_frame_seq"] and int(m4.group(1)) > 0, "Gate 4 m4 group 1 mismatch")
    check(int(m4.group(2)) == gates_meta["gate4_mode1_post_ack_projections"] and int(m4.group(2)) > 0, "Gate 4 m4 group 2 must be positive")
    check(int(m4.group(3)) == gates_meta["gate4_mode3_rejected_seq"] == int(m4.group(7)), "Gate 4 m4 rejected seq mismatch")
    check(int(m4.group(4)) == gates_meta["gate4_mode3_rejected_epoch"], "Gate 4 m4 rejected epoch mismatch")
    check(int(m4.group(5)) == gates_meta["gate4_mode3_current_epoch"], "Gate 4 m4 current epoch mismatch")
    check(int(m4.group(4)) != int(m4.group(5)), "Gate 4 m4 rejected epoch must differ from current epoch")
    check(int(m4.group(6)) == gate_res["gate4_last_actuated_seq_frozen"], "Gate 4 m4 frozen actuated seq mismatch")
    check(int(m4.group(6)) < int(m4.group(3)), "Gate 4 m4 last_actuated_seq must be strictly less than rejected seq")
    check(int(m4.group(8)) == gates_meta["gate4_mode3_post_ack_rejections"] and int(m4.group(8)) > 0, "Gate 4 m4 stale rejection count must be positive")
    check(int(m4b.group(1)) == gates_meta["gate4b_pre_freeze_act_seq"], "Gate 4b pre_seq mismatch")
    check(int(m4b.group(2)) == gates_meta["gate4b_final_pre_freeze_act_seq"], "Gate 4b final_seq mismatch")
    check(int(m4b.group(4)) == gates_meta["gate4b_pre_freeze_lease_ms"], "Gate 4b lease ms mismatch")
    check(int(m4b.group(5)) == gates_meta["gate4b_planner_sigstop_pid"], "Gate 4b planner pid mismatch")
    check(int(m4b.group(6)) == gates_meta["gate4b_lease_expired_delta_ms"], "Gate 4b elapsed delta mismatch")
    check(
        int(m4b.group(7)) == int(m4b.group(8)) == gates_meta["gate4b_revoked_epoch"] == int(m4b.group(3)),
        "Gate 4b revoked_epoch equality check failed",
    )
    check(int(m4b.group(9)) == gates_meta["gate4b_post_sigcont_mode0_rejections"] and int(m4b.group(9)) > 0, "Gate 4b post-SIGCONT count must be positive")
    check(int(m5.group(1)) == gate_res["gate5_driver_pid_before"], "Gate 5 driver pid before mismatch")
    check(int(m5.group(2)) == gate_res["gate5_driver_pid_after"], "Gate 5 driver pid after mismatch")
    check(int(m5.group(3)) == 0, "Gate 5 lost steps != 0")
    check(int(m5b.group(1)) == gate_res["gate5b_driver_pid"], "Gate 5b driver pid mismatch")
    check(int(m5b.group(2)) == gate_res["gate5b_pre_laser_mw"], "Gate 5b pre laser mW mismatch")
    check(int(m5b.group(3)) == gate_res["gate5b_post_laser_mw"] == 0, "Gate 5b post laser mW mismatch")
    check(int(m5b.group(4)) == gate_res["gate5b_arbiter_pid"] == gates_meta["gate5b_arbiter_pid"], "Gate 5b arbiter pid mismatch")
    check(int(m5b.group(5)) == 0 and m5b.group(6) == "STOPPED" and int(m5b.group(7)) == 0, "Gate 5b STOP/CONT state verification failed")

    probes = gate_res.get("gate7b_probes")
    check(isinstance(probes, list) and len(probes) == 2, f"Gate 7b gate7b_probes must be a 2-element list, got {probes!r}")
    expected_probe_keys = {
        "kind",
        "boot_session",
        "nonce",
        "sync_elapsed_ms",
        "snap_elapsed_ms",
        "target_age_ms",
        "rtt_ms",
        "pre_event_seq",
        "post_event_seq",
        "pre_epoch",
        "post_epoch",
    }

    def validate_gate7b_probe(probe: object, expected_kind: str, expected_exact_nonce: str | None, grp: tuple[str, ...]) -> None:
        check(isinstance(probe, dict) and set(probe.keys()) == expected_probe_keys, f"Gate 7b probe keys invalid: {probe!r}")
        check(probe["kind"] == expected_kind, f"Gate 7b probe kind mismatch: {probe['kind']!r} != {expected_kind!r}")
        probe_sess = norm_session(str(probe["boot_session"]))
        check(probe_sess == gate_session, f"Gate 7b {expected_kind} boot_session mismatch: {probe_sess} != {gate_session}")
        check(norm_session(grp[0]) == gate_session, f"Gate 7b {expected_kind} transcript session mismatch: {grp[0]!r}")
        p_nonce = probe["nonce"]
        check(
            isinstance(p_nonce, str) and bool(re.fullmatch(r"[A-Za-z0-9_-]{1,32}", p_nonce)),
            f"Gate 7b {expected_kind} invalid nonce: {p_nonce!r}",
        )
        if expected_exact_nonce is not None:
            check(p_nonce == expected_exact_nonce, f"Gate 7b {expected_kind} expected nonce={expected_exact_nonce!r}, got {p_nonce!r}")
        for int_nm in (
            "sync_elapsed_ms",
            "snap_elapsed_ms",
            "target_age_ms",
            "pre_event_seq",
            "post_event_seq",
            "pre_epoch",
            "post_epoch",
        ):
            iv = probe[int_nm]
            check(isinstance(iv, int) and not isinstance(iv, bool), f"Gate 7b {expected_kind} {int_nm} must be int, got {iv!r}")
        fv = probe["rtt_ms"]
        check(
            isinstance(fv, (int, float)) and not isinstance(fv, bool) and 0.0 <= float(fv) <= 250.0,
            f"Gate 7b {expected_kind} rtt_ms out of 0..250 ms bound: {fv!r}",
        )
        check(0 <= probe["sync_elapsed_ms"] <= probe["snap_elapsed_ms"], f"Gate 7b {expected_kind} sync_elapsed_ms > snap_elapsed_ms")
        check(
            probe["target_age_ms"] == (probe["snap_elapsed_ms"] - probe["sync_elapsed_ms"]) and 0 <= probe["target_age_ms"] <= 250,
            f"Gate 7b {expected_kind} target_age_ms invalid: {probe['target_age_ms']}",
        )
        check(probe["pre_event_seq"] == probe["post_event_seq"], f"Gate 7b {expected_kind} mutated event_seq")
        check(probe["pre_epoch"] == probe["post_epoch"], f"Gate 7b {expected_kind} mutated authority_epoch")
        check(grp[1] == p_nonce, f"Gate 7b {expected_kind} transcript nonce mismatch")
        check(int(grp[2]) == probe["sync_elapsed_ms"] and int(grp[3]) == probe["snap_elapsed_ms"], f"Gate 7b {expected_kind} transcript elapsed_ms mismatch")
        check(int(grp[4]) == probe["target_age_ms"], f"Gate 7b {expected_kind} transcript target_age_ms mismatch")
        check(abs(float(grp[5]) - float(fv)) <= 0.05, f"Gate 7b {expected_kind} transcript rtt_ms mismatch")
        check(int(grp[6]) == probe["pre_event_seq"] and int(grp[7]) == probe["post_event_seq"], f"Gate 7b {expected_kind} transcript event_seq mismatch")
        check(int(grp[8]) == probe["pre_epoch"] and int(grp[9]) == probe["post_epoch"], f"Gate 7b {expected_kind} transcript epoch mismatch")

    all_g = m7b.groups()
    validate_gate7b_probe(probes[0], "standard", None, all_g[0:10])
    validate_gate7b_probe(probes[1], "reserved_nonce", "drop_telemetry", all_g[10:20])

    m_op_lease = re.search(
        r"^\[PASS\] live_qnx_operator_lease: gw_pid=(\d+) polling_continued=true polled_snaps=(\d+) "
        r"epoch=(\d+)->(\d+) revoked_epoch=(\d+) event=OP_LINK_LOST$",
        gate_section,
        re.M,
    )
    check(m_op_lease is not None, "Missing strict [PASS] live_qnx_operator_lease line in native-qnx-gates.txt")
    op_probe = gate_res.get("operator_lease_probe")
    check(isinstance(op_probe, dict), f"Missing operator_lease_probe in result JSON: {op_probe!r}")
    check(gates_meta.get("operator_lease_probe") == op_probe, "manifest operator_lease_probe diverges from result JSON")
    check(
        op_probe.get("gw_pid") == int(m_op_lease.group(1))
        and op_probe.get("polling_continued") is True
        and isinstance(op_probe.get("polled_snaps_before_expiry"), int)
        and op_probe.get("polled_snaps_before_expiry") == int(m_op_lease.group(2))
        and op_probe.get("polled_snaps_before_expiry") >= 10
        and op_probe.get("pre_epoch") == int(m_op_lease.group(3))
        and op_probe.get("post_epoch") == int(m_op_lease.group(4))
        and op_probe.get("revoked_epoch") == int(m_op_lease.group(5)) == op_probe.get("pre_epoch")
        and op_probe.get("post_epoch") > op_probe.get("pre_epoch")
        and op_probe.get("event") == "OP_LINK_LOST"
        and op_probe.get("motion_mode") == "MOTION_INHIBITED"
        and op_probe.get("applied_laser_mw") == 0,
        f"operator_lease_probe invariant/transcript mismatch: {op_probe!r}",
    )

    m_sup = re.search(
        r"^\[PASS\] live_qnx_supervisor_unblocked: arb_pid=(\d+) state=STOPPED drv_pid=(\d+)->(\d+) kill_rc=0$",
        gate_section,
        re.M,
    )
    check(m_sup is not None, "Missing strict [PASS] live_qnx_supervisor_unblocked line in native-qnx-gates.txt")
    sup_probe = gate_res.get("supervisor_unblocked_probe")
    check(isinstance(sup_probe, dict), f"Missing supervisor_unblocked_probe in result JSON: {sup_probe!r}")
    check(gates_meta.get("supervisor_unblocked_probe") == sup_probe, "manifest supervisor_unblocked_probe diverges from result JSON")
    check(
        sup_probe.get("arbiter_pid") == int(m_sup.group(1)) == gate_res["gate5b_arbiter_pid"]
        and sup_probe.get("arbiter_state") == "STOPPED"
        and sup_probe.get("kill_rc") == 0
        and sup_probe.get("driver_pid_before") == int(m_sup.group(2)) == gate_res["gate5b_driver_pid"]
        and sup_probe.get("driver_pid_after") == int(m_sup.group(3))
        and sup_probe.get("driver_pid_after") != sup_probe.get("driver_pid_before"),
        f"supervisor_unblocked_probe invariant/transcript mismatch: {sup_probe!r}",
    )

    m_conn_rep = re.search(
        r"^\[PASS\] live_qnx_conn_replace_rearm: request_id=([A-Za-z0-9_-]+) "
        r"epoch=(\d+)->(\d+) rearm_rejections=(\d+)->(\d+) accepted=false$",
        gate_section,
        re.M,
    )
    check(m_conn_rep is not None, "Missing strict [PASS] live_qnx_conn_replace_rearm line in native-qnx-gates.txt")
    conn_probe = gate_res.get("conn_replace_probe")
    check(isinstance(conn_probe, dict), f"Missing conn_replace_probe in result JSON: {conn_probe!r}")
    check(gates_meta.get("conn_replace_probe") == conn_probe, "manifest conn_replace_probe diverges from result JSON")
    check(
        conn_probe.get("request_id") == m_conn_rep.group(1)
        and conn_probe.get("accepted") is False
        and conn_probe.get("epoch_before") == int(m_conn_rep.group(2))
        and conn_probe.get("epoch_after") == int(m_conn_rep.group(3)) == conn_probe.get("epoch_before")
        and conn_probe.get("rearm_rejections_before") == int(m_conn_rep.group(4))
        and conn_probe.get("rearm_rejections_after") == int(m_conn_rep.group(5))
        and conn_probe.get("rearm_rejections_after") > conn_probe.get("rearm_rejections_before")
        and conn_probe.get("motion_mode") == "MOTION_INHIBITED"
        and conn_probe.get("applied_laser_mw") == 0,
        f"conn_replace_probe invariant/transcript mismatch: {conn_probe!r}",
    )

    m_arb_rst = re.search(
        r"^\[PASS\] live_qnx_arbiter_restart: arb_pid=(\d+)->(\d+) drv_pid=(\d+) "
        r"epoch=(\d+)->(\d+)->(\d+) stale_fence_rejected=true breaches=0$",
        gate_section,
        re.M,
    )
    check(m_arb_rst is not None, "Missing strict [PASS] live_qnx_arbiter_restart line in native-qnx-gates.txt")
    arb_probe = gate_res.get("arbiter_restart_probe")
    check(isinstance(arb_probe, dict), f"Missing arbiter_restart_probe in result JSON: {arb_probe!r}")
    check(gates_meta.get("arbiter_restart_probe") == arb_probe, "manifest arbiter_restart_probe diverges from result JSON")
    check(
        arb_probe.get("arbiter_pid_before") == int(m_arb_rst.group(1))
        and arb_probe.get("arbiter_pid_after") == int(m_arb_rst.group(2))
        and arb_probe.get("arbiter_pid_after") != arb_probe.get("arbiter_pid_before")
        and isinstance(arb_probe.get("incarnation_before"), str)
        and isinstance(arb_probe.get("incarnation_after"), str)
        and bool(re.fullmatch(r"0x[0-9A-Fa-f]{1,16}", arb_probe["incarnation_before"]))
        and bool(re.fullmatch(r"0x[0-9A-Fa-f]{1,16}", arb_probe["incarnation_after"]))
        and arb_probe["incarnation_before"] != arb_probe["incarnation_after"]
        and arb_probe.get("driver_pid_preserved") == int(m_arb_rst.group(3)) == sup_probe["driver_pid_after"]
        and arb_probe.get("pre_epoch") == int(m_arb_rst.group(4))
        and arb_probe.get("restored_epoch") == int(m_arb_rst.group(5))
        and arb_probe.get("resumed_epoch") == int(m_arb_rst.group(6))
        and arb_probe.get("revoked_epoch") == arb_probe.get("pre_epoch")
        and arb_probe.get("restored_epoch") >= arb_probe.get("pre_epoch") + 1
        and arb_probe.get("resumed_epoch") == arb_probe.get("restored_epoch") + 1
        and arb_probe.get("stale_fence_rejected") is True
        and arb_probe.get("breaches") == 0,
        f"arbiter_restart_probe invariant/transcript mismatch: {arb_probe!r}",
    )

    m_gw_rst = re.search(
        r"^\[PASS\] live_qnx_gw_restart_rearm: gw_pid=(\d+)->(\d+)->(\d+) "
        r"close_revoke_epoch=(\d+)->(\d+) cross_restart_rearm=rejected\((\d+)->(\d+)\)$",
        gate_section,
        re.M,
    )
    check(m_gw_rst is not None, "Missing strict [PASS] live_qnx_gw_restart_rearm line in native-qnx-gates.txt")
    gw_probe = gate_res.get("gw_restart_probe")
    check(isinstance(gw_probe, dict), f"Missing gw_restart_probe in result JSON: {gw_probe!r}")
    check(gates_meta.get("gw_restart_probe") == gw_probe, "manifest gw_restart_probe diverges from result JSON")
    check(
        gw_probe.get("gw_pid_before") == int(m_gw_rst.group(1))
        and gw_probe.get("gw_pid_mid") == int(m_gw_rst.group(2))
        and gw_probe.get("gw_pid_after") == int(m_gw_rst.group(3))
        and len({gw_probe["gw_pid_before"], gw_probe["gw_pid_mid"], gw_probe["gw_pid_after"]}) == 3
        and gw_probe.get("close_revoke_epoch_before") == int(m_gw_rst.group(4))
        and gw_probe.get("close_revoke_epoch_after") == int(m_gw_rst.group(5))
        and gw_probe.get("close_revoke_epoch_after") >= gw_probe.get("close_revoke_epoch_before") + 1
        and gw_probe.get("cross_restart_rearm_accepted") is False
        and gw_probe.get("rearm_rejections_before") == int(m_gw_rst.group(6))
        and gw_probe.get("rearm_rejections_after") == int(m_gw_rst.group(7))
        and gw_probe.get("rearm_rejections_after") > gw_probe.get("rearm_rejections_before")
        and gw_probe.get("motion_mode") == "MOTION_INHIBITED"
        and gw_probe.get("applied_laser_mw") == 0,
        f"gw_restart_probe invariant/transcript mismatch: {gw_probe!r}",
    )

    m_sim_rst = re.search(
        r"^\[PASS\] live_qnx_simultaneous_restart: arb_pid=(\d+)->(\d+) drv_pid=(\d+)->(\d+) "
        r"epoch=(\d+)->(\d+) inc_changed=true drv_fd_leaks=0 breaches=0$",
        gate_section,
        re.M,
    )
    check(m_sim_rst is not None, "Missing strict [PASS] live_qnx_simultaneous_restart line in native-qnx-gates.txt")
    sim_probe = gate_res.get("simultaneous_restart_probe")
    check(isinstance(sim_probe, dict), f"Missing simultaneous_restart_probe in result JSON: {sim_probe!r}")
    check(gates_meta.get("simultaneous_restart_probe") == sim_probe, "manifest simultaneous_restart_probe diverges from result JSON")
    fd_audit = sim_probe.get("fd_audit")
    expected_fd_procs = ("supervisor_d", "drv_pci_stage", "safety_arbiter", "ai_planner", "telemetry_gw")
    check(
        isinstance(fd_audit, dict)
        and fd_audit.get("total_leaks") == 0
        and isinstance(fd_audit.get("processes"), list)
        and len(fd_audit["processes"]) == 5
        and [p.get("process") for p in fd_audit["processes"] if isinstance(p, dict)] == list(expected_fd_procs)
        and all(
            isinstance(p, dict)
            and isinstance(p.get("pid"), int) and p["pid"] > 0
            and p.get("rc") == 0
            and isinstance(p.get("entries"), int) and p["entries"] >= 3
            and p.get("leaks") == 0
            for p in fd_audit["processes"]
        ),
        f"simultaneous_restart_probe.fd_audit invalid or incomplete 5-process audit: {fd_audit!r}",
    )
    m_fd_audit = re.search(
        r"^\[PASS\] live_qnx_5proc_fd_audit: processes=5 total_leaks=0 details=([^\r\n]+)$",
        gate_section,
        re.M,
    )
    check(m_fd_audit is not None, "Missing strict [PASS] live_qnx_5proc_fd_audit line in native-qnx-gates.txt")
    fd_forbid_map = {
        "supervisor_d": ("/dev/aegis/stage_hw", "/dev/aegis/intent", "/dev/aegis/telemetry", ":8080"),
        "drv_pci_stage": ("/dev/aegis/operator", "/dev/aegis/intent", "/dev/aegis/telemetry", ":8080"),
        "safety_arbiter": (":8080",),
        "ai_planner": ("/dev/aegis/operator", "/dev/aegis/stage_hw", "/dev/aegis/telemetry", ":8080"),
        "telemetry_gw": ("/dev/aegis/stage_hw", "/dev/aegis/intent"),
    }
    raw_fd_pids = set()
    for p_entry in fd_audit["processes"]:
        pname = p_entry["process"]
        ppid = int(p_entry["pid"])
        raw_fd_pids.add(ppid)
        if pname == "safety_arbiter":
            check(ppid == int(sim_probe["arbiter_pid_after"]), f"FD audit arbiter PID {ppid} != sim_probe {sim_probe['arbiter_pid_after']}")
        elif pname == "drv_pci_stage":
            check(ppid == int(sim_probe["driver_pid_after"]), f"FD audit driver PID {ppid} != sim_probe {sim_probe['driver_pid_after']}")
        m_raw_blk = re.search(
            rf"^\[FD_AUDIT_RAW:{re.escape(pname)}:{ppid}\]\r?\n(.*?)\r?\n\[/FD_AUDIT_RAW:{re.escape(pname)}:{ppid}\]$",
            gate_section,
            re.M | re.S,
        )
        check(m_raw_blk is not None, f"Missing raw [FD_AUDIT_RAW:{pname}:{ppid}] block in transcript")
        blk_lines = [ln for ln in m_raw_blk.group(1).splitlines() if ln.strip()]
        parsed_fds = []
        for ln in blk_lines:
            if re.match(r"^\s*pid\s+name\b", ln, re.I):
                continue
            if re.match(r"^\s*\d+[a-zA-Z]*\s+\d+\s+\S", ln):
                parsed_fds.append(ln)
        check(len(parsed_fds) == p_entry["entries"] and len(parsed_fds) >= 3, f"FD raw entry count mismatch for {pname}: parsed={len(parsed_fds)} json={p_entry['entries']}")
        for forbid in fd_forbid_map[pname]:
            check(not any(forbid in ln for ln in parsed_fds), f"Forbidden FD {forbid} found in raw [FD_AUDIT_RAW:{pname}:{ppid}]")
    check(len(raw_fd_pids) == 5, f"Expected 5 unique PIDs in fd_audit, got {sorted(raw_fd_pids)}")
    check(
        sim_probe.get("arbiter_pid_before") == int(m_sim_rst.group(1))
        and sim_probe.get("arbiter_pid_after") == int(m_sim_rst.group(2))
        and sim_probe.get("arbiter_pid_after") != sim_probe.get("arbiter_pid_before")
        and sim_probe.get("driver_pid_before") == int(m_sim_rst.group(3))
        and sim_probe.get("driver_pid_after") == int(m_sim_rst.group(4))
        and sim_probe.get("driver_pid_after") != sim_probe.get("driver_pid_before")
        and isinstance(sim_probe.get("incarnation_before"), str)
        and isinstance(sim_probe.get("incarnation_after"), str)
        and bool(re.fullmatch(r"0x[0-9A-Fa-f]{1,16}", sim_probe["incarnation_before"]))
        and bool(re.fullmatch(r"0x[0-9A-Fa-f]{1,16}", sim_probe["incarnation_after"]))
        and sim_probe["incarnation_before"] != sim_probe["incarnation_after"]
        and sim_probe.get("epoch_before") == int(m_sim_rst.group(5))
        and sim_probe.get("epoch_after") == int(m_sim_rst.group(6))
        and sim_probe.get("epoch_after") >= sim_probe.get("epoch_before") + 1
        and sim_probe.get("drv_fd_leaks") == 0
        and sim_probe.get("breaches") == 0,
        f"simultaneous_restart_probe invariant/transcript mismatch: {sim_probe!r}",
    )

    m_own = re.search(
        r"^\[PASS\] live_qnx_owner_immutability: owner=verify_qnx_op rogue=rogue_op_2 "
        r"epoch=(\d+) denials=(\d+)->(\d+) disarm_ack_req=([A-Za-z0-9_-]+) disarm_ack_ep=(\d+)$",
        gate_section,
        re.M,
    )
    check(m_own is not None, "Missing strict [PASS] live_qnx_owner_immutability line in native-qnx-gates.txt")
    own_probe = gate_res.get("owner_immutability_probe")
    check(isinstance(own_probe, dict), f"Missing owner_immutability_probe in result JSON: {own_probe!r}")
    check(gates_meta.get("owner_immutability_probe") == own_probe, "manifest owner_immutability_probe diverges from result JSON")
    check(
        own_probe.get("owner_id") == "verify_qnx_op"
        and own_probe.get("rogue_id") == "rogue_op_2"
        and own_probe.get("epoch") == int(m_own.group(1))
        and own_probe.get("denials_before") == int(m_own.group(2))
        and own_probe.get("denials_after") == int(m_own.group(3))
        and own_probe["denials_after"] >= own_probe["denials_before"] + 3
        and own_probe.get("op_owner_denied_events", 0) >= 3
        and own_probe.get("target_unchanged") is True
        and own_probe.get("mode_unchanged") is True
        and own_probe.get("freeze_blocked") is True
        and own_probe.get("disarm_ack_request_id") == m_own.group(4)
        and own_probe.get("disarm_ack_operator_id") == "verify_qnx_op"
        and own_probe.get("disarm_ack_epoch") == int(m_own.group(5)) == own_probe["epoch"] + 1,
        f"owner_immutability_probe invariant/transcript mismatch: {own_probe!r}",
    )

    m_pl_rst = re.search(
        r"^\[PASS\] live_qnx_planner_restart: planner_pid=(\d+)->(\d+) "
        r"epoch=(\d+)->(\d+)->(\d+) pre_seq=(\d+) held_seq=0 resumed_seq=(\d+) breaches=0$",
        gate_section,
        re.M,
    )
    check(m_pl_rst is not None, "Missing strict [PASS] live_qnx_planner_restart line in native-qnx-gates.txt")
    pl_probe = gate_res.get("planner_restart_probe")
    check(isinstance(pl_probe, dict), f"Missing planner_restart_probe in result JSON: {pl_probe!r}")
    check(gates_meta.get("planner_restart_probe") == pl_probe, "manifest planner_restart_probe diverges from result JSON")
    check(
        pl_probe.get("planner_pid_before") == int(m_pl_rst.group(1))
        and pl_probe.get("planner_pid_after") == int(m_pl_rst.group(2))
        and pl_probe["planner_pid_after"] != pl_probe["planner_pid_before"]
        and pl_probe.get("epoch_before") == int(m_pl_rst.group(3))
        and pl_probe.get("revoked_hold_epoch") == int(m_pl_rst.group(4))
        and pl_probe.get("resumed_epoch") == int(m_pl_rst.group(5))
        and pl_probe["revoked_hold_epoch"] >= pl_probe["epoch_before"] + 1
        and pl_probe["resumed_epoch"] == pl_probe["revoked_hold_epoch"] + 1
        and pl_probe.get("pre_seq") == int(m_pl_rst.group(6)) >= 2
        and pl_probe.get("held_seq") == 0
        and pl_probe.get("resumed_seq") == int(m_pl_rst.group(7)) >= 1
        and pl_probe.get("event") == "PLANNER_RESTARTED"
        and pl_probe.get("breaches") == 0,
        f"planner_restart_probe invariant/transcript mismatch: {pl_probe!r}",
    )

    m_hwm = re.search(
        r"^\[PASS\] live_qnx_compounded_epoch_hwm: arb_pid=(\d+)->(\d+) "
        r"restarts=(\d+)->(\d+) epoch=(\d+)->(\d+)->(\d+) "
        r"drv_stopped=true counters_preserved=true witness_persisted=true stale_rejected=true breaches=0$",
        gate_section,
        re.M,
    )
    check(m_hwm is not None, "Missing strict [PASS] live_qnx_compounded_epoch_hwm line in native-qnx-gates.txt")
    hwm_probe = gate_res.get("compounded_epoch_hwm_probe")
    check(isinstance(hwm_probe, dict), f"Missing compounded_epoch_hwm_probe in result JSON: {hwm_probe!r}")
    check(gates_meta.get("compounded_epoch_hwm_probe") == hwm_probe, "manifest compounded_epoch_hwm_probe diverges from result JSON")
    check(
        hwm_probe.get("arbiter_pid_before") == int(m_hwm.group(1))
        and hwm_probe.get("arbiter_pid_after") == int(m_hwm.group(2))
        and hwm_probe["arbiter_pid_after"] != hwm_probe["arbiter_pid_before"]
        and hwm_probe.get("restarts_before") == int(m_hwm.group(3))
        and hwm_probe.get("restarts_after") == int(m_hwm.group(4))
        and hwm_probe["restarts_after"] >= hwm_probe["restarts_before"] + 1
        and hwm_probe.get("disarm1_epoch") == int(m_hwm.group(5))
        and hwm_probe.get("disarm2_epoch") == int(m_hwm.group(6))
        and hwm_probe.get("restored_epoch") == int(m_hwm.group(7))
        and hwm_probe["disarm2_epoch"] >= hwm_probe["disarm1_epoch"] + 1
        and hwm_probe["restored_epoch"] >= hwm_probe["disarm2_epoch"] + 1
        and hwm_probe.get("driver_stopped_during_disarms") is True
        and hwm_probe.get("counters_preserved") is True
        and hwm_probe.get("session_witness_persisted") is True
        and hwm_probe.get("incarnation_changed") is True
        and hwm_probe.get("stale_fence_rejected") is True
        and hwm_probe.get("min_clearance_preserved") is True
        and hwm_probe.get("min_cbf_h_preserved") is True
        and hwm_probe.get("breaches") == 0,
        f"compounded_epoch_hwm_probe invariant/transcript mismatch: {hwm_probe!r}",
    )

    m_shm_corrupt = re.search(
        r"^\[PASS\] live_qnx_shm_corruption: slot1_fallback_ep=(\d+)->(\d+) "
        r"corrupt_arb=(\d+)->(\d+) witness_corrupt=true rearm_rejected=(\d+)->(\d+) laser_mw=0$",
        gate_section,
        re.M,
    )
    check(m_shm_corrupt is not None, "Missing strict [PASS] live_qnx_shm_corruption line in native-qnx-gates.txt")
    shm_probe = gate_res.get("shm_corruption_probe")
    check(isinstance(shm_probe, dict), f"Missing shm_corruption_probe in result JSON: {shm_probe!r}")
    check(gates_meta.get("shm_corruption_probe") == shm_probe, "manifest shm_corruption_probe diverges from result JSON")
    check(
        shm_probe.get("slot1_fallback_epoch") == int(m_shm_corrupt.group(2))
        and int(m_shm_corrupt.group(2)) >= int(m_shm_corrupt.group(1)) + 1
        and shm_probe.get("arbiter_pid_slot1_fallback") == int(m_shm_corrupt.group(3))
        and shm_probe.get("arbiter_pid_corrupt") == int(m_shm_corrupt.group(4))
        and shm_probe["arbiter_pid_corrupt"] != shm_probe["arbiter_pid_slot1_fallback"]
        and shm_probe.get("witness_corrupt_event") is True
        and shm_probe.get("session_witness_persisted") is False
        and shm_probe.get("rearm_eligible") is False
        and shm_probe.get("rearm_rejections_before") == int(m_shm_corrupt.group(5))
        and shm_probe.get("rearm_rejections_after") == int(m_shm_corrupt.group(6))
        and shm_probe["rearm_rejections_after"] > shm_probe["rearm_rejections_before"]
        and shm_probe.get("motion_mode") == "MOTION_INHIBITED"
        and shm_probe.get("applied_laser_mw") == 0,
        f"shm_corruption_probe invariant/transcript mismatch: {shm_probe!r}",
    )

    m_fence = re.search(
        rf"^\[PASS\] live_qnx_authority_fence: session={re.escape(gate_session)} cur_epoch=(\d+) "
        rf"missing_fence=rejected\(followup_rearm_rejected\) partial_fence=rejected\(followup_rearm_rejected\) "
        rf"stale_epoch=rejected\((\d+)->(\d+)\) wrong_session=rejected\((\d+)->(\d+)\)$",
        gate_section,
        re.M,
    )
    check(m_fence is not None, "Missing strict [PASS] live_qnx_authority_fence line in native-qnx-gates.txt")
    fence_ep = int(m_fence.group(1))
    st_before, st_after = int(m_fence.group(2)), int(m_fence.group(3))
    ws_before, ws_after = int(m_fence.group(4)), int(m_fence.group(5))
    check(fence_ep > 0 and st_after > st_before and ws_before == st_after and ws_after > ws_before, "Invalid live_qnx_authority_fence transcript progression")
    fence_probes = gate_res.get("authority_fence_probes")
    check(isinstance(fence_probes, list) and len(fence_probes) == 4, f"authority_fence_probes must be a 4-element list, got {fence_probes!r}")
    expected_fence_kinds = ["missing_fence", "partial_fence", "stale_epoch", "wrong_session"]
    check([p.get("kind") for p in fence_probes if isinstance(p, dict)] == expected_fence_kinds, f"authority_fence_probes kinds mismatch: {fence_probes!r}")
    for fp in fence_probes:
        check(
            isinstance(fp, dict)
            and fp.get("accepted") is False
            and isinstance(fp.get("epoch_before"), int)
            and fp.get("epoch_before") == fence_ep
            and fp.get("epoch_after") == fence_ep,
            f"Invalid authority_fence_probe invariants: {fp!r}",
        )
    check(
        set(fence_probes[0].keys()) == {"kind", "accepted", "epoch_before", "epoch_after", "target_vector_unchanged", "followup_rearm_rejected"}
        and fence_probes[0].get("target_vector_unchanged") is True
        and fence_probes[0].get("followup_rearm_rejected") is True
        and set(fence_probes[1].keys()) == {"kind", "accepted", "epoch_before", "epoch_after", "target_vector_unchanged", "followup_rearm_rejected"}
        and fence_probes[1].get("target_vector_unchanged") is True
        and fence_probes[1].get("followup_rearm_rejected") is True
        and fence_probes[2].get("rearm_rejections_before") == st_before
        and fence_probes[2].get("rearm_rejections_after") == st_after
        and fence_probes[3].get("rearm_rejections_before") == ws_before
        and fence_probes[3].get("rearm_rejections_after") == ws_after,
        f"authority_fence_probes mismatch against live_qnx_authority_fence transcript: {fence_probes!r}",
    )
    checked_gates = 8

    with open(os.path.join(root_dir, "docs/qnx-evidence.md"), "r", encoding="utf-8") as f:
        check(gate_session in f.read(), f"Unified boot_session {gate_session} missing from docs/qnx-evidence.md")

    # 5. Frontend + gateway + dist build provenance (docs/evidence/browser-provenance.json)
    prov_rel = manifest.get("browser_provenance_file", "docs/evidence/browser-provenance.json")
    prov_expected_sha = manifest.get("browser_provenance_sha256", "")
    check(bool(prov_expected_sha), "Missing browser_provenance_sha256 in manifest.json")
    prov_path = os.path.join(root_dir, prov_rel)
    check(os.path.isfile(prov_path), f"Missing browser provenance file: {prov_rel}")
    check(sha256_file(prov_path) == prov_expected_sha, f"SHA-256 mismatch for {prov_rel}")
    checked_public += 1

    with open(prov_path, "r", encoding="utf-8") as f:
        browser_prov = json.load(f)
    check(browser_prov.get("schema") == 1, f"Invalid schema in {prov_rel}")
    check(norm_session(browser_prov.get("boot_session", "")) == gate_session, f"boot_session mismatch in {prov_rel}")
    capture_commit = browser_prov.get("capture_build_commit", "")
    check(bool(re.fullmatch(r"[0-9a-f]{40}", str(capture_commit))), f"Invalid capture_build_commit in {prov_rel}: {capture_commit!r}")

    console_entries = browser_prov.get("console_files_sha256", {})
    check(
        isinstance(console_entries, dict) and set(console_entries.keys()) == EXPECTED_BROWSER_FILES,
        f"Exact key-set mismatch in console_files_sha256: missing={sorted(EXPECTED_BROWSER_FILES - set(console_entries.keys()))} "
        f"extra={sorted(set(console_entries.keys()) - EXPECTED_BROWSER_FILES)}",
    )
    checked_browser = 0
    for rel_path, expected in console_entries.items():
        full_path = os.path.join(root_dir, rel_path)
        check(os.path.isfile(full_path), f"Missing console file listed in browser-provenance.json: {rel_path}")
        actual = sha256_file(full_path)
        check(actual == expected, f"Console SHA-256 mismatch for {rel_path}: actual={actual} expected={expected}")
        checked_browser += 1
    check(checked_browser == EXPECTED_BROWSER_TOTAL, f"Browser file count {checked_browser} != {EXPECTED_BROWSER_TOTAL}")

    dist_entries = browser_prov.get("built_dist_assets_sha256", {})
    check(isinstance(dist_entries, dict) and len(dist_entries) >= 3, "Missing built_dist_assets_sha256 entries")
    check("index.html" in dist_entries, "Missing index.html in built_dist_assets_sha256")
    check(any(k.endswith(".js") for k in dist_entries), "Missing JS bundle in built_dist_assets_sha256")
    check(any(k.endswith(".css") for k in dist_entries), "Missing CSS asset in built_dist_assets_sha256")
    for dist_rel, dist_sha in dist_entries.items():
        check(bool(re.fullmatch(r"[0-9a-f]{64}", str(dist_sha))), f"Invalid SHA-256 for dist asset {dist_rel}: {dist_sha!r}")

    if check_dist:
        dist_dir = os.path.join(root_dir, "console/web/dist")
        check(os.path.isdir(dist_dir), "Missing console/web/dist directory for --check-dist")
        actual_dist = {}
        for walk_root, _, files in os.walk(dist_dir):
            for fname in files:
                abs_f = os.path.join(walk_root, fname)
                rel_f = os.path.relpath(abs_f, dist_dir).replace(os.sep, "/")
                actual_dist[rel_f] = sha256_file(abs_f)
        check(
            set(actual_dist.keys()) == set(dist_entries.keys()),
            f"Live dist file set mismatch: missing={sorted(set(dist_entries.keys()) - set(actual_dist.keys()))} "
            f"extra={sorted(set(actual_dist.keys()) - set(dist_entries.keys()))}",
        )
        for dist_rel, expected_sha in dist_entries.items():
            check(
                actual_dist[dist_rel] == expected_sha,
                f"Live dist SHA-256 mismatch for {dist_rel}: actual={actual_dist[dist_rel]} expected={expected_sha}",
            )

    # 6. Fail-closed git ancestry + dynamic console/ coverage check
    check(bool(native_commit), "Missing qnx_build_receipt.native_sources_commit")
    if require_git:
        check(os.path.isdir(os.path.join(root_dir, ".git")), "Missing .git directory for fail-closed native commit ancestry check")
        chk = subprocess.run(["git", "-C", root_dir, "cat-file", "-e", f"{native_commit}^{{commit}}"], capture_output=True)
        check(chk.returncode == 0, f"Pinned native_sources_commit {native_commit} missing from local git history (use full checkout fetch-depth: 0)")
        anc = subprocess.run(["git", "-C", root_dir, "merge-base", "--is-ancestor", native_commit, "HEAD"], capture_output=True)
        check(anc.returncode == 0, f"Pinned native_sources_commit {native_commit} is not an ancestor of HEAD")
        diff_out = subprocess.check_output(
            ["git", "-C", root_dir, "diff", "--name-only", f"{native_commit}..HEAD"],
            text=True,
        ).splitlines()
        pinned_keys = EXPECTED_NATIVE_SOURCES | EXPECTED_BUILD_INPUTS
        overlap = sorted(pinned_keys.intersection(diff_out))
        check(not overlap, f"Pinned native/build files changed after native_sources_commit {native_commit}: {overlap}")

        git_console = set(
            subprocess.check_output(
                ["git", "-C", root_dir, "ls-files", "--", "console/"],
                text=True,
            ).splitlines()
        )
        check(
            git_console == set(console_entries.keys()),
            f"Tracked git console/ inventory diverges from browser-provenance.json: missing={sorted(git_console - set(console_entries.keys()))} "
            f"extra={sorted(set(console_entries.keys()) - git_console)}",
        )

        chk_cap = subprocess.run(["git", "-C", root_dir, "cat-file", "-e", f"{capture_commit}^{{commit}}"], capture_output=True)
        check(chk_cap.returncode == 0, f"Pinned capture_build_commit {capture_commit} missing from local git history")
        anc_cap = subprocess.run(["git", "-C", root_dir, "merge-base", "--is-ancestor", capture_commit, "HEAD"], capture_output=True)
        check(anc_cap.returncode == 0, f"Pinned capture_build_commit {capture_commit} is not an ancestor of HEAD")
        diff_cap = subprocess.check_output(
            ["git", "-C", root_dir, "diff", "--name-only", f"{capture_commit}..HEAD"],
            text=True,
        ).splitlines()
        cap_overlap = sorted(
            p for p in diff_cap if p == "scripts/capture-evidence.mjs" or p.startswith("console/")
        )
        check(not cap_overlap, f"Console or capture script files changed after capture_build_commit {capture_commit}: {cap_overlap}")

    # 7. Optional local licensed QNX ELF/IFS/secpol check
    checked_qnx_files = 0
    expected_qnx_total = 0
    if check_qnx_artifacts:
        expected_qnx_total = EXPECTED_QNX_LOCAL_STRICT if strict_preboot_disk else EXPECTED_QNX_LOCAL_BASE
        for rel_art, expected_digest in artifacts_entries.items():
            if rel_art.startswith("qemu-vm/"):
                check(bool(image_dir), f"Missing --image-dir for {rel_art}")
                local_art = os.path.join(image_dir, rel_art[len("qemu-vm/"):])
            else:
                local_art = os.path.join(root_dir, rel_art)
            check(os.path.isfile(local_art), f"Missing local QNX artifact: {local_art}")
            actual = sha256_file(local_art)
            check(actual == expected_digest, f"Local QNX artifact mismatch for {local_art}: actual={actual} expected={expected_digest}")
            checked_qnx_files += 1

        for key, expected_digest in host_in_entries.items():
            if key == "merged.secpol":
                check(bool(policy_path), "Missing --policy for merged.secpol")
                local_in = policy_path
            elif key.startswith("qemu-vm/"):
                check(bool(image_dir), f"Missing --image-dir for {key}")
                local_in = os.path.join(image_dir, key[len("qemu-vm/"):])
            else:
                local_in = os.path.join(root_dir, key)
            check(os.path.isfile(local_in), f"Missing local QNX host image input: {local_in}")
            actual = sha256_file(local_in)
            check(actual == expected_digest, f"Local QNX image input mismatch for {local_in}: actual={actual} expected={expected_digest}")
            checked_qnx_files += 1

        if strict_preboot_disk:
            for key in EXPECTED_PREBOOT_DISKS:
                expected_digest = preboot_entries[key]
                check(bool(image_dir) and key.startswith("qemu-vm/"), f"Cannot locate pre-boot disk artifact {key}")
                local_disk = os.path.join(image_dir, key[len("qemu-vm/"):])
                check(os.path.isfile(local_disk), f"Missing pre-boot disk artifact: {local_disk}")
                actual = sha256_file(local_disk)
                check(actual == expected_digest, f"Pre-boot disk mismatch for {local_disk}: actual={actual} expected={expected_digest}")
                checked_qnx_files += 1
        check(checked_qnx_files == expected_qnx_total, f"QNX artifact count {checked_qnx_files} != {expected_qnx_total}")

    check(checked_public == EXPECTED_PUBLIC_TOTAL, f"Public digest count {checked_public} != {EXPECTED_PUBLIC_TOTAL}")
    check(checked_snapshots == EXPECTED_SNAPSHOT_TOTAL, f"Snapshot count {checked_snapshots} != {EXPECTED_SNAPSHOT_TOTAL}")
    check(checked_gates == EXPECTED_GATES_TOTAL, f"Gate count {checked_gates} != {EXPECTED_GATES_TOTAL}")

    return {
        "checked_public": checked_public,
        "expected_public": EXPECTED_PUBLIC_TOTAL,
        "checked_browser": checked_browser,
        "expected_browser": EXPECTED_BROWSER_TOTAL,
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
        prov_rel = manifest.get("browser_provenance_file", "docs/evidence/browser-provenance.json")
        needed = (
            list(manifest["native_sources_sha256"].keys())
            + list(manifest["build_inputs_sha256"].keys())
            + list(manifest["screenshots_1440x900"].keys())
            + list(EXPECTED_BROWSER_FILES)
            + [
                manifest_rel,
                manifest.get("unified_telemetry_snapshots_file", "docs/evidence/unified-telemetry-snapshots.json"),
                prov_rel,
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
            check(len(h_idxs) >= 2, "Expected >= 2 receipt hash lines in m_swap_receipt")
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
            check(m_rev is not None, "Expected revoked_epoch pattern in transcript")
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

        def m_gate4_equal_epoch(d: str) -> None:
            tp = os.path.join(d, manifest["qnx_live_gates"]["transcript_file"])
            txt = open(tp, "r", encoding="utf-8").read()
            m_ep = re.search(r"epoch=(\d+)\s+cur_epoch=(\d+)", txt)
            check(m_ep is not None, "Expected epoch/cur_epoch pattern in transcript")
            txt2 = txt.replace(m_ep.group(0), f"epoch={m_ep.group(1)} cur_epoch={m_ep.group(1)}", 1)
            open(tp, "w", encoding="utf-8").write(txt2)
            mp = os.path.join(d, manifest_rel)
            mdata = json.load(open(mp, "r", encoding="utf-8"))
            mdata["qnx_live_gates"]["transcript_sha256"] = sha256_file(tp)
            open(mp, "w", encoding="utf-8").write(json.dumps(mdata, indent=2))

        def m_gate4_seq_not_less(d: str) -> None:
            tp = os.path.join(d, manifest["qnx_live_gates"]["transcript_file"])
            txt = open(tp, "r", encoding="utf-8").read()
            m_seq = re.search(r"rejected seq=(\d+) mode=3 epoch=(\d+) cur_epoch=(\d+), last_actuated_seq=(\d+) < (\d+)", txt)
            check(m_seq is not None, "Expected Gate 4 seq pattern in transcript")
            rej_seq = m_seq.group(1)
            old_part = f"last_actuated_seq={m_seq.group(4)} < {m_seq.group(5)}"
            new_part = f"last_actuated_seq={rej_seq} < {rej_seq}"
            txt2 = txt.replace(old_part, new_part, 1)
            open(tp, "w", encoding="utf-8").write(txt2)
            mp = os.path.join(d, manifest_rel)
            mdata = json.load(open(mp, "r", encoding="utf-8"))
            mdata["qnx_live_gates"]["transcript_sha256"] = sha256_file(tp)
            open(mp, "w", encoding="utf-8").write(json.dumps(mdata, indent=2))

        def m_gate4b_rhs_epoch_mismatch(d: str) -> None:
            tp = os.path.join(d, manifest["qnx_live_gates"]["transcript_file"])
            txt = open(tp, "r", encoding="utf-8").read()
            m_rev = re.search(r"revoked_epoch=(\d+)==(\d+)", txt)
            check(m_rev is not None, "Expected revoked_epoch RHS pattern in transcript")
            wrong_rhs = int(m_rev.group(2)) + 9
            txt2 = txt.replace(m_rev.group(0), f"revoked_epoch={m_rev.group(1)}=={wrong_rhs}", 1)
            open(tp, "w", encoding="utf-8").write(txt2)
            mp = os.path.join(d, manifest_rel)
            mdata = json.load(open(mp, "r", encoding="utf-8"))
            mdata["qnx_live_gates"]["transcript_sha256"] = sha256_file(tp)
            open(mp, "w", encoding="utf-8").write(json.dumps(mdata, indent=2))

        def m_gate5b_arbiter_pid_mismatch(d: str) -> None:
            tp = os.path.join(d, manifest["qnx_live_gates"]["transcript_file"])
            txt = open(tp, "r", encoding="utf-8").read()
            m_arb = re.search(r"while safety_arbiter pid=(\d+) was SIGSTOPped", txt)
            check(m_arb is not None, "Expected Gate 5b arbiter PID pattern in transcript")
            wrong_pid = int(m_arb.group(1)) + 999
            txt2 = txt.replace(m_arb.group(0), f"while safety_arbiter pid={wrong_pid} was SIGSTOPped", 1)
            open(tp, "w", encoding="utf-8").write(txt2)
            mp = os.path.join(d, manifest_rel)
            mdata = json.load(open(mp, "r", encoding="utf-8"))
            mdata["qnx_live_gates"]["transcript_sha256"] = sha256_file(tp)
            open(mp, "w", encoding="utf-8").write(json.dumps(mdata, indent=2))

        def m_tamper_browser_provenance(d: str) -> None:
            bp = os.path.join(d, prov_rel)
            bdata = json.load(open(bp, "r", encoding="utf-8"))
            bdata["console_files_sha256"]["console/web/src/App.tsx"] = "0" * 64
            open(bp, "w", encoding="utf-8").write(json.dumps(bdata, indent=2))
            mp = os.path.join(d, manifest_rel)
            mdata = json.load(open(mp, "r", encoding="utf-8"))
            mdata["browser_provenance_sha256"] = sha256_file(bp)
            open(mp, "w", encoding="utf-8").write(json.dumps(mdata, indent=2))

        def m_coordinated_zero_gate4_proj(d: str) -> None:
            tp = os.path.join(d, manifest["qnx_live_gates"]["transcript_file"])
            txt = open(tp, "r", encoding="utf-8").read()
            txt2, n = re.subn(r"\+\d+( post-ack mode_cbf_projections\[1\])", r"+0\1", txt, count=1)
            check(n == 1, "Expected mode_cbf_projections[1] pattern in transcript")
            open(tp, "w", encoding="utf-8").write(txt2)
            jp = os.path.join(d, manifest["qnx_live_gates"]["result_json_file"])
            jdata = json.load(open(jp, "r", encoding="utf-8"))
            jdata["gate4_mode1_post_ack_projections"] = 0
            open(jp, "w", encoding="utf-8").write(json.dumps(jdata, indent=2))
            mp = os.path.join(d, manifest_rel)
            mdata = json.load(open(mp, "r", encoding="utf-8"))
            mdata["qnx_live_gates"]["gate4_mode1_post_ack_projections"] = 0
            mdata["qnx_live_gates"]["transcript_sha256"] = sha256_file(tp)
            mdata["qnx_live_gates"]["result_json_sha256"] = sha256_file(jp)
            open(mp, "w", encoding="utf-8").write(json.dumps(mdata, indent=2))

        def m_coordinated_zero_gate4b_sigcont(d: str) -> None:
            tp = os.path.join(d, manifest["qnx_live_gates"]["transcript_file"])
            txt = open(tp, "r", encoding="utf-8").read()
            txt2, n = re.subn(r"\+\d+( resumed mode=0 proposals rejected while held)", r"+0\1", txt, count=1)
            check(n == 1, "Expected post-SIGCONT resumed pattern in transcript")
            open(tp, "w", encoding="utf-8").write(txt2)
            jp = os.path.join(d, manifest["qnx_live_gates"]["result_json_file"])
            jdata = json.load(open(jp, "r", encoding="utf-8"))
            jdata["gate4b_post_sigcont_mode0_rejections"] = 0
            open(jp, "w", encoding="utf-8").write(json.dumps(jdata, indent=2))
            mp = os.path.join(d, manifest_rel)
            mdata = json.load(open(mp, "r", encoding="utf-8"))
            mdata["qnx_live_gates"]["gate4b_post_sigcont_mode0_rejections"] = 0
            mdata["qnx_live_gates"]["transcript_sha256"] = sha256_file(tp)
            mdata["qnx_live_gates"]["result_json_sha256"] = sha256_file(jp)
            open(mp, "w", encoding="utf-8").write(json.dumps(mdata, indent=2))

        def m_unlisted_console_file_git(d: str) -> None:
            subprocess.run(["git", "-C", d, "init", "-q"], check=True)
            subprocess.run(["git", "-C", d, "add", "."], check=True)
            subprocess.run(
                ["git", "-C", d, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "base"],
                check=True,
            )
            base_sha = subprocess.check_output(["git", "-C", d, "rev-parse", "HEAD"], text=True).strip()
            bp = os.path.join(d, prov_rel)
            bdata = json.load(open(bp, "r", encoding="utf-8"))
            bdata["capture_build_commit"] = base_sha
            open(bp, "w", encoding="utf-8").write(json.dumps(bdata, indent=2))
            mp = os.path.join(d, manifest_rel)
            mdata = json.load(open(mp, "r", encoding="utf-8"))
            mdata["qnx_build_receipt"]["native_sources_commit"] = base_sha
            mdata["browser_provenance_sha256"] = sha256_file(bp)
            open(mp, "w", encoding="utf-8").write(json.dumps(mdata, indent=2))
            extra_f = os.path.join(d, "console/web/src/unlisted_probe.ts")
            open(extra_f, "w", encoding="utf-8").write("export const x = 1;\n")
            subprocess.run(["git", "-C", d, "add", "console/web/src/unlisted_probe.ts"], check=True)
            subprocess.run(
                ["git", "-C", d, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "unlisted"],
                check=True,
            )

        def m_gate5b_non_stopped_state(d: str) -> None:
            tp = os.path.join(d, manifest["qnx_live_gates"]["transcript_file"])
            txt = open(tp, "r", encoding="utf-8").read()
            txt2, n = re.subn(r"state=STOPPED\b", "state=RUNNING", txt, count=1)
            check(n == 1, "Expected state=STOPPED pattern in transcript")
            open(tp, "w", encoding="utf-8").write(txt2)
            jp = os.path.join(d, manifest["qnx_live_gates"]["result_json_file"])
            jdata = json.load(open(jp, "r", encoding="utf-8"))
            jdata["gate5b_observed_state"] = "RUNNING"
            open(jp, "w", encoding="utf-8").write(json.dumps(jdata, indent=2))
            mp = os.path.join(d, manifest_rel)
            mdata = json.load(open(mp, "r", encoding="utf-8"))
            mdata["qnx_live_gates"]["gate5b_observed_state"] = "RUNNING"
            mdata["qnx_live_gates"]["transcript_sha256"] = sha256_file(tp)
            mdata["qnx_live_gates"]["result_json_sha256"] = sha256_file(jp)
            open(mp, "w", encoding="utf-8").write(json.dumps(mdata, indent=2))

        def m_gate5b_split_driver_watchdog(d: str) -> None:
            tp = os.path.join(d, manifest["qnx_live_gates"]["transcript_file"])
            txt = open(tp, "r", encoding="utf-8").read()
            jp = os.path.join(d, manifest["qnx_live_gates"]["result_json_file"])
            jdata = json.load(open(jp, "r", encoding="utf-8"))
            ev_line = jdata["gate5b_watchdog_event_line"]
            slog_pos = txt.rfind("$ slog2info")
            check(slog_pos >= 0, "Expected $ slog2info section in transcript")
            tail_part = txt[slog_pos:]
            check(ev_line in tail_part, "Expected Gate 5b watchdog event line inside post-gate slog2info")
            txt2 = txt[:slog_pos] + tail_part.replace(ev_line + "\n", "", 1)
            open(tp, "w", encoding="utf-8").write(txt2)
            mp = os.path.join(d, manifest_rel)
            mdata = json.load(open(mp, "r", encoding="utf-8"))
            mdata["qnx_live_gates"]["transcript_sha256"] = sha256_file(tp)
            open(mp, "w", encoding="utf-8").write(json.dumps(mdata, indent=2))

        def m_receipt_commit_header_mismatch(d: str) -> None:
            rp = os.path.join(d, manifest["qnx_build_receipt"]["build_receipt_file"])
            txt = open(rp, "r", encoding="utf-8").read()
            txt2, n = re.subn(r"^(# native_sources_commit:\s*)[0-9a-f]{40}$", r"\g<1>" + ("0" * 40), txt, count=1, flags=re.M)
            check(n == 1, "Expected # native_sources_commit header in receipt")
            open(rp, "w", encoding="utf-8").write(txt2)
            mp = os.path.join(d, manifest_rel)
            mdata = json.load(open(mp, "r", encoding="utf-8"))
            mdata["qnx_build_receipt"]["build_receipt_sha256"] = sha256_file(rp)
            open(mp, "w", encoding="utf-8").write(json.dumps(mdata, indent=2))

        def m_gate5b_duplicate_raw_substitution(d: str) -> None:
            tp = os.path.join(d, manifest["qnx_live_gates"]["transcript_file"])
            rp = os.path.join(d, manifest["qnx_live_gates"]["result_json_file"])
            rdata = json.load(open(rp, "r", encoding="utf-8"))
            drv_pid = rdata["gate5b_driver_pid"]
            wdog_line = rdata["gate5b_watchdog_event_line"]
            txt = open(tp, "r", encoding="utf-8").read()
            gate_sec, post_sec = txt.split("=== POST-GATE GUEST INSPECTION ===", 1)
            slog_marker = f"$ slog2info | grep 'aegis_drv_pci.{drv_pid}' | tail -n 10"
            post_pre, post_slog = post_sec.split(slog_marker, 1)
            post_slog_clean = "\n".join(
                ln for ln in post_slog.splitlines() if ln.strip() != wdog_line.strip()
            )
            post_pre_dup = post_pre + f"\n[FAKE_LOG] {wdog_line}\n"
            new_txt = gate_sec + "=== POST-GATE GUEST INSPECTION ===" + post_pre_dup + slog_marker + post_slog_clean
            open(tp, "w", encoding="utf-8").write(new_txt)
            mp = os.path.join(d, manifest_rel)
            mdata = json.load(open(mp, "r", encoding="utf-8"))
            mdata["qnx_live_gates"]["transcript_sha256"] = sha256_file(tp)
            open(mp, "w", encoding="utf-8").write(json.dumps(mdata, indent=2))

        def m_gate5b_malformed_slog_cmd_boundary(d: str) -> None:
            tp = os.path.join(d, manifest["qnx_live_gates"]["transcript_file"])
            rp = os.path.join(d, manifest["qnx_live_gates"]["result_json_file"])
            rdata = json.load(open(rp, "r", encoding="utf-8"))
            drv_pid = rdata["gate5b_driver_pid"]
            txt = open(tp, "r", encoding="utf-8").read()
            target_line = f"$ slog2info | grep 'aegis_drv_pci.{drv_pid}' | tail -n 10"
            txt2, n = re.subn(
                rf"^{re.escape(target_line)}(\r?)$",
                rf"# annotated: {target_line}\g<1>",
                txt,
                count=1,
                flags=re.M,
            )
            check(n == 1, "Expected post-gate slog2info command line in transcript")
            open(tp, "w", encoding="utf-8").write(txt2)
            mp = os.path.join(d, manifest_rel)
            mdata = json.load(open(mp, "r", encoding="utf-8"))
            mdata["qnx_live_gates"]["transcript_sha256"] = sha256_file(tp)
            open(mp, "w", encoding="utf-8").write(json.dumps(mdata, indent=2))

        def m_gate5b_nested_cmd_in_slog_block(d: str) -> None:
            tp = os.path.join(d, manifest["qnx_live_gates"]["transcript_file"])
            rp = os.path.join(d, manifest["qnx_live_gates"]["result_json_file"])
            rdata = json.load(open(rp, "r", encoding="utf-8"))
            drv_pid = rdata["gate5b_driver_pid"]
            txt = open(tp, "r", encoding="utf-8").read()
            target_line = f"$ slog2info | grep 'aegis_drv_pci.{drv_pid}' | tail -n 10"
            idx = txt.find(target_line)
            check(idx >= 0, "Expected post-gate slog2info command line in transcript")
            end_line = txt.find("\n", idx)
            check(end_line >= 0, "Expected newline after slog2info command line")
            txt2 = txt[: end_line + 1] + "$ echo forged\n" + txt[end_line + 1 :]
            open(tp, "w", encoding="utf-8").write(txt2)
            mp = os.path.join(d, manifest_rel)
            mdata = json.load(open(mp, "r", encoding="utf-8"))
            mdata["qnx_live_gates"]["transcript_sha256"] = sha256_file(tp)
            open(mp, "w", encoding="utf-8").write(json.dumps(mdata, indent=2))

        def m_gate5b_slog_missing_prompt(d: str) -> None:
            tp = os.path.join(d, manifest["qnx_live_gates"]["transcript_file"])
            rp = os.path.join(d, manifest["qnx_live_gates"]["result_json_file"])
            rdata = json.load(open(rp, "r", encoding="utf-8"))
            drv_pid = rdata["gate5b_driver_pid"]
            txt = open(tp, "r", encoding="utf-8").read()
            target_line = f"$ slog2info | grep 'aegis_drv_pci.{drv_pid}' | tail -n 10"
            idx = txt.find(target_line)
            check(idx >= 0, "Expected post-gate slog2info command line in transcript")
            head, tail = txt[:idx], txt[idx:]
            lines = tail.splitlines()
            while lines and lines[-1].strip() in ("", "#"):
                lines.pop()
            txt2 = head + "\n".join(lines) + "\n"
            open(tp, "w", encoding="utf-8").write(txt2)
            mp = os.path.join(d, manifest_rel)
            mdata = json.load(open(mp, "r", encoding="utf-8"))
            mdata["qnx_live_gates"]["transcript_sha256"] = sha256_file(tp)
            open(mp, "w", encoding="utf-8").write(json.dumps(mdata, indent=2))

        def m_gate5b_slog_exceeds_tail10(d: str) -> None:
            tp = os.path.join(d, manifest["qnx_live_gates"]["transcript_file"])
            rp = os.path.join(d, manifest["qnx_live_gates"]["result_json_file"])
            rdata = json.load(open(rp, "r", encoding="utf-8"))
            drv_pid = rdata["gate5b_driver_pid"]
            wdog_line = rdata["gate5b_watchdog_event_line"]
            txt = open(tp, "r", encoding="utf-8").read()
            target_line = f"$ slog2info | grep 'aegis_drv_pci.{drv_pid}' | tail -n 10"
            idx = txt.find(target_line)
            check(idx >= 0, "Expected post-gate slog2info command line in transcript")
            end_line = txt.find("\n", idx)
            check(end_line >= 0, "Expected newline after slog2info command line")
            extra_records = "\n".join([wdog_line] * 11) + "\n"
            txt2 = txt[: end_line + 1] + extra_records + txt[end_line + 1 :]
            open(tp, "w", encoding="utf-8").write(txt2)
            mp = os.path.join(d, manifest_rel)
            mdata = json.load(open(mp, "r", encoding="utf-8"))
            mdata["qnx_live_gates"]["transcript_sha256"] = sha256_file(tp)
            open(mp, "w", encoding="utf-8").write(json.dumps(mdata, indent=2))

        def mutate_gate7b_probe(d: str, idx: int, prefix: str, mode: str) -> None:
            tp = os.path.join(d, manifest["qnx_live_gates"]["transcript_file"])
            rp = os.path.join(d, manifest["qnx_live_gates"]["result_json_file"])
            mp = os.path.join(d, manifest_rel)
            rdata = json.load(open(rp, "r", encoding="utf-8"))
            txt = open(tp, "r", encoding="utf-8").read()
            if mode == "rtt":
                rdata["gate7b_probes"][idx]["rtt_ms"] = 250.1
                txt2, n = re.subn(
                    rf"({prefix}\([^)]*?target_age_ms=\d+, rtt_ms=)\d+(?:\.\d+)?",
                    r"\g<1>250.1",
                    txt,
                    count=1,
                )
            elif mode == "target_age":
                new_snap_el = int(rdata["gate7b_probes"][idx]["sync_elapsed_ms"]) + 251
                rdata["gate7b_probes"][idx]["snap_elapsed_ms"] = new_snap_el
                rdata["gate7b_probes"][idx]["target_age_ms"] = 251
                txt2, n = re.subn(
                    rf"({prefix}\([^)]*?snap_elapsed_ms=)\d+(, target_age_ms=)\d+",
                    rf"\g<1>{new_snap_el}\g<2>251",
                    txt,
                    count=1,
                )
            else:
                pre_ep = int(rdata["gate7b_probes"][idx]["pre_epoch"])
                bad_post_ep = pre_ep + 1
                rdata["gate7b_probes"][idx]["post_epoch"] = bad_post_ep
                txt2, n = re.subn(
                    rf"({prefix}\([^)]*?epoch={pre_ep}->)\d+",
                    rf"\g<1>{bad_post_ep}",
                    txt,
                    count=1,
                )
            check(n == 1, f"Expected Gate 7b {prefix} {mode} pattern in transcript")
            open(rp, "w", encoding="utf-8").write(json.dumps(rdata, indent=2))
            open(tp, "w", encoding="utf-8").write(txt2)
            mdata = json.load(open(mp, "r", encoding="utf-8"))
            mdata["qnx_live_gates"]["gate7b_probes"] = rdata["gate7b_probes"]
            mdata["qnx_live_gates"]["result_json_sha256"] = sha256_file(rp)
            mdata["qnx_live_gates"]["transcript_sha256"] = sha256_file(tp)
            open(mp, "w", encoding="utf-8").write(json.dumps(mdata, indent=2))

        def m_gate7b_rtt_exceeds_250(d: str) -> None:
            mutate_gate7b_probe(d, 0, "standard", "rtt")

        def m_gate7b_target_age_exceeds_250(d: str) -> None:
            mutate_gate7b_probe(d, 0, "standard", "target_age")

        def m_gate7b_epoch_mutated(d: str) -> None:
            mutate_gate7b_probe(d, 0, "standard", "epoch")

        def m_gate7b_reserved_rtt_exceeds_250(d: str) -> None:
            mutate_gate7b_probe(d, 1, "reserved_nonce", "rtt")

        def m_gate7b_reserved_target_age_exceeds_250(d: str) -> None:
            mutate_gate7b_probe(d, 1, "reserved_nonce", "target_age")

        def m_gate7b_reserved_epoch_mutated(d: str) -> None:
            mutate_gate7b_probe(d, 1, "reserved_nonce", "epoch")

        def m_fence_missing_probe(d: str) -> None:
            jp = os.path.join(d, manifest["qnx_live_gates"]["result_json_file"])
            jdata = json.load(open(jp, "r", encoding="utf-8"))
            jdata["authority_fence_probes"] = jdata["authority_fence_probes"][:3]
            open(jp, "w", encoding="utf-8").write(json.dumps(jdata, indent=2))
            mp = os.path.join(d, manifest_rel)
            mdata = json.load(open(mp, "r", encoding="utf-8"))
            mdata["qnx_live_gates"]["authority_fence_probes"] = jdata["authority_fence_probes"]
            mdata["qnx_live_gates"]["result_json_sha256"] = sha256_file(jp)
            open(mp, "w", encoding="utf-8").write(json.dumps(mdata, indent=2))

        def m_fence_accepted_true(d: str) -> None:
            jp = os.path.join(d, manifest["qnx_live_gates"]["result_json_file"])
            jdata = json.load(open(jp, "r", encoding="utf-8"))
            jdata["authority_fence_probes"][0]["accepted"] = True
            open(jp, "w", encoding="utf-8").write(json.dumps(jdata, indent=2))
            mp = os.path.join(d, manifest_rel)
            mdata = json.load(open(mp, "r", encoding="utf-8"))
            mdata["qnx_live_gates"]["authority_fence_probes"] = jdata["authority_fence_probes"]
            mdata["qnx_live_gates"]["result_json_sha256"] = sha256_file(jp)
            open(mp, "w", encoding="utf-8").write(json.dumps(mdata, indent=2))

        def m_fence_transcript_rejection_flat(d: str) -> None:
            tp = os.path.join(d, manifest["qnx_live_gates"]["transcript_file"])
            jp = os.path.join(d, manifest["qnx_live_gates"]["result_json_file"])
            jdata = json.load(open(jp, "r", encoding="utf-8"))
            b = int(jdata["authority_fence_probes"][2]["rearm_rejections_before"])
            a = int(jdata["authority_fence_probes"][2]["rearm_rejections_after"])
            jdata["authority_fence_probes"][2]["rearm_rejections_after"] = b
            open(jp, "w", encoding="utf-8").write(json.dumps(jdata, indent=2))
            txt = open(tp, "r", encoding="utf-8").read()
            txt2, n = re.subn(rf"stale_epoch=rejected\({b}->{a}\)", f"stale_epoch=rejected({b}->{b})", txt, count=1)
            check(n == 1, "Expected stale_epoch rejection count in transcript")
            open(tp, "w", encoding="utf-8").write(txt2)
            mp = os.path.join(d, manifest_rel)
            mdata = json.load(open(mp, "r", encoding="utf-8"))
            mdata["qnx_live_gates"]["authority_fence_probes"] = jdata["authority_fence_probes"]
            mdata["qnx_live_gates"]["result_json_sha256"] = sha256_file(jp)
            mdata["qnx_live_gates"]["transcript_sha256"] = sha256_file(tp)
            open(mp, "w", encoding="utf-8").write(json.dumps(mdata, indent=2))

        def m_fence_followup_not_rejected(d: str) -> None:
            jp = os.path.join(d, manifest["qnx_live_gates"]["result_json_file"])
            jdata = json.load(open(jp, "r", encoding="utf-8"))
            jdata["authority_fence_probes"][0]["followup_rearm_rejected"] = False
            open(jp, "w", encoding="utf-8").write(json.dumps(jdata, indent=2))
            mp = os.path.join(d, manifest_rel)
            mdata = json.load(open(mp, "r", encoding="utf-8"))
            mdata["qnx_live_gates"]["authority_fence_probes"] = jdata["authority_fence_probes"]
            mdata["qnx_live_gates"]["result_json_sha256"] = sha256_file(jp)
            open(mp, "w", encoding="utf-8").write(json.dumps(mdata, indent=2))

        def m_operator_lease_not_inhibited(d: str) -> None:
            jp = os.path.join(d, manifest["qnx_live_gates"]["result_json_file"])
            jdata = json.load(open(jp, "r", encoding="utf-8"))
            jdata["operator_lease_probe"]["applied_laser_mw"] = 850
            open(jp, "w", encoding="utf-8").write(json.dumps(jdata, indent=2))
            mp = os.path.join(d, manifest_rel)
            mdata = json.load(open(mp, "r", encoding="utf-8"))
            mdata["qnx_live_gates"]["operator_lease_probe"] = jdata["operator_lease_probe"]
            mdata["qnx_live_gates"]["result_json_sha256"] = sha256_file(jp)
            open(mp, "w", encoding="utf-8").write(json.dumps(mdata, indent=2))

        def m_arbiter_restart_epoch_rollback(d: str) -> None:
            tp = os.path.join(d, manifest["qnx_live_gates"]["transcript_file"])
            jp = os.path.join(d, manifest["qnx_live_gates"]["result_json_file"])
            jdata = json.load(open(jp, "r", encoding="utf-8"))
            pre_ep = int(jdata["arbiter_restart_probe"]["pre_epoch"])
            old_rst = int(jdata["arbiter_restart_probe"]["restored_epoch"])
            resumed_ep = int(jdata["arbiter_restart_probe"]["resumed_epoch"])
            jdata["arbiter_restart_probe"]["restored_epoch"] = pre_ep
            open(jp, "w", encoding="utf-8").write(json.dumps(jdata, indent=2))
            txt = open(tp, "r", encoding="utf-8").read()
            txt2, n = re.subn(rf"epoch={pre_ep}->{old_rst}->{resumed_ep}", f"epoch={pre_ep}->{pre_ep}->{resumed_ep}", txt, count=1)
            check(n == 1, "Expected arbiter restart epoch progression in transcript")
            open(tp, "w", encoding="utf-8").write(txt2)
            mp = os.path.join(d, manifest_rel)
            mdata = json.load(open(mp, "r", encoding="utf-8"))
            mdata["qnx_live_gates"]["arbiter_restart_probe"] = jdata["arbiter_restart_probe"]
            mdata["qnx_live_gates"]["result_json_sha256"] = sha256_file(jp)
            mdata["qnx_live_gates"]["transcript_sha256"] = sha256_file(tp)
            open(mp, "w", encoding="utf-8").write(json.dumps(mdata, indent=2))

        def m_conn_replace_rearm_accepted(d: str) -> None:
            jp = os.path.join(d, manifest["qnx_live_gates"]["result_json_file"])
            jdata = json.load(open(jp, "r", encoding="utf-8"))
            jdata["conn_replace_probe"]["accepted"] = True
            open(jp, "w", encoding="utf-8").write(json.dumps(jdata, indent=2))
            mp = os.path.join(d, manifest_rel)
            mdata = json.load(open(mp, "r", encoding="utf-8"))
            mdata["qnx_live_gates"]["conn_replace_probe"] = jdata["conn_replace_probe"]
            mdata["qnx_live_gates"]["result_json_sha256"] = sha256_file(jp)
            open(mp, "w", encoding="utf-8").write(json.dumps(mdata, indent=2))

        def m_gw_restart_rearm_accepted(d: str) -> None:
            jp = os.path.join(d, manifest["qnx_live_gates"]["result_json_file"])
            jdata = json.load(open(jp, "r", encoding="utf-8"))
            jdata["gw_restart_probe"]["cross_restart_rearm_accepted"] = True
            open(jp, "w", encoding="utf-8").write(json.dumps(jdata, indent=2))
            mp = os.path.join(d, manifest_rel)
            mdata = json.load(open(mp, "r", encoding="utf-8"))
            mdata["qnx_live_gates"]["gw_restart_probe"] = jdata["gw_restart_probe"]
            mdata["qnx_live_gates"]["result_json_sha256"] = sha256_file(jp)
            open(mp, "w", encoding="utf-8").write(json.dumps(mdata, indent=2))

        def m_simultaneous_restart_epoch_rollback(d: str) -> None:
            tp = os.path.join(d, manifest["qnx_live_gates"]["transcript_file"])
            jp = os.path.join(d, manifest["qnx_live_gates"]["result_json_file"])
            jdata = json.load(open(jp, "r", encoding="utf-8"))
            pre_ep = int(jdata["simultaneous_restart_probe"]["epoch_before"])
            old_after = int(jdata["simultaneous_restart_probe"]["epoch_after"])
            jdata["simultaneous_restart_probe"]["epoch_after"] = pre_ep
            open(jp, "w", encoding="utf-8").write(json.dumps(jdata, indent=2))
            txt = open(tp, "r", encoding="utf-8").read()
            txt2, n = re.subn(
                rf"(live_qnx_simultaneous_restart:[^\n]*epoch=){pre_ep}->{old_after}\b",
                rf"\g<1>{pre_ep}->{pre_ep}",
                txt,
                count=1,
            )
            check(n == 1, "Expected live_qnx_simultaneous_restart epoch in transcript")
            open(tp, "w", encoding="utf-8").write(txt2)
            mp = os.path.join(d, manifest_rel)
            mdata = json.load(open(mp, "r", encoding="utf-8"))
            mdata["qnx_live_gates"]["simultaneous_restart_probe"] = jdata["simultaneous_restart_probe"]
            mdata["qnx_live_gates"]["result_json_sha256"] = sha256_file(jp)
            mdata["qnx_live_gates"]["transcript_sha256"] = sha256_file(tp)
            open(mp, "w", encoding="utf-8").write(json.dumps(mdata, indent=2))

        def m_fd_audit_missing_process(d: str) -> None:
            jp = os.path.join(d, manifest["qnx_live_gates"]["result_json_file"])
            jdata = json.load(open(jp, "r", encoding="utf-8"))
            jdata["simultaneous_restart_probe"]["fd_audit"]["processes"].pop()
            open(jp, "w", encoding="utf-8").write(json.dumps(jdata, indent=2))
            mp = os.path.join(d, manifest_rel)
            mdata = json.load(open(mp, "r", encoding="utf-8"))
            mdata["qnx_live_gates"]["simultaneous_restart_probe"] = jdata["simultaneous_restart_probe"]
            mdata["qnx_live_gates"]["result_json_sha256"] = sha256_file(jp)
            open(mp, "w", encoding="utf-8").write(json.dumps(mdata, indent=2))

        def m_owner_immutability_probe_fail(d: str) -> None:
            jp = os.path.join(d, manifest["qnx_live_gates"]["result_json_file"])
            jdata = json.load(open(jp, "r", encoding="utf-8"))
            jdata["owner_immutability_probe"]["target_unchanged"] = False
            open(jp, "w", encoding="utf-8").write(json.dumps(jdata, indent=2))
            mp = os.path.join(d, manifest_rel)
            mdata = json.load(open(mp, "r", encoding="utf-8"))
            mdata["qnx_live_gates"]["owner_immutability_probe"] = jdata["owner_immutability_probe"]
            mdata["qnx_live_gates"]["result_json_sha256"] = sha256_file(jp)
            open(mp, "w", encoding="utf-8").write(json.dumps(mdata, indent=2))

        def m_planner_restart_starved_seq(d: str) -> None:
            tp = os.path.join(d, manifest["qnx_live_gates"]["transcript_file"])
            jp = os.path.join(d, manifest["qnx_live_gates"]["result_json_file"])
            jdata = json.load(open(jp, "r", encoding="utf-8"))
            old_rseq = int(jdata["planner_restart_probe"]["resumed_seq"])
            jdata["planner_restart_probe"]["resumed_seq"] = 0
            open(jp, "w", encoding="utf-8").write(json.dumps(jdata, indent=2))
            txt = open(tp, "r", encoding="utf-8").read()
            txt2, n = re.subn(
                rf"(live_qnx_planner_restart:[^\n]*resumed_seq=){old_rseq}\b",
                r"\g<1>0",
                txt,
                count=1,
            )
            check(n == 1, "Expected live_qnx_planner_restart resumed_seq in transcript")
            open(tp, "w", encoding="utf-8").write(txt2)
            mp = os.path.join(d, manifest_rel)
            mdata = json.load(open(mp, "r", encoding="utf-8"))
            mdata["qnx_live_gates"]["planner_restart_probe"] = jdata["planner_restart_probe"]
            mdata["qnx_live_gates"]["result_json_sha256"] = sha256_file(jp)
            mdata["qnx_live_gates"]["transcript_sha256"] = sha256_file(tp)
            open(mp, "w", encoding="utf-8").write(json.dumps(mdata, indent=2))

        def m_compounded_epoch_hwm_rollback(d: str) -> None:
            tp = os.path.join(d, manifest["qnx_live_gates"]["transcript_file"])
            jp = os.path.join(d, manifest["qnx_live_gates"]["result_json_file"])
            jdata = json.load(open(jp, "r", encoding="utf-8"))
            d1 = int(jdata["compounded_epoch_hwm_probe"]["disarm1_epoch"])
            d2 = int(jdata["compounded_epoch_hwm_probe"]["disarm2_epoch"])
            old_r = int(jdata["compounded_epoch_hwm_probe"]["restored_epoch"])
            jdata["compounded_epoch_hwm_probe"]["restored_epoch"] = d2
            open(jp, "w", encoding="utf-8").write(json.dumps(jdata, indent=2))
            txt = open(tp, "r", encoding="utf-8").read()
            txt2, n = re.subn(
                rf"(live_qnx_compounded_epoch_hwm:[^\n]*epoch=){d1}->{d2}->{old_r}\b",
                rf"\g<1>{d1}->{d2}->{d2}",
                txt,
                count=1,
            )
            check(n == 1, "Expected live_qnx_compounded_epoch_hwm epoch in transcript")
            open(tp, "w", encoding="utf-8").write(txt2)
            mp = os.path.join(d, manifest_rel)
            mdata = json.load(open(mp, "r", encoding="utf-8"))
            mdata["qnx_live_gates"]["compounded_epoch_hwm_probe"] = jdata["compounded_epoch_hwm_probe"]
            mdata["qnx_live_gates"]["result_json_sha256"] = sha256_file(jp)
            mdata["qnx_live_gates"]["transcript_sha256"] = sha256_file(tp)
            open(mp, "w", encoding="utf-8").write(json.dumps(mdata, indent=2))

        def m_fd_audit_raw_forbidden_leak(d: str) -> None:
            tp = os.path.join(d, manifest["qnx_live_gates"]["transcript_file"])
            jp = os.path.join(d, manifest["qnx_live_gates"]["result_json_file"])
            jdata = json.load(open(jp, "r", encoding="utf-8"))
            drv_pid = int(jdata["simultaneous_restart_probe"]["driver_pid_after"])
            txt = open(tp, "r", encoding="utf-8").read()
            m_blk = re.search(rf"(\[FD_AUDIT_RAW:drv_pci_stage:{drv_pid}\]\r?\n)", txt)
            check(m_blk is not None, "Expected raw drv_pci_stage FD block in transcript")
            txt2 = txt.replace(m_blk.group(1), m_blk.group(1) + "\t   9  1052691 rw        0 /dev/aegis/operator\n", 1)
            open(tp, "w", encoding="utf-8").write(txt2)
            jdata["simultaneous_restart_probe"]["fd_audit"]["processes"][1]["entries"] += 1
            open(jp, "w", encoding="utf-8").write(json.dumps(jdata, indent=2))
            mp = os.path.join(d, manifest_rel)
            mdata = json.load(open(mp, "r", encoding="utf-8"))
            mdata["qnx_live_gates"]["simultaneous_restart_probe"] = jdata["simultaneous_restart_probe"]
            mdata["qnx_live_gates"]["transcript_sha256"] = sha256_file(tp)
            mdata["qnx_live_gates"]["result_json_sha256"] = sha256_file(jp)
            open(mp, "w", encoding="utf-8").write(json.dumps(mdata, indent=2))

        def m_shm_corruption_probe_rearm_accepted(d: str) -> None:
            jp = os.path.join(d, manifest["qnx_live_gates"]["result_json_file"])
            jdata = json.load(open(jp, "r", encoding="utf-8"))
            jdata["shm_corruption_probe"]["rearm_eligible"] = True
            open(jp, "w", encoding="utf-8").write(json.dumps(jdata, indent=2))
            mp = os.path.join(d, manifest_rel)
            mdata = json.load(open(mp, "r", encoding="utf-8"))
            mdata["qnx_live_gates"]["shm_corruption_probe"] = jdata["shm_corruption_probe"]
            mdata["qnx_live_gates"]["result_json_sha256"] = sha256_file(jp)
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
            ("case_9_gate4_equal_epoch", m_gate4_equal_epoch, False),
            ("case_10_gate4_seq_not_less", m_gate4_seq_not_less, False),
            ("case_11_gate4b_rhs_epoch_mismatch", m_gate4b_rhs_epoch_mismatch, False),
            ("case_12_gate5b_arbiter_pid_mismatch", m_gate5b_arbiter_pid_mismatch, False),
            ("case_14_tamper_browser_provenance", m_tamper_browser_provenance, False),
            ("case_15_coordinated_zero_gate4_proj", m_coordinated_zero_gate4_proj, False),
            ("case_16_coordinated_zero_gate4b_sigcont", m_coordinated_zero_gate4b_sigcont, False),
            ("case_17_unlisted_console_file_git", m_unlisted_console_file_git, True),
            ("case_18_gate5b_non_stopped_state", m_gate5b_non_stopped_state, False),
            ("case_19_gate5b_split_driver_watchdog", m_gate5b_split_driver_watchdog, False),
            ("case_20_receipt_commit_header_mismatch", m_receipt_commit_header_mismatch, False),
            ("case_21_gate5b_duplicate_raw_substitution", m_gate5b_duplicate_raw_substitution, False),
            ("case_22_gate5b_malformed_slog_cmd_boundary", m_gate5b_malformed_slog_cmd_boundary, False),
            ("case_23_gate5b_nested_cmd_in_slog_block", m_gate5b_nested_cmd_in_slog_block, False),
            ("case_24_gate5b_slog_missing_prompt", m_gate5b_slog_missing_prompt, False),
            ("case_25_gate5b_slog_exceeds_tail10", m_gate5b_slog_exceeds_tail10, False),
            ("case_26_gate7b_rtt_exceeds_250", m_gate7b_rtt_exceeds_250, False),
            ("case_27_gate7b_target_age_exceeds_250", m_gate7b_target_age_exceeds_250, False),
            ("case_28_gate7b_epoch_mutated", m_gate7b_epoch_mutated, False),
            ("case_29_gate7b_reserved_rtt_exceeds_250", m_gate7b_reserved_rtt_exceeds_250, False),
            ("case_30_gate7b_reserved_target_age_exceeds_250", m_gate7b_reserved_target_age_exceeds_250, False),
            ("case_31_gate7b_reserved_epoch_mutated", m_gate7b_reserved_epoch_mutated, False),
            ("case_32_fence_missing_probe", m_fence_missing_probe, False),
            ("case_33_fence_accepted_true", m_fence_accepted_true, False),
            ("case_34_fence_transcript_rejection_flat", m_fence_transcript_rejection_flat, False),
            ("case_35_fence_followup_not_rejected", m_fence_followup_not_rejected, False),
            ("case_36_operator_lease_not_inhibited", m_operator_lease_not_inhibited, False),
            ("case_37_arbiter_restart_epoch_rollback", m_arbiter_restart_epoch_rollback, False),
            ("case_38_conn_replace_rearm_accepted", m_conn_replace_rearm_accepted, False),
            ("case_39_gw_restart_rearm_accepted", m_gw_restart_rearm_accepted, False),
            ("case_40_simultaneous_restart_epoch_rollback", m_simultaneous_restart_epoch_rollback, False),
            ("case_41_fd_audit_missing_process", m_fd_audit_missing_process, False),
            ("case_42_owner_immutability_probe_fail", m_owner_immutability_probe_fail, False),
            ("case_43_planner_restart_starved_seq", m_planner_restart_starved_seq, False),
            ("case_44_compounded_epoch_hwm_rollback", m_compounded_epoch_hwm_rollback, False),
            ("case_45_fd_audit_raw_forbidden_leak", m_fd_audit_raw_forbidden_leak, False),
            ("case_46_shm_corruption_probe_rearm_accepted", m_shm_corruption_probe_rearm_accepted, False),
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
            except VerificationError:
                threw = True
            check(threw, f"Self-test failed to reject tampered case: {case_name}")

        # Case 13: Verify PYTHONOPTIMIZE=1 fails immediately rather than stripping assertions.
        opt_env = dict(os.environ)
        opt_env["PYTHONOPTIMIZE"] = "1"
        opt_proc = subprocess.run(
            ["bash", os.path.join(root_dir, "scripts/verify-evidence.sh"), "--allow-no-git"],
            cwd=tmp,
            env=opt_env,
            capture_output=True,
            text=True,
        )
        check(
            opt_proc.returncode != 0 and "PYTHONOPTIMIZE" in opt_proc.stderr,
            f"case_13_pythonoptimize_rejected failed: rc={opt_proc.returncode} stderr={opt_proc.stderr!r}",
        )


parser = argparse.ArgumentParser(description="Verify AEGIS-CBF cryptographic evidence chain and provenance.")
parser.add_argument("--manifest", default="docs/evidence/manifest.json")
parser.add_argument("--qnx-artifacts", action="store_true", help="Also verify local QNX ELF binaries, IFS, and host image inputs against manifest.json")
parser.add_argument("--image-dir", default="", help="Path to local QNX QEMU staging directory (contains output/ifs.bin, local/options, etc.)")
parser.add_argument("--policy", default="", help="Path to merged QNX secpol file (merged.secpol)")
parser.add_argument("--strict-preboot-disk", action="store_true", help="Also verify unbooted disk-qemu and disk-qemu.vmdk digests")
parser.add_argument("--check-dist", action="store_true", help="Also verify console/web/dist built asset digests against browser-provenance.json")
parser.add_argument("--allow-no-git", action="store_true", help="Skip .git ancestry verification when verifying outside a full git clone (for remote build-staging hosts)")
parser.add_argument("--self-test", action="store_true", help="Run 46-case negative tamper-rejection suite against an isolated copy")
args = parser.parse_args()

root = os.getcwd()
if args.self_test:
    run_self_test(root, args.manifest)
    print("[PASS] verify-evidence --self-test: 46/46 negative tamper tests rejected fail-closed")
else:
    res = verify_all(
        root,
        args.manifest,
        args.qnx_artifacts,
        args.image_dir,
        args.policy,
        args.strict_preboot_disk,
        check_dist=args.check_dist,
        require_git=not args.allow_no_git,
    )
    extra = (
        f" + {res['checked_qnx_files']}/{res['expected_qnx_total']} local QNX build artifacts"
        if res["checked_qnx_files"]
        else ""
    )
    print(
        f"[PASS] verify-evidence: {res['checked_public']}/{res['expected_public']} public SHA-256 + "
        f"{res['checked_browser']}/{res['expected_browser']} console files + "
        f"{res['receipt_checks']}/{res['expected_receipt']} receipt path->digest bindings + "
        f"{res['checked_snapshots']}/{res['expected_snapshots']} exact-frame DOM+telemetry snapshots + "
        f"{res['checked_gates']}/{res['expected_gates']} parsed QNX gates{extra} matched unified boot_session={res['boot_session']}"
    )
PY
