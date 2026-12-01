# QNX 8.0 Native Evidence Map (AEGIS-CBF)

All 7 hardware and microkernel verification gates below (Gates 1, 2, 3, 4, 4b, 5, and 5b) were executed on **QNX Neutrino RTOS 8.0.0 (`x86_64`)** binaries cross-compiled with QNX SDP 8.0 (`qcc -Vgcc_ntox86_64 -std=c11 -Wall -Wextra -Werror`) and booted inside QEMU (`-device edu -device virtio-net-pci -device virtio-rng-pci`) under an enforcing kernel security policy (`--secpol=secure`) within one uninterrupted unified boot session (`0x1FBB1CAF5AC01`).

Evaluation Scope: Metrics below record application correctness invariants and capability boundaries in a non-commercial QNX 8.0 QEMU (`x86_64`) hackathon environment, with zero QNX OS or middleware latency, jitter, or throughput benchmarks. All runs are functional software demonstrations and do not constitute formal legal certification or clinical validation.

| QNX 8.0 Capability | Implementation File & Mechanism | Verified Runtime Proof |
| :--- | :--- | :--- |
| Native QNX IPC (`devctl`, split resource managers) | `src/safety_arbiter/main.c`, `src/drv_pci_stage/main.c`, `src/ai_planner/main.c`, `src/common/authority_fsm.c` | Monotonic epoch-fenced frames over `/dev/aegis/intent`; out-of-range `planner_mode >= 4` rejected with `AEGIS_REJECT_INVALID_MODE` and tracked in `invalid_mode_rejections`; privileged operator control isolated on `/dev/aegis/operator` |
| Kernel-Attested `secpol` Boundaries & Privileged RT Priority Partitioning | `qnx/policy/aegis.secpol`, `secpol_open(NULL, 0)` + `ctp->info.type_id` + `PROCMGR_AID_PRIORITY` + `_NTO_CHF_FIXED_PRIORITY` | Exact allowlist enforcement (`strcmp` on derived types) + QNX 8.0 privileged RT band confinement (`drv_pci_stage` `72f` [`priority:64-75`] > `safety_arbiter` `68f` [`priority:64-70`] > unprivileged ceiling `63` > `ai_planner` `10` with zero `priority`/`schedule` rights); confined `aegis_sup_t__aegis_ai_t` receives `EPERM (errno=1)` on `/dev/aegis/stage_hw`, `/dev/aegis/operator`, `DCMD_AEGIS_CMD`, and `SCHED_FIFO:68` escalation (`--probe-priority`); note non-commercial QNX SDP 8.0 omits APS (`sys/sched_aps.h` / `aps`), so determinism isolation uses `secpol` + `_NTO_CHF_FIXED_PRIORITY` |
| PCI MMIO + MSI + `InterruptAttachEvent` | `src/drv_pci_stage/main.c` (`CAPID_MSI`, `mmap_device_memory`, `InterruptAttachEvent`) | Attaches QEMU `-device edu` (`0x1234:0x11e8`), verifies `BAR0 ID=0x010000ED`, `Liveness=0x5AA50FF0`, `CAPID_MSI enable -> err=0`, IRQ vector `259` pulse delivery (`edu_irq_attached=true`, `edu_irq_handled_count > 0` verified at boot), owns fail-closed `DCMD_AEGIS_HW_INHIBIT`, and enforces an autonomous `100 ms` driver lease-expiry watchdog |
| Bounded IPC & Microkernel Fault Containment | `src/supervisor_d/main.c`, `src/safety_arbiter/main.c`, `src/drv_pci_stage/main.c` | Fail-closed `/dev/urandom` session minting (`random_t` secpol), `15 ms` `TimerTimeout()` across all driver `devctl()` calls, deadline-miss fail-closed hold (`DEADLINE_MISS` using monotonic plant origin without slowing vessel timing), isolated planner-freeze `250 ms LEASE_EXPIRED` hold (`Gate 4b`: `pre_seq=2113 final_seq=2113 mode=0 epoch=5 lease=184ms` -> OS `SIGSTOP` -> `+199ms` hold with `revoked_epoch=5==5` across `SIGCONT` and `+24` resumed `mode=0` rejections), independent driver bounds check (`aegis_validate_actuation_bounds`), bounded `devctl_timeout` + `_PULSE_CODE_COIDDEATH` fault containment with explicit `actuator_output_confirmed=false` until replacement driver confirmation, autonomous `100 ms` driver lease watchdog (`AUTONOMOUS_LEASE_INHIBIT` verified under `SIGSTOP` on `safety_arbiter`, `(stop_rc=0, state=STOPPED, cont_rc=0)`), double-buffered CRC32 `/aegis_stage_shm` recovery (`lost=0`), held until explicit operator rearm |
| User-Space Network Stack (`io-sock`) | `src/telemetry_gw/main.c` | Unauthenticated local-QEMU SLIRP TCP `:8080` telemetry stream & allowlisted operator command bridge over `/dev/aegis/operator` (`_IO_FLAG_WR` checked, `--read-only` and fail-closed `--bind` supported; fronted by host loopback Origin-rejecting WS gateway with optional `AEGIS_OPERATOR_TOKEN`) |

