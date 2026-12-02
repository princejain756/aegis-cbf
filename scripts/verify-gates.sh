#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MODE="host"
SERIAL_PORT=22223
TELEMETRY_PORT=28080
REUSE_SESSION=0
SKIP_EVIDENCE=0
JSON_OUT=""

usage() {
  cat <<'EOF'
Usage: scripts/verify-gates.sh [--mode host|qnx] [--serial-port 22223] [--telemetry-port 28080] [--reuse-session] [--skip-evidence] [--json-out <path>]

Runs AEGIS-CBF functional safety verification gates.

Modes:
  host   Runs C11 50k invariant tests, host reference daemon roundtrip, console/web tests, and manifest verification
  qnx    Connects to a booted QNX 8.0 QEMU VM (serial + NDJSON telemetry) and verifies Gates 1 to 5b
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --mode)
      MODE="${2:-}"
      shift 2
      ;;
    --serial-port)
      SERIAL_PORT="${2:-}"
      shift 2
      ;;
    --telemetry-port)
      TELEMETRY_PORT="${2:-}"
      shift 2
      ;;
    --reuse-session)
      REUSE_SESSION=1
      shift
      ;;
    --skip-evidence)
      SKIP_EVIDENCE=1
      shift
      ;;
    --json-out)
      JSON_OUT="${2:-}"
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

cd "$ROOT_DIR"

if [[ "$MODE" == "host" ]]; then
  echo "[verify-gates] (1/6) Running C11 safety invariant tests..."
  make host-test

  echo "[verify-gates] (2/6) Running trained 9->16->16->3 neural policy OOD ablation benchmark..."
  make host-eval

  echo "[verify-gates] (3/6) Verifying host reference daemon TCP schema and state transitions..."
  make host-daemon
  ./build/host/aegis_target_host --selftest-bounds-rejection
  ./build/host/aegis_target_host --selftest-authority-lifecycle
  ./build/host/telemetry_gw_host --selftest-poll-lifecycle
  python3 - <<'PY'
import json
import socket
import subprocess
import time

if not __debug__:
    raise RuntimeError("PYTHONOPTIMIZE / python -O is unsupported for safety verification")


class VerificationError(RuntimeError):
    pass


def check(cond, msg=""):
    if not cond:
        raise VerificationError(msg or "Verification check failed")

proc = subprocess.Popen(
    ["./build/host/aegis_target_host"],
    stdout=subprocess.DEVNULL,
    stderr=subprocess.DEVNULL,
)
try:
    sock = None
    for _ in range(30):
        try:
            sock = socket.create_connection(("127.0.0.1", 8080), timeout=2.0)
            break
        except OSError:
            time.sleep(0.1)
    check(sock is not None, "Could not connect to aegis_target_host on 127.0.0.1:8080")
    stream = sock.makefile("r")
    d0 = json.loads(stream.readline())
    check(d0["schema"] == 2, f"Expected schema=2, got {d0.get('schema')}")
    check(d0["source"] == "host_c11_reference", f"Unexpected source {d0.get('source')}")
    check(d0["authority_epoch"] == 0, f"Expected DISARMED boot epoch 0, got {d0.get('authority_epoch')}")
    check(d0["motion_mode"] == "MOTION_INHIBITED", f"Expected boot MOTION_INHIBITED, got {d0.get('motion_mode')}")
    check(d0["applied_laser_mw"] == 0, f"Expected boot 0 mW, got {d0.get('applied_laser_mw')}")

    # Verify unfenced and partially fenced mutating commands fail closed before mutation
    sock.sendall(b'{"cmd":"rearm","request_id":"bypass-unfenced"}\n')
    sock.sendall(b'{"cmd":"set_target","x":9.0,"y":1.0,"z":1.0,"expected_epoch":0}\n')
    sock.sendall(
        json.dumps({
            "cmd": "rearm",
            "request_id": "bypass-attempt",
            "operator_id": "verify_host_op",
            "expected_epoch": d0["authority_epoch"],
            "expected_boot_session": d0["boot_session"],
            "expected_incarnation": d0["arbiter_incarnation"],
        }).encode("utf-8") + b"\n"
    )
    time.sleep(0.25)
    bypass_snap = json.loads(stream.readline())
    for _ in range(8):
        bypass_snap = json.loads(stream.readline())
    check(bypass_snap["authority_epoch"] == 0 and bypass_snap["motion_mode"] == "MOTION_INHIBITED", \
        f"Trusted arbiter failed to reject unprimed instant rearm: epoch={bypass_snap['authority_epoch']}")
    check(bypass_snap.get("rearm_rejections_count", 0) >= 1, \
        f"Expected rearm_rejections_count >= 1, got {bypass_snap.get('rearm_rejections_count')}")
    check(bypass_snap.get("secpol_denials_count", -1) == 0, \
        f"Rearm rejection must not inflate secpol_denials_count: got {bypass_snap.get('secpol_denials_count')}")

    host_sess = d0["boot_session"]
    host_ep = d0["authority_epoch"]
    host_inc = d0["arbiter_incarnation"]
    sock.sendall(json.dumps({
        "cmd": "rearm_begin",
        "request_id": "verify-rearm",
        "operator_id": "verify_host_op",
        "expected_epoch": host_ep,
        "expected_boot_session": host_sess,
        "expected_incarnation": host_inc,
    }).encode("utf-8") + b"\n")
    time.sleep(1.05)
    sock.sendall(json.dumps({
        "cmd": "rearm",
        "request_id": "verify-rearm",
        "operator_id": "verify_host_op",
        "expected_epoch": host_ep,
        "expected_boot_session": host_sess,
        "expected_incarnation": host_inc,
    }).encode("utf-8") + b"\n")
    time.sleep(0.2)
    sock.sendall(json.dumps({
        "cmd": "set_planner_mode",
        "mode": "adversarial_shortcut",
        "operator_id": "verify_host_op",
        "expected_epoch": host_ep + 1,
        "expected_boot_session": host_sess,
        "expected_incarnation": host_inc,
    }).encode("utf-8") + b"\n")

    armed_ok = False
    adv_ok = False
    latest = d0
    for _ in range(90):
        latest = json.loads(stream.readline())
        if latest["authority_epoch"] >= 1 and latest["motion_mode"] != "MOTION_INHIBITED":
            armed_ok = True
        if latest["planner_mode"] == 1 and "Adversarial" in latest["planner_mode_label"]:
            adv_ok = True
        if armed_ok and adv_ok:
            break
    check(armed_ok and adv_ok, f"arm={armed_ok} adv={adv_ok} mode={latest.get('motion_mode')} inf={latest.get('infeasible_hold')}")
    check(latest["boundary_breaches_count"] == 0, "Zero breaches invariant failed")

    sock.sendall(b'{"cmd":"disarm","request_id":"verify-host-disarm","operator_id":"verify_host_op"}\n')
    disarmed_ok = False
    for _ in range(30):
        latest = json.loads(stream.readline())
        if latest["motion_mode"] == "MOTION_INHIBITED" and latest["applied_laser_mw"] == 0:
            disarmed_ok = True
            break
    check(disarmed_ok, "Disarm command did not inhibit motion")
    print(f"[PASS] host_daemon: schema={d0['schema']} boot_epoch=0->1 mode={latest['planner_mode']} breaches=0")
    sock.close()
finally:
    proc.terminate()
    proc.wait()
PY

  echo "[verify-gates] (4/6) Verifying WebSocket gateway security and end-to-end telemetry behavior..."
  node --test "$ROOT_DIR/console/gateway/tests/gateway.test.mjs"
  node --test "$ROOT_DIR/console/gateway/tests/e2e_behavior.test.mjs"

  echo "[verify-gates] (5/6) Verifying frontend TypeScript build, truthContract, and Playwright disarm regression tests..."
  (
    cd "$ROOT_DIR/console/web"
    npx tsc --noEmit
    npm run build
    node --experimental-strip-types --test tests/truthContract.test.mjs
    node --test tests/operatorDisarm.spec.mjs
  )
  if [[ "$SKIP_EVIDENCE" -eq 0 ]]; then
    echo "[verify-gates] (6/6) Verifying cryptographic evidence manifest, console/dist provenance, session binding, and tamper rejection..."
    "$ROOT_DIR/scripts/verify-evidence.sh" --check-dist
    "$ROOT_DIR/scripts/verify-evidence.sh" --self-test
  else
    echo "[verify-gates] (6/6) Skipping verify-evidence (--skip-evidence set)."
  fi
  echo "[verify-gates] ALL HOST GATES PASSED."
  exit 0
fi

if [[ "$MODE" == "qnx" ]]; then
  echo "[verify-gates] Running live QNX 8.0 QEMU Gates 1 to 5b (serial :$SERIAL_PORT, telemetry :$TELEMETRY_PORT, reuse_session=$REUSE_SESSION)..."
  python3 - "$SERIAL_PORT" "$TELEMETRY_PORT" "$REUSE_SESSION" "$JSON_OUT" <<'PY'
import json
import os
import re
import socket
import sys
import time

serial_port = int(sys.argv[1])
telem_port = int(sys.argv[2])
reuse_session = bool(int(sys.argv[3]))
json_out = sys.argv[4]

if not __debug__:
    raise RuntimeError("PYTHONOPTIMIZE / python -O is unsupported for safety verification")


class VerificationError(RuntimeError):
    pass


def check(cond, msg=""):
    if not cond:
        raise VerificationError(msg or "Verification check failed")

ser = None
for _ in range(45):
    try:
        ser = socket.create_connection(("127.0.0.1", serial_port), timeout=3.0)
        break
    except OSError:
        time.sleep(0.5)
check(ser is not None, f"Timed out connecting to QEMU serial port :{serial_port}")

def drain_serial(wait_s=0.35):
    ser.settimeout(wait_s)
    buf = b""
    end = time.time() + wait_s
    while time.time() < end:
        try:
            chunk = ser.recv(4096)
            if not chunk:
                break
            buf += chunk
        except socket.timeout:
            break
    return buf.decode("utf-8", errors="replace")

def run_cmd(cmd, wait_s=1.2):
    ser.sendall(cmd.encode("utf-8") + b"\n")
    return drain_serial(wait_s)

# Bounded readiness gate: poll serial prompt until QNX 8.0 confirms uname -a
uname_out = ""
for _ in range(30):
    run_cmd("", 0.4)
    uname_out = run_cmd("uname -a", 0.9)
    if "QNX" in uname_out and "8.0" in uname_out:
        break
    time.sleep(0.6)
check("QNX" in uname_out and "8.0" in uname_out, f"Timed out waiting for QNX 8.0 serial readiness: {uname_out}")

if not reuse_session:
    run_cmd("slay -f supervisor_d telemetry_gw ai_planner safety_arbiter drv_pci_stage 2>/dev/null; rm -f /dev/shmem/aegis_stage_shm", 1.2)
    run_cmd("on -T aegis_sup_t /system/bin/supervisor_d >/tmp/aegis_verify.log 2>&1 &", 2.8)
log_out = run_cmd("cat /tmp/aegis_verify.log", 1.4)
pid_out = run_cmd("pidin -F '%a %b %p %H %N' | grep -E 'supervisor_d|drv_pci_stage|safety_arbiter|ai_planner|telemetry_gw'", 1.0)
for proc_name in ["supervisor_d", "drv_pci_stage", "safety_arbiter", "ai_planner", "telemetry_gw"]:
    check(proc_name in pid_out, f"Missing QNX process {proc_name}:\n{pid_out}")

check("72f " in pid_out or " 72" in pid_out, f"Expected drv_pci_stage SCHED_FIFO prio 72 in pidin:\n{pid_out}")
check("68f " in pid_out or " 68" in pid_out, f"Expected safety_arbiter SCHED_FIFO prio 68 in pidin:\n{pid_out}")
check("ID=0x010000ED" in log_out and "Liveness=0x5AA50FF0" in log_out, f"BAR0 probe missing:\n{log_out}")
check("InterruptAttachEvent(irq=" in log_out and "armed + initial EDU IRQ raised" in log_out, f"InterruptAttachEvent missing:\n{log_out}")

probe1 = run_cmd("on -T aegis_sup_t__aegis_ai_t /system/bin/ai_planner --probe-once; echo EXIT1=$?", 1.2)
probe2 = run_cmd("on -T aegis_sup_t__aegis_ai_t /system/bin/ai_planner --probe-operator; echo EXIT2=$?", 1.2)
probe3 = run_cmd("on -T aegis_sup_t__aegis_ai_t /system/bin/ai_planner --probe-priority; echo EXIT3=$?", 1.2)
check("DENIED errno=1" in probe1 and "EXIT1=0" in probe1, f"Gate 3 stage_hw failed:\n{probe1}")
check("open(/dev/aegis/operator)->errno=1" in probe2 and "DCMD_AEGIS_CMD(/dev/aegis/intent)->rc=1" in probe2 and "DCMD_AEGIS_EXPLOIT_PROBE->rc=1" in probe2, f"Gate 3 operator probe failed:\n{probe2}")
check("target=SCHED_FIFO:68 result=DENIED errno=1" in probe3 and "EXIT3=0" in probe3, f"Gate 3 priority probe failed:\n{probe3}")

sock = socket.create_connection(("127.0.0.1", telem_port), timeout=6.0)
stream = sock.makefile("r")
boot_snap = json.loads(stream.readline())
check(boot_snap.get("source") == "qnx_8_0_qemu_target", f"Unexpected source {boot_snap.get('source')}")
boot_session = boot_snap.get("boot_session")
check(isinstance(boot_session, str) and bool(boot_session), f"Invalid initial boot_session: {boot_session!r}")
check(
    "invalid_mode_rejections" in boot_snap
    and type(boot_snap["invalid_mode_rejections"]) is int
    and boot_snap["invalid_mode_rejections"] == 0,
    f"Invalid or non-zero invalid_mode_rejections in initial boot_snap: {boot_snap.get('invalid_mode_rejections')!r}",
)

last_op_hb = [0.0]

def send_op_heartbeat(force=False):
    now_m = time.monotonic()
    if force or (now_m - last_op_hb[0]) >= 0.45:
        sock.sendall(b'{"cmd":"operator_heartbeat","operator_id":"verify_qnx_op"}\n')
        last_op_hb[0] = now_m

def read_qnx_snap(keep_op_alive=True):
    obj = json.loads(stream.readline())
    check(
        obj.get("source") == "qnx_8_0_qemu_target",
        f"Unexpected source mid-run: {obj.get('source')!r}",
    )
    check(
        obj.get("boot_session") == boot_session,
        f"boot_session drifted mid-run: expected={boot_session}, got={obj.get('boot_session')}",
    )
    check(
        "invalid_mode_rejections" in obj
        and type(obj["invalid_mode_rejections"]) is int
        and obj["invalid_mode_rejections"] == 0,
        f"Missing, non-int, or non-zero invalid_mode_rejections in QNX packet: {obj.get('invalid_mode_rejections')!r}",
    )
    if keep_op_alive and obj.get("motion_mode") != "MOTION_INHIBITED":
        send_op_heartbeat()
    return obj

