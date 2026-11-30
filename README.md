# AEGIS-CBF: Zero-Trust Systolic Safety Filter on QNX 8.0

AEGIS-CBF separates an untrusted AI trajectory planner (`aegis_ai_t`) from surgical actuator hardware (`aegis_drv_t`) using QNX Neutrino RTOS 8.0 microkernel isolation, compiled security policies (`secpol`), and an independent 3D Control Barrier Function (CBF) safety arbiter (`aegis_arb_t`).

Research architecture and QEMU hardware reference only. Not a medical device and not cleared for clinical care. See [docs/limitations.md](docs/limitations.md).

![Live QNX 8.0 QEMU Console](mockups/live_qnx8_qemu_verified.png)

## Why Mixed-Criticality Separation Matters

When an AI planner drives a surgical end-effector near pulsing vasculature, isolating kinematics inside the same OS process as the planner fails if the planner hangs, panics, or attempts direct register writes. AEGIS-CBF runs five confined QNX 8.0 processes so hardware authority, barrier projection, and fault containment never share an address space or capability token with AI inference:

1. **Spatial Guard (`safety_arbiter`)**: Enforces a 3D Control Barrier Function around a pulsating synthetic carotid capsule (`base radius = 3.20 mm`, `pulse amplitude = 0.30 mm`, required stand-off `d_min = 2.00 mm`, thermal laser interlock `< 2.50 mm`). Every proposed velocity vector pointing inward toward the vessel wall is projected tangent to the safe manifold.
2. **Temporal Lease & Authority Epochs**: Every granted motion epoch carries a strict `250 ms` lease (`AEGIS_MAX_LEASE_NS`) and monotonic frame sequence. Freezing or starving `ai_planner` expires the lease, drops simulated actuator power to `0 mW`, revokes the epoch, and holds motion until an explicit operator re-arm (`AUTHORITY_GRANT`).
3. **Kernel-Enforced Capability Boundary (`secpol`)**: Compiled immutable QNX `secpol` policy (`--secpol=secure`, `policy id:9e69c503`) prevents `aegis_ai_t` from connecting to `/dev/aegis/stage_hw` (`procnto` rejects `ConnectAttach` with `EPERM`, `errno=1`, even at `uid=0`) and locks `aegis_drv_t` to the QEMU PCI `edu` physical aperture (`0xfea00000..0xfeafffff`).
4. **Crash Recovery Without Silent Resume**: Killing `drv_pci_stage` with `SIGSEGV` triggers channel disconnect detection in `safety_arbiter`, immediately latching `0 mW` and revoking the active epoch. `supervisor_d` respawns `drv_pci_stage` after `800 ms`, recovering encoder steps from `/aegis_stage_shm` with `0` lost steps while keeping motion `INHIBITED` until manual operator re-arm.

![Dark-Room Fault Latch](mockups/live_flagship_02_dark_fault.png)

## QNX 8.0 Process Architecture

| Binary | Security Type | Role & Boundary |
| :--- | :--- | :--- |
| `supervisor_d` | `aegis_sup_t` | Spawns children via `posix_spawn` + `secpol_posix_spawnattr_settypeid`; respawns crashed children after `800 ms` without re-arming motion. |
| `drv_pci_stage` | `aegis_sup_t__aegis_drv_t` | Owns QEMU PCI `edu` (`0x1234:0x11e8`) via `libpci` + `mmap_device_memory()`, attaches `/dev/aegis/stage_hw` via `secpol_resmgr_attach`, and checkpoints steps in `/aegis_stage_shm`. |
| `safety_arbiter` | `aegis_sup_t__aegis_arb_t` | Attaches `/dev/aegis/intent` on a `_NTO_CHF_DISCONNECT | _NTO_CHF_COID_DISCONNECT` channel, runs 30 Hz `CLOCK_MONOTONIC` CBF checks, and enforces epoch leases. |
| `ai_planner` | `aegis_sup_t__aegis_ai_t` | Unprivileged trajectory proposer (`DCMD_AEGIS_PROPOSE`); holds zero channel connect permission to `/dev/aegis/stage_hw` and zero hardware/network abilities. |
| `telemetry_gw` | `aegis_sup_t__aegis_net_t` | Reads snapshots over `/dev/aegis/intent` and streams read-only NDJSON invariants (`"source":"qnx_8_0_qemu_target"`) over QNX `io-sock` TCP `:8080`. |

## Verified QNX 8.0 QEMU Evidence

All five verification gates passed on real `QNX noname 8.0.0 2026/10/30-09:10:05EDT x86pc x86_64` under `--secpol=secure`. Full verbatim logs live in [docs/qnx-evidence.md](docs/qnx-evidence.md).

- **Gate 1 (Boot & Process Confinement)**: Immutable `policy id:9e69c503`, 5 distinct confined PIDs, `/dev/aegis/{intent,stage_hw}` and `/dev/shmem/aegis_stage_shm` verified.
- **Gate 2 (PCI MMIO Hardware)**: QEMU `1234/11e8` attached at `0xfea00000`; BAR0 reads `ID=0x010000ED`, liveness invert writes `0xA55AF00F` and reads `0x5AA50FF0`, with IRQ raise/ack (`IRQ=1..136`).
- **Gate 3 (`secpol` Exploit Probe)**: `on -T aegis_ai_t /system/bin/ai_planner --probe-once` and live `run_secpol_exploit` both blocked by `procnto` with `EPERM (errno=1, Operation not permitted)`.
- **Gate 4 (`SIGSEGV` Fault Isolation)**: `kill -11 487440` -> `MOTION_INHIBITED` (`0 mW`) -> respawn `pid=880656` -> `/aegis_stage_shm` recovered `1318` steps (`0` lost steps), `68` stale epoch proposals rejected -> manual `gate4-rearm` restored `MOTION_LIMITED` with `0` boundary breaches.
- **Gate 5 (Operator Console)**: Live WebSocket bridge (`console/gateway/server.mjs`) and React workstation (`console/web`) verified streaming `"source":"qnx_8_0_qemu_target"`.

## Build & Run

### 1. Host Safety Invariants & Web Console
```bash
# Run 10,000 adversarial trajectory CBF checks + epoch fencing tests
make host-test

# Optional: run the host C11 reference daemon on TCP :8080
make host-daemon
./build/host/aegis_target_host 8080

# Start WebSocket bridge (:8081) and web UI (:5173 or preview :4173)
cd console/gateway && npm install && npm start
cd ../web && npm install && npm run build && npm run preview -- --host 127.0.0.1 --port 4173
```

### 2. Native QNX 8.0 (`x86_64`) & QEMU Target
Requires QNX SDP 8.0 sourced in your build environment (`source ~/qnx800/qnxsdp-env.sh`):
```bash
make secpol
make qnx
```
Outputs `build/qnx/{aegis.secpol.bin,drv_pci_stage,safety_arbiter,ai_planner,supervisor_d,telemetry_gw}` built with `qcc -Vgcc_ntox86_64 -std=c11 -D_QNX_SOURCE -O2 -Wall -Wextra -Werror`. Install those 5 binaries into `/system/bin/` inside a `mkqnximage --type=qemu --arch=x86_64 --secpol=secure` image booted with `-device edu` and launch `on -T aegis_sup_t /system/bin/supervisor_d`.

## Compliance & License

- Per QNX Software Systems EULA Section 4.6(i), AEGIS-CBF publishes functional safety invariants and capability boundaries only, with zero OS or middleware timing benchmarks.
- Released under the [MIT License](LICENSE).