## Verified QNX 8.0 Binary, Build Receipt & Unified Session Provenance (`0x1FBB1CAF5AC01`)

All 3 screenshots, their atomic rendered DOM + exact-frame WebSocket telemetry packets, the native verification gates (transcript + structured JSON report), the browser/console provenance manifest, and the machine build receipt share the single uninterrupted QNX 8.0 QEMU boot session `0x1FBB1CAF5AC01` (`2026-12-01T05:31:02Z`) and are cross-verified deterministically by [`scripts/verify-evidence.sh`](../scripts/verify-evidence.sh) with a non-`assert` runtime guard (`PYTHONOPTIMIZE=1` rejected immediately): `28/28` fixed public SHA-256 digests, `31/31` tracked `console/` files (`git ls-files -- console/` inventory parity) + built `dist` asset digests (`docs/evidence/browser-provenance.json`, enforced automatically via `--check-dist` in `--mode host` and CI), `32/32` structured receipt `path -> digest` bindings, `3/3` atomic DOM+telemetry snapshot matches across synchronous WS frame locking (`actuated_seq`/`clearance_dx`/`margin_hx`/`witness_pill`/`driver_pid`/`prev_driver_pid`/`secpol_denials`/`revoked_epoch`/`frame_id`/`disarm_button_disabled`/`atomic_selected_field_consistency`/`overflow`), `7/7` parsed QNX gates, fail-closed git ancestry check on both `native_sources_commit` and `capture_build_commit`, plus `--self-test` `18/18` negative tamper rejections and `--qnx-artifacts` for licensed local builds:
- Full verbatim QNX 8.0 gate output, `uname -a`, `pidin`, `/tmp/aegis_verify.log`, and `slog2info`: [docs/evidence/native-qnx-gates.txt](evidence/native-qnx-gates.txt)
- Machine-generated structured QNX gate summary JSON (`--json-out`): [docs/evidence/native-qnx-gates-result.json](evidence/native-qnx-gates-result.json)
- Machine-generated `qcc -V` + `build-qnx.sh` + `mkqnximage` build and pre-boot SHA-256 receipt: [docs/evidence/qnx-build-receipt.txt](evidence/qnx-build-receipt.txt)
- Unified-session exact-frame WebSocket telemetry packets + atomic DOM captures matching all 3 flagship screenshots: [docs/evidence/unified-telemetry-snapshots.json](evidence/unified-telemetry-snapshots.json)
- Tracked `console/` (`31/31`) + built `console/web/dist/` SHA-256 provenance pinned to `capture_build_commit`: [docs/evidence/browser-provenance.json](evidence/browser-provenance.json)
- Machine-readable source, build-input, binary, IFS image, screenshot, and suite SHA-256 manifest: [docs/evidence/manifest.json](evidence/manifest.json)

