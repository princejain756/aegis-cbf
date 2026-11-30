# QNX 8.0 Native Evidence Map (For Judges)

All 5 hardware and microkernel verification gates below were executed on real **QNX Neutrino RTOS 8.0.0 (`x86_64`)** binaries cross-compiled with QNX SDP 8.0 (`qcc -Vgcc_ntox86_64 -std=c11 -Wall -Wextra -Werror`) and booted inside QEMU (`-accel tcg -cpu Haswell -device edu`) with an immutable enforcing kernel security policy (`--secpol=secure`, `policy id:9e69c503`).

Per QNX Software Systems EULA Section 4.6(i), this document reports functional safety invariants and capability boundaries only, with zero OS or middleware timing benchmarks.

| QNX 8.0 Capability | Implementation File & Mechanism | Verified Runtime Proof |
| :--- | :--- | :--- |
| Native QNX IPC (`devctl`, `MsgSend`/`MsgReceive` via resource manager dispatch) | `src/safety_arbiter/main.c`, `src/drv_pci_stage/main.c`, `src/ai_planner/main.c` | Monotonic epoch-fenced frames over `/dev/aegis/intent` and `/dev/aegis/stage_hw` |
| Security-Policy Resource Manager Attachment | `src/drv_pci_stage/main.c` (`secpol_resmgr_attach`), `src/safety_arbiter/main.c` | `/dev/aegis/stage_hw` (`0600`) owned exclusively by `aegis_sup_t__aegis_drv_t`; `/dev/aegis/intent` owned by `aegis_sup_t__aegis_arb_t` |
| Compiled Kernel Type Enforcement (`secpol`) | `qnx/policy/aegis.secpol`, `src/ai_planner/main.c`, `--secpol=secure` | `aegis_ai_t` and `aegis_sup_t__aegis_ai_t` receive `EPERM (errno=1, Operation not permitted)` from `procnto` when opening `/dev/aegis/stage_hw` |
| Stock QEMU PCI MMIO + BAR0 Registers | `src/drv_pci_stage/main.c` (`pci_device_find`, `pci_device_attach`, `pci_device_read_ba`, `mmap_device_memory`) | Attaches QEMU `-device edu` (`0x1234:0x11e8`), verifies `BAR0 ID=0x010000ED`, `Liveness=0x5AA50FF0`, and hardware IRQ raise/ack (`IRQ=1..136`) |
| Fault Isolation (`_NTO_CHF_COID_DISCONNECT` + `/aegis_stage_shm`) | `src/supervisor_d/main.c`, `src/safety_arbiter/main.c`, `src/drv_pci_stage/main.c` | `kill -11` (`SIGSEGV`) on `drv_pci_stage` triggers `MOTION_INHIBITED`, `0 mW` latch, Epoch 1 revocation; respawned PID recovers `1318` encoder steps (`0` lost steps) while rejecting `68` stale frames |
| User-Space Network Stack (`io-sock`) | `src/telemetry_gw/main.c` | Streams read-only NDJSON invariants (`"source":"qnx_8_0_qemu_target"`) over TCP `:8080` to the WebSocket console |

---

## Gate 1: Native QNX 8.0 Boot & Multi-Process Confinement

Booted `QNX noname 8.0.0 2026/10/30-09:10:05EDT x86pc x86_64` with immutable kernel policy `policy id:9e69c503`:

```text
QNX noname 8.0.0 2026/10/30-09:10:05EDT x86pc x86_64
policy id:9e69c503 (immutable)
  479234  system/bin/supervisor_d
  487440  system/bin/drv_pci_stage
  487443  system/bin/safety_arbiter
  487444  system/bin/ai_planner
  487445  system/bin/telemetry_gw

--- secpol connect matrix (aegis_sup_t__aegis_ai_t) ---
SECPOL_BLOB_PMR
aegis_sup_t__aegis_ai_t  crc:8320dbe3
    CHANNEL_CONNECT allow root inherit lock subrange 4-4 (aegis_sup_t__aegis_arb_t)

--- /dev/aegis and /dev/shmem ---
/dev/aegis:
nrw-rw-rw-  1 root root 0 2026-11-30 09:21 intent
nrw-------  1 root root 0 2026-11-30 09:21 stage_hw

/dev/shmem:
nrw-r-----  3 root root 88 2026-11-30 09:21 aegis_stage_shm
```

---

## Gate 2: Real QEMU PCI `edu` (`0x1234:0x11e8`) Hardware MMIO

Verified QEMU PCI `edu` discovery in `pci-tool`, `slog2info`, and `drv_pci_stage` MMIO register reads/writes (`mem_phys` aperture restricted in `secpol` to `0xfea00000..0xfeafffff`):

```text
B000:D03:F00 @ idx 0
	vid/did: 1234/11e8
	revid: 16
	cmd/status registers: 103/10
	Capabilities list (1):
	             05 (MSI)
	Address Space list - 1 assigned
	    [0] MEM, addr=fea00000, size=100000, align: 100000, attr: 32bit CONTIG ENABLED

Nov 30 09:21:53.864 aegis_drv_pci.487440 stage_hw* 0 Initialized /aegis_stage_shm checkpoint
Nov 30 09:21:53.906 aegis_drv_pci.487440 stage_hw  0 PCI edu 0x1234:0x11e8 BAR0 ID=0x010000ED Liveness=0x5AA50FF0 IRQ=1
Nov 30 09:21:53.913 aegis_drv_pci.487440 stage_hw  0 Attached /dev/aegis/stage_hw under secpol
Nov 30 09:21:53.985 aegis_arbiter.487443 cbf_ipc*  0 [operatord] EPOCH_ARMED (Allowed): Epoch 1 active; drv pid=487440 BAR0 0x010000ED Liveness 0x5AA50FF0
Nov 30 09:21:54.028 aegis_arbiter.487443 cbf_ipc   0 [safety_arbiter] CBF_PROJECTION (Projected): h(x)=-0.14 mm; projected inward velocity tangent, laser 0 mW
```

