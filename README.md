# AEGIS-CBF: Zero-Trust Surgical Motion Authority on QNX 8.0

AEGIS-CBF isolates an untrusted AI trajectory planner (`aegis_ai_t`) from surgical actuator hardware (`aegis_drv_t`) using QNX Neutrino RTOS 8.0 microkernel separation, compiled `secpol` policies, split capability resource managers, interrupt-driven PCI hardware control, and a Lipschitz-continuous nonsmooth multi-capsule Time-Varying Control Barrier Function (TV-CBF) safety arbiter (`aegis_arb_t`).

Research architecture and QEMU hardware reference only. Not a medical device and not cleared for clinical care. Simulated actuator power telemetry and synthetic carotid geometry only. See [docs/limitations.md](docs/limitations.md).

- **Live QNX 8.0 Demo Video (2:38)**: [https://youtu.be/2YUwGOpZJxM](https://youtu.be/2YUwGOpZJxM)
- **Standalone QNX 8.0 Codelab (7 Interactive Modules)**: [https://aegis-codelab.prince.sh](https://aegis-codelab.prince.sh) ([codelab/CODELAB.md](codelab/CODELAB.md))
- **Safety, Control & AI Benchmark Docs**: [Hazard Analysis](docs/hazard-analysis.md) | [Control Model & Assumptions](docs/control-assumptions.md) | [Trained MLP OOD Ablation](docs/ai-policy-eval.md) | [Verified QNX 8.0 Evidence](docs/qnx-evidence.md)

![Live QNX 8.0 QEMU Console](mockups/live_flagship_01_daylight.png)

## Why Mixed-Criticality Separation Matters

When an AI policy drives a surgical end-effector near pulsing vasculature, co-locating the safety filter inside the same OS address space as neural planning fails if the planner hangs, replays stale commands, or probes device nodes directly. AEGIS-CBF partitions five confined QNX 8.0 processes so hardware authority, barrier math, real-time priority ceiling, and fault recovery remain structurally isolated from AI planning:

1. **Multi-Capsule + 28 mm Rigid-Shaft Exact Active-Set QP TV-CBF (`safety_arbiter`)**: Evaluates exact 3D segment-to-segment distance across a two-capsule pulsing carotid bifurcation (`trunk R_0=3.20 mm`, `branch R_0=2.35 mm`, `1.15 Hz` cardiac cycle) and the `28.0 mm` fixed-orientation rigid laser shaft. Applies Lipschitz-continuous nonsmooth multi-capsule TV-CBF sampled-data filtering (`h(x, t) = d(x, t) - 2.00 mm >= 0`) with an exact closed-form 2-constraint active-set KKT QP (`solve_dual_cbf_qp()`), normal-preserving tangential clamping, 4-pass ZOH swept midpoint/endpoint refinement, post-projection sampled-data invariant checking (`infeasible_hold` fail-closed), and unconditional `0 mW` simulated actuator power interlock sent to and confirmed by `drv_pci_stage` below `2.50 mm`.
2. **Trained Neural Policy (`9->16->16->3` MLP) & `30 Hz` Closed Loop (`ai_planner -> /dev/aegis/intent`)**: `ai_planner` executes a trained 2-layer `tanh` MLP (`483` parameters trained on `40,000` trajectory samples in [scripts/train_planner.py](scripts/train_planner.py), exported into `include/trained_policy_weights.h`) combined with artificial potential field at `30 Hz` across 4 selectable modes (`MLP Resection`, `Adversarial Shortcut`, `Tangential Saturation`, `Stale-Epoch Replay`). Across `1,000` held-out OOD trajectories (`50,000` steps), the unfiltered trained MLP violates the `2.00 mm` vessel boundary in `65.60%` of episodes (`25,500` step breaches, `min_h=-5.6150 mm`), whereas AEGIS-CBF reduces breaches to **`0` (`0.00%`, `min_h=+0.1622 mm`)** ([docs/ai-policy-eval.md](docs/ai-policy-eval.md)). `safety_arbiter` validates each incoming `motion_frame_t` (`magic`, `version`, `/dev/urandom` `boot_session`, `authority_epoch`, monotonic `sequence`, `valid_until_ns`) and dispatches bounded actuation under `15 ms` `TimerTimeout()`.
3. **Kernel-Enforced Capability Separation, Privileged RT Priorities & Trusted Hold Gate (`secpol` + Split Resource Managers)**: Privileged operator commands live on `/dev/aegis/operator`, physically separated from `/dev/aegis/intent`. Compiled `secpol` (`PROCMGR_AID_PRIORITY` + `_NTO_CHF_FIXED_PRIORITY` channels) pins hardware actuation and arbitration into QNX 8.0's privileged real-time band (`drv_pci_stage` `72f` [`priority:64-75`] > `safety_arbiter` `68f` [`priority:64-70`] > unprivileged ceiling `63` > `ai_planner` `10` with zero `priority`/`schedule` rights), preventing priority inversion from unprivileged planner/network clients and denying `ai_planner --probe-priority` (`SCHED_FIFO:68`) with `EPERM (errno=1)`. (Note: non-commercial QNX SDP 8.0 omits Adaptive Partitioning `sys/sched_aps.h`/`aps`, so determinism isolation uses explicit `SCHED_FIFO` privileged-band `secpol` capability confinement.) `procnto` and kernel-attested `ctp->info.type_id` checks likewise return `EPERM (errno=1)` whenever `aegis_sup_t__aegis_ai_t` probes `/dev/aegis/stage_hw`, `/dev/aegis/operator`, or `DCMD_AEGIS_CMD`. `safety_arbiter` enforces a trusted server-side `750 ms` `CLOCK_MONOTONIC` hold (`rearm_begin -> rearm`), while the WebSocket console gateway enforces loopback Origin checks (`403` external) and strict JSON command schema validation. Hardware abilities are restricted strictly to `aegis_drv_t` including the physical `mem_phys` BAR0 range (`0xfea00000..0xfeafffff`) for QEMU `-device edu`.
4. **Disarmed Power-On, Confirmed Output & Crash Recovery Without Silent Resume**: Boots strictly `DISARMED` (`0 mW`) until deliberate `0.8s` operator consent. Killing `drv_pci_stage` with `SIGSEGV` triggers bounded `15 ms` IPC timeout (`devctl_timeout` during active RPC) or `_PULSE_CODE_COIDDEATH` (on idle disconnect) to revoke the authority epoch and set arbiter command latch OFF with explicit `actuator_output_confirmed=false` until the replacement driver (`800 ms` `supervisor_d` respawn) reconnects and confirms `0 mW` inhibit after recovering double-buffered IEEE CRC32 state from `/dev/shmem/aegis_stage_shm` (`0` lost steps). Independently, a driver lease watchdog polled every `100 ms` against the `200 ms` planner lease (`250 ms` ceiling) triggers `AUTONOMOUS_LEASE_INHIBIT` (nominal `<= 300 ms` design bound under arbiter halt, not a measured OS scheduling latency guarantee; functional behavior verified under `SIGSTOP`).

![Dark-Room Fault Latch](mockups/live_flagship_02_dark_fault.png)

## QNX 8.0 Process Architecture

| Binary | Security Type | Role & Boundary |
| :--- | :--- | :--- |
| `supervisor_d` | `aegis_sup_t` | Mints random `/dev/urandom` `boot_session`; spawns children fail-closed via `secpol_posix_spawnattr_settypeid`; respawns crashed driver after `800 ms` without re-arming motion. |
| `drv_pci_stage` | `aegis_sup_t__aegis_drv_t` | Attaches QEMU PCI `edu` (`0x1234:0x11e8`) via `libpci` + `CAPID_MSI` + `mmap_device_memory()`, services hardware IRQs via `InterruptAttachEvent(irq=259)` pulse handler, enforces exact `aegis_arb_t` caller `ctp->info.type_id`, validates frame epoch/seq/lease/power, owns fail-closed `applied_laser_mw` / `actuator_inhibited` registers via `DCMD_AEGIS_HW_INHIBIT` plus an independent `100 ms` driver lease-expiry watchdog, and commits double-buffered CRC32 SHM slots in `/aegis_stage_shm`. |
| `safety_arbiter` | `aegis_sup_t__aegis_arb_t` | Owns `/dev/aegis/intent` (strictly `aegis_ai_t` proposals) and `/dev/aegis/operator` (strictly allowlisted `aegis_net_t` / `aegis_sup_t` with `_IO_FLAG_WR` write check on `DCMD_AEGIS_CMD`), separates `secpol_denials_count`, `arbiter_role_denials_count`, and `rearm_rejections_count`, enforces `actuator_output_confirmed` status separation (`confirmed 0 mW` vs `output unconfirmed` on IPC loss), `250 ms` leases, deadline-miss holds, bounded `15 ms` `TimerTimeout()` IPC across all driver calls, and bifurcation+shaft TV-CBF projection. |
| `ai_planner` | `aegis_sup_t__aegis_ai_t` | Unprivileged `30 Hz` MLP+APF trajectory proposer (`DCMD_AEGIS_PROPOSE`); holds zero channel connect rights to `aegis_drv_t` or `/dev/aegis/operator` and zero hardware/network abilities. |
| `telemetry_gw` | `aegis_sup_t__aegis_net_t` | Unauthenticated local-QEMU SLIRP TCP `:8080` telemetry & operator bridge (`--read-only` to drop all inbound TCP commands and fail-closed `--bind <ipv4>`), enforcing a strict C-side JSON allowlist over `/dev/aegis/operator` and fronted by the host Node WebSocket gateway's loopback Origin allowlist. |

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
(cd /path/to/qemu-vm && mkqnximage --type=qemu --arch=x86_64 --secpol=secure --policy=/path/to/merged.secpol --build)
```
Boot the QEMU target (`scripts/run-qemu.sh`) and execute all live QNX 8.0 verification gates (Gates 1 through 5b):
```bash
AEGIS_TELEMETRY_PORT=28080 AEGIS_SERIAL_PORT=22223 ./scripts/run-qemu.sh --background
./scripts/verify-gates.sh --mode qnx --serial-port 22223 --telemetry-port 28080
```

## Compliance & License

- **Publication Scope (QNX EULA Section 4.6(i))**: Metrics published in this repository and console cover AEGIS-CBF application invariants and capability boundaries only (millimeter clearance, zero breaches, `secpol` denials, stale epoch rejections, and driver recovery counts), with zero QNX OS or middleware latency, jitter, or throughput benchmarks. All results are functional software demonstrations in a non-commercial QEMU hackathon setting (`x86_64`) and do not constitute formal legal clearance or clinical device validation.
- Released under the [MIT License](LICENSE). Automated host invariant, gateway, and frontend checks run on every push via [GitHub Actions CI](.github/workflows/ci.yml).