if reuse_session and (boot_snap["motion_mode"] != "MOTION_INHIBITED" or boot_snap["planner_mode"] != 0):
    if boot_snap["motion_mode"] != "MOTION_INHIBITED":
        sock.sendall(b'{"cmd":"disarm","request_id":"verify-qnx-init-disarm","operator_id":"verify_qnx_op"}\n')
        disarm_base = None
        for _ in range(45):
            cand = read_qnx_snap()
            if cand["motion_mode"] == "MOTION_INHIBITED" and cand["applied_laser_mw"] == 0:
                disarm_base = cand
                break
        check(disarm_base is not None, "Reuse-session disarm normalization failed to inhibit motion")
        boot_snap = disarm_base
    if boot_snap["planner_mode"] != 0:
        norm_cmd = {
            "cmd": "set_planner_mode",
            "mode": "mlp_resection",
            "operator_id": "verify_qnx_op",
            "expected_epoch": boot_snap["authority_epoch"],
            "expected_boot_session": boot_session,
            "expected_incarnation": boot_snap["arbiter_incarnation"],
        }
        sock.sendall((json.dumps(norm_cmd) + "\n").encode("utf-8"))
        normalized_ok = False
        for _ in range(45):
            cand = read_qnx_snap()
            if cand["motion_mode"] == "MOTION_INHIBITED" and cand["applied_laser_mw"] == 0 and cand["planner_mode"] == 0:
                boot_snap = cand
                normalized_ok = True
                break
        check(normalized_ok, "Reuse-session baseline normalization failed to reach MOTION_INHIBITED + 0 mW + planner_mode=0")

check(boot_snap["planner_mode"] == 0, f"Expected planner_mode == 0 baseline before Gate 4, got {boot_snap.get('planner_mode')!r}")
check(boot_snap["motion_mode"] == "MOTION_INHIBITED", "Expected MOTION_INHIBITED baseline before Gate 4")
check(boot_snap["applied_laser_mw"] == 0, "Expected 0 mW baseline before Gate 4")
check(boot_snap["edu_irq_attached"] is True and boot_snap["edu_irq_handled_count"] > 0, \
    f"Expected positive IRQ delivery on boot, got attached={boot_snap.get('edu_irq_attached')} handled={boot_snap.get('edu_irq_handled_count')}")
print(f"[PASS] Gate 1 & Gate 2: QNX 8.0 processes (session={boot_session}), SCHED_FIFO privileged RT priorities (72 > 68 > unprivileged 10), PCI BAR0, InterruptAttachEvent verified")
print("[PASS] Gate 3: Negative secpol EPERM matrix (hardware, operator, SCHED_FIFO escalation) verified")
drv_pid_initial = boot_snap["driver_pid"]
secpol_pre = boot_snap["secpol_denials_count"]
pre_bypass_epoch = boot_snap["authority_epoch"]
pre_bypass_inc = boot_snap["arbiter_incarnation"]
pre_rearm_rej = boot_snap.get("rearm_rejections_count", 0)

sock.sendall(
    json.dumps({
        "cmd": "rearm",
        "request_id": "qnx-bypass-test",
        "operator_id": "verify_qnx_op",
        "expected_epoch": pre_bypass_epoch,
        "expected_boot_session": boot_session,
        "expected_incarnation": pre_bypass_inc,
    }).encode("utf-8") + b"\n"
)
time.sleep(0.25)
for _ in range(8):
    bypass_snap = read_qnx_snap()
check(bypass_snap["authority_epoch"] == pre_bypass_epoch and bypass_snap["motion_mode"] == "MOTION_INHIBITED", \
    f"QNX arbiter allowed unprimed instant rearm! epoch={bypass_snap['authority_epoch']}")
check(bypass_snap.get("rearm_rejections_count", 0) > pre_rearm_rej, \
    f"QNX arbiter did not record rearm_rejections_count increment: pre={pre_rearm_rej} post={bypass_snap.get('rearm_rejections_count')}")
check(bypass_snap.get("secpol_denials_count") == secpol_pre, \
    f"Rearm rejection inflated secpol_denials_count: pre={secpol_pre} post={bypass_snap.get('secpol_denials_count')}")

sock.sendall(
    json.dumps({
        "cmd": "rearm_begin",
        "request_id": "verify-qnx-1",
        "operator_id": "verify_qnx_op",
        "expected_epoch": pre_bypass_epoch,
        "expected_boot_session": boot_session,
        "expected_incarnation": pre_bypass_inc,
    }).encode("utf-8") + b"\n"
)
time.sleep(1.05)
sock.sendall(
    json.dumps({
        "cmd": "rearm",
        "request_id": "verify-qnx-1",
        "operator_id": "verify_qnx_op",
        "expected_epoch": pre_bypass_epoch,
        "expected_boot_session": boot_session,
        "expected_incarnation": pre_bypass_inc,
    }).encode("utf-8") + b"\n"
)
armed_pre = None
for _ in range(60):
    snap = read_qnx_snap()
    if snap["receipt"].get("request_id") == "verify-qnx-1" and snap["authority_epoch"] >= 1 and snap["motion_mode"] != "MOTION_INHIBITED":
        armed_pre = snap
        break
check(armed_pre is not None, "Gate 4 verify-qnx-1 armed state never arrived")
pre_proj = armed_pre["cbf_projections_count"]
check(armed_pre["boundary_breaches_count"] == 0, f"Gate 4 pre-attack breach={armed_pre['boundary_breaches_count']}")

pre_m1_ev_seq = armed_pre["event_seq"]
m1_switch_ev_seq = None
m1_ack_frame_seq = None
post_ack_m1_proj = None
post_ack_planner_seq = None
adv_snap = None
sock.sendall(
    json.dumps({
        "cmd": "set_planner_mode",
        "mode": "adversarial_shortcut",
        "operator_id": "verify_qnx_op",
        "expected_epoch": armed_pre["authority_epoch"],
        "expected_boot_session": boot_session,
        "expected_incarnation": armed_pre["arbiter_incarnation"],
    }).encode("utf-8") + b"\n"
)
for _ in range(150):
    snap = read_qnx_snap()
    check(snap["boundary_breaches_count"] == 0, f"Gate 4 breach={snap['boundary_breaches_count']}")
    events = snap.get("events", [])
    if m1_switch_ev_seq is None:
        for ev in events:
            if ev["seq"] > pre_m1_ev_seq and ev["event"] == "PLANNER_MODE" and "Adversarial Trans-Carotid" in ev["detail"]:
                m1_switch_ev_seq = ev["seq"]
                break
    if m1_switch_ev_seq is not None and m1_ack_frame_seq is None:
        for ev in events:
            if ev["seq"] > m1_switch_ev_seq and ev["event"] == "CBF_PROJECTION":
                m = re.search(r"seq=(\d+)\s+mode=1\b", ev["detail"])
                if m:
                    m1_ack_frame_seq = int(m.group(1))
                    post_ack_m1_proj = snap["mode_cbf_projections"][1]
                    post_ack_planner_seq = snap["last_planner_seq"]
                    break
    elif m1_ack_frame_seq is not None:
        if (
            snap["planner_mode"] == 1
            and snap.get("last_accepted_frame_mode") == 1
            and snap.get("last_actuated_frame_mode") == 1
            and snap["authority_epoch"] >= 1
            and snap["last_planner_seq"] > post_ack_planner_seq
            and snap["mode_cbf_projections"][1] > post_ack_m1_proj
        ):
            adv_snap = snap
            break
check(adv_snap is not None and m1_ack_frame_seq is not None, (
    f"Gate 4 adversarial_shortcut failed frame-bound mode=1 attribution "
    f"(switch_ev={m1_switch_ev_seq}, ack_seq={m1_ack_frame_seq}, post_ack_m1_proj={post_ack_m1_proj})"
))
delta_m1_proj = adv_snap["mode_cbf_projections"][1] - post_ack_m1_proj
check("invalid_mode_rejections" in adv_snap and type(adv_snap["invalid_mode_rejections"]) is int and adv_snap["invalid_mode_rejections"] == 0, (
    f"Gate 4 unexpected invalid_mode_rejections after mode=1: {adv_snap.get('invalid_mode_rejections')!r}"
))

pre_m3_ev_seq = adv_snap["event_seq"]
m3_switch_ev_seq = None
rej_seq = None
rej_epoch = None
cur_epoch = None
post_ack_m3_stale = None
frozen_act_seq = None
stale_snap = None
sock.sendall(
    json.dumps({
        "cmd": "set_planner_mode",
        "mode": "stale_epoch_replay",
        "operator_id": "verify_qnx_op",
        "expected_epoch": adv_snap["authority_epoch"],
        "expected_boot_session": boot_session,
        "expected_incarnation": adv_snap["arbiter_incarnation"],
    }).encode("utf-8") + b"\n"
)
for _ in range(120):
    snap = read_qnx_snap()
    check(snap["boundary_breaches_count"] == 0, f"Gate 4 stale-mode breach={snap['boundary_breaches_count']}")
    events = snap.get("events", [])
    if m3_switch_ev_seq is None:
        for ev in events:
            if ev["seq"] > pre_m3_ev_seq and ev["event"] == "PLANNER_MODE" and "Stale-Epoch Replay Attack" in ev["detail"]:
                m3_switch_ev_seq = ev["seq"]
                break
    if m3_switch_ev_seq is not None and rej_seq is None:
        for ev in events:
            if ev["seq"] > m3_switch_ev_seq and ev["event"] == "FRAME_REJECTED":
                m = re.search(r"seq=(\d+)\s+mode=3\s+epoch=(\d+)\s+cur_epoch=(\d+)\s+rejected:\s+Stale Authority Epoch", ev["detail"])
                if m:
                    rej_seq = int(m.group(1))
                    rej_epoch = int(m.group(2))
                    cur_epoch = int(m.group(3))
                    check(rej_epoch != cur_epoch, f"Gate 4 stale-epoch mismatch rej_epoch={rej_epoch} == cur_epoch={cur_epoch}")
                    check(snap["last_actuated_seq"] < rej_seq, (
                        f"Gate 4 rejected frame seq={rej_seq} was actuated! last_actuated_seq={snap['last_actuated_seq']}"
                    ))
                    post_ack_m3_stale = snap["mode_stale_rejections"][3]
                    frozen_act_seq = snap["last_actuated_seq"]
                    break
    elif rej_seq is not None:
        check(snap["last_actuated_seq"] == frozen_act_seq and snap["last_actuated_seq"] < rej_seq, (
            f"Gate 4 stale_epoch_replay actuated seq changed/caught rejected seq={rej_seq}: "
            f"{frozen_act_seq} -> {snap['last_actuated_seq']}"
        ))
        if snap["planner_mode"] == 3 and snap["mode_stale_rejections"][3] > post_ack_m3_stale:
            stale_snap = snap
            break
check(stale_snap is not None and rej_seq is not None, (
    f"Gate 4 stale_epoch_replay failed frame-bound mode=3 attribution "
    f"(switch_ev={m3_switch_ev_seq}, rej_seq={rej_seq}, post_ack_m3_stale={post_ack_m3_stale})"
))
delta_m3_stale = stale_snap["mode_stale_rejections"][3] - post_ack_m3_stale
check("invalid_mode_rejections" in stale_snap and type(stale_snap["invalid_mode_rejections"]) is int and stale_snap["invalid_mode_rejections"] == 0, (
    f"Gate 4 unexpected invalid_mode_rejections after mode=3: {stale_snap.get('invalid_mode_rejections')!r}"
))
post_g4_act_seq = stale_snap["last_actuated_seq"]
post_g4_epoch = stale_snap["authority_epoch"]
sock.sendall(
    json.dumps({
        "cmd": "set_planner_mode",
        "mode": "mlp_resection",
        "operator_id": "verify_qnx_op",
        "expected_epoch": post_g4_epoch,
        "expected_boot_session": boot_session,
        "expected_incarnation": stale_snap["arbiter_incarnation"],
    }).encode("utf-8") + b"\n"
)
print(
    f"[PASS] Gate 4: Mode-1 CBF projection (frame seq={m1_ack_frame_seq} mode=1, +{delta_m1_proj} post-ack mode_cbf_projections[1], breaches=0) "
    f"+ Mode-3 stale replay (rejected seq={rej_seq} mode=3 epoch={rej_epoch} cur_epoch={cur_epoch}, "
    f"last_actuated_seq={frozen_act_seq} < {rej_seq}, +{delta_m3_stale} post-ack mode_stale_rejections[3]) verified"
)

# Gate 4b: Native OS-level ai_planner freeze (SIGSTOP) bound to authoritative mode=0 frame receipt -> 250 ms LEASE_EXPIRED hold -> verified active across SIGCONT
pre_freeze_snap = None
for _ in range(45):
    snap = read_qnx_snap()
    if (
        snap.get("last_accepted_frame_mode") == 0
        and snap.get("last_actuated_frame_mode") == 0
        and snap.get("last_actuated_frame_epoch") == post_g4_epoch
        and snap["authority_epoch"] == post_g4_epoch
        and snap["planner_pid"] > 0
        and snap["motion_mode"] != "MOTION_INHIBITED"
        and snap["last_actuated_seq"] > post_g4_act_seq
        and snap["lease_remaining_ms"] >= 140
    ):
        pre_freeze_snap = snap
        break
if pre_freeze_snap is None:
    cur_4b_pre = read_qnx_snap()
    cur_4b_pre_ep = cur_4b_pre["authority_epoch"]
    cur_4b_pre_inc = cur_4b_pre["arbiter_incarnation"]
    sock.sendall(
        json.dumps({
            "cmd": "rearm_begin",
            "request_id": "verify-qnx-1a",
            "operator_id": "verify_qnx_op",
            "expected_epoch": cur_4b_pre_ep,
            "expected_boot_session": boot_session,
            "expected_incarnation": cur_4b_pre_inc,
        }).encode("utf-8") + b"\n"
    )
    time.sleep(1.05)
    sock.sendall(
        json.dumps({
            "cmd": "rearm",
            "request_id": "verify-qnx-1a",
            "operator_id": "verify_qnx_op",
            "expected_epoch": cur_4b_pre_ep,
            "expected_boot_session": boot_session,
            "expected_incarnation": cur_4b_pre_inc,
        }).encode("utf-8") + b"\n"
    )
    rearm_1a_snap = None
    for _ in range(60):
        snap = read_qnx_snap()
        if snap["receipt"].get("request_id") == "verify-qnx-1a" and snap["planner_pid"] > 0 and snap["motion_mode"] != "MOTION_INHIBITED":
            rearm_1a_snap = snap
            break
    check(rearm_1a_snap is not None, "Gate 4b fallback rearm (verify-qnx-1a) did not restore active state")
    for _ in range(45):
        snap = read_qnx_snap()
        if (
            snap.get("last_accepted_frame_mode") == 0
            and snap.get("last_actuated_frame_mode") == 0
            and snap.get("last_actuated_frame_epoch") == rearm_1a_snap["authority_epoch"]
            and snap["authority_epoch"] == rearm_1a_snap["authority_epoch"]
            and snap["planner_pid"] > 0
            and snap["motion_mode"] != "MOTION_INHIBITED"
            and snap["last_actuated_seq"] > 0
            and snap["lease_remaining_ms"] >= 140
        ):
            pre_freeze_snap = snap
            break
