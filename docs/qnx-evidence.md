# QNX 8.0 Native Evidence Map (AEGIS-CBF)

All 8 hardware and microkernel verification gates below (Gates 1, 2, 3, 4, 4b, 5, 5b, and 7b) were executed on **QNX Neutrino RTOS 8.0.0 (`x86_64`)** binaries cross-compiled with QNX SDP 8.0 (`qcc -Vgcc_ntox86_64 -std=c11 -Wall -Wextra -Werror`) and booted inside QEMU (`-device edu -device virtio-net-pci -device virtio-rng-pci`) under an enforcing kernel security policy (`--secpol=secure`) within one uninterrupted unified boot session (`0x1AC4D78F6EF27`).

Evaluation Scope: Metrics below record application correctness invariants and capability boundaries in a non-commercial QNX 8.0 QEMU (`x86_64`) hackathon environment, with zero QNX OS or middleware latency, jitter, or throughput benchmarks. All runs are functional software demonstrations and do not constitute formal legal certification or clinical validation.

| QNX 8.0 Capability | Implementation File & Mechanism | Verified Runtime Proof |
| :--- | :--- | :--- |
| Native QNX IPC (`devctl`, split resource managers) | `src/safety_arbiter/main.c`, `src/drv_pci_stage/main.c`, `src/ai_planner/main.c`, `src/common/authority_fsm.c` | Monotonic epoch-fenced frames over `/dev/aegis/intent`; out-of-range `planner_mode >= 4` rejected with `AEGIS_REJECT_INVALID_MODE` and tracked in `invalid_mode_rejections`; non-mutating `sync_clock` nonce echo stamped against `CLOCK_MONOTONIC` (`Gate 7b`, `rtt_ms=3.8`, `target_age_ms=0`, `reserved_nonce_rtt_ms=4.8`); privileged operator control isolated on `/dev/aegis/operator`; `min_clearance_mm` and `min_cbf_h_mm` remain immutable across `reset_demo` (`0.019 mm -> 0.019 mm` live verified) for the entire `boot_session` |
| Kernel-Attested `secpol` Boundaries & Privileged RT Priority Partitioning | `qnx/policy/aegis.secpol`, `secpol_open(NULL, 0)` + `ctp->info.type_id` + `PROCMGR_AID_PRIORITY` + `_NTO_CHF_FIXED_PRIORITY` | Exact allowlist enforcement (`strcmp` on derived types) + QNX 8.0 privileged RT band confinement (`drv_pci_stage` `72f` [`priority:64-75`] > `safety_arbiter` `68f` [`priority:64-70`] > unprivileged ceiling `63` > `ai_planner` `10` with zero `priority`/`schedule` rights); confined `aegis_sup_t__aegis_ai_t` receives `EPERM (errno=1)` on `/dev/aegis/stage_hw`, `/dev/aegis/operator`, `DCMD_AEGIS_CMD`, and `SCHED_FIFO:68` escalation (`--probe-priority`); note non-commercial QNX SDP 8.0 omits APS (`sys/sched_aps.h` / `aps`), so determinism isolation uses `secpol` + `_NTO_CHF_FIXED_PRIORITY` |
| PCI MMIO + MSI + `InterruptAttachEvent` | `src/drv_pci_stage/main.c` (`CAPID_MSI`, `mmap_device_memory`, `InterruptAttachEvent`) | Attaches QEMU `-device edu` (`0x1234:0x11e8`), verifies `BAR0 ID=0x010000ED`, `Liveness=0x5AA50FF0`, `CAPID_MSI enable -> err=0`, IRQ vector `259` pulse delivery (`edu_irq_attached=true`, `edu_irq_handled_count > 0` verified at boot), owns fail-closed `DCMD_AEGIS_HW_INHIBIT`, and enforces an autonomous `100 ms` driver lease-expiry watchdog |
| Bounded IPC & Microkernel Fault Containment | `src/supervisor_d/main.c`, `src/safety_arbiter/main.c`, `src/drv_pci_stage/main.c` | Fail-closed `/dev/urandom` session minting (`random_t` secpol), `15 ms` `TimerTimeout()` across all driver `devctl()` calls, deadline-miss fail-closed hold (`DEADLINE_MISS` using monotonic plant origin without slowing vessel timing), isolated planner-freeze `250 ms LEASE_EXPIRED` hold (`Gate 4b`: `pre_seq=901 final_seq=902 mode=0 epoch=7 lease=176ms` -> OS `SIGSTOP` -> `+222ms` hold with `revoked_epoch=7==7` across `SIGCONT` and `+24` resumed `mode=0` rejections), independent driver bounds check (`aegis_validate_actuation_bounds`), bounded `devctl_timeout` + `_PULSE_CODE_COIDDEATH` fault containment with explicit `actuator_output_confirmed=false` until replacement driver confirmation, autonomous `100 ms` driver lease watchdog (`AUTONOMOUS_LEASE_INHIBIT` verified under `SIGSTOP` on `safety_arbiter`, `(stop_rc=0, state=STOPPED, cont_rc=0)` + `[GATE5B_RAW]` raw `pidin`/`slog2info` trace), double-buffered CRC32 `/aegis_stage_shm` recovery (`lost=0`), held until explicit operator rearm |
| User-Space Network Stack (`io-sock`) | `src/telemetry_gw/main.c` | Unauthenticated local-QEMU SLIRP TCP `:8080` telemetry stream with checked nonblocking sockets (`gw_set_nonblocking`), replacement-safe `poll()` lifecycle isolating old-client readiness (`POLLNVAL` + fail-closed RX overflow), single-pass exact top-level JSON command dispatch (`gw_classify_cmd`, preventing reserved-string collisions such as `nonce="drop_telemetry"`), and bounded `POLLOUT` nonblocking TX framing (`gw_tx_state_t`, clean disconnect on sustained backpressure, zero truncated frames) + allowlisted operator command bridge over `/dev/aegis/operator` (`_IO_FLAG_WR` checked, non-mutating `sync_clock` probe allowed even under `--read-only`, `--bind` supported; fronted by host loopback Origin-rejecting WS gateway enforcing strict numeric `set_target` types, `64 KiB` inbound frame cap, burst coalescing, unified `sendBounded()` backpressure across both telemetry and `gateway_error` replies, bounded upstream TCP command buffering with `sync_clock`/`set_target` coalescing, `250 ms` monotonic queue-age `command_expired` dropping, `1000 ms` `target_backpressured` stall fail-closed destroy, and immediate `disarm` preemption, per-socket TCP frame isolation across reconnects, `target_unavailable`/`target_write_failed` feedback, and optional `AEGIS_OPERATOR_TOKEN`) |

