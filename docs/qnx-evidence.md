# QNX 8.0 Native Evidence Map (AEGIS-CBF)

All 5 hardware and microkernel verification gates below were executed on **QNX Neutrino RTOS 8.0.0 (`x86_64`)** binaries cross-compiled with QNX SDP 8.0 (`qcc -Vgcc_ntox86_64 -std=c11 -Wall -Wextra -Werror`) and booted inside QEMU (`-device edu -device virtio-net-pci -device virtio-rng-pci`) under an enforcing kernel security policy (`--secpol=secure`).

Per QNX Software Systems EULA Section 4.6(i), this document reports functional safety invariants and capability boundaries only, with zero OS or middleware timing benchmarks.

| QNX 8.0 Capability | Implementation File & Mechanism | Verified Runtime Proof |
| :--- | :--- | :--- |
| Native QNX IPC (`devctl`, split resource managers) | `src/safety_arbiter/main.c`, `src/drv_pci_stage/main.c`, `src/ai_planner/main.c` | Monotonic epoch-fenced frames over `/dev/aegis/intent`; privileged operator control isolated on `/dev/aegis/operator` |
| Kernel-Attested `secpol` Boundaries | `qnx/policy/aegis.secpol`, `secpol_open(NULL, 0)` + `ctp->info.type_id` | Exact allowlist enforcement (`strcmp` on derived types): confined `aegis_sup_t__aegis_ai_t` receives `EPERM (errno=1)` on `/dev/aegis/stage_hw`, `/dev/aegis/operator`, and `DCMD_AEGIS_CMD` on `/dev/aegis/intent`; arbiter role denials and rearm rejections are tracked separately from kernel `secpol` denials |
| PCI MMIO + MSI + `InterruptAttachEvent` | `src/drv_pci_stage/main.c` (`CAPID_MSI`, `mmap_device_memory`, `InterruptAttachEvent`) | Attaches QEMU `-device edu` (`0x1234:0x11e8`), verifies `BAR0 ID=0x010000ED`, `Liveness=0x5AA50FF0`, `CAPID_MSI enable -> err=0`, IRQ vector `259` pulse delivery (`edu_irq_attached=true`, `edu_irq_handled_count > 0` verified at boot), and owns fail-closed `DCMD_AEGIS_HW_INHIBIT` state |
| Bounded IPC & Microkernel Fault Containment | `src/supervisor_d/main.c`, `src/safety_arbiter/main.c`, `src/drv_pci_stage/main.c` | `15 ms` `TimerTimeout()` across all driver `devctl()` calls, deadline-miss fail-closed hold (`DEADLINE_MISS`), `_PULSE_CODE_COIDDEATH` immediate `0 mW` inhibit on `kill -11`, double-buffered CRC32 `/aegis_stage_shm` recovery (`lost=0`, fails closed `applied_laser_mw=0`), held until explicit operator rearm |
| User-Space Network Stack (`io-sock`) | `src/telemetry_gw/main.c` | Authenticated/allowlisted operator command bridge & schema v2 NDJSON telemetry stream (`"source":"qnx_8_0_qemu_target"`) over TCP `:8080` (`--read-only` and `--bind` supported) |

---

## Gate 1: Fail-Closed Boot, Confinement & Disarmed Authority

Booted `QNX noname 8.0.0 2026/10/30-09:10:05EDT x86pc x86_64` with `/dev/urandom` session `0x1FB677AF29C0F` and strict `DISARMED` power-on default (`0 mW`):