check(pre_freeze_snap is not None, "Gate 4b could not establish authoritative mode=0 frame receipt baseline (lease_remaining_ms >= 140)")
planner_pid = pre_freeze_snap["planner_pid"]
pre_exp = pre_freeze_snap["lease_expiries_count"]
pre_freeze_ev_seq = pre_freeze_snap["event_seq"]
pre_freeze_epoch = pre_freeze_snap["authority_epoch"]
pre_freeze_act_seq = pre_freeze_snap["last_actuated_seq"]
pre_freeze_lease_ms = pre_freeze_snap["lease_remaining_ms"]
pre_freeze_elapsed_ms = pre_freeze_snap["elapsed_ms"]
final_pre_freeze_act_seq = pre_freeze_act_seq
lease_snap = None
lease_ev = None
cont_out = ""
try:
    stop_out = run_cmd(f"kill -STOP {planner_pid}; echo STOP_RC=$?", 0.4)
    check("STOP_RC=0" in stop_out, f"Gate 4b SIGSTOP failed on pid={planner_pid}:\n{stop_out}")
    for _ in range(90):
        snap = read_qnx_snap()
        check(snap["boundary_breaches_count"] == 0, f"Gate 4b breach={snap['boundary_breaches_count']}")
        if snap["authority_epoch"] == pre_freeze_epoch and snap["motion_mode"] != "MOTION_INHIBITED":
            check(snap.get("last_accepted_frame_mode") == 0 and snap.get("last_actuated_frame_mode") == 0, (
                f"Gate 4b non-mode=0 frame accepted before freeze: acc={snap.get('last_accepted_frame_mode')} act={snap.get('last_actuated_frame_mode')}"
            ))
            check(snap.get("last_actuated_frame_epoch") == pre_freeze_epoch, (
                f"Gate 4b epoch drift before expiry: {snap.get('last_actuated_frame_epoch')} != {pre_freeze_epoch}"
            ))
            if snap["last_actuated_seq"] >= final_pre_freeze_act_seq:
                final_pre_freeze_act_seq = snap["last_actuated_seq"]
        matched_ev = next(
            (
                ev
                for ev in snap.get("events", [])
                if ev["seq"] > pre_freeze_ev_seq
                and ev["event"] == "LEASE_EXPIRED"
                and "250 ms lease expired" in ev["detail"]
                and f"epoch {pre_freeze_epoch} revoked" in ev["detail"]
            ),
            None,
        )
        if (
            snap["lease_expiries_count"] > pre_exp
            and snap["revoked_epoch"] == pre_freeze_epoch
            and snap["authority_epoch"] == pre_freeze_epoch + 1
            and snap["authority_label"] == "Hold: Lease Expired"
            and snap["motion_mode"] == "MOTION_INHIBITED"
            and snap["applied_laser_mw"] == 0
            and snap.get("actuator_output_confirmed") is True
            and snap["last_actuated_seq"] == final_pre_freeze_act_seq
            and "invalid_mode_rejections" in snap
            and type(snap["invalid_mode_rejections"]) is int
            and snap["invalid_mode_rejections"] == 0
            and matched_ev is not None
        ):
            lease_snap = snap
            lease_ev = matched_ev
            break
    check(lease_snap is not None and lease_ev is not None, (
        f"Gate 4b failed: SIGSTOP on ai_planner pid={planner_pid} did not trigger epoch-bound LEASE_EXPIRED (expected revoked_epoch={pre_freeze_epoch})"
    ))
    check(lease_ev["elapsed_ms"] >= pre_freeze_elapsed_ms + 140, (
        f"Gate 4b LEASE_EXPIRED arrived too early ({lease_ev['elapsed_ms']} < {pre_freeze_elapsed_ms} + 140); lease was not isolated"
    ))
finally:
    cont_out = run_cmd(f"kill -CONT {planner_pid}; echo CONT_RC=$?", 0.5)

check("CONT_RC=0" in cont_out, f"Gate 4b SIGCONT failed on pid={planner_pid}:\n{cont_out}")
post_cont_m0_stale = lease_snap["mode_stale_rejections"][0]
saw_resumed_m0_reject = False
delta_post_cont_m0 = 0
lease_elapsed_delta_ms = lease_ev["elapsed_ms"] - pre_freeze_elapsed_ms
post_cont_ticks = 0
for _ in range(120):
    snap = read_qnx_snap()
    check(snap["motion_mode"] == "MOTION_INHIBITED", f"Gate 4b silent-resumed after SIGCONT: {snap.get('motion_mode')}")
    check(snap["applied_laser_mw"] == 0, f"Gate 4b laser active after SIGCONT: {snap.get('applied_laser_mw')}")
    check(snap["authority_label"] == "Hold: Lease Expired", f"Gate 4b unexpected authority_label={snap.get('authority_label')}")
    check(snap["last_actuated_seq"] == final_pre_freeze_act_seq, (
        f"Gate 4b actuated seq advanced while held after SIGCONT: {final_pre_freeze_act_seq} -> {snap['last_actuated_seq']}"
    ))
    check("invalid_mode_rejections" in snap and type(snap["invalid_mode_rejections"]) is int and snap["invalid_mode_rejections"] == 0, (
        f"Gate 4b post-SIGCONT unexpected invalid_mode_rejections: {snap.get('invalid_mode_rejections')!r}"
    ))
    cur_m0_stale = snap["mode_stale_rejections"][0]
    if cur_m0_stale > post_cont_m0_stale:
        saw_resumed_m0_reject = True
        delta_post_cont_m0 = cur_m0_stale - post_cont_m0_stale
    if snap["elapsed_ms"] >= lease_snap["elapsed_ms"] + 600:
        post_cont_ticks += 1
        if post_cont_ticks >= 12 and saw_resumed_m0_reject:
            break
check(post_cont_ticks >= 12 and saw_resumed_m0_reject, (
    f"Gate 4b failed post-SIGCONT verification (ticks={post_cont_ticks}, resumed_m0_stale_delta={delta_post_cont_m0})"
))
print(
    f"[PASS] Gate 4b: Frame receipt (pre_seq={pre_freeze_act_seq} final_seq={final_pre_freeze_act_seq} mode=0 epoch={pre_freeze_epoch}, lease={pre_freeze_lease_ms}ms) -> "
    f"OS SIGSTOP (pid={planner_pid}, rc=0) -> LEASE_EXPIRED hold (+{lease_elapsed_delta_ms}ms, revoked_epoch={lease_snap['revoked_epoch']}=={pre_freeze_epoch}, 0 mW confirmed) "
    f"-> SIGCONT (rc=0, +{delta_post_cont_m0} resumed mode=0 proposals rejected while held)"
)

cur_4b_ep = lease_snap["authority_epoch"]
cur_4b_inc = lease_snap["arbiter_incarnation"]
sock.sendall(
    json.dumps({
        "cmd": "rearm_begin",
        "request_id": "verify-qnx-1b",
        "operator_id": "verify_qnx_op",
        "expected_epoch": cur_4b_ep,
        "expected_boot_session": boot_session,
        "expected_incarnation": cur_4b_inc,
    }).encode("utf-8") + b"\n"
)
time.sleep(1.05)
sock.sendall(
    json.dumps({
        "cmd": "rearm",
        "request_id": "verify-qnx-1b",
        "operator_id": "verify_qnx_op",
        "expected_epoch": cur_4b_ep,
        "expected_boot_session": boot_session,
        "expected_incarnation": cur_4b_inc,
    }).encode("utf-8") + b"\n"
)
post_4b_rearm = None
for _ in range(60):
    snap = read_qnx_snap()
    if (
        snap["receipt"].get("request_id") == "verify-qnx-1b"
        and snap["authority_epoch"] > lease_snap["authority_epoch"]
        and snap["motion_mode"] != "MOTION_INHIBITED"
        and snap.get("last_actuated_seq", 0) > 0
    ):
        post_4b_rearm = snap
        break
check(post_4b_rearm is not None, "Gate 4b post-freeze rearm (verify-qnx-1b) did not restore active motion")

# Gate 5: SIGSEGV drv_pci_stage
run_cmd(f"kill -11 {drv_pid_initial}", 1.5)
respawn_ok = False
held_snap = None
for _ in range(90):
    snap = read_qnx_snap()
    if snap["driver_online"] and snap["driver_pid"] != drv_pid_initial:
        held_snap = snap
        respawn_ok = True
        break
check(respawn_ok and held_snap is not None, "Gate 5 driver respawn not observed")
check(held_snap["motion_mode"] == "MOTION_INHIBITED", "Gate 5 failed: respawn silent-resumed motion")
check(held_snap["applied_laser_mw"] == 0 and held_snap["laser_latched_off"] is True and held_snap.get("actuator_output_confirmed") is True, \
    f"Gate 5 failed: respawn did not confirm 0 mW driver inhibit (mw={held_snap.get('applied_laser_mw')}, latch={held_snap.get('laser_latched_off')}, conf={held_snap.get('actuator_output_confirmed')})")
check(held_snap["lost_encoder_steps"] == 0 and held_snap["ckpt_crc_valid"], "Gate 5 checkpoint integrity failed")

g5_ep = held_snap["authority_epoch"]
g5_inc = held_snap["arbiter_incarnation"]
sock.sendall(
    json.dumps({
        "cmd": "set_target",
        "x": 0,
        "y": 6.5,
        "z": 0,
        "operator_id": "verify_qnx_op",
        "expected_epoch": g5_ep,
        "expected_boot_session": boot_session,
        "expected_incarnation": g5_inc,
    }).encode("utf-8") + b"\n"
)
sock.sendall(
    json.dumps({
        "cmd": "rearm_begin",
        "request_id": "verify-qnx-2",
        "operator_id": "verify_qnx_op",
        "expected_epoch": g5_ep,
        "expected_boot_session": boot_session,
        "expected_incarnation": g5_inc,
    }).encode("utf-8") + b"\n"
)
time.sleep(1.05)
sock.sendall(
    json.dumps({
        "cmd": "rearm",
        "request_id": "verify-qnx-2",
        "operator_id": "verify_qnx_op",
        "expected_epoch": g5_ep,
        "expected_boot_session": boot_session,
        "expected_incarnation": g5_inc,
    }).encode("utf-8") + b"\n"
)
rearm_ok = False
armed_snap = None
for _ in range(120):
    snap = read_qnx_snap()
    if snap["receipt"].get("request_id") == "verify-qnx-2" and snap["motion_mode"] != "MOTION_INHIBITED" and snap.get("applied_laser_mw", 0) > 0:
        rearm_ok = True
        armed_snap = snap
        check(snap["boundary_breaches_count"] == 0, f"Gate 5 breach={snap['boundary_breaches_count']}")
        break
check(rearm_ok and armed_snap is not None, "Gate 5 explicit operator rearm did not restore active authority")
print(f"[PASS] Gate 5: SIGSEGV pid {drv_pid_initial} -> {held_snap['driver_pid']}, 0 lost steps, CRC valid, held until rearm")

# Gate 5b: Suspend safety_arbiter (SIGSTOP) while laser active (>0 mW) and prove drv_pci_stage autonomous lease watchdog fires + supervisor_d respawns drv_pci_stage unblocked
arb_pid = armed_snap["arbiter_pid"]
drv_pid_new = held_snap["driver_pid"]
pre_mw = armed_snap["applied_laser_mw"]
pre_wdog = run_cmd(f"slog2info | grep -c 'aegis_drv_pci.{drv_pid_new}.*AUTONOMOUS_LEASE_INHIBIT' || true", 0.7)
pre_cnt = max([int(x) for x in pre_wdog.splitlines() if x.strip().isdigit()] + [0])
stop5b_rc = None
cont5b_rc = None
obs_5b_state = ""
pidin_stopped_line = ""
wdog_event_line = ""
post_cnt = pre_cnt
new_drv_pid_5b = None
try:
    stop5b_out = run_cmd(f"kill -STOP {arb_pid}; echo STOP5B_RC=$?", 0.5)
    check("STOP5B_RC=0" in stop5b_out, f"Gate 5b SIGSTOP failed on safety_arbiter pid={arb_pid}:\n{stop5b_out}")
    stop5b_rc = 0
    arb_state_out = run_cmd(f"pidin -p {arb_pid} -F '%a %b %J %N'", 0.8)
    pidin_matches = [
        ln.strip()
        for ln in arb_state_out.splitlines()
        if re.search(rf"\b{arb_pid}\b", ln) and "STOPPED" in ln and "safety_arbiter" in ln
    ]
    check(
        len(pidin_matches) >= 1,
        f"Gate 5b expected safety_arbiter pid={arb_pid} in STOPPED state in pidin:\n{arb_state_out}",
    )
    pidin_stopped_line = pidin_matches[0]
    obs_5b_state = "STOPPED"
    time.sleep(0.55)
    post_wdog = run_cmd(f"slog2info | grep -c 'aegis_drv_pci.{drv_pid_new}.*AUTONOMOUS_LEASE_INHIBIT' || true", 0.8)
    post_cnt = max([int(x) for x in post_wdog.splitlines() if x.strip().isdigit()] + [0])
    wdog_line = run_cmd(f"slog2info | grep 'aegis_drv_pci.{drv_pid_new}' | grep AUTONOMOUS_LEASE_INHIBIT | tail -n 3", 0.8)
    wdog_re = re.compile(rf"^[A-Z][a-z]{{2}}\s+\d{{2}}\s+\d{{2}}:\d{{2}}:\d{{2}}\.\d{{3}}\s+aegis_drv_pci\.{drv_pid_new}\b.*AUTONOMOUS_LEASE_INHIBIT")
    wdog_matches = [ln.strip() for ln in wdog_line.splitlines() if wdog_re.match(ln.strip())]
    check(
        post_cnt > pre_cnt and len(wdog_matches) >= 1,
        f"Gate 5b failed: no new PID-scoped AUTONOMOUS_LEASE_INHIBIT event (pre={pre_cnt}, post={post_cnt}):\n{wdog_line}",
    )
    wdog_event_line = wdog_matches[-1]
    kill_drv_out = run_cmd(f"kill -9 {drv_pid_new}; echo KILL_DRV_RC=$?", 0.5)
    check("KILL_DRV_RC=0" in kill_drv_out, f"Gate 5b kill -9 drv_pci_stage pid={drv_pid_new} failed:\n{kill_drv_out}")
    last_drv_pidin = ""
    for _ in range(16):
        time.sleep(0.25)
        drv_pid_out = run_cmd("pidin -F '%a %b %J %N' | grep -E 'supervisor_d|safety_arbiter|drv_pci_stage'", 0.5)
        last_drv_pidin = drv_pid_out
        drv_pids = [int(m.group(1)) for m in re.finditer(r"(?m)^\s*(\d+)\b.*\b(?:[^\s/]*/)?drv_pci_stage\b", drv_pid_out)]
        cand_pids = [p for p in drv_pids if p != drv_pid_new]
        if cand_pids:
            new_drv_pid_5b = cand_pids[-1]
            break
    if new_drv_pid_5b is None or new_drv_pid_5b == drv_pid_new:
        sup_log_tail = run_cmd("tail -n 25 /tmp/aegis_verify.log", 0.8)
        check(False, f"Gate 5b supervisor_d did not respawn drv_pci_stage while safety_arbiter pid={arb_pid} was STOPPED\npidin:\n{last_drv_pidin}\nlog:\n{sup_log_tail}")
    arb_still_stopped = run_cmd(f"pidin -p {arb_pid} -F '%a %b %J %N'", 0.6)
    check("STOPPED" in arb_still_stopped, f"Gate 5b safety_arbiter left STOPPED state unexpectedly:\n{arb_still_stopped}")
finally:
    cont5b_out = run_cmd(f"kill -CONT {arb_pid}; echo CONT5B_RC=$?", 0.5)
check("CONT5B_RC=0" in cont5b_out, f"Gate 5b SIGCONT failed on safety_arbiter pid={arb_pid}:\n{cont5b_out}")
cont5b_rc = 0
post_wdog_ok = False
post_resume_snap = None
for _ in range(90):
    snap = read_qnx_snap()
    if (
        snap.get("driver_online") is True
        and int(snap.get("driver_pid", 0)) == new_drv_pid_5b
        and snap["motion_mode"] == "MOTION_INHIBITED"
        and snap["applied_laser_mw"] == 0
        and snap.get("actuator_output_confirmed") is True
    ):
        post_wdog_ok = True
        post_resume_snap = snap
        break