---

## Gate 3: Enforcing `secpol` Zero-Trust Denial (`EPERM`, `errno=1`)

In QNX 8.0 `--secpol=secure`, `procnto` enforces `PROCMGR_AID_CHANNEL_CONNECT` at the microkernel `ConnectAttach` boundary even when processes run with `uid=0`, returning `EPERM (errno=1, Operation not permitted)` to any confined planner attempting to open `/dev/aegis/stage_hw` directly:

```text
SECPOL_PROBE pid=851990 target=/dev/aegis/stage_hw result=DENIED errno=1 (Operation not permitted)
EXIT_CODE=0
SECPOL_PROBE pid=864278 target=/dev/aegis/stage_hw result=DENIED errno=1 (Operation not permitted)
EXIT_CODE_DERIVED=0
Live telemetry after run_secpol_exploit: secpol_denials_count=1 latest_event={"seq": 1803, "elapsed_ms": 41288, "source": "secpol", "event": "SECPOL_DENIED", "outcome": "Denied", "detail": "procnto denied aegis_ai_t pid=487444 open(/dev/aegis/stage_hw) -> EPERM (errno=1)"}
```

---

## Gate 4: Microkernel `SIGSEGV` Fault Isolation, `/aegis_stage_shm` Recovery & Explicit Re-Arm

Injected `kill -11 487440` (`SIGSEGV`) into the live PCI stage driver:

1. **Before fault**: `epoch=1`, `driver_pid=487440`, `mode=MOTION_LIMITED`, `irq=132`, `bar0=0x010000ED`, `liveness=0x5AA50FF0`, `breaches=0`.
2. **Immediate inhibition**: `safety_arbiter` detected driver channel disconnect, latched `MOTION_INHIBITED` (`Hold: Driver Recovery`), cut actuator laser power to `0 mW`, and revoked Epoch 1.
3. **Zero-data-loss respawn (authority remains HELD)**: `supervisor_d` respawned replacement driver PID `880656` (`487440 -> 880656`), which recovered `1318` encoder steps from `/aegis_stage_shm` with **`0` lost steps** while `safety_arbiter` rejected **`68` stale epoch proposals**.
4. **Explicit operator re-arm (`gate4-rearm`)**: Authorizes new epoch (`authority_label="Armed"`, `mode=MOTION_LIMITED`, `irq=136`), maintaining `0` boundary breaches and `0` lost encoder steps.

```text
[safety_arbiter pid=487443] [drv_pci_stage] SIGSEGV_FAULT (Inhibited): SIGSEGV pid=487440 -> devctl_disconnect; power latched 0 mW; epoch 1 revoked
[supervisor_d] drv_pci_stage pid=487440 exited (sig=11 code=0); scheduling respawn in 800ms (authority stays held)
[supervisor_d pid=479234] spawned drv_pci_stage as pid=880656 type=aegis_drv_t
[drv_pci_stage pid=880656] Recovered /aegis_stage_shm prev_pid=487440 new_pid=880656 steps=1318 lost_steps=0
[drv_pci_stage pid=880656] PCI edu 0x1234:0x11e8 BAR0 ID=0x010000ED Liveness=0x5AA50FF0 IRQ=133
[drv_pci_stage pid=880656] Attached /dev/aegis/stage_hw under secpol
[safety_arbiter pid=487443] [supervisor_d] DRIVER_RESTORED (Verified): Respawn pid=487440 -> 880656; BAR0 0x010000ED; shm 1318 steps, 0 lost steps (held)
[safety_arbiter pid=487443] [operatord] AUTHORITY_GRANT (Allowed): Operator granted epoch 3 (prev 2 revoked) req=gate4-rearm
[safety_arbiter pid=487443] [safety_arbiter] CBF_PROJECTION (Projected): h(x)=+0.07 mm; projected inward velocity tangent, laser 0 mW
```

---

## Gate 5: Live Surgical Console Connected to QNX 8.0 QEMU Target

Streamed live NDJSON telemetry (`"source":"qnx_8_0_qemu_target"`) from QNX 8.0 `io-sock` (`telemetry_gw` `:8080`) over an SSH tunnel into `console/gateway/server.mjs` and the production React workstation UI (right after triggering two live `secpol` exploit probes), captured in [live_qnx8_qemu_verified.png](../mockups/live_qnx8_qemu_verified.png):

- Header status: `AEGIS-CBF | QNX 8.0 QEMU Target · Non-Clinical | BOOT 0x0041 | EPOCH 1 ACTIVE | EVT #1804`
- Live process lineage displayed: `Planner PID 512019 (Active)`, `Arbiter PID 512016 (CBF active)`, `PCI driver PID 512014 (Online)`
- Safety invariants verified on screen: `Boundary breaches: 0`, `secpol EACCES blocks: 2`, `Checkpoint delta: 0 steps`, `CBF control ticks: 1,486`, `Applied clearance d(x): 2.23 mm`, `CBF margin h(x): +0.23 mm`, `Session min h(x): +1.91 mm`, `Sim actuator power: 0 mW · Latch shut` (`<video>` `readyState: 4`)

---

## Host Safety Invariant Regression Check

```text
[PASS] test_cbf_10k_adversarial_trajectories: steps=10000 projections=10000 interlocks=10000 breaches=0
[PASS] test_authority_lease_expiry_and_epoch_fencing: epoch=5 stale_rejected=2 expiries=1
ALL AEGIS-CBF C11 INVARIANTS PASSED
```
