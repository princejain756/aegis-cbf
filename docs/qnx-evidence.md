# QNX 8.0 Native Evidence Map (AEGIS-CBF)

All 8 hardware and microkernel verification gates below (Gates 1, 2, 3, 4, 4b, 5, 5b, and 7b) were executed on **QNX Neutrino RTOS 8.0.0 (`x86_64`)** binaries cross-compiled with QNX SDP 8.0 (`qcc -Vgcc_ntox86_64 -std=c11 -Wall -Wextra -Werror`) and booted inside QEMU (`-device edu -device virtio-net-pci -device virtio-rng-pci`) under an enforcing kernel security policy (`--secpol=secure`) within one uninterrupted unified boot session (`0x1B64C602007B9`).

Evaluation Scope: Metrics below record application correctness invariants and capability boundaries in a non-commercial QNX 8.0 QEMU (`x86_64`) hackathon environment, with zero QNX OS or middleware latency, jitter, or throughput benchmarks. All runs are functional software demonstrations and do not constitute formal legal certification or clinical validation.

| QNX 8.0 Capability | Implementation File & Mechanism | Verified Runtime Proof |
| :--- | :--- | :--- |
| Native QNX IPC (`devctl`, split resource managers) | `include/aegis_protocol.h`, `src/safety_arbiter/main.c`, `src/drv_pci_stage/main.c`, `src/ai_planner/main.c`, `src/common/authority_fsm.c` | Monotonic epoch-fenced frames over `/dev/aegis/intent`; out-of-range `planner_mode >= 4` rejected with `AEGIS_REJECT_INVALID_MODE` (`invalid_mode_rejections`); canonical strict top-level JSON command parser (`aegis_parse_operator_cmd_json()` in `include/aegis_protocol.h`) populating typed `aegis_cmd_req_t` over `DCMD_AEGIS_CMD`; mandatory `expected_epoch` + `expected_boot_session` authority fencing across `rearm_begin`, `rearm`, `set_target`, and `set_planner_mode` (with `disarm` unconditional) proven via 4-probe `live_qnx_authority_fence` (`missing_fence`, `partial_fence`, `stale_epoch` `1->2`, `wrong_session` `2->3`); non-mutating `sync_clock` probe (`Gate 7b`, `standard` & spaced `"drop_telemetry"`: `rtt_ms=2.6`, `target_age_ms=0`); privileged control isolated on `/dev/aegis/operator`; boot minimums preserved across `reset_demo` (`0.025 mm -> 0.025 mm`). |
| Kernel-Attested `secpol` Boundaries & Privileged RT Priority Partitioning | `qnx/policy/aegis.secpol`, `secpol_open(NULL, 0)` + `ctp->info.type_id` + `PROCMGR_AID_PRIORITY` + `_NTO_CHF_FIXED_PRIORITY` | Exact allowlist enforcement (`strcmp` on derived types) + QNX 8.0 privileged RT band confinement (`drv_pci_stage` `72f` [`priority:64-75`] > `safety_arbiter` `68f` [`priority:64-70`] > unprivileged ceiling `63` > `ai_planner` `10` with zero `priority`/`schedule` rights); confined `aegis_sup_t__aegis_ai_t` receives `EPERM (errno=1)` on `/dev/aegis/stage_hw`, `/dev/aegis/operator`, `DCMD_AEGIS_CMD`, and `SCHED_FIFO:68` escalation (`--probe-priority`); note non-commercial QNX SDP 8.0 omits APS (`sys/sched_aps.h` / `aps`), so determinism isolation uses `secpol` + `_NTO_CHF_FIXED_PRIORITY` |
| PCI MMIO + MSI + `InterruptAttachEvent` | `src/drv_pci_stage/main.c` (`CAPID_MSI`, `mmap_device_memory`, `InterruptAttachEvent`) | Attaches QEMU `-device edu` (`0x1234:0x11e8`), verifies `BAR0 ID=0x010000ED`, `Liveness=0x5AA50FF0`, `CAPID_MSI enable -> err=0`, dynamically allocated MSI IRQ vector `259` pulse delivery (`edu_irq_attached=true`, `edu_irq_handled_count > 0` verified at boot), owns fail-closed `DCMD_AEGIS_HW_INHIBIT`, and enforces an autonomous `100 ms` driver lease-expiry watchdog |
| Bounded IPC & Microkernel Fault Containment | `src/supervisor_d/main.c`, `src/safety_arbiter/main.c`, `src/drv_pci_stage/main.c` | Fail-closed `/dev/urandom` session minting (`random_t` secpol), `15 ms` `TimerTimeout()` across all driver `devctl()` calls, deadline-miss fail-closed hold (`DEADLINE_MISS`), isolated planner-freeze `250 ms LEASE_EXPIRED` hold (`Gate 4b`: `pre_seq=1054 final_seq=1055 mode=0 epoch=5 lease=198ms` -> OS `SIGSTOP` -> `+215ms` hold with `revoked_epoch=5==5` across `SIGCONT` and `+24` resumed `mode=0` rejections), independent driver bounds check (`aegis_validate_actuation_bounds`), bounded `devctl_timeout` + `_PULSE_CODE_COIDDEATH` fault containment with explicit `actuator_output_confirmed=false` until replacement confirmation, autonomous `100 ms` driver lease watchdog (`AUTONOMOUS_LEASE_INHIBIT` verified under `SIGSTOP` on `safety_arbiter`, `[GATE5B_RAW]` `(stop_rc=0, state=STOPPED, cont_rc=0)`), double-buffered CRC32 `/aegis_stage_shm` recovery (`lost=0`), held until explicit rearm |
| User-Space Network Stack (`io-sock`) | `src/telemetry_gw/main.c`, `include/aegis_protocol.h`, `console/gateway/server.mjs` | Local-QEMU SLIRP TCP `:8080` telemetry & operator bridge (`--read-only` drops mutating cmds while allowing `sync_clock`; fail-closed `--bind <ipv4>`), checked `O_NONBLOCK` sockets, `POLLNVAL` client isolation, shared canonical parser `aegis_parse_operator_cmd_json()`, and bounded `POLLOUT` TX framing. Fronted by loopback Origin-checked Node WS gateway with `TCP_NODELAY`, mandatory authority fencing (`expected_epoch`/`expected_boot_session`), `64 KiB` TCP cap, unified `ws.bufferedAmount` backpressure eviction (`250 ms` TTL), bounded upstream application queue (`command_expired`/`target_backpressured`), `disarm_preempted` purge ahead of unconditional `disarm`, and optional `AEGIS_OPERATOR_TOKEN`. |

