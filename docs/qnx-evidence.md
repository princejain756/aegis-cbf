# QNX 8.0 Native Evidence Map (AEGIS-CBF)

All 8 hardware and microkernel verification gates below (Gates 1, 2, 3, 4, 4b, 5, 5b, and 7b) were executed on **QNX Neutrino RTOS 8.0.0 (`x86_64`)** binaries cross-compiled with QNX SDP 8.0 (`qcc -Vgcc_ntox86_64 -std=c11 -Wall -Wextra -Werror`) and booted inside QEMU (`-device edu -device virtio-net-pci -device virtio-rng-pci`) under an enforcing kernel security policy (`--secpol=secure`) within one uninterrupted unified boot session (`0x18F2A0993AE19`).

Evaluation Scope: Metrics below record application correctness invariants and capability boundaries in a non-commercial QNX 8.0 QEMU (`x86_64`) hackathon environment, with zero QNX OS or middleware latency, jitter, or throughput benchmarks. All runs are functional software demonstrations and do not constitute formal legal certification or clinical validation.

| QNX 8.0 Capability | Implementation File & Mechanism | Verified Runtime Proof |
| :--- | :--- | :--- |
| Native QNX IPC (`devctl`, split resource managers) | `include/aegis_protocol.h`, `src/safety_arbiter/main.c`, `src/drv_pci_stage/main.c`, `src/ai_planner/main.c`, `src/common/authority_fsm.c` | Monotonic epoch-fenced frames over `/dev/aegis/intent`; out-of-range `planner_mode >= 4` rejected with `AEGIS_REJECT_INVALID_MODE` (`invalid_mode_rejections`); canonical strict top-level JSON command parser (`aegis_parse_operator_cmd_json()` in `include/aegis_protocol.h`) populating typed `aegis_cmd_req_t` over `DCMD_AEGIS_CMD`; mandatory `expected_epoch` + `expected_boot_session` authority fencing across `rearm_begin`, `rearm`, `set_target`, and `set_planner_mode` (with `disarm` unconditional) proven via 4-probe `live_qnx_authority_fence` (`missing_fence`, `partial_fence`, `stale_epoch` `1->2`, `wrong_session` `2->3`); non-mutating `sync_clock` probe (`Gate 7b`, `standard` & spaced `"drop_telemetry"`: `rtt_ms=2.6`, `target_age_ms=0`); privileged control isolated on `/dev/aegis/operator`; boot minimums preserved across `reset_demo` (`0.025 mm -> 0.025 mm`). |
| Kernel-Attested `secpol` Boundaries & Privileged RT Priority Partitioning | `qnx/policy/aegis.secpol`, `secpol_open(NULL, 0)` + `ctp->info.type_id` + `PROCMGR_AID_PRIORITY` + `_NTO_CHF_FIXED_PRIORITY` | Exact allowlist enforcement (`strcmp` on derived types) + QNX 8.0 privileged RT band confinement (`drv_pci_stage` `72f` [`priority:64-75`] > `safety_arbiter` `68f` [`priority:64-70`] > unprivileged ceiling `63` > `ai_planner` `10` with zero `priority`/`schedule` rights); confined `aegis_sup_t__aegis_ai_t` receives `EPERM (errno=1)` on `/dev/aegis/stage_hw`, `/dev/aegis/operator`, `DCMD_AEGIS_CMD`, `DCMD_AEGIS_EXPLOIT_PROBE`, and `SCHED_FIFO:68` escalation (`--probe-priority`); only `supervisor_d` (`aegis_sup_t`) via `/dev/aegis/operator` corroborates confined exploit probes after `waitpid()`; note non-commercial QNX SDP 8.0 omits APS (`sys/sched_aps.h` / `aps`), so determinism isolation uses `secpol` + `_NTO_CHF_FIXED_PRIORITY` |
| PCI MMIO + MSI + `InterruptAttachEvent` | `src/drv_pci_stage/main.c` (`CAPID_MSI`, `mmap_device_memory`, `InterruptAttachEvent`) | Attaches QEMU `-device edu` (`0x1234:0x11e8`), verifies `BAR0 ID=0x010000ED`, `Liveness=0x5AA50FF0`, `CAPID_MSI enable -> err=0`, dynamically allocated MSI IRQ vector `256` pulse delivery (`edu_irq_attached=true`, `edu_irq_handled_count > 0` verified at boot), owns fail-closed `DCMD_AEGIS_HW_INHIBIT`, and enforces an autonomous `100 ms` driver lease-expiry watchdog |
| Bounded IPC & Microkernel Fault Containment | `src/supervisor_d/main.c`, `src/safety_arbiter/main.c`, `src/drv_pci_stage/main.c`, `src/telemetry_gw/main.c` | Fail-closed `/dev/urandom` session minting (`random_t` secpol), `15 ms` `TimerTimeout()` across all driver `devctl()` calls, deadline-miss fail-closed hold (`DEADLINE_MISS`), centralized planner-IPC + periodic `250 ms LEASE_EXPIRED` hold (`Gate 4b`: `pre_seq=1069 final_seq=1070 mode=0 epoch=7 lease=184ms` -> OS `SIGSTOP` -> `+202ms` hold with `revoked_epoch=7==7` across `SIGCONT` and `+23` resumed `mode=0` rejections), `1500 ms` arbiter-owned operator liveness lease + `DCMD_AEGIS_OP_LINK_LOST` (`live_qnx_operator_lease`: `gw_pid=262162` `SIGSTOP` -> `OP_LINK_LOST`, `epoch=13->14`, `0 mW`), epoch/session-bound `rearm_begin -> rearm` handshake, independent driver bounds check (`aegis_validate_actuation_bounds`), bounded `devctl_timeout` + `_PULSE_CODE_COIDDEATH` fault containment with explicit `actuator_output_confirmed=false` until replacement confirmation, autonomous `100 ms` driver lease watchdog (`AUTONOMOUS_LEASE_INHIBIT` verified under `SIGSTOP` on `safety_arbiter`, `[GATE5B_RAW]` `(stop_rc=0, state=STOPPED, cont_rc=0)`), double-buffered CRC32 `/aegis_stage_shm` recovery (`lost=0`), held until explicit rearm |
| User-Space Network Stack (`io-sock`) | `src/telemetry_gw/main.c`, `include/aegis_protocol.h`, `console/gateway/server.mjs` | Local-QEMU SLIRP TCP `:8080` telemetry & operator bridge (`--read-only` drops mutating cmds while allowing `sync_clock`; fail-closed `--bind <ipv4>`), signals `DCMD_AEGIS_OP_LINK_LOST` on TCP client disconnect, enforces checked `O_NONBLOCK` sockets, `POLLNVAL` client isolation, shared canonical parser `aegis_parse_operator_cmd_json()`, and bounded `POLLOUT` TX framing. Fronted by loopback Origin-checked Node WS gateway with `TCP_NODELAY`, mandatory authority fencing (`expected_epoch`/`expected_boot_session`), `64 KiB` TCP cap, unified `ws.bufferedAmount` backpressure eviction (`250 ms` TTL), bounded upstream application queue (`command_expired`/`target_backpressured`), `disarm_preempted` purge ahead of unconditional `disarm`, reconnect `disarm` resend after stall teardown, and optional `AEGIS_OPERATOR_TOKEN`. |

