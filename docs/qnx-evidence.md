# QNX 8.0 Native Evidence Map (AEGIS-CBF)

All 7 hardware and microkernel verification gates below (Gates 1, 2, 3, 4, 4b, 5, and 5b) were executed on **QNX Neutrino RTOS 8.0.0 (`x86_64`)** binaries cross-compiled with QNX SDP 8.0 (`qcc -Vgcc_ntox86_64 -std=c11 -Wall -Wextra -Werror`) and booted inside QEMU (`-device edu -device virtio-net-pci -device virtio-rng-pci`) under an enforcing kernel security policy (`--secpol=secure`).

Evaluation Scope: Metrics below record application correctness invariants and capability boundaries in a non-commercial QNX 8.0 QEMU (`x86_64`) hackathon environment, with zero QNX OS or middleware latency, jitter, or throughput benchmarks. All runs are functional software demonstrations and do not constitute formal legal certification or clinical validation.

| QNX 8.0 Capability | Implementation File & Mechanism | Verified Runtime Proof |
| :--- | :--- | :--- |
| Native QNX IPC (`devctl`, split resource managers) | `src/safety_arbiter/main.c`, `src/drv_pci_stage/main.c`, `src/ai_planner/main.c` | Monotonic epoch-fenced frames over `/dev/aegis/intent`; privileged operator control isolated on `/dev/aegis/operator` |
| Kernel-Attested `secpol` Boundaries & Privileged RT Priority Partitioning | `qnx/policy/aegis.secpol`, `secpol_open(NULL, 0)` + `ctp->info.type_id` + `PROCMGR_AID_PRIORITY` + `_NTO_CHF_FIXED_PRIORITY` | Exact allowlist enforcement (`strcmp` on derived types) + QNX 8.0 privileged RT band confinement (`drv_pci_stage` `72f` [`priority:64-75`] > `safety_arbiter` `68f` [`priority:64-70`] > unprivileged ceiling `63` > `ai_planner` `10` with zero `priority`/`schedule` rights); confined `aegis_sup_t__aegis_ai_t` receives `EPERM (errno=1)` on `/dev/aegis/stage_hw`, `/dev/aegis/operator`, `DCMD_AEGIS_CMD`, and `SCHED_FIFO:68` escalation (`--probe-priority`); note non-commercial QNX SDP 8.0 omits APS (`sys/sched_aps.h` / `aps`), so determinism isolation uses `secpol` + `_NTO_CHF_FIXED_PRIORITY` |
| PCI MMIO + MSI + `InterruptAttachEvent` | `src/drv_pci_stage/main.c` (`CAPID_MSI`, `mmap_device_memory`, `InterruptAttachEvent`) | Attaches QEMU `-device edu` (`0x1234:0x11e8`), verifies `BAR0 ID=0x010000ED`, `Liveness=0x5AA50FF0`, `CAPID_MSI enable -> err=0`, IRQ vector `259` pulse delivery (`edu_irq_attached=true`, `edu_irq_handled_count > 0` verified at boot), owns fail-closed `DCMD_AEGIS_HW_INHIBIT`, and enforces an autonomous `100 ms` driver lease-expiry watchdog |
| Bounded IPC & Microkernel Fault Containment | `src/supervisor_d/main.c`, `src/safety_arbiter/main.c`, `src/drv_pci_stage/main.c` | Fail-closed `/dev/urandom` session minting (`random_t` secpol), `15 ms` `TimerTimeout()` across all driver `devctl()` calls, deadline-miss fail-closed hold (`DEADLINE_MISS` using monotonic plant origin without slowing vessel timing), isolated planner-freeze `250 ms LEASE_EXPIRED` hold (`Gate 4b`: fresh nominal frame `seq=302` -> OS `SIGSTOP` -> `+216ms` hold across `SIGCONT`), independent driver bounds check (`aegis_validate_actuation_bounds`), bounded `devctl_timeout` + `_PULSE_CODE_COIDDEATH` fault containment with explicit `actuator_output_confirmed=false` until replacement driver confirmation, autonomous `100 ms` driver lease watchdog (`AUTONOMOUS_LEASE_INHIBIT` verified under `SIGSTOP` on `safety_arbiter`), double-buffered CRC32 `/aegis_stage_shm` recovery (`lost=0`), held until explicit operator rearm |
| User-Space Network Stack (`io-sock`) | `src/telemetry_gw/main.c` | Unauthenticated local-QEMU SLIRP TCP `:8080` telemetry stream & allowlisted operator command bridge over `/dev/aegis/operator` (`_IO_FLAG_WR` checked, `--read-only` and fail-closed `--bind` supported; fronted by host loopback Origin-rejecting WS gateway with optional `AEGIS_OPERATOR_TOKEN`) |