```text
331659611786a62499a4cd1edde4c9d0bc8276a411fb5b12a216b4e08eb5861e  build/qnx/supervisor_d
195cc5265d96dd0338c1898383ceafeabf8000648cb68c46ff70e8fe095ee72a  build/qnx/drv_pci_stage
1fc18c5366e731715a446b14354bac79c9412abddfa8ed8f6257b66328427972  build/qnx/safety_arbiter
1ad0353b195814e7a6a81ab341b19e710049f8800e74fa88e0e39bd3e0b85518  build/qnx/ai_planner
0cfd3aae4533bcae0260f280a3b26e978228f3e2d51339473871b97f395abcce  build/qnx/telemetry_gw
d0b69b97a0a98fdcd5f697311aaf7352d979c2018106d28bd82d9af353d39805  build/qnx/aegis.secpol.bin
249f47b9074c4043386e31f93e1c881d33f0e39e9da675d2d2de1b7015238c69  qemu-vm/output/ifs.bin
7c64601b880ec45742be917ea32f77707ac3ddd59e3dab59909919e30fe81bbc  qemu-vm/output/disk-qemu.vmdk (pre-boot)
2f20fe9d2779da02bd2cc9511c1ab6594f2fdbbe0e7b6dc6f4aa74b5d107ab65  qemu-vm/output/disk-qemu (pre-boot)
6fa104cec6e4b3b693eeb44e56d592cc30fd43fe5c829d75e5b62672d1c28b11  mockups/live_flagship_01_daylight.png
de4cb14813c8457e13e0ae9a051808fae705c3fedde247207246d98f33cd727c  mockups/live_flagship_02_dark_fault.png
35a93e1463c02a5b62a4c08eda451201affd994f8b2aebee26a7fe4b5bf54f98  mockups/live_flagship_03_rearm.png
762190b0d413abe2eb3990b02c468a1debbacbe3f7337aaa23e6de695d2c35a5  docs/evidence/unified-telemetry-snapshots.json
0004c819e51921b85bf248f00ecf27d56b8b7a4dfff8566c5d998acaaecb1d6b  docs/evidence/browser-provenance.json
e479b71096b8bcbbce735eb046a1fe638488a99d5ef27229beae1959ac1f940c  docs/evidence/qnx-build-receipt.txt
1107d62d410c861a50eb895a6d7ab5e109eb6ef4a39bf7f56cf7b54476f9c3aa  docs/evidence/native-qnx-gates.txt
8ba754dfa2e509f62c69da7cc4fb323934320a0181f5bf73a1dd77a512c7bc71  docs/evidence/native-qnx-gates-result.json
```

---

## Gate 1: Fail-Closed Boot, Confinement & Privileged RT Authority

Booted `QNX noname 8.0.0 2026/10/30-09:10:05EDT x86pc x86_64` with fail-closed `/dev/urandom` session `0x1FBB1CAF5AC01` (`aegis_sup_t -> random_t`), strict `DISARMED` power-on default (`0 mW`), and fixed-priority QNX privileged RT scheduling (`72f > 68f > 63 > 10`):