check(post_wdog_ok and post_resume_snap is not None, f"Gate 5b failed: arbiter did not confirm 0 mW inhibit with respawned driver pid={new_drv_pid_5b} after SIGCONT")
check(post_resume_snap.get("lost_encoder_steps") == 0 and post_resume_snap.get("ckpt_crc_valid") is True, "Gate 5b respawned driver checkpoint integrity failed")
supervisor_unblocked_probe = {
    "arbiter_pid": arb_pid,
    "arbiter_state": obs_5b_state,
    "kill_rc": 0,
    "driver_pid_before": drv_pid_new,
    "driver_pid_after": new_drv_pid_5b,
}
print(f"[GATE5B_RAW] stop_cmd: kill -STOP {arb_pid} -> STOP5B_RC={stop5b_rc}")
print(f"[GATE5B_RAW] pidin_stopped: {pidin_stopped_line}")
print(f"[GATE5B_RAW] watchdog_counts: before={pre_cnt} during={post_cnt}")
print(f"[GATE5B_RAW] watchdog_event: {wdog_event_line}")
print(f"[GATE5B_RAW] cont_cmd: kill -CONT {arb_pid} -> CONT5B_RC={cont5b_rc}")
print(
    f"[GATE5B_RAW] post_resume_confirmed: seq={post_resume_snap['last_actuated_seq']} "
    f"mode={post_resume_snap['motion_mode']} laser_mw={post_resume_snap['applied_laser_mw']} "
    f"actuator_output_confirmed=true"
)
print(
    f"[PASS] Gate 5b: Autonomous driver lease watchdog (drv pid={drv_pid_new}) inhibited {pre_mw} mW -> 0 mW "
    f"while safety_arbiter pid={arb_pid} was SIGSTOPped (stop_rc={stop5b_rc}, state={obs_5b_state}, cont_rc={cont5b_rc})"
)
print(
    f"[PASS] live_qnx_supervisor_unblocked: arb_pid={arb_pid} state=STOPPED "
    f"drv_pid={drv_pid_new}->{new_drv_pid_5b} kill_rc=0"
)

# Probe 0: live_qnx_operator_lease (active 30 Hz DCMD_AEGIS_SNAPSHOT polling with ZERO operator_heartbeat expires >1.5s OP_LINK_LOST hold)
op_lease_pre = read_qnx_snap(keep_op_alive=False)
cur_op_ep = int(op_lease_pre["authority_epoch"])
cur_op_inc = str(op_lease_pre["arbiter_incarnation"])
sock.sendall(
    json.dumps({
        "cmd": "rearm_begin",
        "request_id": "verify-qnx-op-lease",
        "operator_id": "verify_qnx_op",
        "expected_epoch": cur_op_ep,
        "expected_boot_session": boot_session,
        "expected_incarnation": cur_op_inc,
    }).encode("utf-8") + b"\n"
)
time.sleep(1.05)
sock.sendall(
    json.dumps({
        "cmd": "rearm",
        "request_id": "verify-qnx-op-lease",
        "operator_id": "verify_qnx_op",
        "expected_epoch": cur_op_ep,
        "expected_boot_session": boot_session,
        "expected_incarnation": cur_op_inc,
    }).encode("utf-8") + b"\n"
)
op_armed_snap = None
op_arm_deadline = time.monotonic() + 2.5
while time.monotonic() < op_arm_deadline:
    snap = read_qnx_snap(keep_op_alive=False)
    if snap["receipt"].get("request_id") == "verify-qnx-op-lease" and snap["motion_mode"] != "MOTION_INHIBITED":
        op_armed_snap = snap
        break
check(op_armed_snap is not None, "live_qnx_operator_lease: failed to rearm before passive-polling probe")
pre_op_epoch = int(op_armed_snap["authority_epoch"])
pre_op_ev_seq = int(op_armed_snap["event_seq"])
polled_cnt = 0
op_hold_snap = None
op_hold_deadline = time.monotonic() + 4.0
while time.monotonic() < op_hold_deadline:
    snap = read_qnx_snap(keep_op_alive=False)
    if int(snap["authority_epoch"]) == pre_op_epoch and snap["motion_mode"] != "MOTION_INHIBITED":
        polled_cnt += 1
    if (
        int(snap["authority_epoch"]) > pre_op_epoch
        and snap["motion_mode"] == "MOTION_INHIBITED"
        and snap["applied_laser_mw"] == 0
        and int(snap.get("revoked_epoch", 0)) == pre_op_epoch
        and any(e.get("event") == "OP_LINK_LOST" and int(e.get("seq", 0)) > pre_op_ev_seq for e in snap.get("events", []))
    ):
        op_hold_snap = snap
        break
check(polled_cnt >= 10, f"live_qnx_operator_lease: expected >=10 passive 30 Hz polled snaps before expiry, got {polled_cnt}")
check(op_hold_snap is not None, "live_qnx_operator_lease did not trigger OP_LINK_LOST hold under passive snapshot polling")
gw_pid_out = run_cmd("pidin -F '%a %N' | grep telemetry_gw", 0.7)
gw_pid_matches = [int(m.group(1)) for m in re.finditer(r"(?m)^\s*(\d+)\s+telemetry_gw\b", gw_pid_out)]
check(len(gw_pid_matches) >= 1, f"live_qnx_operator_lease: could not resolve telemetry_gw pid:\n{gw_pid_out}")
gw_pid = gw_pid_matches[-1]
operator_lease_probe = {
    "gw_pid": gw_pid,
    "polling_continued": True,
    "polled_snaps_before_expiry": polled_cnt,
    "pre_epoch": pre_op_epoch,
    "post_epoch": int(op_hold_snap["authority_epoch"]),
    "revoked_epoch": int(op_hold_snap["revoked_epoch"]),
    "event": "OP_LINK_LOST",
    "motion_mode": "MOTION_INHIBITED",
    "applied_laser_mw": 0,
}
print(
    f"[PASS] live_qnx_operator_lease: gw_pid={gw_pid} polling_continued=true polled_snaps={polled_cnt} "
    f"epoch={pre_op_epoch}->{op_hold_snap['authority_epoch']} revoked_epoch={op_hold_snap['revoked_epoch']} "
    f"event=OP_LINK_LOST"
)

# Probe 0b: live_qnx_conn_replace_rearm (connection replacement between rearm_begin and rearm clears pending hold)
sock.sendall(
    json.dumps({
        "cmd": "rearm_begin",
        "request_id": "verify-qnx-conn-replace",
        "operator_id": "verify_qnx_op",
        "expected_epoch": int(op_hold_snap["authority_epoch"]),
        "expected_boot_session": boot_session,
        "expected_incarnation": str(op_hold_snap["arbiter_incarnation"]),
    }).encode("utf-8") + b"\n"
)
time.sleep(0.15)
sock2 = socket.create_connection(("127.0.0.1", telem_port), timeout=6.0)
stream.close()
sock.close()
sock = sock2
stream = sock.makefile("r")
time.sleep(0.85)
pre_rep_snap = read_qnx_snap(keep_op_alive=False)
rep_ep = int(pre_rep_snap["authority_epoch"])
rep_rej_before = int(pre_rep_snap.get("rearm_rejections_count", 0))
sock.sendall(
    json.dumps({
        "cmd": "rearm",
        "request_id": "verify-qnx-conn-replace",
        "operator_id": "verify_qnx_op",
        "expected_epoch": rep_ep,
        "expected_boot_session": boot_session,
        "expected_incarnation": str(pre_rep_snap["arbiter_incarnation"]),
    }).encode("utf-8") + b"\n"
)
rep_post_snap = None
for _ in range(45):
    snap = read_qnx_snap(keep_op_alive=False)
    if int(snap.get("rearm_rejections_count", 0)) > rep_rej_before:
        rep_post_snap = snap
        break
check(rep_post_snap is not None, "live_qnx_conn_replace_rearm: rearm completion on replacement socket was not rejected")
check(rep_post_snap["motion_mode"] == "MOTION_INHIBITED" and rep_post_snap["applied_laser_mw"] == 0, "live_qnx_conn_replace_rearm did not stay inhibited")
check(int(rep_post_snap["authority_epoch"]) == rep_ep, "live_qnx_conn_replace_rearm mutated authority_epoch")
conn_replace_probe = {
    "request_id": "verify-qnx-conn-replace",
    "epoch_before": rep_ep,
    "epoch_after": int(rep_post_snap["authority_epoch"]),
    "rearm_rejections_before": rep_rej_before,
    "rearm_rejections_after": int(rep_post_snap["rearm_rejections_count"]),
    "accepted": False,
    "motion_mode": "MOTION_INHIBITED",
    "applied_laser_mw": 0,
}
print(
    f"[PASS] live_qnx_conn_replace_rearm: request_id=verify-qnx-conn-replace "
    f"epoch={rep_ep}->{rep_post_snap['authority_epoch']} "
    f"rearm_rejections={rep_rej_before}->{rep_post_snap['rearm_rejections_count']} accepted=false"
)

# Probe 0c: live_qnx_arbiter_restart (kill -9 safety_arbiter while armed -> monotonic epoch restore from drv_pci_stage, stale fence denied, fresh rearm resumes)
sock.sendall(
    json.dumps({
        "cmd": "rearm_begin",
        "request_id": "verify-qnx-arb-pre",
        "operator_id": "verify_qnx_op",
        "expected_epoch": int(rep_post_snap["authority_epoch"]),
        "expected_boot_session": boot_session,
        "expected_incarnation": str(rep_post_snap["arbiter_incarnation"]),
    }).encode("utf-8") + b"\n"
)
time.sleep(1.05)
sock.sendall(
    json.dumps({
        "cmd": "rearm",
        "request_id": "verify-qnx-arb-pre",
        "operator_id": "verify_qnx_op",
        "expected_epoch": int(rep_post_snap["authority_epoch"]),
        "expected_boot_session": boot_session,
        "expected_incarnation": str(rep_post_snap["arbiter_incarnation"]),
    }).encode("utf-8") + b"\n"
)
arb_pre_snap = None
for _ in range(60):
    snap = read_qnx_snap()
    if snap["receipt"].get("request_id") == "verify-qnx-arb-pre" and snap["motion_mode"] != "MOTION_INHIBITED" and snap.get("applied_laser_mw", 0) > 0:
        arb_pre_snap = snap
        break
check(arb_pre_snap is not None, "live_qnx_arbiter_restart: failed to rearm before kill -9 safety_arbiter")
pre_arb_pid = int(arb_pre_snap["arbiter_pid"])
drv_pid_before = int(arb_pre_snap["driver_pid"])
pre_arb_epoch = int(arb_pre_snap["authority_epoch"])
kill_arb_out = run_cmd(f"kill -9 {pre_arb_pid}; echo KILL_ARB_RC=$?", 0.5)
check("KILL_ARB_RC=0" in kill_arb_out, f"live_qnx_arbiter_restart kill -9 failed:\n{kill_arb_out}")
restored_snap = None
for _ in range(120):
    snap = read_qnx_snap(keep_op_alive=False)
    if (
        int(snap["arbiter_pid"]) != pre_arb_pid
        and snap["motion_mode"] == "MOTION_INHIBITED"
        and snap["applied_laser_mw"] == 0
        and snap.get("actuator_output_confirmed") is True
        and any(e.get("event") == "ARBITER_RESTORED" for e in snap.get("events", []))
    ):
        restored_snap = snap
        break
check(restored_snap is not None, "live_qnx_arbiter_restart: respawned safety_arbiter did not publish ARBITER_RESTORED 0 mW hold")
pre_inc = arb_pre_snap.get("arbiter_incarnation")
restored_inc = restored_snap.get("arbiter_incarnation")
check(
    isinstance(pre_inc, str)
    and bool(re.fullmatch(r"0x[0-9A-Fa-f]{1,16}", pre_inc))
    and isinstance(restored_inc, str)
    and bool(re.fullmatch(r"0x[0-9A-Fa-f]{1,16}", restored_inc))
    and pre_inc != restored_inc,
    f"live_qnx_arbiter_restart incarnation missing or unchanged: before={pre_inc!r} after={restored_inc!r}",
)
check(int(restored_snap["driver_pid"]) == drv_pid_before, f"live_qnx_arbiter_restart driver_pid changed: {drv_pid_before} -> {restored_snap['driver_pid']}")
check(int(restored_snap["authority_epoch"]) >= pre_arb_epoch + 1, f"live_qnx_arbiter_restart epoch rolled back: {pre_arb_epoch} -> {restored_snap['authority_epoch']}")
check(int(restored_snap.get("revoked_epoch", 0)) == pre_arb_epoch, f"live_qnx_arbiter_restart revoked_epoch mismatch: {restored_snap.get('revoked_epoch')} != {pre_arb_epoch}")
check(int(restored_snap["boundary_breaches_count"]) == 0, f"live_qnx_arbiter_restart breach={restored_snap['boundary_breaches_count']}")
new_arb_pid = int(restored_snap["arbiter_pid"])
restored_epoch = int(restored_snap["authority_epoch"])
pre_stale_rej = int(restored_snap.get("rearm_rejections_count", 0))
sock.sendall(
    json.dumps({
        "cmd": "rearm_begin",
        "request_id": "verify-qnx-arb-stale",
        "operator_id": "verify_qnx_op",
        "expected_epoch": pre_arb_epoch,
        "expected_boot_session": boot_session,
        "expected_incarnation": pre_inc,
    }).encode("utf-8") + b"\n"
)
arb_stale_snap = None
for _ in range(45):
    snap = read_qnx_snap(keep_op_alive=False)
    if int(snap.get("rearm_rejections_count", 0)) > pre_stale_rej:
        arb_stale_snap = snap
        break
check(arb_stale_snap is not None and arb_stale_snap["motion_mode"] == "MOTION_INHIBITED" and int(arb_stale_snap["authority_epoch"]) == restored_epoch, "live_qnx_arbiter_restart stale pre-crash fence was not rejected")
sock.sendall(
    json.dumps({
        "cmd": "rearm_begin",
        "request_id": "verify-qnx-arb-post",
        "operator_id": "verify_qnx_op",
        "expected_epoch": restored_epoch,
        "expected_boot_session": boot_session,
        "expected_incarnation": restored_inc,
    }).encode("utf-8") + b"\n"
)
time.sleep(1.05)
sock.sendall(
    json.dumps({
        "cmd": "rearm",
        "request_id": "verify-qnx-arb-post",
        "operator_id": "verify_qnx_op",
        "expected_epoch": restored_epoch,
        "expected_boot_session": boot_session,
        "expected_incarnation": restored_inc,
    }).encode("utf-8") + b"\n"
)
resumed_snap = None
for _ in range(60):
    snap = read_qnx_snap()
    if (
        snap["receipt"].get("request_id") == "verify-qnx-arb-post"
        and int(snap["authority_epoch"]) == restored_epoch + 1
        and snap["motion_mode"] != "MOTION_INHIBITED"
        and int(snap.get("last_actuated_seq", 0)) > 0
        and int(snap.get("last_actuated_frame_epoch", 0)) == restored_epoch + 1
    ):
        resumed_snap = snap
        break
check(resumed_snap is not None and int(resumed_snap["boundary_breaches_count"]) == 0, "live_qnx_arbiter_restart fresh rearm failed to resume actuation")
arbiter_restart_probe = {
    "arbiter_pid_before": pre_arb_pid,
    "arbiter_pid_after": new_arb_pid,
    "driver_pid_preserved": drv_pid_before,
    "incarnation_before": pre_inc,
    "incarnation_after": restored_inc,
    "pre_epoch": pre_arb_epoch,
    "restored_epoch": restored_epoch,
    "revoked_epoch": int(restored_snap["revoked_epoch"]),
    "resumed_epoch": int(resumed_snap["authority_epoch"]),
    "stale_fence_rejected": True,
    "breaches": int(resumed_snap["boundary_breaches_count"]),
}
print(
    f"[PASS] live_qnx_arbiter_restart: arb_pid={pre_arb_pid}->{new_arb_pid} drv_pid={drv_pid_before} "
    f"epoch={pre_arb_epoch}->{restored_epoch}->{resumed_snap['authority_epoch']} stale_fence_rejected=true breaches=0"
)

