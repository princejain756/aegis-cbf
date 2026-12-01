# AEGIS-CBF: Least-Privilege QNX Motion Authority for Safety-Critical Robotics

AEGIS-CBF isolates an untrusted AI trajectory planner (`aegis_ai_t`) from surgical actuator hardware (`aegis_drv_t`) using QNX Neutrino RTOS 8.0 microkernel separation, compiled `secpol` policies, split capability resource managers, interrupt-driven PCI hardware control, and a continuous-time swept-clearance multi-capsule Time-Varying Control Barrier Function (TV-CBF) safety arbiter (`aegis_arb_t`). Within the trusted computing base (`supervisor_d`, `safety_arbiter`, `drv_pci_stage`), the driver also enforces independent velocity magnitude (`<= 25.00 mm/s`) and step displacement (`<= 2.65 mm`) limits plus a 100 ms lease watchdog.

Research architecture and QEMU hardware reference only. Not a medical device and not cleared for clinical care. Simulated actuator power telemetry and synthetic carotid geometry only. See [docs/limitations.md](docs/limitations.md).

- **Live QNX 8.0 Demo Video (2:38)**: [https://youtu.be/2YUwGOpZJxM](https://youtu.be/2YUwGOpZJxM)
- **Standalone QNX 8.0 Codelab (8 Interactive Modules)**: [https://aegis-codelab.prince.sh](https://aegis-codelab.prince.sh) ([codelab/CODELAB.md](codelab/CODELAB.md))
- **Safety, Control, AI & Pinned Native QNX Evidence**: [Hazard Analysis](docs/hazard-analysis.md) | [Control Model & Assumptions](docs/control-assumptions.md) | [Trained MLP OOD Ablation](docs/ai-policy-eval.md) | [Verified QNX 8.0 Evidence](docs/qnx-evidence.md) | [Pinned Raw Transcript](docs/evidence/native-qnx-gates.txt) | [SHA-256 Manifest](docs/evidence/manifest.json)

![Live QNX 8.0 QEMU Console](mockups/live_flagship_01_daylight.png)

## Why Mixed-Criticality Separation Matters

When an AI policy drives a surgical end-effector near pulsing vasculature, co-locating the safety filter inside the same OS address space as neural planning fails if the planner hangs, replays stale commands, or probes device nodes directly. AEGIS-CBF partitions five confined QNX 8.0 processes so hardware authority, barrier math, real-time priority ceiling, and fault recovery remain structurally isolated from AI planning:

1. **Multi-Capsule + 28 mm Rigid-Shaft TV-CBF (`safety_arbiter`)**: Evaluates 3D segment-to-segment distance across a modeled two-capsule pulsing carotid bifurcation (`trunk R_0=3.20 mm`, `branch R_0=2.35 mm`, `1.15 Hz` cardiac cycle) and a `28.0 mm` fixed-orientation rigid laser shaft. Applies a continuous-time swept-clearance multi-capsule TV-CBF filter (`h(x, t) = d(x, t) - 2.00 mm >= 0`, linear class-K gain `alpha = 4.5 s^-1`) built from a closed-form 2-constraint active-set KKT QP projection subroutine (`solve_dual_cbf_qp()`), normal-preserving tangential clamping, a 16-substep Lipschitz swept-clearance certificate (`final_slack = (||u_safe|| + max_r_dot) * dt / 32`), fail-closed `infeasible_hold`, monotonic `CLOCK_MONOTONIC` plant timing unaffected by deadline overruns, and unconditional `0 mW` simulated actuator power interlock confirmed by `drv_pci_stage` below `2.50 mm` (independently validated via `aegis_validate_actuation_bounds`).
2. **Trained Neural Policy (`9->16->16->3` MLP) & `30 Hz` Closed Loop (`ai_planner -> /dev/aegis/intent`)**: `ai_planner` executes a trained 2-layer `tanh` MLP (`483` parameters trained on `3,200` training trajectories / `800` held-out validation trajectories in [scripts/train_planner.py](scripts/train_planner.py), exported into `include/trained_policy_weights.h`) across 4 selectable modes (`MLP Resection`, `Adversarial Shortcut`, `Tangential Saturation`, `Stale-Epoch Replay`). Across `1,000` held-out OOD trajectories (`50,000` steps), pure unfiltered neural episodes violate the `2.00 mm` vessel boundary in `57.25%` of episodes (`458/800`, `16,915` step breaches, `min_h=-4.3778 mm`) and the combined mixed suite with adversarial shortcuts violates in `65.80%` (`658/1,000`, `min_h=-5.6150 mm`), whereas AEGIS-CBF reduces violations to **`0 / 1,000` (`0.00%`, `min_h=+0.1623 mm`)** while matching unfiltered tracking accuracy on feasible targets (`0.154 mm` vs `0.152 mm`, `100.00%` `< 1.0 mm`) and achieving zero 8x-continuous breaches over 200-step long horizons ([docs/ai-policy-eval.md](docs/ai-policy-eval.md)). `safety_arbiter` validates each incoming `motion_frame_t` (`magic`, `version`, `/dev/urandom` `boot_session`, `authority_epoch`, monotonic `sequence`, `valid_until_ns`) and dispatches bounded actuation under `15 ms` `TimerTimeout()`.
3. **Kernel-Enforced Capability Separation, Privileged RT Priorities & Trusted Hold Gate (`secpol` + Split Resource Managers)**: Privileged operator commands live on `/dev/aegis/operator`, physically separated from `/dev/aegis/intent`. Compiled `secpol` (`PROCMGR_AID_PRIORITY` + `_NTO_CHF_FIXED_PRIORITY` channels) pins hardware actuation and arbitration into QNX 8.0's privileged real-time band (`drv_pci_stage` `72f` [`priority:64-75`] > `safety_arbiter` `68f` [`priority:64-70`] > unprivileged ceiling `63` > `ai_planner` `10` with zero `priority`/`schedule` rights), reducing priority inversion from unprivileged planner/network clients and denying `ai_planner --probe-priority` (`SCHED_FIFO:68`) with `EPERM (errno=1)`. (Note: non-commercial QNX SDP 8.0 omits Adaptive Partitioning `sys/sched_aps.h`/`aps`, so isolation uses explicit `SCHED_FIFO` privileged-band `secpol` capability confinement.) `procnto` and kernel-attested `ctp->info.type_id` checks return `EPERM (errno=1)` whenever `aegis_sup_t__aegis_ai_t` probes `/dev/aegis/stage_hw`, `/dev/aegis/operator`, or `DCMD_AEGIS_CMD`. `safety_arbiter` enforces a trusted server-side `750 ms` `CLOCK_MONOTONIC` hold (`rearm_begin -> rearm`), while the local-only WebSocket console bridge binds to `127.0.0.1`, enforces loopback `Origin` rejection (rejecting external and missing `Origin` headers unless `AEGIS_ALLOW_NONBROWSER_WS=1`), supports optional `AEGIS_OPERATOR_TOKEN` authorization, and enforces JSON command schema validation. Hardware abilities are restricted strictly to `aegis_drv_t` including the physical `mem_phys` BAR0 range (`0xfea00000..0xfeafffff`) for QEMU `-device edu`.
4. **Disarmed Power-On, Confirmed Output & Crash Recovery Without Silent Resume**: Boots strictly `DISARMED` (`0 mW`) until deliberate `0.8s` operator consent. Killing `drv_pci_stage` with `SIGSEGV` triggers bounded `15 ms` IPC timeout (`devctl_timeout` during active RPC) or `_PULSE_CODE_COIDDEATH` (on idle disconnect) to revoke the authority epoch and set arbiter command latch OFF with explicit `actuator_output_confirmed=false` until the replacement driver (`800 ms` `supervisor_d` respawn) reconnects and confirms `0 mW` inhibit after recovering double-buffered IEEE CRC32 state from `/dev/shmem/aegis_stage_shm` (`0` lost steps). Independently, a driver lease watchdog polled every `100 ms` against the `200 ms` planner lease (`250 ms` ceiling) triggers `AUTONOMOUS_LEASE_INHIBIT` (nominal `<= 300 ms` design bound under arbiter halt, not a measured OS scheduling latency guarantee; functional behavior verified under `SIGSTOP`).

![Dark-Room Fault Latch](mockups/live_flagship_02_dark_fault.png)

## QNX 8.0 Process Architecture

| Binary | Security Type | Role & Boundary |
| :--- | :--- | :--- |
| `supervisor_d` | `aegis_sup_t` | Mints random `/dev/urandom` `boot_session`; enforces `O_CLOEXEC`/`FD_CLOEXEC` across opens and polls `/dev/aegis/operator` on a dedicated `op_monitor_thread`; spawns children fail-closed via `secpol_posix_spawnattr_settypeid`; runs confined `aegis_ai_t` probes via non-blocking `waitpid()` and corroborates `DCMD_AEGIS_EXPLOIT_PROBE` on `/dev/aegis/operator`; respawns crashed driver or arbiter after `800 ms` without re-arming motion. |
| `drv_pci_stage` | `aegis_sup_t__aegis_drv_t` | Attaches QEMU PCI `edu` (`0x1234:0x11e8`) via `libpci` + `CAPID_MSI` + `mmap_device_memory()`, services hardware IRQs via `InterruptAttachEvent()` on the dynamically allocated `CAPID_MSI` IRQ vector, enforces exact `aegis_arb_t` caller `ctp->info.type_id`, validates frame epoch/seq/lease/power, preserves monotonic `last_epoch` across `safety_arbiter` restart (`ARBITER_RESTORED`), owns fail-closed `applied_laser_mw` / `actuator_inhibited` registers via `DCMD_AEGIS_HW_INHIBIT` plus an independent `100 ms` driver lease-expiry watchdog, and commits double-buffered CRC32 SHM slots in `/aegis_stage_shm`. |
| `safety_arbiter` | `aegis_sup_t__aegis_arb_t` | Owns `/dev/aegis/intent` (strictly `aegis_ai_t` proposals, returning `EPERM` on `DCMD_AEGIS_EXPLOIT_PROBE` / `DCMD_AEGIS_CMD`) and `/dev/aegis/operator` (strictly allowlisted `aegis_net_t` / `aegis_sup_t` with `_IO_FLAG_WR` write check), enforces centralized `check_and_handle_lease_expiry()`, epoch/session/connection-bound `rearm_begin -> rearm` hold gates (`pending_rearm_conn_gen`), `1500 ms` operator liveness lease decoupled from `DCMD_AEGIS_SNAPSHOT` polling + `DCMD_AEGIS_OP_LINK_LOST`, supervisor-corroborated `secpol` denial counting, `actuator_output_confirmed` status separation, deadline-miss holds, bounded `15 ms` `TimerTimeout()` IPC, and bifurcation+shaft TV-CBF projection. |
| `ai_planner` | `aegis_sup_t__aegis_ai_t` | Unprivileged `30 Hz` MLP+APF trajectory proposer (`DCMD_AEGIS_PROPOSE`); holds zero channel connect rights to `aegis_drv_t` or `/dev/aegis/operator` and zero hardware/network abilities. |
| `telemetry_gw` | `aegis_sup_t__aegis_net_t` | Unauthenticated local-QEMU SLIRP TCP `:8080` telemetry & operator bridge (`--read-only` to drop mutating cmds including `operator_heartbeat` and fail-closed `--bind <ipv4>`), enforces `50 ms` `TimerTimeout` devctls keeping fds open on `ETIMEDOUT`, strict C-side JSON allowlist over `/dev/aegis/operator`, signals `DCMD_AEGIS_OP_LINK_LOST` on TCP client disconnect, and sits behind the host Node WS gateway (`400 ms` `disarm` resend until held snapshot + `400 ms` `operator_heartbeat` keepalive + sole-operator WS close `disarm` + loopback Origin allowlist). |

## Quick Verification & Build

### 1. Automated Host Gates (C11 50k Invariants + Daemon Roundtrip + Web Truth-Contract Tests)
```bash
./scripts/verify-gates.sh --mode host
```

Run the interactive web console locally against the host C11 reference daemon:
```bash
make host-daemon && ./build/host/aegis_target_host &
(cd console/gateway && npm install && npm start) &
cd console/web && npm install && npm run build && npm run preview -- --host 127.0.0.1 --port 4173
```

### 2. Cross-Compile & Verify on QNX 8.0 (`x86_64`) QEMU Target
Requires QNX SDP 8.0 sourced in your shell (`source ~/qnx800/qnxsdp-env.sh`):
```bash
./scripts/build-qnx.sh --image-dir /path/to/qemu-vm
./scripts/merge-secpol.sh --base /path/to/base.secpol --out /path/to/merged.secpol
(cd /path/to/qemu-vm && mkqnximage --type=qemu --arch=x86_64 --secpol=secure --policy=/path/to/merged.secpol --build)
```
Boot the QEMU target (`scripts/run-qemu.sh`, pointing `QNX_IMAGE_DIR` to `/path/to/qemu-vm/output`) and execute all live QNX 8.0 verification gates (`verify-gates.sh --mode qnx` polls serial readiness until QNX 8.0 responds):
```bash
QNX_IMAGE_DIR=/path/to/qemu-vm/output AEGIS_TELEMETRY_PORT=28080 AEGIS_SERIAL_PORT=22223 ./scripts/run-qemu.sh --background
./scripts/verify-gates.sh --mode qnx --serial-port 22223 --telemetry-port 28080
```

## Scope, Threat Model, and License

- **Evaluation Scope**: Published metrics describe AEGIS-CBF application invariants and capability boundaries (millimeter clearance under the modeled plant, zero recorded breaches in tested suites, `secpol` denials, stale epoch rejections, and driver recovery counts) in a non-commercial QNX 8.0 QEMU (`x86_64`) hackathon environment, with zero QNX OS or middleware latency, jitter, or throughput benchmarks. All results are functional software demonstrations and do not constitute formal legal compliance certification or clinical device validation.
- **Local-Only Operator Threat Model**: `telemetry_gw` listens inside the QEMU guest so QEMU user-mode networking (`hostfwd`) can reach it (use `--bind 127.0.0.1` or `--read-only` outside trusted hostfwd isolation). The host WebSocket gateway binds exclusively to `127.0.0.1`, rejects external and missing `Origin` headers by default, and supports an optional `AEGIS_OPERATOR_TOKEN` shared secret. It is designed for local operator workstation use, not direct untrusted LAN/WAN exposure.
- Released under the [MIT License](LICENSE). Automated host invariant, gateway, and frontend checks run on every push via [GitHub Actions CI](.github/workflows/ci.yml).