## Verified QNX 8.0 Binary, Build Receipt & Unified Session Provenance (`0x1AC4D78F6EF27`)

All 3 screenshots, their atomic rendered DOM + exact-frame WebSocket telemetry packets, the native verification gates (transcript + structured JSON report), the browser/console provenance manifest, and the machine build receipt share the single uninterrupted QNX 8.0 QEMU boot session `0x1AC4D78F6EF27` (`2026-12-01T12:40:23Z`) and are cross-verified deterministically by [`scripts/verify-evidence.sh`](../scripts/verify-evidence.sh) with a non-`assert` runtime guard (`PYTHONOPTIMIZE=1` rejected immediately): `28/28` fixed public SHA-256 digests, `31/31` tracked `console/` files (`git ls-files -- console/` inventory parity) + built `dist` asset digests (`docs/evidence/browser-provenance.json`, enforced automatically via `--check-dist` in `--mode host` and CI), `32/32` structured receipt `path -> digest` bindings + `# native_sources_commit:` / `# unified_boot_session:` header equality, `3/3` atomic DOM+telemetry snapshot matches across synchronous WS frame locking (`actuated_seq`/`clearance_dx`/`margin_hx`/`witness_pill`/`driver_pid`/`prev_driver_pid`/`secpol_denials`/`revoked_epoch`/`frame_id`/`disarm_button_disabled`/`atomic_selected_field_consistency`/`overflow`), `8/8` parsed QNX gates including Gate 7b bounded RTT/target-age/invariant assertions (`0 <= rtt_ms <= 250`, `0 <= target_age_ms <= 250`, reserved `nonce="drop_telemetry"` live probe) and section-scoped `[GATE5B_RAW]` raw suspension lines bound specifically to the anchored strict-grammar `1..10`-record post-gate `$ slog2info` output block, fail-closed git ancestry check on both `native_sources_commit` and `capture_build_commit`, plus `--self-test` `28/28` negative tamper rejections and `--qnx-artifacts` for licensed local builds:
- Full verbatim QNX 8.0 gate output, `uname -a`, `pidin`, `/tmp/aegis_verify.log`, and `slog2info`: [docs/evidence/native-qnx-gates.txt](evidence/native-qnx-gates.txt)
- Machine-generated structured QNX gate summary JSON (`--json-out`): [docs/evidence/native-qnx-gates-result.json](evidence/native-qnx-gates-result.json)
- Machine-generated `qcc -V` + `build-qnx.sh` + `mkqnximage` build and pre-boot SHA-256 receipt: [docs/evidence/qnx-build-receipt.txt](evidence/qnx-build-receipt.txt)
- Unified-session exact-frame WebSocket telemetry packets + atomic DOM captures matching all 3 flagship screenshots: [docs/evidence/unified-telemetry-snapshots.json](evidence/unified-telemetry-snapshots.json)
- Tracked `console/` (`31/31`) + built `console/web/dist/` SHA-256 provenance pinned to `capture_build_commit`: [docs/evidence/browser-provenance.json](evidence/browser-provenance.json)
- Machine-readable source, build-input, binary, IFS image, screenshot, and suite SHA-256 manifest: [docs/evidence/manifest.json](evidence/manifest.json)