## Verified QNX 8.0 Binary, Build Receipt & Unified Session Provenance (`0x18F2A0993AE19`)

All 3 screenshots, their atomic rendered DOM + exact-frame WebSocket telemetry packets, the native verification gates (transcript + structured JSON report), the browser/console provenance manifest, and the machine build receipt share the single uninterrupted QNX 8.0 QEMU boot session `0x18F2A0993AE19` (`2026-12-01T16:36:50Z`) and are cross-verified deterministically by [`scripts/verify-evidence.sh`](../scripts/verify-evidence.sh) with a non-`assert` `PYTHONOPTIMIZE=1` guard (`28/28` public SHA-256 digests, `31/31` git-verified `console/` files + `dist` digests, `32/32` build receipt bindings, `3/3` atomic snapshots, `8/8` QNX gates + `live_qnx_operator_lease` + 4-probe followup-fenced `live_qnx_authority_fence` + section-scoped `[GATE5B_RAW]` / `$ slog2info`, fail-closed git ancestry, and `36/36` negative tamper `--self-test` checks):
- Full verbatim QNX 8.0 gate output, `uname -a`, `pidin`, `/tmp/aegis_verify.log`, and `slog2info`: [docs/evidence/native-qnx-gates.txt](evidence/native-qnx-gates.txt)
- Machine-generated structured QNX gate summary JSON (`--json-out`): [docs/evidence/native-qnx-gates-result.json](evidence/native-qnx-gates-result.json)
- Machine-generated `qcc -V` + `build-qnx.sh` + `mkqnximage` build and pre-boot SHA-256 receipt: [docs/evidence/qnx-build-receipt.txt](evidence/qnx-build-receipt.txt)
- Unified-session exact-frame WebSocket telemetry packets + atomic DOM captures matching all 3 flagship screenshots: [docs/evidence/unified-telemetry-snapshots.json](evidence/unified-telemetry-snapshots.json)
- Tracked `console/` (`31/31`) + built `console/web/dist/` SHA-256 provenance pinned to `capture_build_commit`: [docs/evidence/browser-provenance.json](evidence/browser-provenance.json)
- Machine-readable source, build-input, binary, IFS image, screenshot, and suite SHA-256 manifest: [docs/evidence/manifest.json](evidence/manifest.json)

