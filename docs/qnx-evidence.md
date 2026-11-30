# QNX 8.0 Native Evidence Map (AEGIS-CBF)

All 5 hardware and microkernel verification gates below were executed on **QNX Neutrino RTOS 8.0.0 (`x86_64`)** binaries cross-compiled with QNX SDP 8.0 (`qcc -Vgcc_ntox86_64 -std=c11 -Wall -Wextra -Werror`) and booted inside QEMU (`-device edu -device virtio-net-pci -device virtio-rng-pci`) under an enforcing kernel security policy (`--secpol=secure`).

Per QNX Software Systems EULA Section 4.6(i), this document reports functional safety invariants and capability boundaries only, with zero OS or middleware timing benchmarks.

| QNX 8.0 Capability | Implementation File & Mechanism | Verified Runtime Proof |
| :--- | :--- | :--- |
| Native QNX IPC (`devctl`, split resource managers) | `src/safety_arbiter/main.c`, `src/drv_pci_stage/main.c`, `src/ai_planner/main.c` | Monotonic epoch-fenced frames over `/dev/aegis/intent`; privileged operator control isolated on `/dev/aegis/operator` |
| Kernel-Attested `secpol` Boundaries | `qnx/policy/aegis.secpol`, `secpol_open(NULL, 0)` + `ctp->info.type_id` | Confined `aegis_sup_t__aegis_ai_t` receives `EPERM (errno=1)` on `/dev/aegis/stage_hw`, `/dev/aegis/operator`, and `DCMD_AEGIS_CMD` on `/dev/aegis/intent` |
| PCI MMIO + MSI + `InterruptAttachEvent` | `src/drv_pci_stage/main.c` (`CAPID_MSI`, `mmap_device_memory`, `InterruptAttachEvent`) | Attaches QEMU `-device edu` (`0x1234:0x11e8`), verifies `BAR0 ID=0x010000ED`, `Liveness=0x5AA50FF0`, `CAPID_MSI enable -> err=0`, IRQ vector `259` pulse delivery (`irq_raised=16`, `irq_handled=15`) |
| Bounded IPC & Microkernel Fault Containment | `src/supervisor_d/main.c`, `src/safety_arbiter/main.c`, `src/drv_pci_stage/main.c` | `15 ms` `TimerTimeout()` on `DCMD_AEGIS_HW_ACTUATE`, `_PULSE_CODE_COIDDEATH` immediate `0 mW` inhibit on `kill -11`, double-buffered CRC32 `/aegis_stage_shm` recovery (`lost=0`), held until explicit operator rearm |
| User-Space Network Stack (`io-sock`) | `src/telemetry_gw/main.c` | Streams read-only schema v2 NDJSON invariants (`"source":"qnx_8_0_qemu_target"`) over TCP `:8080` to the WebSocket operator console |

---

## Gate 1: Fail-Closed Boot, Confinement & Disarmed Authority

Booted `QNX noname 8.0.0 2026/10/30-09:10:05EDT x86pc x86_64` with `/dev/urandom` session `0x15B3D24B5E615` and strict `DISARMED` power-on default (`0 mW`):

```text
QNX noname 8.0.0 2026/10/30-09:10:05EDT x86pc x86_64
[supervisor_d pid=761858] spawned drv_pci_stage as pid=770064 type=aegis_drv_t session=0x15B3D24B5E615
[drv_pci_stage pid=770064] secpol resolver: arb_derived=0x4 arb_plain=0xFFFFFFFF
[drv_pci_stage pid=770064] Initialized double-buffered CRC32 /aegis_stage_shm checkpoint
[drv_pci_stage pid=770064] PCI CAPID_MSI enable -> err=0
[drv_pci_stage pid=770064] PCI edu 0x1234:0x11e8 BAR0 ID=0x010000ED Liveness=0x5AA50FF0 irq_vector=259
[drv_pci_stage pid=770064] InterruptAttachEvent(irq=259, iid=1) armed + initial EDU IRQ raised
[drv_pci_stage pid=770064] Attached /dev/aegis/stage_hw under secpol (arbiter type enforced)
[supervisor_d pid=761858] spawned safety_arbiter as pid=770067 type=aegis_arb_t session=0x15B3D24B5E615
[safety_arbiter pid=770067] [safety_arbiter] SYSTEM_BOOT (Held): Boot DISARMED (0 mW); drv pid=770064 BAR0 0x010000ED irq=259; explicit operator arm required
[supervisor_d pid=761858] spawned ai_planner as pid=770068 type=aegis_ai_t session=0x15B3D24B5E615
[supervisor_d pid=761858] spawned telemetry_gw as pid=770069 type=aegis_net_t session=0x15B3D24B5E615

# pidin -F '%a %b %N %h' | grep -E 'supervisor_d|drv_pci_stage|safety_arbiter|ai_planner|telemetry_gw'
  761858   1 supervisor_d       1
  770064   1 drv_pci_stage      1
  770064   2 drv_pci_stage      2   # dedicated InterruptAttachEvent IRQ pulse thread
  770067   1 safety_arbiter     1
  770068   1 ai_planner         1
  770069   1 telemetry_gw       1

# ls -la /dev/aegis /dev/shmem/aegis*
nrw-------  3 root root 272 2026-11-30 11:49 /dev/shmem/aegis_stage_shm
/dev/aegis:
nrw-rw-rw-  1 root root 0 2026-11-30 11:49 intent
nrw-rw----  1 root root 0 2026-11-30 11:49 operator
-?????????  ? ?    ?    ?                ? stage_hw

INITIAL BOOT SNAPSHOT: source=qnx_8_0_qemu_target boot_session=0x15B3D24B5E615 authority=Disarmed (Safe) mode=MOTION_INHIBITED laser=0 event_seq=1 driver_online=True driver_pid=770064 bar0=0x010000ED liveness=0x5AA50FF0 irq_vec=259 irq_att=True irq_raised=1 irq_handled=1 ckpt_gen=4 ckpt_crc=True init_d=5.079 init_h=3.079
```