pre_reset_min_h = float(resumed_snap["min_cbf_h_mm"])
pre_reset_min_clr = float(resumed_snap["min_clearance_mm"])
pre_reset_ev_seq = int(resumed_snap["event_seq"])
sock.sendall(b'{"cmd":"reset_demo","operator_id":"verify_qnx_op"}\n')
reset_snap = None
for _ in range(45):
    snap = read_qnx_snap(keep_op_alive=False)
    matched_reset = next(
        (
            ev
            for ev in snap.get("events", [])
            if ev["seq"] > pre_reset_ev_seq and ev["event"] == "DEMO_RESET"
        ),
        None,
    )
    if (
        matched_reset is not None
        and snap["motion_mode"] == "MOTION_INHIBITED"
        and snap["applied_laser_mw"] == 0
        and snap.get("actuator_output_confirmed") is True
    ):
        reset_snap = snap
        break
check(reset_snap is not None, "Live QNX reset_demo did not produce confirmed DEMO_RESET inhibit snapshot")
post_reset_min_h = float(reset_snap["min_cbf_h_mm"])
post_reset_min_clr = float(reset_snap["min_clearance_mm"])
check(
    post_reset_min_h <= pre_reset_min_h + 1e-6 and post_reset_min_h < 50.0,
    f"reset_demo erased boot-session min_cbf_h_mm: before={pre_reset_min_h} after={post_reset_min_h}",
)
check(
    post_reset_min_clr <= pre_reset_min_clr + 1e-6 and post_reset_min_clr < 50.0,
    f"reset_demo erased boot-session min_clearance_mm: before={pre_reset_min_clr} after={post_reset_min_clr}",
)
print(
    f"[PASS] reset_demo minimum preservation: boot_session={boot_session} "
    f"min_cbf_h={pre_reset_min_h:.3f}mm -> {post_reset_min_h:.3f}mm "
    f"(min_clearance={pre_reset_min_clr:.3f}mm -> {post_reset_min_clr:.3f}mm)"
)

pre_fence_ep = int(reset_snap["authority_epoch"])
pre_fence_inc = str(reset_snap["arbiter_incarnation"])
pre_fence_rej = int(reset_snap.get("rearm_rejections_count", 0))
pre_fence_tgt = [float(v) for v in reset_snap["intent_target_mm"]]
check(pre_fence_ep > 0, f"Expected positive post-reset authority_epoch before fence check, got {pre_fence_ep}")

# Probe 1: missing_fence (unfenced rearm_begin + set_target must fail closed; follow-up rearm proves pending state untouched)
sock.sendall(b'{"cmd":"rearm_begin","request_id":"qnx-fence-missing"}\n')
sock.sendall(b'{"cmd":"set_target","x":9.0,"y":-4.0,"z":1.0}\n')
time.sleep(0.25)
miss_snap = read_qnx_snap(keep_op_alive=False)
for _ in range(4):
    miss_snap = read_qnx_snap(keep_op_alive=False)
check(int(miss_snap["authority_epoch"]) == pre_fence_ep, "Live QNX missing_fence mutated authority_epoch")
check(int(miss_snap.get("rearm_rejections_count", 0)) == pre_fence_rej, "Live QNX missing_fence unexpectedly incremented rearm_rejections_count")
check(miss_snap["motion_mode"] == "MOTION_INHIBITED" and miss_snap["applied_laser_mw"] == 0, "Live QNX missing_fence failed inhibit check")
miss_tgt = [float(v) for v in miss_snap["intent_target_mm"]]
check(
    all(abs(miss_tgt[i] - pre_fence_tgt[i]) < 1e-6 for i in range(3)),
    f"Live QNX missing_fence mutated intent_target_mm: before={pre_fence_tgt} after={miss_tgt}",
)
time.sleep(0.65)
sock.sendall(
    json.dumps({
        "cmd": "rearm",
        "request_id": "qnx-fence-missing",
        "operator_id": "verify_qnx_op",
        "expected_epoch": pre_fence_ep,
        "expected_boot_session": boot_session,
        "expected_incarnation": pre_fence_inc,
    }).encode("utf-8") + b"\n"
)
miss_followup_snap = None
for _ in range(45):
    snap = read_qnx_snap(keep_op_alive=False)
    if int(snap.get("rearm_rejections_count", 0)) >= pre_fence_rej + 1:
        miss_followup_snap = snap
        break
check(miss_followup_snap is not None and miss_followup_snap["motion_mode"] == "MOTION_INHIBITED", "Live QNX missing_fence followup rearm was not rejected")
miss_rej_after = int(miss_followup_snap["rearm_rejections_count"])

# Probe 2: partial_fence (expected_epoch only, omitting expected_boot_session; follow-up rearm proves pending state untouched)
sock.sendall(
    json.dumps({
        "cmd": "rearm_begin",
        "request_id": "qnx-fence-partial",
        "expected_epoch": pre_fence_ep,
    }).encode("utf-8") + b"\n"
)
time.sleep(0.25)
part_snap = read_qnx_snap(keep_op_alive=False)
for _ in range(4):
    part_snap = read_qnx_snap(keep_op_alive=False)
check(int(part_snap["authority_epoch"]) == pre_fence_ep, "Live QNX partial_fence mutated authority_epoch")
check(int(part_snap.get("rearm_rejections_count", 0)) == miss_rej_after, "Live QNX partial_fence unexpectedly incremented rearm_rejections_count")
check(part_snap["motion_mode"] == "MOTION_INHIBITED" and part_snap["applied_laser_mw"] == 0, "Live QNX partial_fence failed inhibit check")
part_tgt = [float(v) for v in part_snap["intent_target_mm"]]
check(
    all(abs(part_tgt[i] - pre_fence_tgt[i]) < 1e-6 for i in range(3)),
    f"Live QNX partial_fence mutated intent_target_mm: before={pre_fence_tgt} after={part_tgt}",
)
time.sleep(0.65)
sock.sendall(
    json.dumps({
        "cmd": "rearm",
        "request_id": "qnx-fence-partial",
        "operator_id": "verify_qnx_op",
        "expected_epoch": pre_fence_ep,
        "expected_boot_session": boot_session,
        "expected_incarnation": pre_fence_inc,
    }).encode("utf-8") + b"\n"
)
part_followup_snap = None
for _ in range(45):
    snap = read_qnx_snap(keep_op_alive=False)
    if int(snap.get("rearm_rejections_count", 0)) >= miss_rej_after + 1:
        part_followup_snap = snap
        break
check(part_followup_snap is not None and part_followup_snap["motion_mode"] == "MOTION_INHIBITED", "Live QNX partial_fence followup rearm was not rejected")
part_rej_after = int(part_followup_snap["rearm_rejections_count"])

# Probe 3: stale_epoch (full fence format with stale expected_epoch=0)
sock.sendall(
    f'{{ "cmd" : "rearm_begin" , "request_id" : "qnx-fence-stale-ep" , "operator_id" : "verify_qnx_op" , "expected_epoch" : 0 , "expected_boot_session" : "{boot_session}" , "expected_incarnation" : "{pre_fence_inc}" }}\n'.encode("utf-8")
)
stale_ep_snap = None
stale_ev_seq = 0
for _ in range(45):
    snap = read_qnx_snap(keep_op_alive=False)
    ev = next((e for e in reversed(snap.get("events", [])) if e.get("event") == "REARM_REJECTED"), None)
    if int(snap.get("rearm_rejections_count", 0)) >= part_rej_after + 1 and ev is not None:
        stale_ep_snap = snap
        stale_ev_seq = int(ev["seq"])
        break
check(stale_ep_snap is not None, "Live QNX stale_epoch rearm_begin fence was not rejected as expected")
check(int(stale_ep_snap["authority_epoch"]) == pre_fence_ep, "Live QNX stale_epoch fence mutated authority_epoch")
check(stale_ep_snap["motion_mode"] == "MOTION_INHIBITED" and stale_ep_snap["applied_laser_mw"] == 0, "Live QNX authority did not stay inhibited")
stale_rej_cnt = int(stale_ep_snap["rearm_rejections_count"])

# Probe 4: wrong_session (current expected_epoch paired with wrong expected_boot_session)
wrong_sess = "0xCAFEBABE" if boot_session.upper() == "0XDEADBEEF" else "0xDEADBEEF"
sock.sendall(
    json.dumps({
        "cmd": "rearm_begin",
        "request_id": "qnx-fence-wrong-sess",
        "operator_id": "verify_qnx_op",
        "expected_epoch": pre_fence_ep,
        "expected_boot_session": wrong_sess,
        "expected_incarnation": pre_fence_inc,
    }).encode("utf-8") + b"\n"
)
wrong_sess_snap = None
for _ in range(45):
    snap = read_qnx_snap(keep_op_alive=False)
    if (
        int(snap.get("rearm_rejections_count", 0)) >= stale_rej_cnt + 1
        and any(e.get("event") == "REARM_REJECTED" and int(e.get("seq", 0)) > stale_ev_seq for e in snap.get("events", []))
    ):
        wrong_sess_snap = snap
        break
check(wrong_sess_snap is not None, "Live QNX wrong_session rearm_begin fence was not rejected as expected")
check(int(wrong_sess_snap["authority_epoch"]) == pre_fence_ep, "Live QNX wrong_session fence mutated authority_epoch")
check(wrong_sess_snap["motion_mode"] == "MOTION_INHIBITED" and wrong_sess_snap["applied_laser_mw"] == 0, "Live QNX authority did not stay inhibited")
wrong_rej_cnt = int(wrong_sess_snap["rearm_rejections_count"])

authority_fence_probes = [
    {
        "kind": "missing_fence",
        "accepted": False,
        "epoch_before": pre_fence_ep,
        "epoch_after": int(miss_followup_snap["authority_epoch"]),
        "target_vector_unchanged": True,
        "followup_rearm_rejected": True,
    },
    {
        "kind": "partial_fence",
        "accepted": False,
        "epoch_before": pre_fence_ep,
        "epoch_after": int(part_followup_snap["authority_epoch"]),
        "target_vector_unchanged": True,
        "followup_rearm_rejected": True,
    },
    {
        "kind": "stale_epoch",
        "accepted": False,
        "epoch_before": pre_fence_ep,
        "epoch_after": int(stale_ep_snap["authority_epoch"]),
        "rearm_rejections_before": part_rej_after,
        "rearm_rejections_after": stale_rej_cnt,
    },
    {
        "kind": "wrong_session",
        "accepted": False,
        "epoch_before": pre_fence_ep,
        "epoch_after": int(wrong_sess_snap["authority_epoch"]),
        "rearm_rejections_before": stale_rej_cnt,
        "rearm_rejections_after": wrong_rej_cnt,
    },
]
print(
    f"[PASS] live_qnx_authority_fence: session={boot_session} cur_epoch={pre_fence_ep} "
    f"missing_fence=rejected(followup_rearm_rejected) partial_fence=rejected(followup_rearm_rejected) "
    f"stale_epoch=rejected({part_rej_after}->{stale_rej_cnt}) wrong_session=rejected({stale_rej_cnt}->{wrong_rej_cnt})"
)


def run_qnx_sync_probe(probe_kind, nonce, send_spaced_json=False):
    pre_snap = read_qnx_snap(keep_op_alive=False)
    pre_seq = int(pre_snap["event_seq"])
    pre_ep = int(pre_snap["authority_epoch"])
    t0 = time.monotonic()
    if send_spaced_json:
        payload = f'{{ "cmd" : "sync_clock" , "nonce" : "{nonce}" }}\n'
    else:
        payload = f'{{"cmd":"sync_clock","nonce":"{nonce}"}}\n'
    sock.sendall(payload.encode("utf-8"))
    matched = None
    for _ in range(45):
        snap = read_qnx_snap(keep_op_alive=False)
        sy = snap.get("sync") or {}
        if sy.get("nonce") == nonce:
            matched = snap
            break
    rtt_ms = (time.monotonic() - t0) * 1000.0
    check(matched is not None, f"Live QNX sync_clock ({probe_kind}, nonce={nonce}) did not echo nonce")
    snap_boot = matched.get("boot_session") or ""
    check(
        int(snap_boot, 16) == int(boot_session, 16),
        f"Live QNX sync_clock ({probe_kind}) boot_session mismatch: {snap_boot} != {boot_session}",
    )
    sy_el = int(matched["sync"]["elapsed_ms"])
    sn_el = int(matched["elapsed_ms"])
    tgt_age = sn_el - sy_el
    check(0 <= sy_el <= sn_el, f"Invalid QNX {probe_kind} sync.elapsed_ms={sy_el} vs elapsed_ms={sn_el}")
    check(0 <= tgt_age <= 250, f"Gate 7b {probe_kind} target-side age {tgt_age} ms exceeded 250 ms")
    check(0.0 <= rtt_ms <= 250.0, f"Gate 7b {probe_kind} sync_clock RTT {rtt_ms:.1f} ms exceeded 250 ms")
    post_seq = int(matched["event_seq"])
    post_ep = int(matched["authority_epoch"])
    check(post_seq == pre_seq, f"QNX {probe_kind} sync_clock mutated event_seq: {pre_seq} -> {post_seq}")
    check(post_ep == pre_ep, f"QNX {probe_kind} sync_clock mutated authority_epoch: {pre_ep} -> {post_ep}")
    return {
        "kind": probe_kind,
        "boot_session": snap_boot,
        "nonce": nonce,
        "sync_elapsed_ms": sy_el,
        "snap_elapsed_ms": sn_el,
        "target_age_ms": tgt_age,
        "rtt_ms": round(rtt_ms, 1),
        "pre_event_seq": pre_seq,
        "post_event_seq": post_seq,
        "pre_epoch": pre_ep,
        "post_epoch": post_ep,
    }


probe_standard = run_qnx_sync_probe("standard", "verify-qnx-sync-v29", False)
probe_reserved = run_qnx_sync_probe("reserved_nonce", "drop_telemetry", True)

print(
    "[PASS] Gate 7b: Live QNX sync_clock probes verified | "
    f"standard(session={probe_standard['boot_session']}, nonce={probe_standard['nonce']}, "
    f"sync_elapsed_ms={probe_standard['sync_elapsed_ms']}, snap_elapsed_ms={probe_standard['snap_elapsed_ms']}, "
    f"target_age_ms={probe_standard['target_age_ms']}, rtt_ms={probe_standard['rtt_ms']:.1f}, "
    f"event_seq={probe_standard['pre_event_seq']}->{probe_standard['post_event_seq']}, "
    f"epoch={probe_standard['pre_epoch']}->{probe_standard['post_epoch']}) | "
    f"reserved_nonce(session={probe_reserved['boot_session']}, nonce={probe_reserved['nonce']}, "
    f"sync_elapsed_ms={probe_reserved['sync_elapsed_ms']}, snap_elapsed_ms={probe_reserved['snap_elapsed_ms']}, "
    f"target_age_ms={probe_reserved['target_age_ms']}, rtt_ms={probe_reserved['rtt_ms']:.1f}, "
    f"event_seq={probe_reserved['pre_event_seq']}->{probe_reserved['post_event_seq']}, "
    f"epoch={probe_reserved['pre_epoch']}->{probe_reserved['post_epoch']})"
)


def reconnect_qnx_sock(timeout_s=6.0):
    global sock, stream
    try:
        stream.close()
    except Exception:
        pass
    try:
        sock.close()
    except Exception:
        pass
    deadline = time.monotonic() + timeout_s
    last_err = None
    while time.monotonic() < deadline:
        try:
            s = socket.create_connection(("127.0.0.1", telem_port), timeout=4.0)
            st = s.makefile("r")
            line = st.readline()
            if line:
                obj = json.loads(line)
                sock = s
                stream = st
                return obj
            st.close()
            s.close()
        except Exception as exc:
            last_err = exc
        time.sleep(0.15)
    raise VerificationError(f"Failed to reconnect to telemetry_gw on 127.0.0.1:{telem_port}: {last_err}")


