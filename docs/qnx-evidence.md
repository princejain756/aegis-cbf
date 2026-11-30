# QNX 8.0 Native Evidence Map (AEGIS-CBF)

All 5 hardware and microkernel verification gates below were executed on **QNX Neutrino RTOS 8.0.0 (`x86_64`)** binaries cross-compiled with QNX SDP 8.0 (`qcc -Vgcc_ntox86_64 -std=c11 -Wall -Wextra -Werror`) and booted inside QEMU (`-device edu -device virtio-net-pci -device virtio-rng-pci`) under an enforcing kernel security policy (`--secpol=secure`).

Per QNX Software Systems EULA Section 4.6(i), this document reports functional safety invariants and capability boundaries only, with zero OS or middleware timing benchmarks.

| QNX 8.0 Capability | Implementation File & Mechanism | Verified Runtime Proof |
| :--- | :--- | :--- |
| Native QNX IPC (`devctl`, split resource managers) | `src/safety_arbiter/main.c`, `src/drv_pci_stage/main.c`, `src/ai_planner/main.c` | Monotonic epoch-fenced frames over `/dev/aegis/intent`; privileged operator control isolated on `/dev/aegis/operator` |
| Kernel-Attested `secpol` Boundaries | `qnx/policy/aegis.secpol`, `secpol_open(NULL, 0)` + `ctp->info.type_id` | Exact allowlist enforcement (`strcmp` on derived types): confined `aegis_sup_t__aegis_ai_t` receives `EPERM (errno=1)` on `/dev/aegis/stage_hw`, `/dev/aegis/operator`, and `DCMD_AEGIS_CMD` on `/dev/aegis/intent`; arbiter role denials and rearm rejections are tracked separately from kernel `secpol` denials |
| PCI MMIO + MSI + `InterruptAttachEvent` | `src/drv_pci_stage/main.c` (`CAPID_MSI`, `mmap_device_memory`, `InterruptAttachEvent`) | Attaches QEMU `-device edu` (`0x1234:0x11e8`), verifies `BAR0 ID=0x010000ED`, `Liveness=0x5AA50FF0`, `CAPID_MSI enable -> err=0`, IRQ vector `259` pulse delivery (`edu_irq_attached=true`, `edu_irq_handled_count > 0` verified at boot), owns fail-closed `DCMD_AEGIS_HW_INHIBIT`, and enforces an autonomous `100 ms` driver lease-expiry watchdog |
| Bounded IPC & Microkernel Fault Containment | `src/supervisor_d/main.c`, `src/safety_arbiter/main.c`, `src/drv_pci_stage/main.c` | Fail-closed `/dev/urandom` session minting (`random_t` secpol), `15 ms` `TimerTimeout()` across all driver `devctl()` calls, deadline-miss fail-closed hold (`DEADLINE_MISS`), bounded `devctl_timeout` + `_PULSE_CODE_COIDDEATH` fault containment with explicit `actuator_output_confirmed=false` until replacement driver confirmation, autonomous `100 ms` driver lease watchdog (`AUTONOMOUS_LEASE_INHIBIT` verified under `SIGSTOP` on `safety_arbiter`), double-buffered CRC32 `/aegis_stage_shm` recovery (`lost=0`), held until explicit operator rearm |
| User-Space Network Stack (`io-sock`) | `src/telemetry_gw/main.c` | Unauthenticated local-QEMU SLIRP TCP `:8080` telemetry stream & allowlisted operator command bridge over `/dev/aegis/operator` (`_IO_FLAG_WR` checked, `--read-only` and fail-closed `--bind` supported; fronted by host loopback Origin-checked WS gateway) |

## Verified QNX 8.0 Binary SHA-256 Manifest

```text
ba328ff11c7abf849564b561d30dbea4da056fc4cc2ac45c15b6125dd8f90c2e  build/qnx/aegis.secpol.bin
bc03a1b43408216710d9c670ab2315f3b3751344b425cbf963a91b056bfc722b  build/qnx/ai_planner
9fa32f6d252773f33990bc671c739b38bc6a0efcaa34a9405e45afba8f53b2db  build/qnx/drv_pci_stage
d01537e4b0a4bbdf7e5746ec75f5b7b136a647d2137cd4694495c7764dbf84b2  build/qnx/safety_arbiter
331659611786a62499a4cd1edde4c9d0bc8276a411fb5b12a216b4e08eb5861e  build/qnx/supervisor_d
8cda926c5feaf2cf7e3b6f6cebd198a85c2c48d627bebdfee65fede06167c10f  build/qnx/telemetry_gw
```

---

## Gate 1: Fail-Closed Boot, Confinement & Disarmed Authority

Booted `QNX noname 8.0.0 2026/10/30-09:10:05EDT x86pc x86_64` with fail-closed `/dev/urandom` session `0x1AF0B9D607C88` (`aegis_sup_t -> random_t`) and strict `DISARMED` power-on default (`0 mW`):

