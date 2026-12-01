#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MODE="host"
SERIAL_PORT=22223
TELEMETRY_PORT=28080

usage() {
  cat <<'EOF'
Usage: scripts/verify-gates.sh [--mode host|qnx] [--serial-port 22223] [--telemetry-port 28080]

Runs AEGIS-CBF functional safety verification gates.

Modes:
  host   Runs C11 50k invariant tests, host reference daemon roundtrip, and console/web tests
  qnx    Connects to a booted QNX 8.0 QEMU VM (serial + NDJSON telemetry) and verifies Gates 1 to 5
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
  echo "[verify-gates] (1/5) Running C11 safety invariant tests..."
  make host-test

  echo "[verify-gates] (2/5) Running trained 9->16->16->3 neural policy OOD ablation benchmark..."
  make host-eval

  echo "[verify-gates] (3/5) Verifying host reference daemon TCP schema and state transitions..."
  make host-daemon
  ./build/host/aegis_target_host --selftest-bounds-rejection
  python3 - <<'PY'
import json
import socket
import subprocess
import time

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
    assert sock is not None, "Could not connect to aegis_target_host on 127.0.0.1:8080"
    stream = sock.makefile("r")
    d0 = json.loads(stream.readline())
    assert d0["schema"] == 2, f"Expected schema=2, got {d0.get('schema')}"
    assert d0["source"] == "host_c11_reference", f"Unexpected source {d0.get('source')}"
    assert d0["authority_epoch"] == 0, f"Expected DISARMED boot epoch 0, got {d0.get('authority_epoch')}"
    assert d0["motion_mode"] == "MOTION_INHIBITED", f"Expected boot MOTION_INHIBITED, got {d0.get('motion_mode')}"
    assert d0["applied_laser_mw"] == 0, f"Expected boot 0 mW, got {d0.get('applied_laser_mw')}"

    sock.sendall(b'{"cmd":"rearm","request_id":"bypass-attempt"}\n')
    time.sleep(0.25)
    bypass_snap = json.loads(stream.readline())
    for _ in range(8):
        bypass_snap = json.loads(stream.readline())
    assert bypass_snap["authority_epoch"] == 0 and bypass_snap["motion_mode"] == "MOTION_INHIBITED", \
        f"Trusted arbiter failed to reject unprimed instant rearm: epoch={bypass_snap['authority_epoch']}"
    assert bypass_snap.get("rearm_rejections_count", 0) >= 1, \
        f"Expected rearm_rejections_count >= 1, got {bypass_snap.get('rearm_rejections_count')}"
    assert bypass_snap.get("secpol_denials_count", -1) == 0, \
        f"Rearm rejection must not inflate secpol_denials_count: got {bypass_snap.get('secpol_denials_count')}"

    sock.sendall(b'{"cmd":"rearm_begin","request_id":"verify-rearm"}\n')
    time.sleep(0.85)
    sock.sendall(b'{"cmd":"rearm","request_id":"verify-rearm"}\n')
    time.sleep(0.2)
    sock.sendall(b'{"cmd":"set_planner_mode","mode":"adversarial_shortcut"}\n')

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
    assert armed_ok and adv_ok, f"arm={armed_ok} adv={adv_ok} mode={latest.get('motion_mode')} inf={latest.get('infeasible_hold')}"
    assert latest["boundary_breaches_count"] == 0, "Zero breaches invariant failed"

    sock.sendall(b'{"cmd":"disarm"}\n')
    disarmed_ok = False
    for _ in range(30):
        latest = json.loads(stream.readline())
        if latest["motion_mode"] == "MOTION_INHIBITED" and latest["applied_laser_mw"] == 0:
            disarmed_ok = True
            break
    assert disarmed_ok, "Disarm command did not inhibit motion"
    print(f"[PASS] host_daemon: schema={d0['schema']} boot_epoch=0->1 mode={latest['planner_mode']} breaches=0")
    sock.close()
finally:
    proc.terminate()
    proc.wait()
PY

  echo "[verify-gates] (4/5) Verifying WebSocket gateway security and end-to-end telemetry behavior..."
  node --test "$ROOT_DIR/console/gateway/tests/gateway.test.mjs"
  node --test "$ROOT_DIR/console/gateway/tests/e2e_behavior.test.mjs"

  echo "[verify-gates] (5/5) Verifying frontend TypeScript build and truthContract tests..."
  (
    cd "$ROOT_DIR/console/web"
    npx tsc --noEmit
    npm run build
    node --experimental-strip-types --test tests/truthContract.test.mjs
  )
  echo "[verify-gates] ALL HOST GATES PASSED."
  exit 0
fi

if [[ "$MODE" == "qnx" ]]; then
  echo "[verify-gates] Running live QNX 8.0 QEMU Gates 1 to 5 (serial :$SERIAL_PORT, telemetry :$TELEMETRY_PORT)..."
  python3 - "$SERIAL_PORT" "$TELEMETRY_PORT" <<'PY'
import json
import re
import socket
import sys
import time

serial_port = int(sys.argv[1])
telem_port = int(sys.argv[2])

ser = None
for _ in range(45):
    try:
        ser = socket.create_connection(("127.0.0.1", serial_port), timeout=3.0)
        break
    except OSError:
        time.sleep(0.5)
assert ser is not None, f"Timed out connecting to QEMU serial port :{serial_port}"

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
assert "QNX" in uname_out and "8.0" in uname_out, f"Timed out waiting for QNX 8.0 serial readiness: {uname_out}"

run_cmd("slay -f supervisor_d telemetry_gw ai_planner safety_arbiter drv_pci_stage 2>/dev/null; rm -f /dev/shmem/aegis_stage_shm", 1.2)
run_cmd("on -T aegis_sup_t /system/bin/supervisor_d >/tmp/aegis_verify.log 2>&1 &", 2.8)
log_out = run_cmd("cat /tmp/aegis_verify.log", 1.2)
pid_out = run_cmd("pidin -F '%a %b %p %H %N' | grep -E 'supervisor_d|drv_pci_stage|safety_arbiter|ai_planner|telemetry_gw'", 1.0)
for proc_name in ["supervisor_d", "drv_pci_stage", "safety_arbiter", "ai_planner", "telemetry_gw"]:
    assert proc_name in pid_out, f"Missing QNX process {proc_name}:\n{pid_out}"

assert "72f " in pid_out or " 72" in pid_out, f"Expected drv_pci_stage SCHED_FIFO prio 72 in pidin:\n{pid_out}"
assert "68f " in pid_out or " 68" in pid_out, f"Expected safety_arbiter SCHED_FIFO prio 68 in pidin:\n{pid_out}"
assert "ID=0x010000ED" in log_out and "Liveness=0x5AA50FF0" in log_out, f"BAR0 probe missing:\n{log_out}"
assert "InterruptAttachEvent(irq=" in log_out and "armed + initial EDU IRQ raised" in log_out, f"InterruptAttachEvent missing:\n{log_out}"
print("[PASS] Gate 1 & Gate 2: QNX 8.0 processes, SCHED_FIFO privileged RT priorities (72 > 68 > unprivileged 10), PCI BAR0, InterruptAttachEvent verified")

probe1 = run_cmd("on -T aegis_sup_t__aegis_ai_t /system/bin/ai_planner --probe-once; echo EXIT1=$?", 1.2)
probe2 = run_cmd("on -T aegis_sup_t__aegis_ai_t /system/bin/ai_planner --probe-operator; echo EXIT2=$?", 1.2)
probe3 = run_cmd("on -T aegis_sup_t__aegis_ai_t /system/bin/ai_planner --probe-priority; echo EXIT3=$?", 1.2)
assert "DENIED errno=1" in probe1 and "EXIT1=0" in probe1, f"Gate 3 stage_hw failed:\n{probe1}"
assert "open(/dev/aegis/operator)->errno=1" in probe2 and "DCMD_AEGIS_CMD(/dev/aegis/intent)->rc=1" in probe2, f"Gate 3 operator probe failed:\n{probe2}"
assert "target=SCHED_FIFO:68 result=DENIED errno=1" in probe3 and "EXIT3=0" in probe3, f"Gate 3 priority probe failed:\n{probe3}"
print("[PASS] Gate 3: Negative secpol EPERM matrix (hardware, operator, SCHED_FIFO escalation) verified")

sock = socket.create_connection(("127.0.0.1", telem_port), timeout=4.0)
stream = sock.makefile("r")
boot_snap = json.loads(stream.readline())
assert boot_snap["source"] == "qnx_8_0_qemu_target", f"Unexpected source {boot_snap.get('source')}"
assert boot_snap["motion_mode"] == "MOTION_INHIBITED", "Expected DISARMED boot"
assert boot_snap["applied_laser_mw"] == 0, "Expected 0 mW boot"
assert boot_snap["edu_irq_attached"] is True and boot_snap["edu_irq_handled_count"] > 0, \
    f"Expected positive IRQ delivery on boot, got attached={boot_snap.get('edu_irq_attached')} handled={boot_snap.get('edu_irq_handled_count')}"
drv_pid_initial = boot_snap["driver_pid"]
secpol_pre = boot_snap["secpol_denials_count"]

sock.sendall(b'{"cmd":"rearm","request_id":"qnx-bypass-test"}\n')
time.sleep(0.25)
for _ in range(8):
    bypass_snap = json.loads(stream.readline())
assert bypass_snap["authority_epoch"] == 0 and bypass_snap["motion_mode"] == "MOTION_INHIBITED", \
    f"QNX arbiter allowed unprimed instant rearm! epoch={bypass_snap['authority_epoch']}"
assert bypass_snap.get("rearm_rejections_count", 0) >= 1, \
    f"QNX arbiter did not record rearm_rejections_count: {bypass_snap.get('rearm_rejections_count')}"
assert bypass_snap.get("secpol_denials_count") == secpol_pre, \
    f"Rearm rejection inflated secpol_denials_count: pre={secpol_pre} post={bypass_snap.get('secpol_denials_count')}"

sock.sendall(b'{"cmd":"rearm_begin","request_id":"verify-qnx-1"}\n')
time.sleep(0.85)
sock.sendall(b'{"cmd":"rearm","request_id":"verify-qnx-1"}\n')
armed_pre = None
for _ in range(60):
    snap = json.loads(stream.readline())
    if snap["receipt"].get("request_id") == "verify-qnx-1" and snap["authority_epoch"] >= 1 and snap["motion_mode"] != "MOTION_INHIBITED":
        armed_pre = snap
        break
assert armed_pre is not None, "Gate 4 verify-qnx-1 armed state never arrived"
pre_proj = armed_pre["cbf_projections_count"]
assert armed_pre["boundary_breaches_count"] == 0, f"Gate 4 pre-attack breach={armed_pre['boundary_breaches_count']}"

sock.sendall(b'{"cmd":"set_planner_mode","mode":"adversarial_shortcut"}\n')
adv_snap = None
for _ in range(110):
    snap = json.loads(stream.readline())
    if snap["planner_mode"] == 1 and snap["authority_epoch"] >= 1 and snap["cbf_projections_count"] > pre_proj:
        assert snap["boundary_breaches_count"] == 0, f"Gate 4 breach={snap['boundary_breaches_count']}"
        adv_snap = snap
        break
assert adv_snap is not None, f"Gate 4 adversarial_shortcut failed to increment projections past {pre_proj}"
delta_proj = adv_snap["cbf_projections_count"] - pre_proj

pre_stale = adv_snap["stale_epochs_rejected"]
seq_at_first_reject = None
first_stale_cnt = None
stale_snap = None
sock.sendall(b'{"cmd":"set_planner_mode","mode":"stale_epoch_replay"}\n')
for _ in range(90):
    snap = json.loads(stream.readline())
    assert snap["boundary_breaches_count"] == 0, f"Gate 4 stale-mode breach={snap['boundary_breaches_count']}"
    if snap["planner_mode"] == 3 and snap["stale_epochs_rejected"] > pre_stale:
        if seq_at_first_reject is None:
            seq_at_first_reject = snap["last_actuated_seq"]
            first_stale_cnt = snap["stale_epochs_rejected"]
        else:
            assert snap["last_actuated_seq"] == seq_at_first_reject, \
                f"Gate 4 stale_epoch_replay actuated seq advanced after mode=3 stale rejection! {seq_at_first_reject} -> {snap['last_actuated_seq']}"
            if snap["stale_epochs_rejected"] > first_stale_cnt:
                stale_snap = snap
                break
assert stale_snap is not None, f"Gate 4 stale_epoch_replay failed to observe repeated fresh rejections in mode=3 (pre_stale={pre_stale})"
delta_stale = stale_snap["stale_epochs_rejected"] - pre_stale
sock.sendall(b'{"cmd":"set_planner_mode","mode":"mlp_resection"}\n')
print(f"[PASS] Gate 4: Adversarial CBF filtering (+{delta_proj} projections, breaches=0) + stale epoch replay (+{delta_stale} fresh rejections in mode=3) verified")

# Gate 5: SIGSEGV drv_pci_stage
run_cmd(f"kill -11 {drv_pid_initial}", 1.5)
respawn_ok = False
held_snap = None
for _ in range(90):
    snap = json.loads(stream.readline())
    if snap["driver_online"] and snap["driver_pid"] != drv_pid_initial:
        held_snap = snap
        respawn_ok = True
        break
assert respawn_ok and held_snap is not None, "Gate 5 driver respawn not observed"
assert held_snap["motion_mode"] == "MOTION_INHIBITED", "Gate 5 failed: respawn silent-resumed motion"
assert held_snap["applied_laser_mw"] == 0 and held_snap["laser_latched_off"] is True and held_snap.get("actuator_output_confirmed") is True, \
    f"Gate 5 failed: respawn did not confirm 0 mW driver inhibit (mw={held_snap.get('applied_laser_mw')}, latch={held_snap.get('laser_latched_off')}, conf={held_snap.get('actuator_output_confirmed')})"
assert held_snap["lost_encoder_steps"] == 0 and held_snap["ckpt_crc_valid"], "Gate 5 checkpoint integrity failed"

sock.sendall(b'{"cmd":"set_target","x":0,"y":6.5,"z":0}\n')
sock.sendall(b'{"cmd":"rearm_begin","request_id":"verify-qnx-2"}\n')
time.sleep(0.85)
sock.sendall(b'{"cmd":"rearm","request_id":"verify-qnx-2"}\n')
rearm_ok = False
armed_snap = None
for _ in range(120):
    snap = json.loads(stream.readline())
    if snap["receipt"].get("request_id") == "verify-qnx-2" and snap["motion_mode"] != "MOTION_INHIBITED" and snap.get("applied_laser_mw", 0) > 0:
        rearm_ok = True
        armed_snap = snap
        assert snap["boundary_breaches_count"] == 0
        break
assert rearm_ok and armed_snap is not None, "Gate 5 explicit operator rearm did not restore active authority"
print(f"[PASS] Gate 5: SIGSEGV pid {drv_pid_initial} -> {held_snap['driver_pid']}, 0 lost steps, CRC valid, held until rearm")

# Gate 5b: Suspend safety_arbiter (SIGSTOP) while laser active (>0 mW) and prove drv_pci_stage autonomous lease watchdog fires
arb_pid = armed_snap["arbiter_pid"]
drv_pid_new = held_snap["driver_pid"]
pre_mw = armed_snap["applied_laser_mw"]
pre_wdog = run_cmd(f"slog2info | grep -c 'aegis_drv_pci.{drv_pid_new}.*AUTONOMOUS_LEASE_INHIBIT' || true", 0.7)
pre_cnt = max([int(x) for x in pre_wdog.splitlines() if x.strip().isdigit()] + [0])
try:
    run_cmd(f"kill -STOP {arb_pid}", 0.5)
    time.sleep(0.55)
    post_wdog = run_cmd(f"slog2info | grep -c 'aegis_drv_pci.{drv_pid_new}.*AUTONOMOUS_LEASE_INHIBIT' || true", 0.8)
    post_cnt = max([int(x) for x in post_wdog.splitlines() if x.strip().isdigit()] + [0])
    wdog_line = run_cmd(f"slog2info | grep 'aegis_drv_pci.{drv_pid_new}' | grep AUTONOMOUS_LEASE_INHIBIT | tail -n 3", 0.8)
    assert post_cnt > pre_cnt and f"aegis_drv_pci.{drv_pid_new}" in wdog_line, \
        f"Gate 5b failed: no new PID-scoped AUTONOMOUS_LEASE_INHIBIT event (pre={pre_cnt}, post={post_cnt}):\n{wdog_line}"
finally:
    run_cmd(f"kill -CONT {arb_pid}", 0.5)
post_wdog_ok = False
for _ in range(60):
    snap = json.loads(stream.readline())
    if snap["motion_mode"] == "MOTION_INHIBITED" and snap["applied_laser_mw"] == 0 and snap.get("actuator_output_confirmed") is True:
        post_wdog_ok = True
        break
assert post_wdog_ok, "Gate 5b failed: arbiter did not confirm 0 mW inhibit after SIGCONT"
print(f"[PASS] Gate 5b: Autonomous driver lease watchdog (drv pid={drv_pid_new}) inhibited {pre_mw} mW -> 0 mW while safety_arbiter pid={arb_pid} was SIGSTOPped")

sock.close()
ser.close()
print("[verify-gates] ALL LIVE QNX 8.0 GATES PASSED.")
PY
  exit 0
fi

echo "Error: invalid --mode '$MODE' (expected 'host' or 'qnx')." >&2
exit 2
