# AEGIS-CBF: Zero-Trust Surgical Motion Authority on QNX 8.0

AEGIS-CBF isolates an untrusted AI trajectory planner (`aegis_ai_t`) from surgical actuator hardware (`aegis_drv_t`) using QNX Neutrino RTOS 8.0 microkernel separation, compiled `secpol` policies, split capability resource managers, interrupt-driven PCI hardware control, and a Lipschitz-continuous nonsmooth multi-capsule Time-Varying Control Barrier Function (TV-CBF) safety arbiter (`aegis_arb_t`).

Research architecture and QEMU hardware reference only. Not a medical device and not cleared for clinical care. Simulated actuator power telemetry and synthetic carotid geometry only. See [docs/limitations.md](docs/limitations.md).

- **Live QNX 8.0 Demo Video (2:38)**: [https://youtu.be/2YUwGOpZJxM](https://youtu.be/2YUwGOpZJxM)
- **Standalone QNX 8.0 Codelab (7 Interactive Modules)**: [https://aegis-codelab.prince.sh](https://aegis-codelab.prince.sh) ([codelab/CODELAB.md](codelab/CODELAB.md))
- **Safety & Control Documentation**: [Hazard Analysis](docs/hazard-analysis.md) | [Control Model & Assumptions](docs/control-assumptions.md) | [Verified QNX 8.0 Evidence](docs/qnx-evidence.md)

![Live QNX 8.0 QEMU Console](mockups/live_qnx8_qemu_verified.png)

## Why Mixed-Criticality Separation Matters

When an AI policy drives a surgical end-effector near pulsing vasculature, co-locating the safety filter inside the same OS address space as neural planning fails if the planner hangs, replays stale commands, or probes device nodes directly. AEGIS-CBF partitions five confined QNX 8.0 processes so hardware authority, barrier math, and fault recovery remain structurally isolated from AI planning:

1. **Multi-Capsule + 28 mm Rigid-Shaft Time-Varying CBF (`safety_arbiter`)**: Evaluates exact 3D segment-to-segment distance across a two-capsule pulsing carotid bifurcation (`trunk R_0=3.20 mm`, `branch R_0=2.35 mm`, `1.15 Hz` cardiac cycle) and the entire `28.0 mm` rigid laser shaft. Applies Lipschitz-continuous nonsmooth multi-capsule TV-CBF filtering (`h(x, t) = d(x, t) - 2.00 mm >= 0`) with simultaneous dual-capsule alternating projection, normal-preserving tangential clamping, 4-pass ZOH swept midpoint/endpoint refinement, mandatory final independent oracle check (`infeasible_hold` fail-closed), and unconditional `0 mW` simulated actuator power interlock below `2.50 mm`.
2. **Real Planner-to-Arbiter Closed Loop (`ai_planner -> /dev/aegis/intent`)**: `ai_planner` executes a deterministic neural-policy surrogate (fixed-weight 2-layer tanh MLP combined with artificial potential field) at `30 Hz` across 4 selectable modes (`MLP Resection`, `Adversarial Shortcut`, `Tangential Saturation`, `Stale-Epoch Replay`). `safety_arbiter` validates each incoming `motion_frame_t` (`magic`, `version`, `/dev/urandom` `boot_session`, `authority_epoch`, monotonic `sequence`, `valid_until_ns`), filters its velocity and simulated power request through CBF, and dispatches bounded actuation under `15 ms` `TimerTimeout()`.
3. **Kernel-Enforced Capability Separation & Trusted Hold Gate (`secpol` + Split Resource Managers)**: Privileged operator commands live on `/dev/aegis/operator`, physically separated from `/dev/aegis/intent`. `procnto` and kernel-attested `ctp->info.type_id` checks return `EPERM (errno=1)` whenever `aegis_sup_t__aegis_ai_t` probes `/dev/aegis/stage_hw`, `/dev/aegis/operator`, or `DCMD_AEGIS_CMD`. `safety_arbiter` also enforces a trusted server-side `750 ms` `CLOCK_MONOTONIC` hold (`rearm_begin -> rearm`, denying instant bypasses with `REARM_REJECTED`), while the WebSocket console gateway enforces loopback Origin checks (`403` external) and strict JSON command schema validation. Hardware abilities are restricted strictly to `aegis_drv_t` including the physical `mem_phys` BAR0 range (`0xfea00000..0xfeafffff`) for QEMU `-device edu`.
4. **Disarmed Power-On & Crash Recovery Without Silent Resume**: Boots strictly `DISARMED` (`0 mW`) until deliberate `0.8s` operator consent. Killing `drv_pci_stage` with `SIGSEGV` triggers `_PULSE_CODE_COIDDEATH` immediate `0 mW` latch, epoch revocation, and `supervisor_d` respawn (`800 ms`) recovering double-buffered IEEE CRC32 state from `/dev/shmem/aegis_stage_shm` with `0` lost steps while keeping authority HELD until manual rearm.

![Dark-Room Fault Latch](mockups/live_flagship_02_dark_fault.png)

## QNX 8.0 Process Architecture

| Binary | Security Type | Role & Boundary |
| :--- | :--- | :--- |
| `supervisor_d` | `aegis_sup_t` | Mints random `/dev/urandom` `boot_session`; spawns children fail-closed via `secpol_posix_spawnattr_settypeid`; respawns crashed driver after `800 ms` without re-arming motion. |
| `drv_pci_stage` | `aegis_sup_t__aegis_drv_t` | Attaches QEMU PCI `edu` (`0x1234:0x11e8`) via `libpci` + `CAPID_MSI` + `mmap_device_memory()`, services hardware IRQs via `InterruptAttachEvent(irq=259)` pulse handler, verifies caller `ctp->info.type_id` and frame epoch/seq, and commits double-buffered CRC32 SHM slots in `/aegis_stage_shm`. |
| `safety_arbiter` | `aegis_sup_t__aegis_arb_t` | Owns `/dev/aegis/intent` (AI frames) and `/dev/aegis/operator` (`rearm`, `disarm`, `set_planner_mode`, faults) with `msg->i.nbytes` + `ctp->info` enforcement, `250 ms` leases, `15 ms` `TimerTimeout()` IPC, and bifurcation+shaft TV-CBF projection. |
| `ai_planner` | `aegis_sup_t__aegis_ai_t` | Unprivileged `30 Hz` MLP+APF trajectory proposer (`DCMD_AEGIS_PROPOSE`); holds zero channel connect rights to `aegis_drv_t` or `/dev/aegis/operator` and zero hardware/network abilities. |
| `telemetry_gw` | `aegis_sup_t__aegis_net_t` | Polls read-only state over `/dev/aegis/operator` and streams schema v2 NDJSON invariants (`"source":"qnx_8_0_qemu_target"`) over QNX `io-sock` TCP `:8080`. |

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
```
Boot the QEMU target (`scripts/run-qemu.sh`) and execute all 5 live QNX 8.0 verification gates:
```bash
AEGIS_TELEMETRY_PORT=28080 AEGIS_SERIAL_PORT=22223 ./scripts/run-qemu.sh --background
./scripts/verify-gates.sh --mode qnx --serial-port 22223 --telemetry-port 28080
```

## Compliance & License

- Per QNX Software Systems EULA Section 4.6(i), AEGIS-CBF publishes functional safety invariants and capability boundaries only, with zero OS or middleware timing benchmarks.
- Released under the [MIT License](LICENSE).