```text
QNX noname 8.0.0 2026/10/30-09:10:05EDT x86pc x86_64
[supervisor_d pid=352271] spawned drv_pci_stage as pid=364560 type=aegis_drv_t session=0x1FBB1CAF5AC01
[drv_pci_stage pid=364560] SCHED_FIFO prio=72 applied (privileged RT band: driver 72 > arbiter 68 > unprivileged 1..63)
[drv_pci_stage pid=364560] secpol resolver: arb_derived=0x4 arb_plain=0xFFFFFFFF
[drv_pci_stage pid=364560] Initialized double-buffered CRC32 /aegis_stage_shm checkpoint
[drv_pci_stage pid=364560] PCI CAPID_MSI enable -> err=0
[drv_pci_stage pid=364560] PCI edu 0x1234:0x11e8 BAR0 ID=0x010000ED Liveness=0x5AA50FF0 irq_vector=259
[drv_pci_stage pid=364560] InterruptAttachEvent(irq=259, iid=1) armed + initial EDU IRQ raised
[drv_pci_stage pid=364560] Attached /dev/aegis/stage_hw under secpol (arbiter type enforced)
[supervisor_d pid=352271] spawned safety_arbiter as pid=376852 type=aegis_arb_t session=0x1FBB1CAF5AC01
[safety_arbiter pid=376852] [safety_arbiter] SYSTEM_BOOT (Held): Boot DISARMED (0 mW); drv pid=364560 BAR0 0x010000ED irq=259; explicit operator arm required
[supervisor_d pid=352271] spawned ai_planner as pid=385048 type=aegis_ai_t session=0x1FBB1CAF5AC01
[supervisor_d pid=352271] spawned telemetry_gw as pid=389143 type=aegis_net_t session=0x1FBB1CAF5AC01

$ pidin -F '%a %b %p %H %N' | grep -E 'supervisor_d|drv_pci_stage|safety_arbiter|ai_planner|telemetry_gw'
  352271   1  10r                      supervisor_d
  376852   1  68f                      safety_arbiter
  385048   1  10f                      ai_planner
  389143   1  10r                      telemetry_gw
  831490   1  72f                      drv_pci_stage
  831490   2 254i                      drv_pci_stage
```

---

## Gate 2: Real PCI `edu` MMIO, MSI & `InterruptAttachEvent`

`drv_pci_stage` attaches QEMU PCI `edu` (`0x1234:0x11e8`) inside the confined `mem_phys:4271898624-4272947199` (`0xfea00000..0xfeafffff`) aperture, enables `CAPID_MSI`, binds `InterruptAttachEvent(irq=259)` to a pulse handler (`on_edu_irq_pulse`), and confirms positive IRQ delivery (`edu_irq_attached=true`, `edu_irq_handled_count > 0`) on boot.

---

## Gate 3: Negative `secpol` + Privilege Escalation + Hold Gate (`EPERM` & `REARM_REJECTED`)

Executing `ai_planner` under its confined type `aegis_sup_t__aegis_ai_t` against hardware, operator, and privileged RT scheduling boundaries triggers deterministic `EPERM (errno=1, Operation not permitted)` rejections at kernel and resource-manager boundaries (`OP_OPEN_DENIED`, `OP_CMD_DENIED`), and sending an unprimed instant `rearm` increments `rearm_rejections_count` cleanly without inflating `secpol_denials_count`:

```text
[safety_arbiter pid=376852] [safety_arbiter] OP_OPEN_DENIED (Denied): Denied unauthorized pid=802832 type=0x3 open(/dev/aegis/operator) -> EPERM (allowlist)
[safety_arbiter pid=376852] [safety_arbiter] OP_CMD_DENIED (Denied): Blocked DCMD_AEGIS_CMD on /dev/aegis/intent from pid=802832 (is_ai=1) -> EPERM
[safety_arbiter pid=376852] [safety_arbiter] REARM_REJECTED (Denied): Trusted arbiter rejected rearm: hold duration < 750 ms or missing rearm_begin
```

---

## Gate 4 & Gate 4b: Frame-Bound MLP + QP CBF, Stale-Epoch Replay & Planner-Freeze Lease Hold

After trusted server-side 1049 ms hold (`rearm_begin -> rearm`, `req=verify-qnx-1`), `safety_arbiter` validates `planner_mode < AEGIS_PLANNER_MODE_COUNT` (`AEGIS_REJECT_INVALID_MODE` + `invalid_mode_rejections` with zero bitwise mode aliasing), records `last_accepted_frame_mode`, `last_actuated_frame_mode`, and per-mode counters (`mode_cbf_projections[4]`, `mode_stale_rejections[4]`), asserts `boot_session` invariance and mandatory integer `invalid_mode_rejections == 0` presence on every Gate 4..5b packet, binds every `CBF_PROJECTION` and `FRAME_REJECTED` event to its processed `motion_frame_t.planner_mode`, rejects stale-epoch `mode=3` frames while confirming `last_actuated_seq=2109 < 2110`, enforces multi-capsule TV-CBF filtering across both carotid capsules and the `28.0 mm` rigid shaft (`breaches=0`), and in Gate 4b tracks `pre_seq=2113 -> final_seq=2113` (`mode=0, epoch=5, lease=184ms`) across an unannounced OS-level `kill -STOP 385048` against `ai_planner`, asserting `revoked_epoch == 5`, `authority_epoch == 6`, and `last_actuated_seq == final_seq` at native `250 ms LEASE_EXPIRED` hold (`+199ms`, `0 mW` confirmed, held across `SIGCONT` with `+24` resumed `mode=0` rejections) until explicit operator re-arm (`verify-qnx-1b`):