```text
331659611786a62499a4cd1edde4c9d0bc8276a411fb5b12a216b4e08eb5861e  build/qnx/supervisor_d
195cc5265d96dd0338c1898383ceafeabf8000648cb68c46ff70e8fe095ee72a  build/qnx/drv_pci_stage
778fe432411c303fc09d1907d77de5f8c525e595c4326fd5fa0eac55864b4fd5  build/qnx/safety_arbiter
1ad0353b195814e7a6a81ab341b19e710049f8800e74fa88e0e39bd3e0b85518  build/qnx/ai_planner
b65348aecf6ecce3cf5de54c159df1ad3f13a8d7c157892f8f211c1beca4f324  build/qnx/telemetry_gw
d0b69b97a0a98fdcd5f697311aaf7352d979c2018106d28bd82d9af353d39805  build/qnx/aegis.secpol.bin
77a049b5b780cf4e6ec477551787c5071694fa6cfb3a4ef1b99134d55f0ea78c  qemu-vm/output/ifs.bin
154d2b7af3e16f39dc95d5667975ec8949e5fcaeaa7de1d513194f1effda42a9  qemu-vm/output/disk-qemu.vmdk (pre-boot)
219282e4e7be658cfe2e955730914be995ac9b2646473d5e04308e1c0864ff27  qemu-vm/output/disk-qemu (pre-boot)
5c96498399a624bcaf504b65c3b1514084e9f4de54448216b8e0e5137e4981a5  mockups/live_flagship_01_daylight.png
f4290ab72f6a6a1845f942b21d490cc3b667dac8e38d7ecab33e6a94dbbea444  mockups/live_flagship_02_dark_fault.png
3dd50cc0aa41617eccda646ba4755597504e82e9465d0771741ff92f48cfcb11  mockups/live_flagship_03_rearm.png
02cd67aa6c17056266e62ed96bf37a7e287fdfa09e6fbf1d0dddefdaf9e93965  docs/evidence/unified-telemetry-snapshots.json
72777f8f9fe05efb20efd86d82144c532a6910cab5061d8faeb2cf2906d1d442  docs/evidence/browser-provenance.json
53be6546117ff3fb9a6bee20f9610bd23af402e1828851b7f4005a4a12efddd7  docs/evidence/qnx-build-receipt.txt
3765eb515fd25881197c6c7a3fc9b9e3b8e7a89dca0205f43450b7dc1f28a896  docs/evidence/native-qnx-gates.txt
b3e078c96c112c10996d86590e3e28b3820f34add5bf6796d657a7b6b2e88c16  docs/evidence/native-qnx-gates-result.json
```

---

## Gate 1: Fail-Closed Boot, Confinement & Privileged RT Authority

Booted `QNX noname 8.0.0 2026/10/30-09:10:05EDT x86pc x86_64` with fail-closed `/dev/urandom` session `0x1AC4D78F6EF27` (`aegis_sup_t -> random_t`), strict `DISARMED` power-on default (`0 mW`), and fixed-priority QNX privileged RT scheduling (`72f > 68f > 63 > 10`):