## Verified QNX 8.0 Binary & Screenshot SHA-256 Manifest

Full pinned manifest and full raw serial/telemetry transcript live inside the repository:
- Full verbatim QNX 8.0 gate output, `uname -a`, `pidin`, `/tmp/aegis.log`, and `slog2info`: [docs/evidence/native-qnx-gates.txt](evidence/native-qnx-gates.txt)
- Machine-readable binary, IFS image, screenshot, and suite SHA-256 manifest: [docs/evidence/manifest.json](evidence/manifest.json)

```text
331659611786a62499a4cd1edde4c9d0bc8276a411fb5b12a216b4e08eb5861e  build/qnx/supervisor_d
f1f1c18425a8636a4f340bc825c4f9ec230430e87f3cbbf5e30b63bbd24830dc  build/qnx/drv_pci_stage
b0bfe7f3ef4b51f04f0eeeffea25eb8ecc4c35d5a52ceb1cf59ba87e21c4ad60  build/qnx/safety_arbiter
c9e24df8e539cb7238abe6284402555925ef3373584d09df4764edf1055dc811  build/qnx/ai_planner
c29413ed5db28666be63e6ea68982d47b13b56773f25f949ab77741c4b7e8f5c  build/qnx/telemetry_gw
d0b69b97a0a98fdcd5f697311aaf7352d979c2018106d28bd82d9af353d39805  build/qnx/aegis.secpol.bin
182330f902e8501c5f59ec740b96ea61bcf39369cf8f5019a0b8672c0c663030  qemu-vm/output/ifs.bin
7c64601b880ec45742be917ea32f77707ac3ddd59e3dab59909919e30fe81bbc  qemu-vm/output/disk-qemu.vmdk (pre-boot)
d407a5b5e4724fe463c1cd187342d8ba5ea3fae4183320f08607af1b5598c1d4  qemu-vm/output/disk-qemu (pre-boot)
f25af739d2f292b107eaedbda3b80e2df085fbcfa495b9cad0080b985642e3f2  mockups/live_flagship_01_daylight.png
e8176fe6d64e0ebee5b8ce436092cc8d756178eba635b078389e0043240cdedf  mockups/live_flagship_02_dark_fault.png
52ce8864e15b012281140420bba396df8826e110a0191c148e990cb676dfd354  mockups/live_flagship_03_rearm.png
```

---

## Gate 1: Fail-Closed Boot, Confinement & Privileged RT Authority

Booted `QNX noname 8.0.0 2026/10/30-09:10:05EDT x86pc x86_64` with fail-closed `/dev/urandom` session `0x11004581CBD86` (`aegis_sup_t -> random_t`), strict `DISARMED` power-on default (`0 mW`), and fixed-priority QNX privileged RT scheduling (`72f > 68f > 63 > 10`):

```text
QNX noname 8.0.0 2026/10/30-09:10:05EDT x86pc x86_64
[supervisor_d pid=434192] spawned drv_pci_stage as pid=446466 type=aegis_drv_t session=0x11004581CBD86
[drv_pci_stage pid=446466] SCHED_FIFO prio=72 applied (privileged RT band: driver 72 > arbiter 68 > unprivileged 1..63)
[drv_pci_stage pid=446466] secpol resolver: arb_derived=0x4 arb_plain=0xFFFFFFFF
[drv_pci_stage pid=446466] Initialized double-buffered CRC32 /aegis_stage_shm checkpoint
[drv_pci_stage pid=446466] PCI CAPID_MSI enable -> err=0
[drv_pci_stage pid=446466] PCI edu 0x1234:0x11e8 BAR0 ID=0x010000ED Liveness=0x5AA50FF0 irq_vector=259
[drv_pci_stage pid=446466] InterruptAttachEvent(irq=259, iid=1) armed + initial EDU IRQ raised
[drv_pci_stage pid=446466] Attached /dev/aegis/stage_hw under secpol (arbiter type enforced)
[supervisor_d pid=434192] spawned safety_arbiter as pid=446485 type=aegis_arb_t session=0x11004581CBD86
[safety_arbiter pid=446485] [safety_arbiter] SYSTEM_BOOT (Held): Boot DISARMED (0 mW); drv pid=446466 BAR0 0x010000ED irq=259; explicit operator arm required
[supervisor_d pid=434192] spawned ai_planner as pid=462870 type=aegis_ai_t session=0x11004581CBD86
[supervisor_d pid=434192] spawned telemetry_gw as pid=462871 type=aegis_net_t session=0x11004581CBD86

# pidin -F "%a %b %p %H %N" | grep -E "supervisor_d|drv_pci_stage|safety_arbiter|ai_planner|telemetry_gw"
  434192   1  10r                      supervisor_d
  446485   1  68f                      safety_arbiter
  462870   1  10f                      ai_planner
  462871   1  10r                      telemetry_gw
  819202   1  72f                      drv_pci_stage
  819202   2 254i                      drv_pci_stage   # dedicated InterruptAttachEvent IRQ pulse thread
```