## Verified QNX 8.0 Binary, Build Receipt & Unified Session Provenance (`0x1B64C602007B9`)

All 3 screenshots, their atomic rendered DOM + exact-frame WebSocket telemetry packets, the native verification gates (transcript + structured JSON report), the browser/console provenance manifest, and the machine build receipt share the single uninterrupted QNX 8.0 QEMU boot session `0x1B64C602007B9` (`2026-12-01T15:56:36Z`) and are cross-verified deterministically by [`scripts/verify-evidence.sh`](../scripts/verify-evidence.sh) with a non-`assert` `PYTHONOPTIMIZE=1` guard (`28/28` public SHA-256 digests, `31/31` git-verified `console/` files + `dist` digests, `32/32` build receipt bindings, `3/3` atomic snapshots, `8/8` QNX gates + 4-probe `live_qnx_authority_fence` + section-scoped `[GATE5B_RAW]` / `$ slog2info`, fail-closed git ancestry, and `34/34` negative tamper `--self-test` checks):
- Full verbatim QNX 8.0 gate output, `uname -a`, `pidin`, `/tmp/aegis_verify.log`, and `slog2info`: [docs/evidence/native-qnx-gates.txt](evidence/native-qnx-gates.txt)
- Machine-generated structured QNX gate summary JSON (`--json-out`): [docs/evidence/native-qnx-gates-result.json](evidence/native-qnx-gates-result.json)
- Machine-generated `qcc -V` + `build-qnx.sh` + `mkqnximage` build and pre-boot SHA-256 receipt: [docs/evidence/qnx-build-receipt.txt](evidence/qnx-build-receipt.txt)
- Unified-session exact-frame WebSocket telemetry packets + atomic DOM captures matching all 3 flagship screenshots: [docs/evidence/unified-telemetry-snapshots.json](evidence/unified-telemetry-snapshots.json)
- Tracked `console/` (`31/31`) + built `console/web/dist/` SHA-256 provenance pinned to `capture_build_commit`: [docs/evidence/browser-provenance.json](evidence/browser-provenance.json)
- Machine-readable source, build-input, binary, IFS image, screenshot, and suite SHA-256 manifest: [docs/evidence/manifest.json](evidence/manifest.json)