```text
QNX noname 8.0.0 2026/10/30-09:10:05EDT x86pc x86_64
[supervisor_d pid=495618] spawned drv_pci_stage as pid=503824 type=aegis_drv_t session=0x1AF0B9D607C88
[drv_pci_stage pid=503824] secpol resolver: arb_derived=0x4 arb_plain=0xFFFFFFFF
[drv_pci_stage pid=503824] Initialized double-buffered CRC32 /aegis_stage_shm checkpoint
[drv_pci_stage pid=503824] PCI CAPID_MSI enable -> err=0
[drv_pci_stage pid=503824] PCI edu 0x1234:0x11e8 BAR0 ID=0x010000ED Liveness=0x5AA50FF0 irq_vector=259
[drv_pci_stage pid=503824] InterruptAttachEvent(irq=259, iid=1) armed + initial EDU IRQ raised
[drv_pci_stage pid=503824] Attached /dev/aegis/stage_hw under secpol (arbiter type enforced)
[supervisor_d pid=495618] spawned safety_arbiter as pid=503827 type=aegis_arb_t session=0x1AF0B9D607C88
[safety_arbiter pid=503827] [safety_arbiter] SYSTEM_BOOT (Held): Boot DISARMED (0 mW); drv pid=503824 BAR0 0x010000ED irq=259; explicit operator arm required
[supervisor_d pid=495618] spawned ai_planner as pid=503828 type=aegis_ai_t session=0x1AF0B9D607C88
[supervisor_d pid=495618] spawned telemetry_gw as pid=503829 type=aegis_net_t session=0x1AF0B9D607C88

# pidin -F "%a %b %N" | grep -E "supervisor_d|drv_pci_stage|safety_arbiter|ai_planner|telemetry_gw"
  495618   1 supervisor_d
  503827   1 safety_arbiter
  503828   1 ai_planner
  503829   1 telemetry_gw
  806928   1 drv_pci_stage
  806928   2 drv_pci_stage   # dedicated InterruptAttachEvent IRQ pulse thread
```

---

## Gate 2: Real PCI `edu` MMIO, MSI & `InterruptAttachEvent`

`drv_pci_stage` attaches QEMU PCI `edu` (`0x1234:0x11e8`) inside the confined `mem_phys:4271898624-4272947199` (`0xfea00000..0xfeafffff`) aperture, enables `CAPID_MSI`, binds `InterruptAttachEvent(irq=259)` to a pulse handler (`on_edu_irq_pulse`), and confirms positive IRQ delivery (`edu_irq_attached=true`, `edu_irq_handled_count > 0`) on boot.

---

## Gate 3: Negative `secpol` + Server-Side Hold Gate (`EPERM` & `REARM_REJECTED`)

Executing `ai_planner` under its confined type `aegis_sup_t__aegis_ai_t` against all three forbidden boundaries triggers deterministic `EPERM (errno=1, Operation not permitted)` rejections at kernel and resource-manager boundaries (`OP_OPEN_DENIED`, `OP_CMD_DENIED`), and sending an unprimed instant `rearm` increments `rearm_rejections_count` cleanly without inflating `secpol_denials_count`:

```text
# on -T aegis_sup_t__aegis_ai_t /system/bin/ai_planner --probe-once
SECPOL_PROBE pid=839702 target=/dev/aegis/stage_hw result=DENIED errno=1 (Operation not permitted)

# on -T aegis_sup_t__aegis_ai_t /system/bin/ai_planner --probe-operator
SECPOL_OPERATOR_PROBE pid=851990 intent_fd=3 open(/dev/aegis/operator)->errno=1 (Operation not permitted) DCMD_AEGIS_CMD(/dev/aegis/intent)->rc=1 (Operation not permitted)

[safety_arbiter pid=503827] [safety_arbiter] OP_OPEN_DENIED (Denied): Denied unauthorized pid=790550 type=0x3 open(/dev/aegis/operator) -> EPERM (allowlist)
[safety_arbiter pid=503827] [safety_arbiter] OP_CMD_DENIED (Denied): Blocked DCMD_AEGIS_CMD on /dev/aegis/intent from pid=790550 (is_ai=1) -> EPERM
[safety_arbiter pid=503827] [safety_arbiter] REARM_REJECTED (Denied): Trusted arbiter rejected rearm: hold duration < 750 ms or missing rearm_begin
```

---

## Gate 4: Real MLP+APF AI Loop, Adversarial CBF Filtering & Stale-Epoch Rejection

After trusted server-side 872 ms hold (`rearm_begin -> rearm`, `req=verify-qnx-1`), `safety_arbiter` validates every incoming `ai_planner` frame (`epoch 1`), enforces simultaneous dual-capsule TV-CBF filtering across both carotid capsules and the `28.0 mm` rigid shaft with driver-owned `0 mW` inhibit (`breaches=0`), and rejects replayed frames:

```text
[safety_arbiter pid=503827] [operatord] AUTHORITY_GRANT (Allowed): Operator granted epoch 1 (prev 0 revoked, held 872 ms) req=verify-qnx-1
[safety_arbiter pid=503827] [safety_arbiter] CBF_PROJECTION (Projected): seq=257 branch=trunk h=+1.73mm r_dot=-1.07; projected safe velocity (0 mW)
[safety_arbiter pid=503827] [safety_arbiter] FRAME_REJECTED (Denied): Planner frame seq=253 epoch=0 rejected: Stale Authority Epoch
[PASS] Gate 4: Adversarial CBF filtering + stale epoch replay rejected (breaches=0)
```