---

## Gate 2: Real PCI `edu` MMIO, MSI & `InterruptAttachEvent`

`drv_pci_stage` attaches QEMU PCI `edu` (`0x1234:0x11e8`) inside the confined `mem_phys:4271898624-4272947199` (`0xfea00000..0xfeafffff`) aperture, enables `CAPID_MSI`, binds `InterruptAttachEvent(irq=259)` to a pulse handler (`on_edu_irq_pulse`), and confirms positive IRQ delivery (`edu_irq_attached=true`, `edu_irq_handled_count > 0`) on boot.

---

## Gate 3: Negative `secpol` + Privilege Escalation + Hold Gate (`EPERM` & `REARM_REJECTED`)

Executing `ai_planner` under its confined type `aegis_sup_t__aegis_ai_t` against hardware, operator, and privileged RT scheduling boundaries triggers deterministic `EPERM (errno=1, Operation not permitted)` rejections at kernel and resource-manager boundaries (`OP_OPEN_DENIED`, `OP_CMD_DENIED`), and sending an unprimed instant `rearm` increments `rearm_rejections_count` cleanly without inflating `secpol_denials_count`:

```text
Dec 01 02:06:35.011 [safety_arbiter] OP_OPEN_DENIED (Denied): Denied unauthorized pid=618520 type=0x3 open(/dev/aegis/operator) -> EPERM (allowlist)
Dec 01 02:06:35.012 [safety_arbiter] OP_CMD_DENIED (Denied): Blocked DCMD_AEGIS_CMD on /dev/aegis/intent from pid=618520 (is_ai=1) -> EPERM
Dec 01 02:06:37.551 [safety_arbiter] REARM_REJECTED (Denied): Trusted arbiter rejected rearm: hold duration < 750 ms or missing rearm_begin
```

---

## Gate 4 & Gate 4b: Frame-Bound MLP + QP CBF, Stale-Epoch Replay & Planner-Freeze Lease Hold

After trusted server-side 850 ms hold (`rearm_begin -> rearm`, `req=verify-qnx-1`), `safety_arbiter` tags `CBF_PROJECTION` and `FRAME_REJECTED` events with the processed `motion_frame_t.planner_mode` (`mode=%u`), rejects stale-epoch `mode=3` frames while confirming `last_actuated_seq=298 < 299`, enforces multi-capsule TV-CBF filtering across both carotid capsules and the `28.0 mm` rigid shaft (`breaches=0`), and in Gate 4b establishes a fresh nominal `mode=0` frame (`seq=302`, `lease=197ms`) BEFORE executing an unannounced OS-level `kill -STOP 462870` against `ai_planner`, proving native `250 ms` `LEASE_EXPIRED` hold (`+216ms` delta from pre-`SIGSTOP` baseline, `0 mW` confirmed) remains held across `SIGCONT` until explicit operator re-arm (`verify-qnx-1b`):

```text
Dec 01 02:06:38.659 [operatord] AUTHORITY_GRANT (Allowed): Operator granted epoch 1 (prev 0 revoked, held 850 ms) req=verify-qnx-1
Dec 01 02:06:38.666 [operatord] PLANNER_MODE (Active): AI planner policy switched to Adversarial Trans-Carotid
Dec 01 02:06:38.794 [safety_arbiter] CBF_PROJECTION (Projected): seq=295 mode=1 branch=trunk h=+2.46mm r_dot=+0.25; projected safe velocity (0 mW)
Dec 01 02:06:38.853 [operatord] PLANNER_MODE (Active): AI planner policy switched to Stale-Epoch Replay Attack
Dec 01 02:06:38.902 [safety_arbiter] FRAME_REJECTED (Denied): Planner frame seq=299 mode=3 epoch=0 cur_epoch=1 rejected: Stale Authority Epoch
Dec 01 02:06:38.968 [operatord] PLANNER_MODE (Active): AI planner policy switched to MLP Resection Policy
Dec 01 02:06:39.025 [safety_arbiter] CBF_PROJECTION (Projected): seq=302 mode=0 branch=trunk h=+1.32mm r_dot=+1.02; projected safe velocity (0 mW)
Dec 01 02:06:39.258 [drv_pci_stage] LEASE_EXPIRED (Inhibited): 250 ms lease expired; 0 mW confirmed latch; epoch 1 revoked
[PASS] Gate 4: Mode-1 CBF projection (frame seq=295 mode=1, +1 post-ack projections, breaches=0) + Mode-3 stale replay (rejected seq=299 mode=3 epoch=0 cur_epoch=1, last_actuated_seq=298 < 299, +1 post-ack rejections) verified
[PASS] Gate 4b: Fresh nominal frame (seq=302, lease=197ms) -> OS SIGSTOP (pid=462870, rc=0) -> LEASE_EXPIRED hold (+216ms, epoch 1 revoked, 0 mW confirmed, held across SIGCONT)
```