```text
331659611786a62499a4cd1edde4c9d0bc8276a411fb5b12a216b4e08eb5861e  build/qnx/supervisor_d
195cc5265d96dd0338c1898383ceafeabf8000648cb68c46ff70e8fe095ee72a  build/qnx/drv_pci_stage
b63334479044a24f3c96cf10ba01bbf554086fb650329b915b554ee2663ea0d8  build/qnx/safety_arbiter
d35d3704b607ba941543c7075daa0cd922f7bdb1fe0c2fa1edda38da55af7e2b  build/qnx/ai_planner
e98ce22b06471621a22b92503af78d5445861b2acbad1cb68c2cc0ac8195c582  build/qnx/telemetry_gw
d0b69b97a0a98fdcd5f697311aaf7352d979c2018106d28bd82d9af353d39805  build/qnx/aegis.secpol.bin
d603c626bc0b7b1695a6e7f9af91c8d3608627b1936746d55492d4fb82c2d0d8  qemu-vm/output/ifs.bin
5668a42db43b787d70b2af6aa0dbf6cc432508a709b24c7d0708b5405ee9e1f4  qemu-vm/output/disk-qemu.vmdk (pre-boot)
cee8af25ce736f2d0ef35566312af65eda2d3a550189e24ac6c216c2ee6c3d2e  qemu-vm/output/disk-qemu (pre-boot)
87da3611b78d499b67e9c27c8ad8f4933f719b4a3565345e5  mockups/live_flagship_01_daylight.png
b23dc4617befee239c430931dece5fc9b8a45e805d16fa182ac936e792e505e9  mockups/live_flagship_02_dark_fault.png
7b4ee1219e72c43c1275048d04393cb528628cd7fb5a9b1d1593647a3b2f9fe9  mockups/live_flagship_03_rearm.png
07fa2768c1cfb0db3c8e9c6e855cff551989d89a4e31f44d2eb794336ce78c7e  docs/evidence/unified-telemetry-snapshots.json
4387632e616065a53e188ed21bba6f1c95ce25907570aa8b3d011c726dcb6571  docs/evidence/browser-provenance.json
d5053550b0b3b104e524288c386aa9d1f459d43fde37ff659fd62ecdb8f131cb  docs/evidence/qnx-build-receipt.txt
1c53b5af3f64fefcbce38ac082843be9adb2100e383c46f578d3cc679c77fea2  docs/evidence/native-qnx-gates.txt
db939b716272e02329620f5ed830a946519e523da3f6f29ad604a2f77994d18c  docs/evidence/native-qnx-gates-result.json
```

---

## Gate 1: Fail-Closed Boot, Confinement & Privileged RT Authority

Booted `QNX noname 8.0.0 2026/10/30-09:10:05EDT x86pc x86_64` with fail-closed `/dev/urandom` session `0x1B64C602007B9` (`aegis_sup_t -> random_t`), strict `DISARMED` power-on default (`0 mW`), and fixed-priority QNX privileged RT scheduling (`72f > 68f > 63 > 10`):

```text
QNX noname 8.0.0 2026/10/30-09:10:05EDT x86pc x86_64
[supervisor_d pid=237582] spawned drv_pci_stage as pid=245777 type=aegis_drv_t session=0x1B64C602007B9
[drv_pci_stage pid=245777] SCHED_FIFO prio=72 applied (privileged RT band: driver 72 > arbiter 68 > unprivileged 1..63)
[drv_pci_stage pid=245777] secpol resolver: arb_derived=0x4 arb_plain=0xFFFFFFFF
[drv_pci_stage pid=245777] Initialized double-buffered CRC32 /aegis_stage_shm checkpoint
[drv_pci_stage pid=245777] PCI CAPID_MSI enable -> err=0
[drv_pci_stage pid=245777] PCI edu 0x1234:0x11e8 BAR0 ID=0x010000ED Liveness=0x5AA50FF0 irq_vector=259
[drv_pci_stage pid=245777] InterruptAttachEvent(irq=259, iid=1) armed + initial EDU IRQ raised
[drv_pci_stage pid=245777] Attached /dev/aegis/stage_hw under secpol (arbiter type enforced)
[supervisor_d pid=237582] spawned safety_arbiter as pid=258067 type=aegis_arb_t session=0x1B64C602007B9
[safety_arbiter pid=258067] [safety_arbiter] SYSTEM_BOOT (Held): Boot DISARMED (0 mW); drv pid=245777 BAR0 0x010000ED irq=259; explicit operator arm required
[supervisor_d pid=237582] spawned ai_planner as pid=262162 type=aegis_ai_t session=0x1B64C602007B9
[supervisor_d pid=237582] spawned telemetry_gw as pid=266256 type=aegis_net_t session=0x1B64C602007B9

$ pidin -F '%a %b %p %H %N' | grep -E 'supervisor_d|drv_pci_stage|safety_arbiter|ai_planner|telemetry_gw'
  237582   1  10r                      supervisor_d
  258067   1  68f                      safety_arbiter
  262162   1  10f                      ai_planner
  266256   1  10r                      telemetry_gw
  815106   1  72f                      drv_pci_stage
  815106   2 254i                      drv_pci_stage
```