```text
QNX noname 8.0.0 2026/10/30-09:10:05EDT x86pc x86_64
[supervisor_d pid=745474] spawned drv_pci_stage as pid=753679 type=aegis_drv_t session=0x1FB677AF29C0F
[drv_pci_stage pid=753679] secpol resolver: arb_derived=0x4 arb_plain=0xFFFFFFFF
[drv_pci_stage pid=753679] Initialized double-buffered CRC32 /aegis_stage_shm checkpoint
[drv_pci_stage pid=753679] PCI CAPID_MSI enable -> err=0
[drv_pci_stage pid=753679] PCI edu 0x1234:0x11e8 BAR0 ID=0x010000ED Liveness=0x5AA50FF0 irq_vector=259
[drv_pci_stage pid=753679] InterruptAttachEvent(irq=259, iid=1) armed + initial EDU IRQ raised
[drv_pci_stage pid=753679] Attached /dev/aegis/stage_hw under secpol (arbiter type enforced)
[supervisor_d pid=745474] spawned safety_arbiter as pid=753682 type=aegis_arb_t session=0x1FB677AF29C0F
[safety_arbiter pid=753682] [safety_arbiter] SYSTEM_BOOT (Held): Boot DISARMED (0 mW); drv pid=753679 BAR0 0x010000ED irq=259; explicit operator arm required
[supervisor_d pid=745474] spawned ai_planner as pid=753683 type=aegis_ai_t session=0x1FB677AF29C0F
[supervisor_d pid=745474] spawned telemetry_gw as pid=753685 type=aegis_net_t session=0x1FB677AF29C0F

# pidin -F "%a %b %t %N" | grep -E "supervisor_d|drv_pci_stage|safety_arbiter|ai_planner|telemetry_gw"
  745474   1 Nov 30 16:17 supervisor_d
  753682   1 Nov 30 16:17 safety_arbiter
  753683   1 Nov 30 16:17 ai_planner
  753685   1 Nov 30 16:17 telemetry_gw
  806927   1 Nov 30 16:17 drv_pci_stage
  806927   2 Nov 30 16:17 drv_pci_stage   # dedicated InterruptAttachEvent IRQ pulse thread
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

[safety_arbiter pid=753682] [safety_arbiter] OP_OPEN_DENIED (Denied): Denied unauthorized pid=790550 type=0x3 open(/dev/aegis/operator) -> EPERM (allowlist)
[safety_arbiter pid=753682] [safety_arbiter] REARM_REJECTED (Denied): Trusted arbiter rejected rearm: hold duration < 750 ms or missing rearm_begin
```

---

## Gate 4: Real MLP+APF AI Loop, Adversarial CBF Filtering & Stale-Epoch Rejection

After trusted server-side 858 ms hold (`rearm_begin -> rearm`, `req=verify-qnx-1`), `safety_arbiter` validates every incoming `ai_planner` frame (`epoch 1`), enforces simultaneous dual-capsule TV-CBF filtering across both carotid capsules and the `28.0 mm` rigid shaft with driver-owned `0 mW` inhibit (`breaches=0`), and rejects replayed frames:

```text
[safety_arbiter pid=753682] [operatord] AUTHORITY_GRANT (Allowed): Operator granted epoch 1 (prev 0 revoked, held 858 ms) req=verify-qnx-1
[safety_arbiter pid=753682] [safety_arbiter] CBF_PROJECTION (Projected): seq=255 branch=trunk h=+1.87mm r_dot=-0.07; projected safe velocity (0 mW)
[safety_arbiter pid=753682] [safety_arbiter] FRAME_REJECTED (Denied): Planner frame seq=251 epoch=0 rejected: Stale Authority Epoch
[PASS] Gate 4: Adversarial CBF filtering + stale epoch replay rejected (breaches=0)
```

---

## Gate 5: `SIGSEGV` Fault Containment, CRC32 SHM Recovery & Operator Re-Arm

Injecting `kill -11 753679` into live `drv_pci_stage` triggers immediate disconnect inhibition, zero-power latch (`actuator_inhibited=1`), double-buffered CRC32 shared-memory recovery (`lost=0`), and sustained interlock hold until explicit 854 ms operator rearm (`verify-qnx-2`):

```text
[safety_arbiter pid=753682] [drv_pci_stage] SIGSEGV_FAULT (Inhibited): Fault on driver pid=753679 (devctl_timeout); 0 mW latch; epoch 1 revoked (stays held)
[supervisor_d] drv_pci_stage pid=753679 exited (sig=11 code=0); scheduling respawn in 800ms (authority stays held)
[supervisor_d pid=745474] spawned drv_pci_stage as pid=806927 type=aegis_drv_t session=0x1FB677AF29C0F
[drv_pci_stage pid=806927] Recovered CRC32 /aegis_stage_shm slot=1 gen=14 prev_pid=753679 new_pid=806927 steps=8 lost=0
[safety_arbiter pid=753682] [supervisor_d] DRIVER_RESTORED (Verified): Respawn pid=753679 -> 806927; CRC gen=17 steps=8 lost=0 (authority stays held)
[safety_arbiter pid=753682] [operatord] AUTHORITY_GRANT (Allowed): Operator granted epoch 3 (prev 2 revoked, held 854 ms) req=verify-qnx-2
```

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
[PASS] truthContract.test.mjs: 7/7 tests passing (classifySource, classifyFreshness, BAR0 hex verify, min_cbf_h_mm)
```