```text
d5fe3e79efbc0b03f6c5338dc1aa23c85070d265dff7e9d9b1241f25a5589110  build/qnx/supervisor_d
195cc5265d96dd0338c1898383ceafeabf8000648cb68c46ff70e8fe095ee72a  build/qnx/drv_pci_stage
492f29d8f79d21604d0e0ccffa47682341cd15cd83975c28149bfaf956e4aede  build/qnx/safety_arbiter
2af56082ff6e4add1b548eb57a7a344022b9de5fe63d72f6d412a96da73c5a8d  build/qnx/ai_planner
50a1b402e8e3f51627b7b8e118986817f235702f164f791b337dc8852a5c757e  build/qnx/telemetry_gw
d0b69b97a0a98fdcd5f697311aaf7352d979c2018106d28bd82d9af353d39805  build/qnx/aegis.secpol.bin
c50ae430fe2f17df57341f9eef903ae3493c9d0b5bc947df1940903cdefd0d76  qemu-vm/output/ifs.bin
5668a42db43b787d70b2af6aa0dbf6cc432508a709b24c7d0708b5405ee9e1f4  qemu-vm/output/disk-qemu.vmdk (pre-boot)
70d8fa3ee27c59da74f875f0bda073e8c6072e43e9a86f76cfdcb9a331a6a518  qemu-vm/output/disk-qemu (pre-boot)
9fcf00b3b176f747d4aa4b2b6a3d74018351e085c2f85d15b71e107800560b73  mockups/live_flagship_01_daylight.png
8fe3130e60564364a93f021d39e2dcb39e6838e5063df71281c728f5c9fb664b  mockups/live_flagship_02_dark_fault.png
68ba26ca643a9f48438761064e5cbc13ebaef7a7baa1e51784c6d024c7cf0649  mockups/live_flagship_03_rearm.png
cfe7dfcb8d1cc01319e041f59f923d35ce9873b684f17363703dff178ff05b0f  docs/evidence/unified-telemetry-snapshots.json
bd16526f2c6a6e7a39c736e815a3d61897ebe27e224031c2344d95e2a706d85a  docs/evidence/browser-provenance.json
21e131ef08e5c5665256f2c1fa686b0c7ed612481bd7e5a8b753d708893314ac  docs/evidence/qnx-build-receipt.txt
af900233cafe41c473f9013c4cc51d079c5903c87ef24ad7c5a5c9c8c6d98a5a  docs/evidence/native-qnx-gates.txt
04767dff88d4dcc3e895cc72f3c19a49bb1cc487405c38b3d468d24cddeb807d  docs/evidence/native-qnx-gates-result.json
```

---

## Gate 1: Fail-Closed Boot, Confinement & Privileged RT Authority

Booted `QNX noname 8.0.0 2026/10/30-09:10:05EDT x86pc x86_64` with fail-closed `/dev/urandom` session `0x18F2A0993AE19` (`aegis_sup_t -> random_t`), strict `DISARMED` power-on default (`0 mW`), and fixed-priority QNX privileged RT scheduling (`72f > 68f > 63 > 10`):