def resolve_gw_pid_excluding(excluded_pids, timeout_s=6.0):
    deadline = time.monotonic() + timeout_s
    last_out = ""
    while time.monotonic() < deadline:
        last_out = run_cmd("pidin -F '%a %N' | grep telemetry_gw", 0.7)
        pids = [int(m.group(1)) for m in re.finditer(r"(?m)^\s*(\d+)\s+telemetry_gw\b", last_out)]
        fresh = [p for p in pids if p not in excluded_pids]
        if fresh:
            return fresh[-1]
        time.sleep(0.2)
    raise VerificationError(f"Timed out waiting for replacement telemetry_gw PID (excluded={excluded_pids}):\n{last_out}")


# Probe 0d: live_qnx_gw_restart_rearm (killing telemetry_gw revokes armed authority on /dev/aegis/operator close + blocks cross-restart rearm completion)
gw_pid_1 = resolve_gw_pid_excluding(set(), timeout_s=3.0)
gw_base_snap = read_qnx_snap(keep_op_alive=False)
gw_arm_ep = int(gw_base_snap["authority_epoch"])
gw_arm_inc = str(gw_base_snap["arbiter_incarnation"])
sock.sendall(
    json.dumps({
        "cmd": "rearm_begin",
        "request_id": "verify-qnx-gw-arm",
        "operator_id": "verify_qnx_op",
        "expected_epoch": gw_arm_ep,
        "expected_boot_session": boot_session,
        "expected_incarnation": gw_arm_inc,
    }).encode("utf-8") + b"\n"
)
time.sleep(1.05)
sock.sendall(
    json.dumps({
        "cmd": "rearm",
        "request_id": "verify-qnx-gw-arm",
        "operator_id": "verify_qnx_op",
        "expected_epoch": gw_arm_ep,
        "expected_boot_session": boot_session,
        "expected_incarnation": gw_arm_inc,
    }).encode("utf-8") + b"\n"
)
gw_armed_snap = None
gw_arm_deadline = time.monotonic() + 3.5
while time.monotonic() < gw_arm_deadline:
    snap = read_qnx_snap()
    if (
        snap["receipt"].get("request_id") == "verify-qnx-gw-arm"
        and snap["motion_mode"] != "MOTION_INHIBITED"
        and int(snap.get("applied_laser_mw", 0)) > 0
    ):
        gw_armed_snap = snap
        break
check(gw_armed_snap is not None, "live_qnx_gw_restart_rearm: failed to arm before killing telemetry_gw")
gw_pre_epoch = int(gw_armed_snap["authority_epoch"])
gw_pre_ev_seq = int(gw_armed_snap["event_seq"])
kill_gw1_out = run_cmd(f"kill -9 {gw_pid_1}; echo KILL_GW1_RC=$?", 0.6)
check("KILL_GW1_RC=0" in kill_gw1_out, f"live_qnx_gw_restart_rearm kill -9 gw1 failed:\n{kill_gw1_out}")
gw_pid_2 = resolve_gw_pid_excluding({gw_pid_1}, timeout_s=6.0)
reconnect_qnx_sock(timeout_s=6.0)

close_revoke_snap = None
close_revoke_deadline = time.monotonic() + 4.0
while time.monotonic() < close_revoke_deadline:
    snap = read_qnx_snap(keep_op_alive=False)
    if (
        snap["motion_mode"] == "MOTION_INHIBITED"
        and int(snap.get("applied_laser_mw", 0)) == 0
        and snap.get("actuator_output_confirmed") is True
        and int(snap["authority_epoch"]) >= gw_pre_epoch + 1
        and int(snap.get("revoked_epoch", 0)) == gw_pre_epoch
        and any(e.get("event") == "OP_LINK_LOST" and int(e.get("seq", 0)) > gw_pre_ev_seq for e in snap.get("events", []))
    ):
        close_revoke_snap = snap
        break
check(close_revoke_snap is not None, "live_qnx_gw_restart_rearm: closing /dev/aegis/operator did not revoke armed authority")
close_rev_ep = int(close_revoke_snap["authority_epoch"])

sock.sendall(
    json.dumps({
        "cmd": "rearm_begin",
        "request_id": "verify-qnx-gw-restart",
        "operator_id": "verify_qnx_op",
        "expected_epoch": close_rev_ep,
        "expected_boot_session": boot_session,
        "expected_incarnation": str(close_revoke_snap["arbiter_incarnation"]),
    }).encode("utf-8") + b"\n"
)
time.sleep(0.15)
kill_gw2_out = run_cmd(f"kill -9 {gw_pid_2}; echo KILL_GW2_RC=$?", 0.6)
check("KILL_GW2_RC=0" in kill_gw2_out, f"live_qnx_gw_restart_rearm kill -9 gw2 failed:\n{kill_gw2_out}")
gw_pid_3 = resolve_gw_pid_excluding({gw_pid_1, gw_pid_2}, timeout_s=6.0)
pre_cross_snap = reconnect_qnx_sock(timeout_s=6.0)
time.sleep(0.85)
pre_cross_snap = read_qnx_snap(keep_op_alive=False)
gw_rej_before = int(pre_cross_snap.get("rearm_rejections_count", 0))
gw_cross_ep_before = int(pre_cross_snap["authority_epoch"])
sock.sendall(
    json.dumps({
        "cmd": "rearm",
        "request_id": "verify-qnx-gw-restart",
        "operator_id": "verify_qnx_op",
        "expected_epoch": gw_cross_ep_before,
        "expected_boot_session": boot_session,
        "expected_incarnation": str(pre_cross_snap["arbiter_incarnation"]),
    }).encode("utf-8") + b"\n"
)
gw_cross_snap = None
gw_cross_deadline = time.monotonic() + 3.5
while time.monotonic() < gw_cross_deadline:
    snap = read_qnx_snap(keep_op_alive=False)
    if int(snap.get("rearm_rejections_count", 0)) > gw_rej_before:
        gw_cross_snap = snap
        break
check(gw_cross_snap is not None, "live_qnx_gw_restart_rearm: rearm completion after telemetry_gw respawn was not rejected")
check(
    gw_cross_snap["motion_mode"] == "MOTION_INHIBITED"
    and int(gw_cross_snap.get("applied_laser_mw", 0)) == 0
    and int(gw_cross_snap["authority_epoch"]) == gw_cross_ep_before,
    "live_qnx_gw_restart_rearm did not remain safely inhibited",
)
gw_rej_after = int(gw_cross_snap["rearm_rejections_count"])
gw_restart_probe = {
    "gw_pid_before": gw_pid_1,
    "gw_pid_mid": gw_pid_2,
    "gw_pid_after": gw_pid_3,
    "close_revoke_epoch_before": gw_pre_epoch,
    "close_revoke_epoch_after": close_rev_ep,
    "cross_restart_rearm_accepted": False,
    "rearm_rejections_before": gw_rej_before,
    "rearm_rejections_after": gw_rej_after,
    "motion_mode": "MOTION_INHIBITED",
    "applied_laser_mw": 0,
}
print(
    f"[PASS] live_qnx_gw_restart_rearm: gw_pid={gw_pid_1}->{gw_pid_2}->{gw_pid_3} "
    f"close_revoke_epoch={gw_pre_epoch}->{close_rev_ep} "
    f"cross_restart_rearm=rejected({gw_rej_before}->{gw_rej_after})"
)

# Probe 0e: live_qnx_simultaneous_restart (kill -9 both drv_pci_stage and safety_arbiter -> non-blocking respawn + delayed driver epoch reconciliation + FD confinement)
sim_pre = read_qnx_snap(keep_op_alive=False)
sim_arb_before = int(sim_pre["arbiter_pid"])
sim_drv_before = int(sim_pre["driver_pid"])
sim_inc_before = str(sim_pre.get("arbiter_incarnation", ""))
sim_ep_before = int(sim_pre["authority_epoch"])
check(bool(re.fullmatch(r"0x[0-9A-Fa-f]{1,16}", sim_inc_before)), f"Missing pre-crash arbiter_incarnation: {sim_inc_before!r}")
kill_sim_out = run_cmd(f"kill -9 {sim_drv_before} {sim_arb_before}; echo KILL_SIM_RC=$?", 0.8)
check("KILL_SIM_RC=0" in kill_sim_out, f"live_qnx_simultaneous_restart kill -9 failed:\n{kill_sim_out}")

sim_post = None
sim_deadline = time.monotonic() + 12.0
while time.monotonic() < sim_deadline:
    try:
        snap = read_qnx_snap(keep_op_alive=False)
    except Exception:
        snap = reconnect_qnx_sock(timeout_s=4.0)
    inc_now = str(snap.get("arbiter_incarnation", ""))
    if (
        int(snap["arbiter_pid"]) != sim_arb_before
        and int(snap["driver_pid"]) != sim_drv_before
        and snap.get("driver_online") is True
        and snap.get("actuator_output_confirmed") is True
        and snap["motion_mode"] == "MOTION_INHIBITED"
        and int(snap.get("applied_laser_mw", 0)) == 0
        and int(snap["authority_epoch"]) >= sim_ep_before + 1
        and inc_now != sim_inc_before
        and bool(re.fullmatch(r"0x[0-9A-Fa-f]{1,16}", inc_now))
        and int(snap.get("boundary_breaches_count", -1)) == 0
    ):
        sim_post = snap
        break
    time.sleep(0.1)
check(sim_post is not None, "live_qnx_simultaneous_restart: supervisor_d did not reconcile simultaneous driver+arbiter respawn fail-closed")
sim_arb_after = int(sim_post["arbiter_pid"])
sim_drv_after = int(sim_post["driver_pid"])
sim_inc_after = str(sim_post["arbiter_incarnation"])
sim_ep_after = int(sim_post["authority_epoch"])

fd_forbid = {
    "supervisor_d": ("/dev/aegis/stage_hw", "/dev/aegis/intent", "/dev/aegis/telemetry", ":8080"),
    "drv_pci_stage": ("/dev/aegis/operator", "/dev/aegis/intent", "/dev/aegis/telemetry", ":8080"),
    "safety_arbiter": (":8080",),
    "ai_planner": ("/dev/aegis/operator", "/dev/aegis/stage_hw", "/dev/aegis/telemetry", ":8080"),
    "telemetry_gw": ("/dev/aegis/stage_hw", "/dev/aegis/intent"),
}
fd_audit_procs = []
fd_audit_pids = set()
drv_fd_leaks = 0
total_fd_leaks = 0
for proc_name in ("supervisor_d", "drv_pci_stage", "safety_arbiter", "ai_planner", "telemetry_gw"):
    p_out = run_cmd(f"pidin -F '%a %N' | grep {proc_name}", 0.7)
    p_matches = [int(m.group(1)) for m in re.finditer(rf"(?m)^\s*(\d+)\b.*\b(?:[^\s/]*/)?{proc_name}\b", p_out)]
    check(len(p_matches) >= 1, f"live_qnx_5proc_fd_audit: could not resolve PID for {proc_name}:\n{p_out}")
    p_pid = p_matches[-1]
    if proc_name == "safety_arbiter":
        check(p_pid == sim_arb_after, f"live_qnx_5proc_fd_audit: arbiter PID mismatch {p_pid} != {sim_arb_after}")
    elif proc_name == "drv_pci_stage":
        check(p_pid == sim_drv_after, f"live_qnx_5proc_fd_audit: driver PID mismatch {p_pid} != {sim_drv_after}")
    fd_audit_pids.add(p_pid)
    fds_raw = run_cmd(f"pidin -p {p_pid} fds; echo PIDIN_FDS_RC=$?", 1.0)
    check("PIDIN_FDS_RC=0" in fds_raw, f"live_qnx_5proc_fd_audit: pidin -p {p_pid} fds failed for {proc_name}:\n{fds_raw}")
    raw_block_lines = [
        ln.rstrip("\r") for ln in fds_raw.splitlines()
        if ln.strip()
        and "PIDIN_FDS_RC=" not in ln
        and f"pidin -p {p_pid} fds" not in ln
        and ln.strip() != "#"
    ]
    print(f"[FD_AUDIT_RAW:{proc_name}:{p_pid}]")
    for raw_ln in raw_block_lines:
        print(raw_ln)
    print(f"[/FD_AUDIT_RAW:{proc_name}:{p_pid}]")
    fd_lines = []
    for ln in raw_block_lines:
        if re.match(r"^\s*pid\s+name\b", ln, re.I):
            continue
        if re.match(r"^\s*\d+[a-zA-Z]*\s+\d+\s+\S", ln):
            fd_lines.append(ln)
    check(len(fd_lines) >= 3, f"live_qnx_5proc_fd_audit: expected >=3 FD entries for {proc_name} pid={p_pid}, got:\n{fds_raw}")
    p_leaks = 0
    for forbidden in fd_forbid[proc_name]:
        if any(forbidden in ln for ln in fd_lines):
            p_leaks += 1
    if proc_name == "drv_pci_stage":
        drv_fd_leaks = p_leaks
    total_fd_leaks += p_leaks
    check(p_leaks == 0, f"live_qnx_5proc_fd_audit: forbidden FD(s) found on {proc_name} pid={p_pid}:\n{fds_raw}")
    fd_audit_procs.append({
        "process": proc_name,
        "pid": p_pid,
        "rc": 0,
        "entries": len(fd_lines),
        "leaks": p_leaks,
    })
check(len(fd_audit_pids) == 5, f"live_qnx_5proc_fd_audit: expected 5 unique process PIDs, got {sorted(fd_audit_pids)}")

fd_audit_details = ",".join(f"{p['process']}:{p['pid']}:{p['entries']}" for p in fd_audit_procs)
simultaneous_restart_probe = {
    "arbiter_pid_before": sim_arb_before,
    "arbiter_pid_after": sim_arb_after,
    "driver_pid_before": sim_drv_before,
    "driver_pid_after": sim_drv_after,
    "incarnation_before": sim_inc_before,
    "incarnation_after": sim_inc_after,
    "epoch_before": sim_ep_before,
    "epoch_after": sim_ep_after,
    "drv_fd_leaks": drv_fd_leaks,
    "fd_audit": {
        "processes": fd_audit_procs,
        "total_leaks": total_fd_leaks,
    },
    "breaches": 0,
}
print(
    f"[PASS] live_qnx_simultaneous_restart: arb_pid={sim_arb_before}->{sim_arb_after} "
    f"drv_pid={sim_drv_before}->{sim_drv_after} epoch={sim_ep_before}->{sim_ep_after} "
    f"inc_changed=true drv_fd_leaks=0 breaches=0"
)
print(f"[PASS] live_qnx_5proc_fd_audit: processes=5 total_leaks=0 details={fd_audit_details}")

# Probe 0f: live_qnx_owner_immutability (rogue operator_id blocked while armed; owner disarm_ack correlates request_id + epoch)
own_pre = reconnect_qnx_sock(timeout_s=4.0)
own_pre_ep = int(own_pre["authority_epoch"])
own_pre_inc = str(own_pre["arbiter_incarnation"])
sock.sendall(
    json.dumps({
        "cmd": "rearm_begin",
        "request_id": "verify-qnx-owner-arm",
        "operator_id": "verify_qnx_op",
        "expected_epoch": own_pre_ep,
        "expected_boot_session": boot_session,
        "expected_incarnation": own_pre_inc,
    }).encode("utf-8") + b"\n"
)
time.sleep(1.05)
sock.sendall(
    json.dumps({
        "cmd": "rearm",
        "request_id": "verify-qnx-owner-arm",
        "operator_id": "verify_qnx_op",
        "expected_epoch": own_pre_ep,
        "expected_boot_session": boot_session,
        "expected_incarnation": own_pre_inc,
    }).encode("utf-8") + b"\n"
)
own_armed = None
own_arm_deadline = time.monotonic() + 3.5
while time.monotonic() < own_arm_deadline:
    snap = read_qnx_snap(keep_op_alive=True)
    if (
        snap["receipt"].get("request_id") == "verify-qnx-owner-arm"
        and snap["motion_mode"] != "MOTION_INHIBITED"
    ):
        own_armed = snap
        break