```text
QNX noname 8.0.0 2026/10/30-09:10:05EDT x86pc x86_64
[supervisor_d pid=352271] spawned drv_pci_stage as pid=364560 type=aegis_drv_t session=0x1AC4D78F6EF27
[drv_pci_stage pid=364560] SCHED_FIFO prio=72 applied (privileged RT band: driver 72 > arbiter 68 > unprivileged 1..63)
[drv_pci_stage pid=364560] secpol resolver: arb_derived=0x4 arb_plain=0xFFFFFFFF
[drv_pci_stage pid=364560] Initialized double-buffered CRC32 /aegis_stage_shm checkpoint
[drv_pci_stage pid=364560] PCI CAPID_MSI enable -> err=0
[drv_pci_stage pid=364560] PCI edu 0x1234:0x11e8 BAR0 ID=0x010000ED Liveness=0x5AA50FF0 irq_vector=259
[drv_pci_stage pid=364560] InterruptAttachEvent(irq=259, iid=1) armed + initial EDU IRQ raised
[drv_pci_stage pid=364560] Attached /dev/aegis/stage_hw under secpol (arbiter type enforced)
[supervisor_d pid=352271] spawned safety_arbiter as pid=372756 type=aegis_arb_t session=0x1AC4D78F6EF27
[safety_arbiter pid=372756] [safety_arbiter] SYSTEM_BOOT (Held): Boot DISARMED (0 mW); drv pid=364560 BAR0 0x010000ED irq=259; explicit operator arm required
[supervisor_d pid=352271] spawned ai_planner as pid=385049 type=aegis_ai_t session=0x1AC4D78F6EF27
[supervisor_d pid=352271] spawned telemetry_gw as pid=393239 type=aegis_net_t session=0x1AC4D78F6EF27

$ pidin -F '%a %b %p %H %N' | grep -E 'supervisor_d|drv_pci_stage|safety_arbiter|ai_planner|telemetry_gw'
  352271   1  10r                      supervisor_d
  372756   1  68f                      safety_arbiter
  385049   1  10f                      ai_planner
  393239   1  10r                      telemetry_gw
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
[safety_arbiter pid=372756] [safety_arbiter] OP_OPEN_DENIED (Denied): Denied unauthorized pid=929808 type=0x7 open(/dev/aegis/operator) -> EPERM (allowlist)
[safety_arbiter pid=372756] [safety_arbiter] OP_CMD_DENIED (Denied): Blocked DCMD_AEGIS_CMD on /dev/aegis/intent from pid=802832 (is_ai=1) -> EPERM
[safety_arbiter pid=372756] [safety_arbiter] REARM_REJECTED (Denied): Trusted arbiter rejected rearm: hold duration < 750 ms or missing rearm_begin
```

---

## Gate 4 & Gate 4b: Frame-Bound MLP + QP CBF, Stale-Epoch Replay & Planner-Freeze Lease Hold

After trusted server-side 1052 ms hold (`rearm_begin -> rearm`, `req=verify-qnx-1`), `safety_arbiter` validates `planner_mode < AEGIS_PLANNER_MODE_COUNT` (`AEGIS_REJECT_INVALID_MODE` + `invalid_mode_rejections` with zero bitwise mode aliasing), records `last_accepted_frame_mode`, `last_actuated_frame_mode`, and per-mode counters (`mode_cbf_projections[4]`, `mode_stale_rejections[4]`), asserts `boot_session` invariance and mandatory integer `invalid_mode_rejections == 0` on both the initial `boot_snap` (before normalization) and every subsequent normalization and Gate 4..5b packet, binds every `CBF_PROJECTION` and `FRAME_REJECTED` event to its processed `motion_frame_t.planner_mode`, rejects stale-epoch `mode=3` frames while confirming `last_actuated_seq=814 < 815`, enforces multi-capsule TV-CBF filtering across both carotid capsules and the `28.0 mm` rigid shaft (`breaches=0`), and in Gate 4b tracks `pre_seq=901 -> final_seq=902` (`mode=0, epoch=7, lease=176ms`) across an unannounced OS-level `kill -STOP 385049` against `ai_planner`, asserting `revoked_epoch == 7`, `authority_epoch == 8`, and `last_actuated_seq == final_seq` at native `250 ms LEASE_EXPIRED` hold (`+222ms`, `0 mW` confirmed, held across `SIGCONT` with `+24` resumed `mode=0` rejections) until explicit operator re-arm (`verify-qnx-1b`):