```text
QNX noname 8.0.0 2026/10/30-09:10:05EDT x86pc x86_64
[supervisor_d pid=237582] spawned drv_pci_stage as pid=245775 type=aegis_drv_t session=0x18F2A0993AE19
[drv_pci_stage pid=245775] SCHED_FIFO prio=72 applied (privileged RT band: driver 72 > arbiter 68 > unprivileged 1..63)
[drv_pci_stage pid=245775] secpol resolver: arb_derived=0x4 arb_plain=0xFFFFFFFF
[drv_pci_stage pid=245775] Initialized double-buffered CRC32 /aegis_stage_shm checkpoint
[drv_pci_stage pid=245775] PCI CAPID_MSI enable -> err=0
[drv_pci_stage pid=245775] PCI edu 0x1234:0x11e8 BAR0 ID=0x010000ED Liveness=0x5AA50FF0 irq_vector=256
[drv_pci_stage pid=245775] InterruptAttachEvent(irq=256, iid=1) armed + initial EDU IRQ raised
[drv_pci_stage pid=245775] Attached /dev/aegis/stage_hw under secpol (arbiter type enforced)
[supervisor_d pid=237582] spawned safety_arbiter as pid=249875 type=aegis_arb_t session=0x18F2A0993AE19
[safety_arbiter pid=249875] [safety_arbiter] SYSTEM_BOOT (Held): Boot DISARMED (0 mW); drv pid=245775 BAR0 0x010000ED irq=256; explicit operator arm required
[supervisor_d pid=237582] spawned ai_planner as pid=258068 type=aegis_ai_t session=0x18F2A0993AE19
[supervisor_d pid=237582] spawned telemetry_gw as pid=262162 type=aegis_net_t session=0x18F2A0993AE19

$ pidin -F '%a %b %p %H %N' | grep -E 'supervisor_d|drv_pci_stage|safety_arbiter|ai_planner|telemetry_gw'
  237582   1  10r                      supervisor_d
  249875   1  68f                      safety_arbiter
  258068   1  10f                      ai_planner
  262162   1  10r                      telemetry_gw
  823298   1  72f                      drv_pci_stage
  823298   2 254i                      drv_pci_stage
```

---

## Gate 2: Real PCI `edu` MMIO, MSI & `InterruptAttachEvent`

`drv_pci_stage` attaches QEMU PCI `edu` (`0x1234:0x11e8`) inside the confined `mem_phys:4271898624-4272947199` (`0xfea00000..0xfeafffff`) aperture, enables `CAPID_MSI`, binds `InterruptAttachEvent(irq=256)` on the assigned MSI vector to a pulse handler (`on_edu_irq_pulse`), and confirms positive IRQ delivery (`edu_irq_attached=true`, `edu_irq_handled_count > 0`) on boot.

---

## Gate 3: Negative `secpol` + Privilege Escalation + Hold Gate (`EPERM` & `REARM_REJECTED`)

Executing `ai_planner` under its confined type `aegis_sup_t__aegis_ai_t` against hardware, operator, and privileged RT scheduling boundaries triggers deterministic `EPERM (errno=1, Operation not permitted)` rejections at kernel and resource-manager boundaries (`OP_OPEN_DENIED`, `OP_CMD_DENIED`). Planner-side `DCMD_AEGIS_EXPLOIT_PROBE` on `/dev/aegis/intent` also returns `EPERM` without incrementing `secpol_denials_count`; only `supervisor_d` (`aegis_sup_t`) via `/dev/aegis/operator` after reaping confined probes with `waitpid()` increments corroborated `secpol` denials. Unfenced or malformed mutating commands fail closed inside `aegis_validate_parsed_cmd()` and the WebSocket gateway without changing arbiter counters (`missing_fence=rejected(followup_rearm_rejected)`, `partial_fence=rejected(followup_rearm_rejected)`), while a fenced unprimed `rearm` or stale-epoch / wrong-session fenced `rearm_begin` increments `rearm_rejections_count` cleanly without inflating `secpol_denials_count`:

```text
[safety_arbiter pid=249875] [secpol] SECPOL_DENIED (Denied): supervisor_d pid=237582 corroborated confined aegis_ai_t pid=741391 open(/dev/aegis/stage_hw) -> Operation not permitted (errno=1)
[safety_arbiter pid=249875] [safety_arbiter] OP_OPEN_DENIED (Denied): Denied unauthorized pid=745487 type=0x3 open(/dev/aegis/operator) -> EPERM (allowlist)
[safety_arbiter pid=249875] [safety_arbiter] OP_CMD_DENIED (Denied): Blocked DCMD_AEGIS_CMD on /dev/aegis/intent from pid=745487 (is_ai=1) -> EPERM
[safety_arbiter pid=249875] [safety_arbiter] OP_CMD_DENIED (Denied): Blocked DCMD_AEGIS_EXPLOIT_PROBE on /dev/aegis/intent from pid=745487 (is_ai=1) -> EPERM
[safety_arbiter pid=249875] [safety_arbiter] REARM_REJECTED (Denied): Trusted arbiter rejected rearm: hold duration < 750 ms or missing rearm_begin
[safety_arbiter pid=249875] [safety_arbiter] REARM_REJECTED (Denied): Trusted arbiter rejected rearm_begin: stale expected_epoch or boot_session
```

---

## Gate 4 & Gate 4b: Frame-Bound MLP + QP CBF, Stale-Epoch Replay & Planner-Freeze Lease Hold

After trusted server-side 1052 ms hold (`rearm_begin -> rearm`, `req=verify-qnx-1`), `safety_arbiter` validates `planner_mode < AEGIS_PLANNER_MODE_COUNT` (`AEGIS_REJECT_INVALID_MODE` + `invalid_mode_rejections` with zero bitwise mode aliasing), records `last_accepted_frame_mode`, `last_actuated_frame_mode`, and per-mode counters (`mode_cbf_projections[4]`, `mode_stale_rejections[4]`), asserts `boot_session` invariance and integer `invalid_mode_rejections == 0` across all gates, binds `CBF_PROJECTION` and `FRAME_REJECTED` events to processed `motion_frame_t.planner_mode`, rejects stale-epoch `mode=3` frames while confirming `last_actuated_seq=1064 < 1065`, enforces multi-capsule TV-CBF filtering across both carotid capsules and the `28.0 mm` rigid shaft (`breaches=0`), checks centralized `check_and_handle_lease_expiry()` across both periodic timer ticks and incoming planner IPC, and in Gate 4b tracks `pre_seq=1069 -> final_seq=1070` (`mode=0, epoch=7, lease=184ms`) across an OS `kill -STOP 258068` against `ai_planner`, asserting `revoked_epoch == 7` and `0 mW` confirmed across `SIGCONT` (`+23` resumed `mode=0` rejections) until explicit operator re-arm (`verify-qnx-1b`):

```text
[safety_arbiter pid=249875] [operatord] AUTHORITY_GRANT (Allowed): Operator granted epoch 7 (prev 6 revoked, held 1052 ms) req=verify-qnx-1
[safety_arbiter pid=249875] [safety_arbiter] CBF_PROJECTION (Projected): seq=1061 mode=1 branch=branch h=+0.21mm r_dot=-0.47; projected safe velocity (0 mW)
[safety_arbiter pid=249875] [safety_arbiter] FRAME_REJECTED (Denied): Planner frame seq=1065 mode=3 epoch=6 cur_epoch=7 rejected: Stale Authority Epoch
[safety_arbiter pid=249875] [safety_arbiter] CBF_PROJECTION (Projected): seq=1069 mode=0 branch=branch h=+0.16mm r_dot=+0.76; projected safe velocity (0 mW)
[safety_arbiter pid=249875] [drv_pci_stage] LEASE_EXPIRED (Inhibited): 250 ms lease expired; 0 mW confirmed latch; epoch 7 revoked
[PASS] Gate 4: Mode-1 CBF projection (frame seq=1061 mode=1, +2 post-ack mode_cbf_projections[1], breaches=0) + Mode-3 stale replay (rejected seq=1065 mode=3 epoch=6 cur_epoch=7, last_actuated_seq=1064 < 1065, +1 post-ack mode_stale_rejections[3]) verified
[PASS] Gate 4b: Frame receipt (pre_seq=1069 final_seq=1070 mode=0 epoch=7, lease=184ms) -> OS SIGSTOP (pid=258068, rc=0) -> LEASE_EXPIRED hold (+202ms, revoked_epoch=7==7, 0 mW confirmed) -> SIGCONT (rc=0, +23 resumed mode=0 proposals rejected while held)
```