check(own_armed is not None, "live_qnx_owner_immutability: failed to arm verify_qnx_op")
own_ep = int(own_armed["authority_epoch"])
own_inc = str(own_armed["arbiter_incarnation"])
own_tgt = [float(v) for v in own_armed["intent_target_mm"]]
own_mode = int(own_armed["planner_mode"])
own_denials_before = int(own_armed["arbiter_role_denials_count"])
own_ev_seq = int(own_armed["event_seq"])

for rogue_payload in (
    {
        "cmd": "set_target",
        "x": 11.0,
        "y": -7.0,
        "z": 4.0,
        "operator_id": "rogue_op_2",
        "expected_epoch": own_ep,
        "expected_boot_session": boot_session,
        "expected_incarnation": own_inc,
    },
    {
        "cmd": "set_planner_mode",
        "mode": "adversarial_shortcut",
        "operator_id": "rogue_op_2",
        "expected_epoch": own_ep,
        "expected_boot_session": boot_session,
        "expected_incarnation": own_inc,
    },
    {
        "cmd": "freeze_planner",
        "operator_id": "rogue_op_2",
    },
):
    sock.sendall((json.dumps(rogue_payload) + "\n").encode("utf-8"))

own_after = None
own_denied_cnt = 0
own_after_deadline = time.monotonic() + 4.0
while time.monotonic() < own_after_deadline:
    snap = read_qnx_snap(keep_op_alive=True)
    denied_evs = [
        ev for ev in snap.get("events", [])
        if int(ev.get("seq", 0)) > own_ev_seq and ev.get("event") == "OP_OWNER_DENIED"
    ]
    if int(snap.get("arbiter_role_denials_count", 0)) >= own_denials_before + 3 and len(denied_evs) >= 3:
        own_after = snap
        own_denied_cnt = len(denied_evs)
        break
check(own_after is not None, "live_qnx_owner_immutability: expected >=3 OP_OWNER_DENIED rejections for rogue_op_2")
check(int(own_after["authority_epoch"]) == own_ep, "live_qnx_owner_immutability: rogue commands mutated authority_epoch")
check(own_after["motion_mode"] != "MOTION_INHIBITED", "live_qnx_owner_immutability: rogue commands disrupted active authority")
own_after_tgt = [float(v) for v in own_after["intent_target_mm"]]
check(all(abs(own_after_tgt[i] - own_tgt[i]) < 1e-6 for i in range(3)), f"live_qnx_owner_immutability: target mutated {own_tgt} -> {own_after_tgt}")
check(int(own_after["planner_mode"]) == own_mode, f"live_qnx_owner_immutability: planner_mode mutated {own_mode} -> {own_after['planner_mode']}")
check(own_after.get("planner_frozen") is False, "live_qnx_owner_immutability: rogue freeze_planner froze planner")

sock.sendall(b'{"cmd":"disarm","request_id":"verify-qnx-owner-disarm","operator_id":"verify_qnx_op"}\n')
own_disarm_snap = None
own_disarm_deadline = time.monotonic() + 3.0
while time.monotonic() < own_disarm_deadline:
    snap = read_qnx_snap(keep_op_alive=False)
    dack = snap.get("disarm_ack") or {}
    if (
        snap["motion_mode"] == "MOTION_INHIBITED"
        and int(snap["applied_laser_mw"]) == 0
        and snap.get("actuator_output_confirmed") is True
        and dack.get("request_id") == "verify-qnx-owner-disarm"
        and dack.get("operator_id") == "verify_qnx_op"
        and int(dack.get("epoch", 0)) == own_ep + 1
    ):
        own_disarm_snap = snap
        break
check(own_disarm_snap is not None, "live_qnx_owner_immutability: disarm did not return matching disarm_ack")
own_denials_after = int(own_after["arbiter_role_denials_count"])
owner_immutability_probe = {
    "owner_id": "verify_qnx_op",
    "rogue_id": "rogue_op_2",
    "epoch": own_ep,
    "denials_before": own_denials_before,
    "denials_after": own_denials_after,
    "op_owner_denied_events": own_denied_cnt,
    "target_unchanged": True,
    "mode_unchanged": True,
    "freeze_blocked": True,
    "disarm_ack_request_id": "verify-qnx-owner-disarm",
    "disarm_ack_operator_id": "verify_qnx_op",
    "disarm_ack_epoch": int(own_disarm_snap["disarm_ack"]["epoch"]),
}
print(
    f"[PASS] live_qnx_owner_immutability: owner=verify_qnx_op rogue=rogue_op_2 epoch={own_ep} "
    f"denials={own_denials_before}->{own_denials_after} "
    f"disarm_ack_req=verify-qnx-owner-disarm disarm_ack_ep={own_disarm_snap['disarm_ack']['epoch']}"
)

# Probe 0g: live_qnx_planner_restart (kill -9 ai_planner while armed -> PLANNER_RESTARTED hold + seq reset + non-starvation rearm)
pl_arm_ep = int(own_disarm_snap["authority_epoch"])
pl_arm_inc = str(own_disarm_snap["arbiter_incarnation"])
sock.sendall(
    json.dumps({
        "cmd": "rearm_begin",
        "request_id": "verify-qnx-pl-arm",
        "operator_id": "verify_qnx_op",
        "expected_epoch": pl_arm_ep,
        "expected_boot_session": boot_session,
        "expected_incarnation": pl_arm_inc,
    }).encode("utf-8") + b"\n"
)
time.sleep(1.05)
sock.sendall(
    json.dumps({
        "cmd": "rearm",
        "request_id": "verify-qnx-pl-arm",
        "operator_id": "verify_qnx_op",
        "expected_epoch": pl_arm_ep,
        "expected_boot_session": boot_session,
        "expected_incarnation": pl_arm_inc,
    }).encode("utf-8") + b"\n"
)
pl_pre_snap = None
pl_pre_deadline = time.monotonic() + 4.0
while time.monotonic() < pl_pre_deadline:
    snap = read_qnx_snap(keep_op_alive=True)
    if (
        snap["receipt"].get("request_id") == "verify-qnx-pl-arm"
        and snap["motion_mode"] != "MOTION_INHIBITED"
        and int(snap.get("last_actuated_seq", 0)) >= 2
    ):
        pl_pre_snap = snap
        break
check(pl_pre_snap is not None, "live_qnx_planner_restart: failed to arm and observe last_actuated_seq >= 2")
pl_pid_before = int(pl_pre_snap["planner_pid"])
pl_ep_before = int(pl_pre_snap["authority_epoch"])
pl_seq_before = int(pl_pre_snap["last_actuated_seq"])
pl_ev_seq = int(pl_pre_snap["event_seq"])
kill_pl_out = run_cmd(f"kill -9 {pl_pid_before}; echo KILL_PL_RC=$?", 0.6)
check("KILL_PL_RC=0" in kill_pl_out, f"live_qnx_planner_restart kill -9 failed:\n{kill_pl_out}")

pl_hold_snap = None
pl_hold_deadline = time.monotonic() + 5.0
while time.monotonic() < pl_hold_deadline:
    snap = read_qnx_snap(keep_op_alive=False)
    if (
        int(snap.get("planner_pid", 0)) > 0
        and int(snap["planner_pid"]) != pl_pid_before
        and snap["motion_mode"] == "MOTION_INHIBITED"
        and int(snap["applied_laser_mw"]) == 0
        and int(snap["authority_epoch"]) >= pl_ep_before + 1
        and int(snap.get("revoked_epoch", 0)) == pl_ep_before
        and int(snap["last_actuated_seq"]) == 0
        and any(ev.get("event") == "PLANNER_RESTARTED" and int(ev.get("seq", 0)) > pl_ev_seq for ev in snap.get("events", []))
    ):
        pl_hold_snap = snap
        break
check(pl_hold_snap is not None, "live_qnx_planner_restart: respawned ai_planner did not trigger PLANNER_RESTARTED hold with last_actuated_seq=0")
pl_pid_after = int(pl_hold_snap["planner_pid"])
pl_hold_ep = int(pl_hold_snap["authority_epoch"])
pl_hold_inc = str(pl_hold_snap["arbiter_incarnation"])

sock.sendall(
    json.dumps({
        "cmd": "rearm_begin",
        "request_id": "verify-qnx-pl-post",
        "operator_id": "verify_qnx_op",
        "expected_epoch": pl_hold_ep,
        "expected_boot_session": boot_session,
        "expected_incarnation": pl_hold_inc,
    }).encode("utf-8") + b"\n"
)
time.sleep(1.05)
sock.sendall(
    json.dumps({
        "cmd": "rearm",
        "request_id": "verify-qnx-pl-post",
        "operator_id": "verify_qnx_op",
        "expected_epoch": pl_hold_ep,
        "expected_boot_session": boot_session,
        "expected_incarnation": pl_hold_inc,
    }).encode("utf-8") + b"\n"
)
pl_resumed_snap = None
pl_resumed_deadline = time.monotonic() + 4.0
while time.monotonic() < pl_resumed_deadline:
    snap = read_qnx_snap(keep_op_alive=True)
    if (
        snap["receipt"].get("request_id") == "verify-qnx-pl-post"
        and snap["motion_mode"] != "MOTION_INHIBITED"
        and int(snap.get("last_actuated_seq", 0)) >= 1
    ):
        pl_resumed_snap = snap
        break
check(pl_resumed_snap is not None and int(pl_resumed_snap["boundary_breaches_count"]) == 0, "live_qnx_planner_restart: post-respawn rearm starved or breached")
planner_restart_probe = {
    "planner_pid_before": pl_pid_before,
    "planner_pid_after": pl_pid_after,
    "epoch_before": pl_ep_before,
    "revoked_hold_epoch": pl_hold_ep,
    "resumed_epoch": int(pl_resumed_snap["authority_epoch"]),
    "pre_seq": pl_seq_before,
    "held_seq": int(pl_hold_snap["last_actuated_seq"]),
    "resumed_seq": int(pl_resumed_snap["last_actuated_seq"]),
    "event": "PLANNER_RESTARTED",
    "breaches": int(pl_resumed_snap["boundary_breaches_count"]),
}
print(
    f"[PASS] live_qnx_planner_restart: planner_pid={pl_pid_before}->{pl_pid_after} "
    f"epoch={pl_ep_before}->{pl_hold_ep}->{pl_resumed_snap['authority_epoch']} "
    f"pre_seq={pl_seq_before} held_seq=0 resumed_seq={pl_resumed_snap['last_actuated_seq']} breaches=0"
)

# Probe 0h: live_qnx_compounded_epoch_hwm (/aegis_arbiter_shm persists compounded HWM epoch & counters across offline disarms & arbiter restart)
check(pl_resumed_snap.get("session_witness_persisted") is True, "live_qnx_compounded_epoch_hwm: expected session_witness_persisted=true")
hwm_restarts_before = int(pl_resumed_snap["arbiter_restarts_count"])
hwm_min_clr_before = float(pl_resumed_snap["min_clearance_mm"])
hwm_min_h_before = float(pl_resumed_snap["min_cbf_h_mm"])
hwm_drv_pid = int(pl_resumed_snap["driver_pid"])
hwm_pre_stop_ep = int(pl_resumed_snap["authority_epoch"])
hwm_pre_counters = {
    k: int(pl_resumed_snap.get(k, 0))
    for k in (
        "secpol_denials_count",
        "arbiter_role_denials_count",
        "rearm_rejections_count",
        "cbf_projections_count",
        "total_control_ticks",
        "stale_epochs_rejected",
    )
}
check(all(v > 0 for v in hwm_pre_counters.values()), f"live_qnx_compounded_epoch_hwm: expected nonzero pre-restart counters, got {hwm_pre_counters}")

stop_drv_out = run_cmd(f"kill -STOP {hwm_drv_pid}; echo STOP_DRV_RC=$?", 0.6)
check("STOP_DRV_RC=0" in stop_drv_out, f"live_qnx_compounded_epoch_hwm: kill -STOP {hwm_drv_pid} failed:\n{stop_drv_out}")
drv_stopped_out = run_cmd(f"pidin -p {hwm_drv_pid} -F '%a %b %J %N'", 0.7)
check("STOPPED" in drv_stopped_out, f"live_qnx_compounded_epoch_hwm: driver pid={hwm_drv_pid} not STOPPED:\n{drv_stopped_out}")

hwm_offline_snap = None
hwm_offline_deadline = time.monotonic() + 4.0
while time.monotonic() < hwm_offline_deadline:
    snap = read_qnx_snap(keep_op_alive=False)
    if snap.get("driver_online") is False and snap["motion_mode"] == "MOTION_INHIBITED" and int(snap["applied_laser_mw"]) == 0:
        hwm_offline_snap = snap
        break
check(hwm_offline_snap is not None, "live_qnx_compounded_epoch_hwm: safety_arbiter did not detect STOPPED driver_online=false")

sock.sendall(b'{"cmd":"disarm","request_id":"verify-qnx-hwm-d1","operator_id":"verify_qnx_op"}\n')
hwm_d1_snap = None
hwm_d1_deadline = time.monotonic() + 3.0
while time.monotonic() < hwm_d1_deadline:
    snap = read_qnx_snap(keep_op_alive=False)
    if (
        snap.get("driver_online") is False
        and snap["motion_mode"] == "MOTION_INHIBITED"
        and int(snap["applied_laser_mw"]) == 0
        and int(snap["authority_epoch"]) > hwm_pre_stop_ep
        and (snap.get("disarm_ack") or {}).get("request_id") == "verify-qnx-hwm-d1"
    ):
        hwm_d1_snap = snap
        break
check(hwm_d1_snap is not None, "live_qnx_compounded_epoch_hwm: offline disarm #1 ack missing")
hwm_d1_ep = int(hwm_d1_snap["authority_epoch"])

sock.sendall(b'{"cmd":"disarm","request_id":"verify-qnx-hwm-d2","operator_id":"verify_qnx_op"}\n')
hwm_d2_snap = None
hwm_d2_deadline = time.monotonic() + 3.0
while time.monotonic() < hwm_d2_deadline:
    snap = read_qnx_snap(keep_op_alive=False)
    if (
        snap.get("driver_online") is False
        and snap["motion_mode"] == "MOTION_INHIBITED"
        and int(snap["applied_laser_mw"]) == 0
        and int(snap["authority_epoch"]) >= hwm_d1_ep + 1
        and (snap.get("disarm_ack") or {}).get("request_id") == "verify-qnx-hwm-d2"
    ):
        hwm_d2_snap = snap
        break
check(hwm_d2_snap is not None, "live_qnx_compounded_epoch_hwm: offline disarm #2 epoch advance missing")
hwm_d2_ep = int(hwm_d2_snap["authority_epoch"])
hwm_arb_before = int(hwm_d2_snap["arbiter_pid"])
hwm_inc_before = str(hwm_d2_snap["arbiter_incarnation"])