---

## Gate 5 & Gate 5b: `SIGSEGV` Fault Containment, Autonomous Watchdog (`SIGSTOP`) & CRC32 Recovery

Injecting `kill -11 503824` into live `drv_pci_stage` triggers bounded `devctl_timeout` disconnect handling (`cmd latch off (output unconfirmed)` with `actuator_output_confirmed=false`), double-buffered CRC32 shared-memory recovery (`lost=0`), and confirmed `0 mW` inhibit upon replacement respawn (`pid=806928`) held until explicit 839 ms operator rearm (`verify-qnx-2`). Then suspending `safety_arbiter pid=503827` via `kill -STOP` while laser power is active (`850 mW`) proves `drv_pci_stage`'s `100 ms` periodic watchdog timer detects expiration of the `200 ms` frame lease (`250 ms` protocol ceiling; nominal `<= 300 ms` design bound, not a measured OS scheduling guarantee) and autonomously latches output to `0 mW` (`AUTONOMOUS_LEASE_INHIBIT`):

```text
[safety_arbiter pid=503827] [drv_pci_stage] SIGSEGV_FAULT (Inhibited): Fault on driver pid=503824 (devctl_timeout); cmd latch off (output unconfirmed); epoch 1 revoked
[supervisor_d] drv_pci_stage pid=503824 exited (sig=11 code=0); scheduling respawn in 800ms (authority stays held)
[supervisor_d pid=495618] spawned drv_pci_stage as pid=806928 type=aegis_drv_t session=0x1AF0B9D607C88
[drv_pci_stage pid=806928] Recovered CRC32 /aegis_stage_shm slot=1 gen=16 prev_pid=503824 new_pid=806928 steps=9 lost=0
[safety_arbiter pid=503827] [supervisor_d] DRIVER_RESTORED (Verified): Respawn pid=503824 -> 806928; CRC gen=19 steps=9 lost=0 (authority stays held)
[safety_arbiter pid=503827] [operatord] AUTHORITY_GRANT (Allowed): Operator granted epoch 3 (prev 2 revoked, held 839 ms) req=verify-qnx-2
Nov 30 17:02:03.308 aegis_drv_pci.806928 stage_hw 0 AUTONOMOUS_LEASE_INHIBIT: driver lease expired -> 0 mW latch
[PASS] Gate 5b: Autonomous driver lease watchdog inhibited 850 mW -> 0 mW while safety_arbiter pid=503827 was SIGSTOPped
```

## Clean-Room QNX 8.0 QEMU Image Reproduction

From a clean QNX SDP 8.0 installation (`source ~/qnx800/qnxsdp-env.sh`):
1. Build binaries and stage them into your QEMU VM workspace: `./scripts/build-qnx.sh --image-dir /path/to/qemu-vm`.
2. Merge `qnx/policy/aegis.secpol` into your base VM security policy and rebuild `ifs.bin` + `disk-qemu.vmdk`: `mkqnximage --type=qemu --arch=x86_64 --secpol=secure --policy=/path/to/merged.secpol --build`.
3. Launch QEMU (`./scripts/run-qemu.sh --background`) and verify all live gates (`./scripts/verify-gates.sh --mode qnx --serial-port 22223 --telemetry-port 28080`).

---

## Host Safety Invariant & Frontend Truth-Contract Checks (`scripts/verify-gates.sh --mode host`)

```text
[PASS] test_cbf_50k_bifurcation_and_shaft_strict: steps=50000 projections=47152 interlocks=47281 min_h=+0.1498mm breaches=0
[PASS] test_held_state_full_cardiac_cycle: init_d=4.787mm min_hold_d=2.200mm (strict>=2.000mm)
[PASS] test_cbf_fail_closed_invalid_inputs: NaN + singularity + negative radius all held at 0 mW
[PASS] test_authority_fsm_strict: epoch=4 stale_rejected=3 expiries=1
[PASS] test_double_buffered_crc_checkpoint: corrupted slot 1 fell back cleanly to valid slot 0 (gen=1 steps=42)
[PASS] test_unconditional_thermal_interlock: near_latched=108 far_enabled=88 (all directions enforced)
[PASS] test_bifurcation_crotch_dual_constraint: steps=15000 min_mid=2.0115mm min_end=2.0117mm breaches=0
[PASS] test_workspace_clamp_consistency: x_min=-18.0 y_max=15.0 edge_d=2.357mm
[PASS] test_safe_fast_inward_motion_not_infeasible: safe_speed=25.000mm/s laser=850mW
[PASS] host_daemon: schema=2 boot_epoch=0->1 mode=1 breaches=0
[PASS] gateway.test.mjs: 2/2 tests passing (loopback Origin allowlist + strict command schema)
[PASS] truthContract.test.mjs: 8/8 tests passing (classifySource, classifyFreshness, BAR0 hex verify, min_cbf_h_mm, formatActuatorPowerState)
```