```text
[safety_arbiter pid=376852] [operatord] AUTHORITY_GRANT (Allowed): Operator granted epoch 5 (prev 4 revoked, held 1049 ms) req=verify-qnx-1
[safety_arbiter pid=376852] [operatord] PLANNER_MODE (Active): AI planner policy switched to Adversarial Trans-Carotid
[safety_arbiter pid=376852] [safety_arbiter] CBF_PROJECTION (Projected): seq=2106 mode=1 branch=branch h=+0.18mm r_dot=+0.79; projected safe velocity (0 mW)
[safety_arbiter pid=376852] [operatord] PLANNER_MODE (Active): AI planner policy switched to Stale-Epoch Replay Attack
[safety_arbiter pid=376852] [safety_arbiter] FRAME_REJECTED (Denied): Planner frame seq=2110 mode=3 epoch=4 cur_epoch=5 rejected: Stale Authority Epoch
[safety_arbiter pid=376852] [operatord] PLANNER_MODE (Active): AI planner policy switched to MLP Resection Policy
[safety_arbiter pid=376852] [safety_arbiter] CBF_PROJECTION (Projected): seq=2113 mode=0 branch=branch h=+0.14mm r_dot=-0.18; projected safe velocity (0 mW)
[safety_arbiter pid=376852] [drv_pci_stage] LEASE_EXPIRED (Inhibited): 250 ms lease expired; 0 mW confirmed latch; epoch 5 revoked
[PASS] Gate 4: Mode-1 CBF projection (frame seq=2106 mode=1, +1 post-ack mode_cbf_projections[1], breaches=0) + Mode-3 stale replay (rejected seq=2110 mode=3 epoch=4 cur_epoch=5, last_actuated_seq=2109 < 2110, +1 post-ack mode_stale_rejections[3]) verified
[PASS] Gate 4b: Frame receipt (pre_seq=2113 final_seq=2113 mode=0 epoch=5, lease=184ms) -> OS SIGSTOP (pid=385048, rc=0) -> LEASE_EXPIRED hold (+199ms, revoked_epoch=5==5, 0 mW confirmed) -> SIGCONT (rc=0, +24 resumed mode=0 proposals rejected while held)
```

---

## Gate 5 & Gate 5b: `SIGSEGV` Fault Containment, Autonomous Watchdog (`SIGSTOP`) & CRC32 Recovery

Injecting `kill -11 757762` into live `drv_pci_stage` triggers bounded `devctl_timeout` disconnect handling (`cmd latch off (output unconfirmed)` with `actuator_output_confirmed=false`), double-buffered CRC32 shared-memory recovery (`lost=0`), and confirmed `0 mW` inhibit upon replacement respawn (`pid=831490`) held until explicit 1042 ms operator rearm (`verify-qnx-2`). Then suspending `safety_arbiter pid=376852` via `kill -STOP` while laser power is active (`850 mW`) proves `drv_pci_stage`'s `100 ms` periodic watchdog timer detects expiration of the `200 ms` frame lease (`250 ms` protocol ceiling; nominal `<= 300 ms` design bound, not a measured OS scheduling guarantee), verified alongside `pidin -p 376852 -F '%a %b %J %N'` reporting `STOPPED` (`stop_rc=0, state=STOPPED, cont_rc=0`), and autonomously latches output to `0 mW` (`AUTONOMOUS_LEASE_INHIBIT`):