---

## Gate 5 & Gate 5b: `SIGSEGV` Fault Containment, Autonomous Watchdog (`SIGSTOP`), Operator Lease & CRC32 Recovery

Injecting `kill -11 741378` into live `drv_pci_stage` triggers bounded `devctl_timeout` disconnect handling (`cmd latch off (output unconfirmed)` with `actuator_output_confirmed=false`), double-buffered CRC32 shared-memory recovery (`lost=0`), and confirmed `0 mW` inhibit upon replacement respawn (`pid=823298`) held until explicit 1043 ms operator rearm (`verify-qnx-2`). Suspending `safety_arbiter pid=249875` via `kill -STOP` while active (`850 mW`) proves `drv_pci_stage`'s `100 ms` watchdog triggers `AUTONOMOUS_LEASE_INHIBIT` (verified with `[GATE5B_RAW]` + `1..10`-record `$ slog2info` output), `live_qnx_operator_lease` proves suspending `telemetry_gw pid=262162` trips the arbiter's `1500 ms` operator liveness lease (`OP_LINK_LOST`, `epoch=13->14`, `0 mW`) while planner frames stay active, followed by `reset_demo` minimum preservation (`0.008 mm -> 0.008 mm`), 4-probe `live_qnx_authority_fence` (`followup_rearm_rejected=true`), and Gate 7b dual `sync_clock` probes (`rtt_ms=2.4`, `3.6`, `target_age_ms=0`):

```text
[safety_arbiter pid=249875] [drv_pci_stage] SIGSEGV_FAULT (Inhibited): Fault on driver pid=741378 (devctl_timeout); cmd latch off (output unconfirmed); epoch 9 revoked
[drv_pci_stage pid=823298] Recovered CRC32 /aegis_stage_shm slot=0 gen=89 prev_pid=741378 new_pid=823298 steps=67 lost=0
[safety_arbiter pid=249875] [supervisor_d] DRIVER_RESTORED (Verified): Respawn pid=741378 -> 823298; CRC gen=92 steps=67 lost=0 (authority stays held)
[safety_arbiter pid=249875] [operatord] AUTHORITY_GRANT (Allowed): Operator granted epoch 11 (prev 10 revoked, held 1043 ms) req=verify-qnx-2
[GATE5B_RAW] stop_cmd: kill -STOP 249875 -> STOP5B_RC=0
[GATE5B_RAW] pidin_stopped: 249875   1 STOPPED        safety_arbiter
[GATE5B_RAW] watchdog_counts: before=0 during=1
[GATE5B_RAW] watchdog_event: Dec 01 16:36:30.300           aegis_drv_pci.823298             stage_hw      0  AUTONOMOUS_LEASE_INHIBIT: driver lease expired -> 0 mW latch
[GATE5B_RAW] cont_cmd: kill -CONT 249875 -> CONT5B_RC=0
[GATE5B_RAW] post_resume_confirmed: seq=1229 mode=MOTION_INHIBITED laser_mw=0 actuator_output_confirmed=true
[PASS] Gate 5b: Autonomous driver lease watchdog (drv pid=823298) inhibited 850 mW -> 0 mW while safety_arbiter pid=249875 was SIGSTOPped (stop_rc=0, state=STOPPED, cont_rc=0)
[PASS] live_qnx_operator_lease: gw_pid=262162 stop_rc=0 cont_rc=0 epoch=13->14 revoked_epoch=13 event=OP_LINK_LOST
[PASS] reset_demo minimum preservation: boot_session=0x18F2A0993AE19 min_cbf_h=0.008mm -> 0.008mm (min_clearance=2.008mm -> 2.008mm)
[PASS] live_qnx_authority_fence: session=0x18F2A0993AE19 cur_epoch=15 missing_fence=rejected(followup_rearm_rejected) partial_fence=rejected(followup_rearm_rejected) stale_epoch=rejected(3->4) wrong_session=rejected(4->5)
[PASS] Gate 7b: Live QNX sync_clock probes verified | standard(session=0x18F2A0993AE19, nonce=verify-qnx-sync-v29, sync_elapsed_ms=54678, snap_elapsed_ms=54678, target_age_ms=0, rtt_ms=2.4, event_seq=50->50, epoch=15->15) | reserved_nonce(session=0x18F2A0993AE19, nonce=drop_telemetry, sync_elapsed_ms=54720, snap_elapsed_ms=54720, target_age_ms=0, rtt_ms=3.6, event_seq=50->50, epoch=15->15)
```