```text
[safety_arbiter pid=372756] [operatord] AUTHORITY_GRANT (Allowed): Operator granted epoch 5 (prev 4 revoked, held 1052 ms) req=verify-qnx-1
[safety_arbiter pid=372756] [safety_arbiter] CBF_PROJECTION (Projected): seq=811 mode=1 branch=branch h=+0.28mm r_dot=+0.28; projected safe velocity (0 mW)
[safety_arbiter pid=372756] [safety_arbiter] FRAME_REJECTED (Denied): Planner frame seq=815 mode=3 epoch=4 cur_epoch=5 rejected: Stale Authority Epoch
[safety_arbiter pid=372756] [safety_arbiter] CBF_PROJECTION (Projected): seq=901 mode=0 branch=branch h=+0.33mm r_dot=+0.22; projected safe velocity (0 mW)
[safety_arbiter pid=372756] [drv_pci_stage] LEASE_EXPIRED (Inhibited): 250 ms lease expired; 0 mW confirmed latch; epoch 7 revoked
[PASS] Gate 4: Mode-1 CBF projection (frame seq=811 mode=1, +2 post-ack mode_cbf_projections[1], breaches=0) + Mode-3 stale replay (rejected seq=815 mode=3 epoch=4 cur_epoch=5, last_actuated_seq=814 < 815, +1 post-ack mode_stale_rejections[3]) verified
[PASS] Gate 4b: Frame receipt (pre_seq=901 final_seq=902 mode=0 epoch=7, lease=176ms) -> OS SIGSTOP (pid=385049, rc=0) -> LEASE_EXPIRED hold (+222ms, revoked_epoch=7==7, 0 mW confirmed) -> SIGCONT (rc=0, +24 resumed mode=0 proposals rejected while held)
```

---

## Gate 5 & Gate 5b: `SIGSEGV` Fault Containment, Autonomous Watchdog (`SIGSTOP`) & CRC32 Recovery

Injecting `kill -11 757762` into live `drv_pci_stage` triggers bounded `devctl_timeout` disconnect handling (`cmd latch off (output unconfirmed)` with `actuator_output_confirmed=false`), double-buffered CRC32 shared-memory recovery (`lost=0`), and confirmed `0 mW` inhibit upon replacement respawn (`pid=831490`) held until explicit 1045 ms operator rearm (`verify-qnx-2`). Then suspending `safety_arbiter pid=372756` via `kill -STOP` while laser power is active (`850 mW`) proves `drv_pci_stage`'s `100 ms` periodic watchdog timer detects expiration of the `200 ms` frame lease (`250 ms` protocol ceiling; nominal `<= 300 ms` design bound, not a measured OS scheduling guarantee), verified with section-scoped `[GATE5B_RAW]` raw evidence (exact `pidin -p 372756 -F '%a %b %J %N'` `STOPPED` line, before/during watchdog counts `0 -> 1`, timestamped PID-scoped `slog2info` `AUTONOMOUS_LEASE_INHIBIT` line preserved specifically in the strict `1..10`-record post-gate `$ slog2info` output block, `cont_rc=0`, and post-resume confirmed `0 mW` frame `seq=1054`), followed by live QNX `reset_demo` boot-session minimum preservation (`0.019 mm -> 0.019 mm`) and Gate 7b live QNX `sync_clock` structured verification (`nonce=verify-qnx-sync-v28`, `sync_elapsed_ms=44463`, `snap_elapsed_ms=44463`, `target_age_ms=0 <= 250`, `rtt_ms=3.8 <= 250`, `event_seq=41->41`, `epoch=13->13`, `reserved_nonce_rtt_ms=4.8`):