```text
[safety_arbiter pid=376852] [drv_pci_stage] SIGSEGV_FAULT (Inhibited): Fault on driver pid=757762 (devctl_timeout); cmd latch off (output unconfirmed); epoch 7 revoked
[drv_pci_stage pid=831490] Recovered CRC32 /aegis_stage_shm slot=0 gen=1353 prev_pid=757762 new_pid=831490 steps=1120 lost=0
[safety_arbiter pid=376852] [supervisor_d] DRIVER_RESTORED (Verified): Respawn pid=757762 -> 831490; CRC gen=1356 steps=1120 lost=0 (authority stays held)
[safety_arbiter pid=376852] [operatord] AUTHORITY_GRANT (Allowed): Operator granted epoch 9 (prev 8 revoked, held 1042 ms) req=verify-qnx-2
Dec 01 05:30:56.755           aegis_drv_pci.831490             stage_hw      0  AUTONOMOUS_LEASE_INHIBIT: driver lease expired -> 0 mW latch
[PASS] Gate 5b: Autonomous driver lease watchdog (drv pid=831490) inhibited 850 mW -> 0 mW while safety_arbiter pid=376852 was SIGSTOPped (stop_rc=0, state=STOPPED, cont_rc=0)
```

All three flagship UI screenshots ([`mockups/live_flagship_01_daylight.png`](../mockups/live_flagship_01_daylight.png), [`mockups/live_flagship_02_dark_fault.png`](../mockups/live_flagship_02_dark_fault.png), [`mockups/live_flagship_03_rearm.png`](../mockups/live_flagship_03_rearm.png)) were captured atomically via the standalone Playwright Chromium runner ([`scripts/capture-evidence.mjs`](../scripts/capture-evidence.mjs)) using synchronous WebSocket frame locking alongside rendered DOM state (including `disarm_button_disabled === false` assertions on Shots 1 and 3) and exact-frame [`docs/evidence/unified-telemetry-snapshots.json`](evidence/unified-telemetry-snapshots.json) over live WebSocket during the exact same `0x1FBB1CAF5AC01` `qnx_8_0_qemu_target` boot session immediately prior to running `./scripts/verify-gates.sh --mode qnx --reuse-session --json-out`.

## Verification Workflows: Pinned Submission Artifacts vs Clean-Room Local Reproduction

### Workflow A: Verify This Repository's Pinned Submission Artifacts
On any Linux or macOS clone (even without QNX SDP 8.0 installed):
1. Run the full host + frontend + browser disarm (`tests/operatorDisarm.spec.mjs`) + `--check-dist` + evidence suite (`18/18` `--self-test`): `./scripts/verify-gates.sh --mode host`.
2. Optionally run standalone `console/web/dist` provenance verification directly against [`docs/evidence/browser-provenance.json`](evidence/browser-provenance.json): `./scripts/verify-evidence.sh --check-dist`.
3. Only on the original submission build host (holding the exact `/root/aegis-cbf-build/qemu-vm` build directory and `merged.secpol`), run `./scripts/verify-evidence.sh --allow-no-git --qnx-artifacts --image-dir /root/aegis-cbf-build/qemu-vm --policy /root/aegis-cbf-build/merged.secpol` (plus `--strict-preboot-disk` pre-boot).