---

## Gate 2: Real PCI `edu` MMIO, MSI & `InterruptAttachEvent`

`drv_pci_stage` attaches QEMU PCI `edu` (`0x1234:0x11e8`) inside the confined `mem_phys:4271898624-4272947199` (`0xfea00000..0xfeafffff`) aperture, enables `CAPID_MSI`, binds `InterruptAttachEvent(irq=259)` on the assigned MSI vector to a pulse handler (`on_edu_irq_pulse`), and confirms positive IRQ delivery (`edu_irq_attached=true`, `edu_irq_handled_count > 0`) on boot.

---

## Gate 3: Negative `secpol` + Privilege Escalation + Hold Gate (`EPERM` & `REARM_REJECTED`)

Executing `ai_planner` under its confined type `aegis_sup_t__aegis_ai_t` against hardware, operator, and privileged RT scheduling boundaries triggers deterministic `EPERM (errno=1, Operation not permitted)` rejections at kernel and resource-manager boundaries (`OP_OPEN_DENIED`, `OP_CMD_DENIED`). Unfenced or malformed mutating commands fail closed inside `aegis_validate_parsed_cmd()` and the WebSocket gateway without changing arbiter counters (`missing_fence=rejected`, `partial_fence=rejected`), while a fenced unprimed `rearm` or stale-epoch / wrong-session fenced `rearm_begin` increments `rearm_rejections_count` cleanly without inflating `secpol_denials_count`:

```text
[safety_arbiter pid=258067] [safety_arbiter] OP_OPEN_DENIED (Denied): Denied unauthorized pid=913425 type=0x7 open(/dev/aegis/operator) -> EPERM (allowlist)
[safety_arbiter pid=258067] [safety_arbiter] OP_CMD_DENIED (Denied): Blocked DCMD_AEGIS_CMD on /dev/aegis/intent from pid=786449 (is_ai=1) -> EPERM
[safety_arbiter pid=258067] [safety_arbiter] REARM_REJECTED (Denied): Trusted arbiter rejected rearm: hold duration < 750 ms or missing rearm_begin
[safety_arbiter pid=258067] [safety_arbiter] REARM_REJECTED (Denied): Trusted arbiter rejected rearm_begin: stale expected_epoch or boot_session
```

---

## Gate 4 & Gate 4b: Frame-Bound MLP + QP CBF, Stale-Epoch Replay & Planner-Freeze Lease Hold

After trusted server-side 1052 ms hold (`rearm_begin -> rearm`, `req=verify-qnx-1`), `safety_arbiter` validates `planner_mode < AEGIS_PLANNER_MODE_COUNT` (`AEGIS_REJECT_INVALID_MODE` + `invalid_mode_rejections` with zero bitwise mode aliasing), records `last_accepted_frame_mode`, `last_actuated_frame_mode`, and per-mode counters (`mode_cbf_projections[4]`, `mode_stale_rejections[4]`), asserts `boot_session` invariance and integer `invalid_mode_rejections == 0` across all gates, binds `CBF_PROJECTION` and `FRAME_REJECTED` events to processed `motion_frame_t.planner_mode`, rejects stale-epoch `mode=3` frames while confirming `last_actuated_seq=1050 < 1051`, enforces multi-capsule TV-CBF filtering across both carotid capsules and the `28.0 mm` rigid shaft (`breaches=0`), and in Gate 4b tracks `pre_seq=1054 -> final_seq=1055` (`mode=0, epoch=5, lease=198ms`) across an OS `kill -STOP 262162` against `ai_planner`, asserting `revoked_epoch == 5` and `0 mW` confirmed across `SIGCONT` (`+24` resumed `mode=0` rejections) until explicit operator re-arm (`verify-qnx-1b`):