```text
[safety_arbiter pid=372756] [drv_pci_stage] SIGSEGV_FAULT (Inhibited): Fault on driver pid=757762 (devctl_timeout); cmd latch off (output unconfirmed); epoch 9 revoked
[drv_pci_stage pid=831490] Recovered CRC32 /aegis_stage_shm slot=0 gen=409 prev_pid=757762 new_pid=831490 steps=333 lost=0
[safety_arbiter pid=372756] [supervisor_d] DRIVER_RESTORED (Verified): Respawn pid=757762 -> 831490; CRC gen=412 steps=333 lost=0 (authority stays held)
[safety_arbiter pid=372756] [operatord] AUTHORITY_GRANT (Allowed): Operator granted epoch 11 (prev 10 revoked, held 1045 ms) req=verify-qnx-2
[GATE5B_RAW] stop_cmd: kill -STOP 372756 -> STOP5B_RC=0
[GATE5B_RAW] pidin_stopped: 372756   1 STOPPED        safety_arbiter
[GATE5B_RAW] watchdog_counts: before=0 during=1
[GATE5B_RAW] watchdog_event: Dec 01 12:40:17.737           aegis_drv_pci.831490             stage_hw      0  AUTONOMOUS_LEASE_INHIBIT: driver lease expired -> 0 mW latch
[GATE5B_RAW] cont_cmd: kill -CONT 372756 -> CONT5B_RC=0
[GATE5B_RAW] post_resume_confirmed: seq=1054 mode=MOTION_INHIBITED laser_mw=0 actuator_output_confirmed=true
[PASS] Gate 5b: Autonomous driver lease watchdog (drv pid=831490) inhibited 850 mW -> 0 mW while safety_arbiter pid=372756 was SIGSTOPped (stop_rc=0, state=STOPPED, cont_rc=0)
[PASS] reset_demo minimum preservation: boot_session=0x1AC4D78F6EF27 min_cbf_h=0.019mm -> 0.019mm (min_clearance=2.019mm -> 2.019mm)
[PASS] Gate 7b: Live QNX sync_clock round-trip verified (session=0x1AC4D78F6EF27, nonce=verify-qnx-sync-v28, sync_elapsed_ms=44463, snap_elapsed_ms=44463, target_age_ms=0, rtt_ms=3.8, event_seq=41->41, epoch=13->13, reserved_nonce_rtt_ms=4.8)
```

All three flagship UI screenshots ([`mockups/live_flagship_01_daylight.png`](../mockups/live_flagship_01_daylight.png), [`mockups/live_flagship_02_dark_fault.png`](../mockups/live_flagship_02_dark_fault.png), [`mockups/live_flagship_03_rearm.png`](../mockups/live_flagship_03_rearm.png)) were captured atomically via the standalone Playwright Chromium runner ([`scripts/capture-evidence.mjs`](../scripts/capture-evidence.mjs)) using synchronous WebSocket frame locking alongside rendered DOM state (including `disarm_button_disabled === false` assertions on Shots 1 and 3 and `READY TO RE-ARM` after SIGSEGV driver respawn on Shot 2) and exact-frame [`docs/evidence/unified-telemetry-snapshots.json`](evidence/unified-telemetry-snapshots.json) over live WebSocket during the exact same `0x1AC4D78F6EF27` `qnx_8_0_qemu_target` boot session immediately prior to running `./scripts/verify-gates.sh --mode qnx --reuse-session --json-out`.

## Verification Workflows: Pinned Submission Artifacts vs Clean-Room Local Reproduction

### Workflow A: Verify This Repository's Pinned Submission Artifacts
On any Linux or macOS clone (even without QNX SDP 8.0 installed):
1. Run the full host + frontend + Playwright disarm (`tests/operatorDisarm.spec.mjs`, 12/12 including delayed-ack pending-rearm disarm, 5-state authority uncertainty persistence across timeout/gateway `target_unavailable`/WS reconnect/uncorrelated `rearm_rejections_count`, full-console 5-phase coherence with Diagnostics open, stale held telemetry Disarm preservation, contradictory active and held schema-2 packet fail-closed fallback, cold-start and post-reconnect genuine monotonic `5000 ms` delayed 30 Hz stream rejection with continuous forbidden-state monitoring, `30 s` `sync_clock` expiration on failed refresh and boot/freshness-scoped milestones, `<= 250 ms` dispatch bound, and SIGSEGV same-epoch respawn recovery) + `--check-dist` + evidence suite (`28/28` `--self-test`): `./scripts/verify-gates.sh --mode host`.
2. Optionally run standalone `console/web/dist` provenance verification directly against [`docs/evidence/browser-provenance.json`](evidence/browser-provenance.json): `./scripts/verify-evidence.sh --check-dist`.
3. Only on the original submission build host (holding the exact `/root/aegis-cbf-build/qemu-vm` build directory and `merged.secpol`), run `./scripts/verify-evidence.sh --allow-no-git --qnx-artifacts --image-dir /root/aegis-cbf-build/qemu-vm --policy /root/aegis-cbf-build/merged.secpol` (plus `--strict-preboot-disk` pre-boot).