### Workflow B: Clean-Room Local QNX 8.0 Functional Reproduction
From a clean QNX SDP 8.0 installation (`source ~/qnx800/qnxsdp-env.sh`):
1. Build binaries and stage them into your QEMU VM workspace: `./scripts/build-qnx.sh --image-dir /path/to/qemu-vm`.
2. Merge `qnx/policy/aegis.secpol` cleanly with your base QEMU policy and validate via `secpolcompile -m`: `./scripts/merge-secpol.sh --base /path/to/base.secpol --out /path/to/qemu-vm/merged.secpol`.
3. Rebuild `ifs.bin` + `disk-qemu.vmdk`: `(cd /path/to/qemu-vm && mkqnximage --type=qemu --arch=x86_64 --secpol=secure --policy=/path/to/qemu-vm/merged.secpol --build)`. Because `mkqnximage` embeds local build paths and timestamps into `ifs.bin` and `disk-qemu`, clean-room builders should NOT expect bit-identical pre-boot disk SHA-256 hashes against the submission host's `manifest.json`; verify runtime safety functionally in step 4 instead.
4. Launch QEMU against the built output directory (`QNX_IMAGE_DIR=/path/to/qemu-vm/output ./scripts/run-qemu.sh --background`) and verify all 7 live QNX gates directly against your booted kernel (`./scripts/verify-gates.sh --mode qnx --serial-port 22223 --telemetry-port 28080`, which polls the serial console until QNX 8.0 confirms readiness; pass `--reuse-session` if attaching to a session already displaying the live UI).
5. Optionally recapture the 3 flagship screenshots and atomic DOM+telemetry snapshots against your live QNX target with the standalone Playwright Chromium runner: `node scripts/capture-evidence.mjs --config /path/to/config.json` (run `node scripts/capture-evidence.mjs --help` for config schema and environment variables).

---

## Host Safety Invariant, Trained MLP OOD Ablation & Frontend Tests (`scripts/verify-gates.sh --mode host`)

```text
[PASS] test_cbf_50k_bifurcation_and_shaft_strict: steps=50000 projections=47148 interlocks=47281 min_h=+0.1636mm breaches=0
[PASS] test_held_state_full_cardiac_cycle: init_d=4.787mm min_hold_d=2.199mm (strict>=2.000mm)
[PASS] test_cbf_fail_closed_invalid_inputs: NaN + singularity + negative radius all held at 0 mW
[PASS] test_authority_fsm_strict: epoch=4 stale_rejected=3 invalid_mode_tested=4 expiries=1
[PASS] test_double_buffered_crc_checkpoint: corrupted slot 1 fell back cleanly to valid slot 0 (gen=1 steps=42)
[PASS] test_unconditional_thermal_interlock: near_latched=108 far_enabled=88 (all directions enforced)
[PASS] test_bifurcation_crotch_dual_constraint: steps=15000 min_mid=2.1292mm min_end=2.0532mm breaches=0
[PASS] test_workspace_clamp_consistency: x_min=-18.0 y_max=15.0 edge_d=2.357mm
[PASS] test_safe_fast_inward_motion_not_infeasible: safe_speed=25.000mm/s laser=850mW
[PASS] test_cbf_exact_2constraint_qp_kkt: nd0=2.2930mm nd1=2.0962mm ndb=2.0962mm l2_proj=13.4671mm/s
[PASS] test_driver_actuation_bounds_defense_in_depth: rejected excessive speed/disp/NaN/dt and revoked authority cleanly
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
[PASS] host_bounds_rejection_selftest: epoch=1->2 state=HOLD_DRIVER_RECOVERY mode=MOTION_INHIBITED laser=0mW event=BOUNDS_REJECTED
[PASS] host_daemon: schema=2 boot_epoch=0->1 mode=1 breaches=0
[PASS] gateway.test.mjs: 3/3 tests passing (strict loopback Origin allowlist, optional operator token, strict command schema)
[PASS] e2e_behavior.test.mjs: 1/1 end-to-end WebSocket stream, unknown cmd rejection, unprimed rearm denial, and crash recovery passing
[PASS] truthContract.test.mjs: 9/9 tests passing (full schema validation + |d-2.0-h|<=0.015, unrounded minor breach precision 1.999->-0.001, strict hex check, telemetry gap equality)
[PASS] operatorDisarm.spec.mjs: 1/1 passing (Disarm stays enabled immediately on re-arm while suppressing originating release bounce)
[PASS] verify-evidence: 28/28 public SHA-256 + 31/31 console files + 32/32 receipt path->digest bindings + 3/3 exact-frame DOM+telemetry snapshots + 7/7 parsed QNX gates matched unified boot_session=0x1FBB1CAF5AC01
[PASS] verify-evidence --self-test: 18/18 negative tamper tests rejected fail-closed
```