All three flagship UI screenshots ([`mockups/live_flagship_01_daylight.png`](../mockups/live_flagship_01_daylight.png), [`mockups/live_flagship_02_dark_fault.png`](../mockups/live_flagship_02_dark_fault.png), [`mockups/live_flagship_03_rearm.png`](../mockups/live_flagship_03_rearm.png)) were captured atomically via the standalone Playwright Chromium runner ([`scripts/capture-evidence.mjs`](../scripts/capture-evidence.mjs)) using synchronous WebSocket frame locking alongside rendered DOM state (including `disarm_button_disabled === false` assertions on Shots 1 and 3 and `READY TO RE-ARM` after SIGSEGV driver respawn on Shot 2) and exact-frame [`docs/evidence/unified-telemetry-snapshots.json`](evidence/unified-telemetry-snapshots.json) over live WebSocket during the exact same `0x18F2A0993AE19` `qnx_8_0_qemu_target` boot session immediately prior to running `./scripts/verify-gates.sh --mode qnx --reuse-session --json-out`.

## Verification Workflows: Pinned Submission Artifacts vs Clean-Room Local Reproduction

### Workflow A: Verify This Repository's Pinned Submission Artifacts
On any Linux or macOS clone (even without QNX SDP 8.0 installed):
1. Run `./scripts/verify-gates.sh --mode host`: C11 (`14/14`, `negative_24=OK`), OOD eval (`1,000` eps), `host_authority_lifecycle_selftest`, `telemetry_gw_host`, gateway (`13/13` mandatory fencing + backpressure preemption + reconnect disarm), delayed TCP forwarding proxy E2E (`3/3`), `truthContract` (`12/12`), Playwright (`operatorDisarm.spec.mjs`, `12/12`), `--check-dist`, and `36/36` `--self-test` tamper rejections.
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
[PASS] test_canonical_command_parser_differential: compact_vs_spaced=OK fences=OK negative_24=OK
[PASS] test_lease_expiry_and_pending_rearm_epoch_binding: ipc_expiry=OK epoch_bump=1->2 fence_isolation=OK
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
[PASS] host_authority_lifecycle_selftest: armed_begin=rejected planner_ipc_expiry=clean cross_epoch_rearm=rejected op_lease_expiry=OP_LINK_LOST
[PASS] host_poll_lifecycle_selftest: partial_tx=OK simultaneous_hangup_replace=OK live_replace=OK exact_cmd_dispatch=OK
[PASS] host_daemon: schema=2 boot_epoch=0->1 mode=1 breaches=0
[PASS] gateway.test.mjs: 13/13 tests passing (Origin allowlist, mandatory expected_epoch/expected_boot_session fence schema, read-only sync_clock probe, TCP queueing, disarm preemption & reconnect disarm resend)
[PASS] e2e_behavior.test.mjs: 3/3 end-to-end WebSocket stream, sync_clock echo, unfenced/partial rejection, delayed TCP forwarding latency bounds, stale/wrong-session rejection, and native operator-link loss hold
[PASS] truthContract.test.mjs: 12/12 tests passing (Number.isSafeInteger, symmetric held/active authority validation, 30 s sync_clock freshness lifetime, boot/freshness-scoped milestones)
[PASS] operatorDisarm.spec.mjs: 12/12 passing (5 monotonic timestamps + <=250 ms bounds, delayed-ack disarm, 5-state uncertainty, SIGSEGV respawn recovery, 5000 ms delayed stream rejection, 30 s challenge expiry)
[PASS] verify-evidence: 28/28 public SHA-256 + 31/31 console files + 32/32 receipt path->digest bindings + 3/3 exact-frame DOM+telemetry snapshots + 8/8 parsed QNX gates matched unified boot_session=0x18F2A0993AE19
[PASS] verify-evidence --self-test: 36/36 negative tamper tests rejected fail-closed
```