### Workflow B: Clean-Room Local QNX 8.0 Functional Reproduction
From a clean QNX SDP 8.0 installation (`source ~/qnx800/qnxsdp-env.sh`):
1. Build binaries and stage them into your QEMU VM workspace: `./scripts/build-qnx.sh --image-dir /path/to/qemu-vm`.
2. Merge `qnx/policy/aegis.secpol` cleanly with your base QEMU policy and validate via `secpolcompile -m`: `./scripts/merge-secpol.sh --base /path/to/base.secpol --out /path/to/qemu-vm/merged.secpol`.
3. Rebuild `ifs.bin` + `disk-qemu.vmdk`: `(cd /path/to/qemu-vm && mkqnximage --type=qemu --arch=x86_64 --secpol=secure --policy=/path/to/qemu-vm/merged.secpol --build)`. Because `mkqnximage` embeds local build paths and timestamps into `ifs.bin` and `disk-qemu`, clean-room builders should NOT expect bit-identical pre-boot disk SHA-256 hashes against the submission host's `manifest.json`; verify runtime safety functionally in step 4 instead.
4. Launch QEMU against the built output directory (`QNX_IMAGE_DIR=/path/to/qemu-vm/output ./scripts/run-qemu.sh --background`) and verify all 8 live QNX gates directly against your booted kernel (`./scripts/verify-gates.sh --mode qnx --serial-port 22223 --telemetry-port 28080`, which polls the serial console until QNX 8.0 confirms readiness; pass `--reuse-session` if attaching to a session already displaying the live UI).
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
[PASS] host_poll_lifecycle_selftest: partial_tx=OK simultaneous_hangup_replace=OK live_replace=OK exact_cmd_dispatch=OK
[PASS] host_daemon: schema=2 boot_epoch=0->1 mode=1 breaches=0
[PASS] gateway.test.mjs: 12/12 tests passing (strict loopback Origin allowlist, optional operator token, non-mutating sync_clock read-only probe, strict numeric coordinate + command schema, oversized TCP frame disconnect + burst coalescing, unified slow-consumer ws.bufferedAmount backpressure across telemetry and control_error replies, monotonic performance.now() queue-age expiry without blocking Disarm dispatch, bounded upstream TCP buffering with sync_clock/set_target coalescing, 250 ms command_expired ageing, 1000 ms target_backpressured stall fail-closed destroy, and disarm preemption, per-socket TCP frame cleanup across reconnects, target_unavailable & target_write_failed reporting)
[PASS] e2e_behavior.test.mjs: 1/1 end-to-end WebSocket stream, sync_clock nonce echo, unknown cmd rejection, unprimed rearm denial, crash recovery, and reset_demo minimum preservation passing
[PASS] truthContract.test.mjs: 12/12 tests passing (Number.isSafeInteger + sync object validation + symmetric HELD_CONFIRMED & ACTIVE_CONFIRMED authority guard + receipt schema validation + |d-2.0-h|<=0.015, unrounded minor breach precision 1.999->-0.001, strict hex check, bounded-RTT sync_clock challenge + preserved same-boot reconnect anchor freshness contract, finite 30 s verification lifetime with 30 ms capped drift budget over 90 min, boot/freshness-scoped verification milestones, 5-state authority contract & resolveAuthorityPresentation across console)
[PASS] operatorDisarm.spec.mjs: 12/12 passing (5 monotonic timestamps + <=250 ms bounds, delayed-ack pending-rearm disarm, 5-state uncertainty across timeout/gateway_error/WS reconnect, uncorrelated rearm_rejections_count hold retention, SIGSEGV same-epoch respawn recovery, full-console 5-phase coherence with Diagnostics open, stale held telemetry Disarm preservation, contradictory active & held schema-2 packet fail-closed fallback, cold-start & post-reconnect genuine monotonic 5000 ms delayed 30 Hz stream rejection with continuous forbidden-state observer, 30 s challenge expiration on failed refresh and boot/freshness-scoped milestones)
[PASS] verify-evidence: 28/28 public SHA-256 + 31/31 console files + 32/32 receipt path->digest bindings + 3/3 exact-frame DOM+telemetry snapshots + 8/8 parsed QNX gates matched unified boot_session=0x1AC4D78F6EF27
[PASS] verify-evidence --self-test: 28/28 negative tamper tests rejected fail-closed
```