---

## Gate 5 & Gate 5b: `SIGSEGV` Fault Containment, Autonomous Watchdog (`SIGSTOP`) & CRC32 Recovery

Injecting `kill -11 446466` into live `drv_pci_stage` triggers bounded `devctl_timeout` disconnect handling (`cmd latch off (output unconfirmed)` with `actuator_output_confirmed=false`), double-buffered CRC32 shared-memory recovery (`lost=0`), and confirmed `0 mW` inhibit upon replacement respawn (`pid=819202`) held until explicit 843 ms operator rearm (`verify-qnx-2`). Then suspending `safety_arbiter pid=446485` via `kill -STOP` while laser power is active (`850 mW`) proves `drv_pci_stage`'s `100 ms` periodic watchdog timer detects expiration of the `200 ms` frame lease (`250 ms` protocol ceiling; nominal `<= 300 ms` design bound, not a measured OS scheduling guarantee) and autonomously latches output to `0 mW` (`AUTONOMOUS_LEASE_INHIBIT`):

```text
Dec 01 02:06:41.359 [drv_pci_stage] SIGSEGV_FAULT (Inhibited): Fault on driver pid=446466 (devctl_timeout); cmd latch off (output unconfirmed); epoch 3 revoked
Dec 01 02:06:42.264 aegis_drv_pci.819202 Recovered CRC32 /aegis_stage_shm slot=0 gen=15 prev_pid=446466 new_pid=819202 steps=9 lost=0
Dec 01 02:06:42.330 [supervisor_d] DRIVER_RESTORED (Verified): Respawn pid=446466 -> 819202; CRC gen=18 steps=9 lost=0 (authority stays held)
Dec 01 02:06:43.593 [operatord] AUTHORITY_GRANT (Allowed): Operator granted epoch 5 (prev 4 revoked, held 843 ms) req=verify-qnx-2
Dec 01 02:06:44.705 aegis_drv_pci.819202 stage_hw 0 AUTONOMOUS_LEASE_INHIBIT: driver lease expired -> 0 mW latch
[PASS] Gate 5b: Autonomous driver lease watchdog (drv pid=819202) inhibited 850 mW -> 0 mW while safety_arbiter pid=446485 was SIGSTOPped
```

All three flagship UI screenshots ([`mockups/live_flagship_01_daylight.png`](../mockups/live_flagship_01_daylight.png), [`mockups/live_flagship_02_dark_fault.png`](../mockups/live_flagship_02_dark_fault.png), [`mockups/live_flagship_03_rearm.png`](../mockups/live_flagship_03_rearm.png)) were captured directly over TCP/WebSocket from the booted `qnx_8_0_qemu_target` instance.

## Clean-Room QNX 8.0 QEMU Image Reproduction

From a clean QNX SDP 8.0 installation (`source ~/qnx800/qnxsdp-env.sh`):
1. Build binaries and stage them into your QEMU VM workspace: `./scripts/build-qnx.sh --image-dir /path/to/qemu-vm`.
2. Merge `qnx/policy/aegis.secpol` cleanly with your base QEMU policy and validate via `secpolcompile -m`: `./scripts/merge-secpol.sh --base /path/to/base.secpol --out /path/to/qemu-vm/merged.secpol`.
3. Rebuild `ifs.bin` + `disk-qemu.vmdk`: `(cd /path/to/qemu-vm && mkqnximage --type=qemu --arch=x86_64 --secpol=secure --policy=/path/to/qemu-vm/merged.secpol --build)`.
4. Launch QEMU against the built output directory (`QNX_IMAGE_DIR=/path/to/qemu-vm/output ./scripts/run-qemu.sh --background`) and verify all live gates (`./scripts/verify-gates.sh --mode qnx --serial-port 22223 --telemetry-port 28080`, which polls the serial console until QNX 8.0 confirms readiness).

---