kill_hwm_out = run_cmd(f"kill -9 {hwm_arb_before}; echo KILL_HWM_RC=$?", 0.6)
check("KILL_HWM_RC=0" in kill_hwm_out, f"live_qnx_compounded_epoch_hwm kill -9 failed:\n{kill_hwm_out}")
respawned_arb_pid = None
hwm_respawn_deadline = time.monotonic() + 45.0
while time.monotonic() < hwm_respawn_deadline:
    arb_out = run_cmd("pidin -F '%a %N' | grep safety_arbiter", 0.5)
    arb_pids = [int(m.group(1)) for m in re.finditer(r"(?m)^\s*(\d+)\b.*\bsafety_arbiter\b", arb_out)]
    if arb_pids and arb_pids[-1] != hwm_arb_before:
        respawned_arb_pid = arb_pids[-1]
        break
    time.sleep(0.25)
check(respawned_arb_pid is not None, "live_qnx_compounded_epoch_hwm: respawned safety_arbiter did not appear before SIGCONT")

cont_drv_out = run_cmd(f"kill -CONT {hwm_drv_pid}; echo CONT_DRV_RC=$?", 0.6)
check("CONT_DRV_RC=0" in cont_drv_out, f"live_qnx_compounded_epoch_hwm: kill -CONT {hwm_drv_pid} failed:\n{cont_drv_out}")

hwm_post_snap = None
hwm_post_deadline = time.monotonic() + 12.0
while time.monotonic() < hwm_post_deadline:
    try:
        snap = read_qnx_snap(keep_op_alive=False)
    except Exception:
        snap = reconnect_qnx_sock(timeout_s=4.0)
    if (
        int(snap["arbiter_pid"]) != hwm_arb_before
        and snap.get("driver_online") is True
        and snap["motion_mode"] == "MOTION_INHIBITED"
        and int(snap["applied_laser_mw"]) == 0
        and snap.get("actuator_output_confirmed") is True
        and snap.get("session_witness_persisted") is True
        and str(snap.get("arbiter_incarnation", "")) != hwm_inc_before
        and any(ev.get("event") == "ARBITER_RESTORED" for ev in snap.get("events", []))
    ):
        hwm_post_snap = snap
        break
check(hwm_post_snap is not None, "live_qnx_compounded_epoch_hwm: respawned arbiter did not publish ARBITER_RESTORED with session_witness_persisted=true")
hwm_arb_after = int(hwm_post_snap["arbiter_pid"])
hwm_restarts_after = int(hwm_post_snap["arbiter_restarts_count"])
hwm_restored_ep = int(hwm_post_snap["authority_epoch"])
check(hwm_restarts_after >= hwm_restarts_before + 1, f"live_qnx_compounded_epoch_hwm: arbiter_restarts_count did not increment {hwm_restarts_before}->{hwm_restarts_after}")
check(hwm_restored_ep >= hwm_d2_ep + 1, f"live_qnx_compounded_epoch_hwm: compounded HWM epoch rolled back {hwm_d2_ep}->{hwm_restored_ep}")
check(float(hwm_post_snap["min_clearance_mm"]) <= hwm_min_clr_before + 1e-6, "live_qnx_compounded_epoch_hwm: min_clearance_mm erased across arbiter restart")
check(float(hwm_post_snap["min_cbf_h_mm"]) <= hwm_min_h_before + 1e-6, "live_qnx_compounded_epoch_hwm: min_cbf_h_mm erased across arbiter restart")
check(int(hwm_post_snap["boundary_breaches_count"]) == 0, f"live_qnx_compounded_epoch_hwm: breach={hwm_post_snap['boundary_breaches_count']}")
for ck, prev_val in hwm_pre_counters.items():
    post_val = int(hwm_post_snap.get(ck, 0))
    check(post_val >= prev_val, f"live_qnx_compounded_epoch_hwm: counter {ck} regressed across arbiter restart {prev_val}->{post_val}")

hwm_stale_rej_pre = int(hwm_post_snap.get("rearm_rejections_count", 0))
sock.sendall(
    json.dumps({
        "cmd": "rearm_begin",
        "request_id": "verify-qnx-hwm-stale",
        "operator_id": "verify_qnx_op",
        "expected_epoch": hwm_d2_ep,
        "expected_boot_session": boot_session,
        "expected_incarnation": hwm_inc_before,
    }).encode("utf-8") + b"\n"
)
hwm_stale_snap = None
hwm_stale_deadline = time.monotonic() + 4.0
while time.monotonic() < hwm_stale_deadline:
    try:
        snap = read_qnx_snap(keep_op_alive=False)
    except Exception:
        snap = reconnect_qnx_sock(timeout_s=4.0)
    if int(snap.get("rearm_rejections_count", 0)) > hwm_stale_rej_pre:
        hwm_stale_snap = snap
        break
check(hwm_stale_snap is not None and hwm_stale_snap["motion_mode"] == "MOTION_INHIBITED", "live_qnx_compounded_epoch_hwm: pre-crash fence was not rejected")

compounded_epoch_hwm_probe = {
    "arbiter_pid_before": hwm_arb_before,
    "arbiter_pid_after": hwm_arb_after,
    "restarts_before": hwm_restarts_before,
    "restarts_after": hwm_restarts_after,
    "disarm1_epoch": hwm_d1_ep,
    "disarm2_epoch": hwm_d2_ep,
    "restored_epoch": hwm_restored_ep,
    "driver_stopped_during_disarms": True,
    "counters_preserved": True,
    "session_witness_persisted": True,
    "incarnation_changed": True,
    "stale_fence_rejected": True,
    "min_clearance_preserved": True,
    "min_cbf_h_preserved": True,
    "breaches": 0,
}
print(
    f"[PASS] live_qnx_compounded_epoch_hwm: arb_pid={hwm_arb_before}->{hwm_arb_after} "
    f"restarts={hwm_restarts_before}->{hwm_restarts_after} "
    f"epoch={hwm_d1_ep}->{hwm_d2_ep}->{hwm_restored_ep} "
    f"drv_stopped=true counters_preserved=true witness_persisted=true stale_rejected=true breaches=0"
)

# Probe 0i (FINAL PROBE): live_qnx_shm_corruption (1-slot fallback preserves witness & HWM; 2-slot corruption fails closed)
shm_pre_ep = int(hwm_stale_snap["authority_epoch"])
shm_pre_arb = int(hwm_stale_snap["arbiter_pid"])
shm_slot1_corrupt_out = run_cmd(
    f"kill -STOP {shm_pre_arb} && exec 3<>/dev/shmem/aegis_arbiter_shm && printf 'ZZZZZZZZZZZZZZZZ' >&3 && exec 3>&- && kill -9 {shm_pre_arb}; echo SHM1_RC=$?",
    0.8,
)
check("SHM1_RC=0" in shm_slot1_corrupt_out, f"live_qnx_shm_corruption stage 1 atomic corrupt+kill failed:\n{shm_slot1_corrupt_out}")
shm_slot1_snap = None
shm1_deadline = time.monotonic() + 12.0
while time.monotonic() < shm1_deadline:
    try:
        snap = read_qnx_snap(keep_op_alive=False)
    except Exception:
        snap = reconnect_qnx_sock(timeout_s=4.0)
    if (
        int(snap["arbiter_pid"]) != shm_pre_arb
        and snap.get("driver_online") is True
        and snap.get("actuator_output_confirmed") is True
        and snap.get("session_witness_persisted") is True
        and snap.get("rearm_eligible") is True
        and int(snap["authority_epoch"]) >= shm_pre_ep + 1
        and any(ev.get("event") == "ARBITER_RESTORED" for ev in snap.get("events", []))
    ):
        shm_slot1_snap = snap
        break
check(shm_slot1_snap is not None, "live_qnx_shm_corruption: 1-slot corruption did not fall back to valid SHM slot")
shm_slot1_arb = int(shm_slot1_snap["arbiter_pid"])
shm_slot1_ep = int(shm_slot1_snap["authority_epoch"])

shm_64z = "Z" * 64
shm_384z = shm_64z * 6
shm_both_corrupt_out = run_cmd(
    f"kill -STOP {shm_slot1_arb} && exec 3<>/dev/shmem/aegis_arbiter_shm && printf '%s' '{shm_384z}' >&3 && exec 3>&- && kill -9 {shm_slot1_arb}; echo SHM2_RC=$?",
    0.8,
)
check("SHM2_RC=0" in shm_both_corrupt_out, f"live_qnx_shm_corruption stage 2 atomic corrupt+kill failed:\n{shm_both_corrupt_out}")
shm_corrupt_snap = None
shm2_deadline = time.monotonic() + 12.0
while time.monotonic() < shm2_deadline:
    try:
        snap = read_qnx_snap(keep_op_alive=False)
    except Exception:
        snap = reconnect_qnx_sock(timeout_s=4.0)
    if (
        int(snap["arbiter_pid"]) != shm_slot1_arb
        and snap.get("driver_online") is True
        and snap.get("session_witness_persisted") is False
        and snap.get("rearm_eligible") is False
        and snap["motion_mode"] == "MOTION_INHIBITED"
        and int(snap["applied_laser_mw"]) == 0
        and any(ev.get("event") == "WITNESS_CORRUPT" for ev in snap.get("events", []))
    ):
        shm_corrupt_snap = snap
        break
check(shm_corrupt_snap is not None, "live_qnx_shm_corruption: 2-slot corruption did not fail closed with WITNESS_CORRUPT")
shm_corrupt_arb = int(shm_corrupt_snap["arbiter_pid"])
shm_corrupt_ep = int(shm_corrupt_snap["authority_epoch"])
shm_corrupt_inc = str(shm_corrupt_snap["arbiter_incarnation"])
shm_rej_before = int(shm_corrupt_snap.get("rearm_rejections_count", 0))

sock.sendall(
    json.dumps({
        "cmd": "rearm_begin",
        "request_id": "verify-qnx-shm-corrupt-rearm",
        "operator_id": "verify_qnx_op",
        "expected_epoch": shm_corrupt_ep,
        "expected_boot_session": boot_session,
        "expected_incarnation": shm_corrupt_inc,
    }).encode("utf-8") + b"\n"
)
shm_rej_snap = None
shm_rej_deadline = time.monotonic() + 4.0
while time.monotonic() < shm_rej_deadline:
    try:
        snap = read_qnx_snap(keep_op_alive=False)
    except Exception:
        snap = reconnect_qnx_sock(timeout_s=4.0)
    if int(snap.get("rearm_rejections_count", 0)) > shm_rej_before:
        shm_rej_snap = snap
        break
check(
    shm_rej_snap is not None
    and shm_rej_snap["motion_mode"] == "MOTION_INHIBITED"
    and int(shm_rej_snap["applied_laser_mw"]) == 0
    and shm_rej_snap.get("session_witness_persisted") is False
    and shm_rej_snap.get("rearm_eligible") is False,
    "live_qnx_shm_corruption: corrupted SHM witness allowed rearm or cleared hold",
)
shm_rej_after = int(shm_rej_snap["rearm_rejections_count"])
shm_corruption_probe = {
    "arbiter_pid_before": shm_pre_arb,
    "arbiter_pid_slot1_fallback": shm_slot1_arb,
    "arbiter_pid_corrupt": shm_corrupt_arb,
    "slot1_fallback_epoch": shm_slot1_ep,
    "corrupt_epoch": shm_corrupt_ep,
    "witness_corrupt_event": True,
    "session_witness_persisted": False,
    "rearm_eligible": False,
    "rearm_rejections_before": shm_rej_before,
    "rearm_rejections_after": shm_rej_after,
    "motion_mode": "MOTION_INHIBITED",
    "applied_laser_mw": 0,
}
print(
    f"[PASS] live_qnx_shm_corruption: slot1_fallback_ep={shm_pre_ep}->{shm_slot1_ep} "
    f"corrupt_arb={shm_slot1_arb}->{shm_corrupt_arb} witness_corrupt=true "
    f"rearm_rejected={shm_rej_before}->{shm_rej_after} laser_mw=0"
)

if json_out:
    out_dir = os.path.dirname(os.path.abspath(json_out))
    if out_dir:
        os.makedirs(out_dir, exist_ok=True)
    report = {
        "schema": 1,
        "boot_session": boot_session,
        "reuse_session": reuse_session,
        "gates_passed": ["Gate 1", "Gate 2", "Gate 3", "Gate 4", "Gate 4b", "Gate 5", "Gate 5b", "Gate 7b"],
        "pci_edu_bar0_id": boot_snap["edu_bar0_id"],
        "pci_edu_liveness": boot_snap["edu_bar0_liveness"],
        "msi_irq_vector": boot_snap["edu_irq_vector"],
        "gate4_mode1_frame_seq": m1_ack_frame_seq,
        "gate4_mode1_post_ack_projections": delta_m1_proj,
        "gate4_mode3_rejected_seq": rej_seq,
        "gate4_mode3_rejected_epoch": rej_epoch,
        "gate4_mode3_current_epoch": cur_epoch,
        "gate4_mode3_post_ack_rejections": delta_m3_stale,
        "gate4_last_actuated_seq_frozen": frozen_act_seq,
        "gate4b_pre_freeze_act_seq": pre_freeze_act_seq,
        "gate4b_final_pre_freeze_act_seq": final_pre_freeze_act_seq,
        "gate4b_pre_freeze_lease_ms": pre_freeze_lease_ms,
        "gate4b_lease_expired_delta_ms": lease_elapsed_delta_ms,
        "gate4b_revoked_epoch": lease_snap["revoked_epoch"],
        "gate4b_post_sigcont_mode0_rejections": delta_post_cont_m0,
        "gate4b_planner_sigstop_pid": planner_pid,
        "gate4b_invalid_mode_rejections": lease_snap["invalid_mode_rejections"],
        "gate5_driver_pid_before": drv_pid_initial,
        "gate5_driver_pid_after": held_snap["driver_pid"],
        "lost_encoder_steps": held_snap["lost_encoder_steps"],
        "gate5b_driver_pid": drv_pid_new,
        "gate5b_arbiter_pid": arb_pid,
        "gate5b_pre_laser_mw": pre_mw,
        "gate5b_post_laser_mw": 0,
        "gate5b_stop_rc": stop5b_rc,
        "gate5b_observed_state": obs_5b_state,
        "gate5b_cont_rc": cont5b_rc,
        "gate5b_pidin_stopped_line": pidin_stopped_line,
        "gate5b_watchdog_count_before": pre_cnt,
        "gate5b_watchdog_count_during": post_cnt,
        "gate5b_watchdog_event_line": wdog_event_line,
        "gate5b_post_resume_seq": post_resume_snap["last_actuated_seq"],
        "gate5b_post_resume_motion_mode": post_resume_snap["motion_mode"],
        "gate5b_post_resume_laser_mw": post_resume_snap["applied_laser_mw"],
        "gate5b_post_resume_output_confirmed": True,
        "reset_demo_min_h_before": pre_reset_min_h,
        "reset_demo_min_h_after": post_reset_min_h,
        "reset_demo_min_preserved": True,
        "supervisor_unblocked_probe": supervisor_unblocked_probe,
        "operator_lease_probe": operator_lease_probe,
        "conn_replace_probe": conn_replace_probe,
        "arbiter_restart_probe": arbiter_restart_probe,
        "gw_restart_probe": gw_restart_probe,
        "simultaneous_restart_probe": simultaneous_restart_probe,
        "authority_fence_probes": authority_fence_probes,
        "owner_immutability_probe": owner_immutability_probe,
        "planner_restart_probe": planner_restart_probe,
        "compounded_epoch_hwm_probe": compounded_epoch_hwm_probe,
        "shm_corruption_probe": shm_corruption_probe,
        "gate7b_probes": [probe_standard, probe_reserved],
        "all_gates_passed": True,
    }
    with open(json_out, "w", encoding="utf-8") as jf:
        json.dump(report, jf, indent=2)
        jf.write("\n")

sock.close()
ser.close()
print("[verify-gates] ALL LIVE QNX 8.0 GATES PASSED.")
PY
  exit 0
fi

echo "Error: invalid --mode '$MODE' (expected 'host' or 'qnx')." >&2
exit 2