```text
[safety_arbiter pid=258067] [operatord] AUTHORITY_GRANT (Allowed): Operator granted epoch 5 (prev 4 revoked, held 1052 ms) req=verify-qnx-1
[safety_arbiter pid=258067] [safety_arbiter] CBF_PROJECTION (Projected): seq=1047 mode=1 branch=branch h=+0.11mm r_dot=+0.77; projected safe velocity (0 mW)
[safety_arbiter pid=258067] [safety_arbiter] FRAME_REJECTED (Denied): Planner frame seq=1051 mode=3 epoch=4 cur_epoch=5 rejected: Stale Authority Epoch
[safety_arbiter pid=258067] [safety_arbiter] CBF_PROJECTION (Projected): seq=1054 mode=0 branch=branch h=+0.11mm r_dot=-0.27; projected safe velocity (0 mW)
[safety_arbiter pid=258067] [drv_pci_stage] LEASE_EXPIRED (Inhibited): 250 ms lease expired; 0 mW confirmed latch; epoch 5 revoked
[PASS] Gate 4: Mode-1 CBF projection (frame seq=1047 mode=1, +1 post-ack mode_cbf_projections[1], breaches=0) + Mode-3 stale replay (rejected seq=1051 mode=3 epoch=4 cur_epoch=5, last_actuated_seq=1050 < 1051, +1 post-ack mode_stale_rejections[3]) verified
[PASS] Gate 4b: Frame receipt (pre_seq=1054 final_seq=1055 mode=0 epoch=5, lease=198ms) -> OS SIGSTOP (pid=262162, rc=0) -> LEASE_EXPIRED hold (+215ms, revoked_epoch=5==5, 0 mW confirmed) -> SIGCONT (rc=0, +24 resumed mode=0 proposals rejected while held)
```

---

## Gate 5 & Gate 5b: `SIGSEGV` Fault Containment, Autonomous Watchdog (`SIGSTOP`) & CRC32 Recovery

Injecting `kill -11 741378` into live `drv_pci_stage` triggers bounded `devctl_timeout` disconnect handling (`cmd latch off (output unconfirmed)` with `actuator_output_confirmed=false`), double-buffered CRC32 shared-memory recovery (`lost=0`), and confirmed `0 mW` inhibit upon replacement respawn (`pid=815106`) held until explicit 1045 ms operator rearm (`verify-qnx-2`). Suspending `safety_arbiter pid=258067` via `kill -STOP` while active (`850 mW`) proves `drv_pci_stage`'s `100 ms` watchdog triggers `AUTONOMOUS_LEASE_INHIBIT` (verified with `[GATE5B_RAW]` + `1..10`-record `$ slog2info` output), followed by `reset_demo` minimum preservation (`0.025 mm -> 0.025 mm`), 4-probe `live_qnx_authority_fence`, and Gate 7b dual `sync_clock` probes (`rtt_ms=2.6`, `target_age_ms=0`):