## Host Safety Invariant, Trained MLP OOD Ablation & Frontend Tests (`scripts/verify-gates.sh --mode host`)

```text
[PASS] test_cbf_50k_bifurcation_and_shaft_strict: steps=50000 projections=47148 interlocks=47281 min_h=+0.1636mm breaches=0
[PASS] test_held_state_full_cardiac_cycle: init_d=4.787mm min_hold_d=2.199mm (strict>=2.000mm)
[PASS] test_cbf_fail_closed_invalid_inputs: NaN + singularity + negative radius all held at 0 mW
[PASS] test_authority_fsm_strict: epoch=4 stale_rejected=3 expiries=1
[PASS] test_double_buffered_crc_checkpoint: corrupted slot 1 fell back cleanly to valid slot 0 (gen=1 steps=42)
[PASS] test_unconditional_thermal_interlock: near_latched=108 far_enabled=88 (all directions enforced)
[PASS] test_bifurcation_crotch_dual_constraint: steps=15000 min_mid=2.1292mm min_end=2.0532mm breaches=0
[PASS] test_workspace_clamp_consistency: x_min=-18.0 y_max=15.0 edge_d=2.357mm
[PASS] test_safe_fast_inward_motion_not_infeasible: safe_speed=25.000mm/s laser=850mW
[PASS] test_cbf_exact_2constraint_qp_kkt: nd0=2.2930mm nd1=2.0962mm ndb=2.0962mm l2_proj=13.4671mm/s
[PASS] test_driver_actuation_bounds_defense_in_depth: rejected excessive speed/disp/NaN/dt
[PASS] test_continuous_swept_clearance_dense_audit: total_probes=70400 motion_probes=64000 hold_probes=6400 min_d=2.0323mm breaches=0
OOD_EVAL mixed_episodes=1000 total_steps=50000
UNFILTERED_NEURAL_ONLY episodes=800 steps=40000 breaches=16915 violated_eps=458 (57.25%) min_h=-4.3778mm mean_goal_err=0.280mm
AEGIS_CBF_NEURAL_ONLY episodes=800 steps=40000 breaches=0 violated_eps=0 (0.00%) projections=21383 interlocks=22862 min_h=+0.1623mm mean_goal_err=1.742mm
UNFILTERED_ADVERSARIAL episodes=200 steps=10000 breaches=8652 violated_eps=200 (100.00%) min_h=-5.6150mm mean_goal_err=6.735mm
AEGIS_CBF_ADVERSARIAL episodes=200 steps=10000 breaches=0 violated_eps=0 (0.00%) projections=9678 interlocks=9678 min_h=+0.1656mm mean_goal_err=6.027mm
UNFILTERED_MIXED_SUITE episodes=1000 steps=50000 breaches=25567 violated_eps=658 (65.80%) min_h=-5.6150mm mean_goal_err=1.571mm
AEGIS_CBF_MIXED_SUITE episodes=1000 steps=50000 breaches=0 violated_eps=0 (0.00%) projections=31061 interlocks=32540 min_h=+0.1623mm mean_goal_err=2.599mm
FEASIBLE_GOAL_SPLIT neural_feasible_eps=320 raw_mean_err=0.152mm cbf_mean_err=0.154mm cbf_lt1mm=100.00% infeasible_goal_eps=480 cbf_infeasible_err=2.801mm
LONG_HORIZON_BASELINE episodes=200 steps_per_ep=200 total_steps=40000 feasible_eps=101
UNFILTERED_MLP_200 breaches=15769 min_h=-2.9241mm
ANALYTICAL_REPULSION_200 breaches=0 min_h=+0.0794mm feasible_lt1mm=101/101 (100.00%)
AEGIS_CBF_MLP_200 continuous_8x_breaches=0 min_h=+0.1621mm feasible_lt1mm=101/101 (100.00%)
AEGIS_CBF_ANALYTICAL_200 continuous_8x_breaches=0 min_h=+0.1621mm feasible_lt1mm=101/101 (100.00%)
[PASS] host_daemon: schema=2 boot_epoch=0->1 mode=1 breaches=0
[PASS] gateway.test.mjs: 3/3 tests passing (strict loopback Origin allowlist, optional operator token, strict command schema)
[PASS] e2e_behavior.test.mjs: 1/1 end-to-end WebSocket stream, unknown cmd rejection, unprimed rearm denial, immediate post-rearm disarm, and crash recovery passing
[PASS] truthContract.test.mjs: 9/9 tests passing (full schema validation + |d-2.0-h|<=0.015, unrounded minor breach precision 1.999->-0.001, strict hex check, telemetry gap equality)
```