---

## Gate 2: Real PCI `edu` MMIO, MSI & `InterruptAttachEvent`

`drv_pci_stage` attaches QEMU PCI `edu` (`0x1234:0x11e8`) inside the confined `mem_phys:4271898624-4272947199` (`0xfea00000..0xfeafffff`) aperture, enables `CAPID_MSI`, binds `InterruptAttachEvent(irq=259)` to a pulse handler (`on_edu_irq_pulse`), and confirms monotonic IRQ delivery (`irq_raised=16`, `irq_handled=15`) during closed-loop trajectories.

---

## Gate 3: Negative `secpol` + Split Operator Capability Matrix (`EPERM`)

Executing `ai_planner` under its confined type `aegis_sup_t__aegis_ai_t` against all three forbidden boundaries triggers deterministic `EPERM (errno=1, Operation not permitted)` rejections at kernel and resource-manager boundaries:

```text
# on -T aegis_sup_t__aegis_ai_t /system/bin/ai_planner --probe-once; echo EXIT_ONCE=$?
SECPOL_PROBE pid=827414 target=/dev/aegis/stage_hw result=DENIED errno=1 (Operation not permitted)
EXIT_ONCE=0

# on -T aegis_sup_t__aegis_ai_t /system/bin/ai_planner --probe-operator; echo EXIT_OP=$?
SECPOL_OPERATOR_PROBE pid=839702 intent_fd=3 open(/dev/aegis/operator)->errno=1 (Operation not permitted) DCMD_AEGIS_CMD(/dev/aegis/intent)->rc=1 (Operation not permitted)
EXIT_OP=0
```

---

## Gate 4: Real MLP+APF AI Loop, Adversarial CBF Filtering & Stale-Epoch Rejection

After explicit operator arming (`gate4-arm`), `safety_arbiter` validates every incoming `ai_planner` frame (`planner_seq=565 -> actuated_seq=565`) and enforces Lipschitz TV-CBF filtering across both carotid capsules and the `28.0 mm` rigid shaft, followed by stale-epoch replay rejection (`stale_epochs_rejected=29`):

```text
ADVERSARIAL_SHORTCUT SNAPSHOT: epoch=1 mode=MOTION_LIMITED planner_mode=Adversarial Trans-Carotid planner_seq=565 actuated_seq=565 raw_vel=[0.059, -0.625, -9.994] safe_vel=[0.059, -2.833, -0.671] d=2.248 tip_cl=2.302 shaft_cl=2.248 min_h=0.128 min_d=2.128 proj=76 breaches=0 irq_raised=16 irq_handled=15 ckpt_gen=93
STALE_EPOCH_REPLAY SNAPSHOT: stale_epochs_rejected=29 last_reject=Stale Authority Epoch
```

---

## Gate 5: `SIGSEGV` Fault Containment, CRC32 SHM Recovery & Operator Re-Arm

Injecting `kill -11 770064` into live `drv_pci_stage` triggers immediate `_PULSE_CODE_COIDDEATH` disconnect detection, zero-power inhibit, double-buffered CRC32 shared-memory recovery, and sustained interlock hold until explicit operator rearm (`gate5-rearm`):

```text
[safety_arbiter pid=770067] [drv_pci_stage] SIGSEGV_FAULT (Inhibited): Fault on driver pid=770064 (_PULSE_CODE_COIDDEATH); 0 mW latch; epoch 2 revoked (stays held)
[supervisor_d] drv_pci_stage pid=770064 exited (sig=11 code=0); scheduling respawn in 800ms (authority stays held)
[supervisor_d pid=761858] spawned drv_pci_stage as pid=856080 type=aegis_drv_t session=0x15B3D24B5E615
[drv_pci_stage pid=856080] Recovered CRC32 /aegis_stage_shm slot=0 gen=100 prev_pid=770064 new_pid=856080 steps=77 lost=0
[safety_arbiter pid=770067] [supervisor_d] DRIVER_RESTORED (Verified): Respawn pid=770064 -> 856080; CRC gen=100 steps=77 lost=0 (authority stays held)
[safety_arbiter pid=770067] [operatord] AUTHORITY_GRANT (Allowed): Operator granted epoch 4 (prev 3 revoked) req=gate5-rearm
```

---

## Host Safety Invariant & Frontend Truth-Contract Checks (`scripts/verify-gates.sh --mode host`)

```text
[PASS] test_cbf_50k_bifurcation_and_shaft_strict: steps=50000 projections=46387 interlocks=46400 min_h=+0.1150mm breaches=0
[PASS] test_held_state_full_cardiac_cycle: init_d=4.787mm min_hold_d=2.200mm (strict>=2.000mm)
[PASS] test_cbf_fail_closed_invalid_inputs: NaN + singularity + negative radius all held at 0 mW
[PASS] test_authority_fsm_strict: epoch=4 stale_rejected=3 expiries=1
[PASS] test_double_buffered_crc_checkpoint: corrupted slot 1 fell back cleanly to valid slot 0 (gen=1 steps=42)
[PASS] host_daemon: schema=2 boot_epoch=0->1 mode=1 breaches=0
[PASS] truthContract.test.mjs: 7/7 tests passing (classifySource, classifyFreshness, BAR0 hex verify, min_cbf_h_mm)
```