```text
[safety_arbiter pid=258067] [drv_pci_stage] SIGSEGV_FAULT (Inhibited): Fault on driver pid=741378 (devctl_timeout); cmd latch off (output unconfirmed); epoch 7 revoked
[drv_pci_stage pid=815106] Recovered CRC32 /aegis_stage_shm slot=0 gen=375 prev_pid=741378 new_pid=815106 steps=305 lost=0
[safety_arbiter pid=258067] [supervisor_d] DRIVER_RESTORED (Verified): Respawn pid=741378 -> 815106; CRC gen=378 steps=305 lost=0 (authority stays held)
[safety_arbiter pid=258067] [operatord] AUTHORITY_GRANT (Allowed): Operator granted epoch 9 (prev 8 revoked, held 1045 ms) req=verify-qnx-2
[GATE5B_RAW] stop_cmd: kill -STOP 258067 -> STOP5B_RC=0
[GATE5B_RAW] pidin_stopped: 258067   1 STOPPED        safety_arbiter
[GATE5B_RAW] watchdog_counts: before=0 during=1
[GATE5B_RAW] watchdog_event: Dec 01 15:56:23.274           aegis_drv_pci.815106             stage_hw      0  AUTONOMOUS_LEASE_INHIBIT: driver lease expired -> 0 mW latch
[GATE5B_RAW] cont_cmd: kill -CONT 258067 -> CONT5B_RC=0
[GATE5B_RAW] post_resume_confirmed: seq=1217 mode=MOTION_INHIBITED laser_mw=0 actuator_output_confirmed=true
[PASS] Gate 5b: Autonomous driver lease watchdog (drv pid=815106) inhibited 850 mW -> 0 mW while safety_arbiter pid=258067 was SIGSTOPped (stop_rc=0, state=STOPPED, cont_rc=0)
[PASS] reset_demo minimum preservation: boot_session=0x1B64C602007B9 min_cbf_h=0.025mm -> 0.025mm (min_clearance=2.025mm -> 2.025mm)
[PASS] live_qnx_authority_fence: session=0x1B64C602007B9 cur_epoch=11 missing_fence=rejected partial_fence=rejected stale_epoch=rejected(1->2) wrong_session=rejected(2->3)
[PASS] Gate 7b: Live QNX sync_clock probes verified | standard(session=0x1B64C602007B9, nonce=verify-qnx-sync-v29, sync_elapsed_ms=47737, snap_elapsed_ms=47737, target_age_ms=0, rtt_ms=2.6, event_seq=40->40, epoch=11->11) | reserved_nonce(session=0x1B64C602007B9, nonce=drop_telemetry, sync_elapsed_ms=47777, snap_elapsed_ms=47777, target_age_ms=0, rtt_ms=2.6, event_seq=40->40, epoch=11->11)
```

All three flagship UI screenshots ([`mockups/live_flagship_01_daylight.png`](../mockups/live_flagship_01_daylight.png), [`mockups/live_flagship_02_dark_fault.png`](../mockups/live_flagship_02_dark_fault.png), [`mockups/live_flagship_03_rearm.png`](../mockups/live_flagship_03_rearm.png)) were captured atomically via the standalone Playwright Chromium runner ([`scripts/capture-evidence.mjs`](../scripts/capture-evidence.mjs)) using synchronous WebSocket frame locking alongside rendered DOM state (including `disarm_button_disabled === false` assertions on Shots 1 and 3 and `READY TO RE-ARM` after SIGSEGV driver respawn on Shot 2) and exact-frame [`docs/evidence/unified-telemetry-snapshots.json`](evidence/unified-telemetry-snapshots.json) over live WebSocket during the exact same `0x1B64C602007B9` `qnx_8_0_qemu_target` boot session immediately prior to running `./scripts/verify-gates.sh --mode qnx --reuse-session --json-out`.

## Verification Workflows: Pinned Submission Artifacts vs Clean-Room Local Reproduction

### Workflow A: Verify This Repository's Pinned Submission Artifacts
On any Linux or macOS clone (even without QNX SDP 8.0 installed):
1. Run `./scripts/verify-gates.sh --mode host`: C11 (`13/13`, `negative_24=OK`), OOD eval (`1,000` eps), `telemetry_gw_host`, gateway (`13/13` mandatory fencing + backpressure preemption), delayed TCP forwarding proxy E2E (`2/2`), `truthContract` (`12/12`), Playwright (`operatorDisarm.spec.mjs`, `12/12`), `--check-dist`, and `34/34` `--self-test` tamper rejections.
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
[PASS] gateway.test.mjs: 13/13 tests passing (Origin allowlist, mandatory expected_epoch/expected_boot_session fence schema, read-only sync_clock probe, TCP queueing & disarm preemption)
[PASS] e2e_behavior.test.mjs: 2/2 end-to-end WebSocket stream, sync_clock echo, unfenced/partial rejection, delayed TCP forwarding latency bounds, and stale/wrong-session rejection
[PASS] truthContract.test.mjs: 12/12 tests passing (Number.isSafeInteger, symmetric held/active authority validation, 30 s sync_clock freshness lifetime, boot/freshness-scoped milestones)
[PASS] operatorDisarm.spec.mjs: 12/12 passing (5 monotonic timestamps + <=250 ms bounds, delayed-ack disarm, 5-state uncertainty, SIGSEGV respawn recovery, 5000 ms delayed stream rejection, 30 s challenge expiry)
[PASS] verify-evidence: 28/28 public SHA-256 + 31/31 console files + 32/32 receipt path->digest bindings + 3/3 exact-frame DOM+telemetry snapshots + 8/8 parsed QNX gates matched unified boot_session=0x1B64C602007B9
[PASS] verify-evidence --self-test: 34/34 negative tamper tests rejected fail-closed
```
