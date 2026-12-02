# QNX 8.0 Native Evidence Map (AEGIS-CBF)

All 8 hardware and microkernel verification gates below (Gates 1, 2, 3, 4, 4b, 5, 5b, and 7b) were executed on **QNX Neutrino RTOS 8.0.0 (`x86_64`)** binaries cross-compiled with QNX SDP 8.0 (`qcc -Vgcc_ntox86_64 -std=c11 -Wall -Wextra -Werror`) and booted inside QEMU (`-device edu -device virtio-net-pci -device virtio-rng-pci`) under an enforcing kernel security policy (`--secpol=secure`) within one uninterrupted unified boot session (`0x1D644F3D9F2DE`).

Evaluation Scope: Metrics below record application correctness invariants and capability boundaries in a non-commercial QNX 8.0 QEMU (`x86_64`) hackathon environment, with zero QNX OS or middleware latency, jitter, or throughput benchmarks. All runs are functional software demonstrations and do not constitute formal legal certification or clinical validation.

| QNX 8.0 Capability | Implementation File & Mechanism | Verified Runtime Proof |
| :--- | :--- | :--- |
| Native QNX IPC (`devctl`, split resource managers) | `include/aegis_protocol.h`, `src/safety_arbiter/main.c`, `src/drv_pci_stage/main.c`, `src/ai_planner/main.c`, `src/common/authority_fsm.c` | Monotonic epoch-fenced frames over `/dev/aegis/intent`; out-of-range `planner_mode >= 4` rejected with `AEGIS_REJECT_INVALID_MODE` (`invalid_mode_rejections`); canonical strict top-level JSON command parser (`aegis_parse_operator_cmd_json()` in `include/aegis_protocol.h`) populating typed `aegis_cmd_req_t` over `DCMD_AEGIS_CMD`; mandatory 3-tuple authority fencing (`expected_epoch` + `expected_boot_session` + `expected_incarnation`) + `operator_id` + `gw_pid` + monotonic non-reusable `conn_gen` single-connection handshake binding across `rearm_begin`, `rearm`, and `operator_heartbeat` (with `set_target`/`set_planner_mode`/`freeze_planner` fenced, immutable armed owner enforcement via `OP_OWNER_DENIED`, and causal `disarm_ack` matching `request_id` + `epoch` + `boot_session` + `arbiter_incarnation` on unconditional `disarm`) plus `io_close_operator` active/pending authority revocation on gateway close, proven via 4-probe `live_qnx_authority_fence` (`missing_fence`, `partial_fence`, `stale_epoch` `5->6`, `wrong_session` `6->7`), `live_qnx_conn_replace_rearm` (`request_id=verify-qnx-conn-replace`, `rearm_rejections=1->2`, `accepted=false`), `live_qnx_owner_immutability` (`owner=verify_qnx_op`, `rogue=rogue_op_2`, `denials=6->9`, `disarm_ack_ep=31`), and `live_qnx_gw_restart_rearm` (`gw_pid=479252->974868->1011732`, `close_revoke_epoch=27->28`, `rearm_rejections=7->8`, `cross_restart_rearm=rejected`); non-mutating `sync_clock` probe (`Gate 7b`, `standard` `rtt_ms=3.3` & spaced `"drop_telemetry"` `rtt_ms=2.8`, `target_age_ms=1/0`); privileged control isolated on `/dev/aegis/operator`; boot minimums preserved across `reset_demo` (`min_cbf_h=0.025mm -> 0.025mm`, `min_clearance=2.025mm -> 2.025mm`). |
| Kernel-Attested `secpol` Boundaries & Privileged RT Priority Partitioning | `qnx/policy/aegis.secpol`, `secpol_open(NULL, 0)` + `ctp->info.type_id` + `PROCMGR_AID_PRIORITY` + `_NTO_CHF_FIXED_PRIORITY` | Exact allowlist enforcement (`strcmp` on derived types) + QNX 8.0 privileged RT band confinement (`drv_pci_stage` `72f` [`priority:64-75`] > `safety_arbiter` `68f` [`priority:64-70`] > unprivileged ceiling `63` > `ai_planner` `10` with zero `priority`/`schedule` rights); confined `aegis_sup_t__aegis_ai_t` receives `EPERM (errno=1)` on `/dev/aegis/stage_hw`, `/dev/aegis/operator`, `DCMD_AEGIS_CMD`, `DCMD_AEGIS_EXPLOIT_PROBE`, and `SCHED_FIFO:68` escalation (`--probe-priority`); only `supervisor_d` (`aegis_sup_t`) via `/dev/aegis/operator` corroborates confined exploit probes after non-blocking `waitpid()` with shared `aegis_encode_probe_errno_exit()` / `aegis_decode_probe_wait_status()` `100 + err` exit encoding (tested via real `fork`/`waitpid` in Suite 15); note non-commercial QNX SDP 8.0 omits APS (`sys/sched_aps.h` / `aps`), so determinism isolation uses `secpol` + `_NTO_CHF_FIXED_PRIORITY` |
| PCI MMIO + MSI + `InterruptAttachEvent` | `src/drv_pci_stage/main.c` (`CAPID_MSI`, `mmap_device_memory`, `InterruptAttachEvent`) | Attaches QEMU `-device edu` (`0x1234:0x11e8`), verifies `BAR0 ID=0x010000ED`, `Liveness=0x5AA50FF0`, `CAPID_MSI enable -> err=0`, dynamically allocated MSI IRQ vector `259` pulse delivery (`edu_irq_attached=true`, `edu_irq_handled_count > 0` verified at boot), owns fail-closed `DCMD_AEGIS_HW_INHIBIT`, preserves monotonic `last_epoch` across delayed attachment or arbiter restarts (`ARBITER_RESTORED` via unified `aegis_reconcile_driver_epoch()` + `/dev/shmem/aegis_arbiter_shm` persisted high-water witness), and enforces an autonomous `100 ms` driver lease-expiry watchdog |
| Bounded IPC & Microkernel Fault Containment | `src/supervisor_d/main.c`, `src/safety_arbiter/main.c`, `src/drv_pci_stage/main.c`, `src/telemetry_gw/main.c` | Fail-closed `/dev/urandom` session minting (`random_t` secpol) plus distinct 64-bit `arbiter_incarnation` per arbiter instance, `O_CLOEXEC` + `FD_CLOEXEC` file-descriptor confinement across all 5 daemons (verified post-simultaneous-restart via `pidin -p <pid> fds` in `live_qnx_5proc_fd_audit`: `5/5` processes, `total_leaks=0`) plus non-blocking `supervisor_d` runtime respawn readiness and dedicated `op_monitor_thread` (`50 ms` `TimerTimeout()` `sup_devctl_bounded`), proven via `live_qnx_supervisor_unblocked` (`arb_pid=471061 STOPPED`, `drv_pid=815120->892950`, `kill_rc=0`), IPC channels configured without `_NTO_CHF_UNBLOCK` so `15 ms` `TimerTimeout()` across arbiter-to-driver `devctl()` calls unblocks immediately on `SIGSTOP`ped peers while keeping `drv_fd` open across `ETIMEDOUT` for `150 ms` `DCMD_AEGIS_HW_STATUS` polling and async `drv_connect_thread` recovery, deadline-miss fail-closed hold (`DEADLINE_MISS`), centralized planner-IPC + periodic `250 ms LEASE_EXPIRED` hold (`Gate 4b`: `pre_seq=1019 final_seq=1019 mode=0 epoch=9 lease=189ms` -> OS `SIGSTOP` -> `+189ms` hold with `revoked_epoch=9==9` across `SIGCONT` and `+37` resumed `mode=0` rejections), `live_qnx_planner_restart` (`planner_pid=479234->1163266`, `PLANNER_RESTARTED`, `epoch=32->33->34`, `pre_seq=2247 -> held_seq=0 -> resumed_seq=35`), `1500 ms` arbiter-owned operator liveness lease + `DCMD_AEGIS_OP_LINK_LOST` verified under continuous 30 Hz snapshot polling (`live_qnx_operator_lease`: `gw_pid=479252`, `polling_continued=true`, `polled_snaps=41`, `OP_LINK_LOST`, `epoch=21->22`, `0 mW`), monotonic epoch restoration across arbiter respawn (`live_qnx_arbiter_restart`: `arb_pid=471061->938000`, `drv_pid=892950`, `epoch=23->24->25`, `inc 0x72B0DF42301F3715->0xEDEF762A501A3415`, `stale_fence_rejected=true`, `breaches=0`), compounded restart epoch HWM (`live_qnx_compounded_epoch_hwm`: `arb_pid=1036309->1798165`, `restarts=2->3`, `epoch=36->37->38`, `witness_persisted=true`), dual-slot SHM corruption fail-closed recovery (`live_qnx_shm_corruption`: `slot1_fallback_ep=38->39`, `corrupt_arb=1826837->1839125`, `witness_corrupt=true`, `rearm_rejected=0->1`, `laser_mw=0`), simultaneous driver+arbiter restart (`live_qnx_simultaneous_restart`: `arb_pid=938000->1036309`, `drv_pid=892950->1036304`, `epoch=28->29`, `inc 0xEDEF762A501A3415->0xADBF517FD01F3515`, `drv_fd_leaks=0`, `breaches=0`), bounded `devctl_timeout` + `_PULSE_CODE_COIDDEATH` fault containment, autonomous `100 ms` driver lease watchdog (`[GATE5B_RAW]` `(stop_rc=0, state=STOPPED, cont_rc=0)`), and double-buffered CRC32 `/aegis_stage_shm` recovery (`lost=0`) |
| User-Space Network Stack (`io-sock`) | `src/telemetry_gw/main.c`, `include/aegis_protocol.h`, `console/gateway/server.mjs` | Local-QEMU SLIRP TCP `:8080` telemetry & operator bridge (`--read-only` drops mutating cmds including `operator_heartbeat` while allowing `sync_clock`; fail-closed `--bind <ipv4>`), assigns non-reusable monotonic `conn_gen`, rejects missing/zero `operator_id` on mutating cmds and rejects `operator_id` on `sync_clock`, signals `DCMD_AEGIS_OP_LINK_LOST` on TCP client disconnect, enforces checked `O_NONBLOCK` sockets and `O_CLOEXEC`, `50 ms` `TimerTimeout` devctls keeping fds open on `ETIMEDOUT`, `POLLNVAL` client isolation, shared canonical parser `aegis_parse_operator_cmd_json()`, and bounded `POLLOUT` TX framing. Fronted by loopback Origin-checked Node WS gateway with `TCP_NODELAY`, per-WS 16-hex `operatorId` + single `activeOperatorWs` exclusivity (`operator_session_conflict`), mandatory authority fencing (`expected_epoch`/`expected_boot_session`/`expected_incarnation`), `64 KiB` TCP cap, unified `ws.bufferedAmount` backpressure eviction (`250 ms` TTL), bounded upstream application queue (`command_expired`/`target_backpressured`), independent `disarmRetryTimer` (`disarmRetryMs ?? 400`) until strict `isDisarmConfirmed()` held snapshot (`disarm_pending` block on rearm + causal `disarm_ack` matching), `400 ms` `operator_heartbeat` keepalive, sole-operator WS close `disarm`, `disarm_preempted` purge ahead of unconditional `disarm`, and optional `AEGIS_OPERATOR_TOKEN`. |

## Verified QNX 8.0 Binary, Build Receipt & Unified Session Provenance (`0x1D644F3D9F2DE`)

All 3 screenshots, their atomic rendered DOM + exact-frame WebSocket telemetry packets, the native verification gates (transcript + structured JSON report), the browser/console provenance manifest, and the machine build receipt share the single uninterrupted QNX 8.0 QEMU boot session `0x1D644F3D9F2DE` (`2026-12-02T03:37:20Z` capture / `2026-12-02T03:38:53Z` target host verification, built from commit `5c2c4f29f141d12eeb6a69bd9209cd59bce2ff28`) and are cross-verified deterministically by [`scripts/verify-evidence.sh`](../scripts/verify-evidence.sh) with a non-`assert` `PYTHONOPTIMIZE=1` guard (`28/28` public SHA-256 digests, `31/31` git-verified `console/` files + `dist` digests, `32/32` build receipt bindings, `3/3` atomic snapshots, `8/8` QNX gates + `live_qnx_supervisor_unblocked` + `live_qnx_operator_lease` + `live_qnx_conn_replace_rearm` + `live_qnx_arbiter_restart` + `live_qnx_gw_restart_rearm` + `live_qnx_simultaneous_restart` [`pidin -p <drv> fds`] + `live_qnx_5proc_fd_audit` [`5/5` processes, `total_leaks=0`] + `live_qnx_owner_immutability` + `live_qnx_planner_restart` + `live_qnx_compounded_epoch_hwm` + `live_qnx_shm_corruption` + 4-probe followup-fenced `live_qnx_authority_fence` + section-scoped `[GATE5B_RAW]` / `$ slog2info`, fail-closed git ancestry, and `46/46` negative tamper `--self-test` checks):
- Full verbatim QNX 8.0 gate output, `uname -a`, `pidin`, `/tmp/aegis_verify.log`, and `slog2info`: [docs/evidence/native-qnx-gates.txt](evidence/native-qnx-gates.txt)
- Machine-generated structured QNX gate summary JSON (`--json-out`): [docs/evidence/native-qnx-gates-result.json](evidence/native-qnx-gates-result.json)
- Machine-generated `qcc -V` + `build-qnx.sh` + `mkqnximage` build and pre-boot SHA-256 receipt: [docs/evidence/qnx-build-receipt.txt](evidence/qnx-build-receipt.txt)
- Unified-session exact-frame WebSocket telemetry packets + atomic DOM captures matching all 3 flagship screenshots: [docs/evidence/unified-telemetry-snapshots.json](evidence/unified-telemetry-snapshots.json)
- Tracked `console/` (`31/31`) + built `console/web/dist/` SHA-256 provenance pinned to `capture_build_commit`: [docs/evidence/browser-provenance.json](evidence/browser-provenance.json)
- Machine-readable source, build-input, binary, IFS image, screenshot, and suite SHA-256 manifest: [docs/evidence/manifest.json](evidence/manifest.json)

```text
755d1e091fd576331726d9d0fe6f9006be953fe3ed48d6913fb5cdaf56dd2fd7  build/qnx/supervisor_d
6abba7650702dcf3dbc7fb61652370417fb9fa98b0bfd5ef9b3dce206fa5bcde  build/qnx/drv_pci_stage
acb39d7a3dff832db17be56629c5f130e6dfd26802917e90d5d387bccfe4f87a  build/qnx/safety_arbiter
e5427c02e5aca2cae91759e8a6f2a9529a96163abbec60c210a486706cf0b78d  build/qnx/ai_planner
892e9cf0fe1cbe35d8113ce4425f0d7a96fea5f7894cf57df70cbecf80d98d09  build/qnx/telemetry_gw
d0b69b97a0a98fdcd5f697311aaf7352d979c2018106d28bd82d9af353d39805  build/qnx/aegis.secpol.bin
e73c463ae4f76e5996bfefdcc80cb3f2ad558932fabd09d3a5222f2279e6082a  qemu-vm/output/ifs.bin
6b502d2e05b79e6c5b12ecadee1f777ed48afab3dd3844fc03fda992bdf7ea9e  qemu-vm/output/disk-qemu.vmdk (pre-boot)
31141e3b2817628b4a482727ee5daab0903104b8836f19bd43b5c3f0688f15a7  qemu-vm/output/disk-qemu (pre-boot)
3fc37876fcaf6cd1de05e5c262c6ad6b4fbc083f9201ef150f7d1c8becfd0d77  mockups/live_flagship_01_daylight.png
03b224c5382123e5166cdeebcc249578d1cd1478b1c58b4991bcb730ae842007  mockups/live_flagship_02_dark_fault.png
8f119ed22b63bebbb6effd0bda1bc628db3e611624aef2c266f491a7c7c1d318  mockups/live_flagship_03_rearm.png
38ee0751bf6e5ef28dfe3af3d7f19c0ee7c8b3e7b68c18a04f6c9a46645e9f2d  docs/evidence/unified-telemetry-snapshots.json
f4d5455b679aa4fc634ddaaa225d747898eda1e8de64a45f246eea0fdf816ece  docs/evidence/browser-provenance.json
1fc16c2e69724ea12444ea20b1a91b31cbaa7d451f2d43bc3add3256d8fd5ec0  docs/evidence/qnx-build-receipt.txt
73c7d4dbba551c644d9d21b89f42c156b861d574a4e7e91a82fc9015b44b8b0e  docs/evidence/native-qnx-gates.txt
0d1b86410fc4f8cefcfa71582555d0397cd2e2fdf86d5a745f9c46442ad48f07  docs/evidence/native-qnx-gates-result.json
```

---

## Gate 1: Fail-Closed Boot, Confinement & Privileged RT Authority

Booted `QNX noname 8.0.0 2026/10/30-09:10:05EDT x86pc x86_64` with fail-closed `/dev/urandom` session `0x1D644F3D9F2DE` (`aegis_sup_t -> random_t`), strict `DISARMED` power-on default (`0 mW`), and fixed-priority QNX privileged RT scheduling (`72f > 68f > 63 > 10`):

```text
QNX noname 8.0.0 2026/10/30-09:10:05EDT x86pc x86_64
[supervisor_d pid=438291] spawned drv_pci_stage as pid=454672 type=aegis_drv_t session=0x1D644F3D9F2DE
[drv_pci_stage pid=454672] SCHED_FIFO prio=72 applied (privileged RT band: driver 72 > arbiter 68 > unprivileged 1..63)
[drv_pci_stage pid=454672] secpol resolver: arb_derived=0x6 arb_plain=0x2
[drv_pci_stage pid=454672] Initialized double-buffered CRC32 /aegis_stage_shm checkpoint
[drv_pci_stage pid=454672] PCI CAPID_MSI enable -> err=0
[drv_pci_stage pid=454672] PCI edu 0x1234:0x11e8 BAR0 ID=0x010000ED Liveness=0x5AA50FF0 irq_vector=259
[drv_pci_stage pid=454672] InterruptAttachEvent(irq=259, iid=1) armed + initial EDU IRQ raised
[drv_pci_stage pid=454672] Attached /dev/aegis/stage_hw under secpol (arbiter type enforced)
[supervisor_d pid=438291] spawned safety_arbiter as pid=471061 type=aegis_arb_t session=0x1D644F3D9F2DE
[safety_arbiter pid=471061] [safety_arbiter] SYSTEM_BOOT (Held): Boot held DISARMED; drv pid=454672 BAR0 0x010000ED irq=259 (0 mW confirmed hold); explicit operator arm required
[supervisor_d pid=438291] spawned ai_planner as pid=479234 type=aegis_ai_t session=0x1D644F3D9F2DE
[supervisor_d pid=438291] spawned telemetry_gw as pid=479252 type=aegis_net_t session=0x1D644F3D9F2DE

$ pidin -F '%a %b %p %H %N' | grep -E 'supervisor_d|drv_pci_stage|safety_arbiter|ai_planner|telemetry_gw'
  438291   1  10r                      supervisor_d
  438291   2  10r                      supervisor_d
 1011732   1  10r                      telemetry_gw
 1036304   1  72f                      drv_pci_stage
 1036304   2 254i                      drv_pci_stage
 1163266   1  10f                      ai_planner
 1839125   1  68f                      safety_arbiter
 1839125   2  68f                      safety_arbiter
```

---

## Gate 2: Real PCI `edu` MMIO, MSI & `InterruptAttachEvent`

`drv_pci_stage` attaches QEMU PCI `edu` (`0x1234:0x11e8`) inside the confined `mem_phys:4271898624-4272947199` (`0xfea00000..0xfeafffff`) aperture, enables `CAPID_MSI`, binds `InterruptAttachEvent(irq=259)` on the assigned MSI vector to a pulse handler (`on_edu_irq_pulse`), and confirms positive IRQ delivery (`edu_irq_attached=true`, `edu_irq_handled_count > 0`) on boot.

---

## Gate 3: Negative `secpol` + Privilege Escalation + Hold Gate (`EPERM` & `REARM_REJECTED`)

Executing `ai_planner` under its confined type `aegis_sup_t__aegis_ai_t` against hardware, operator, and privileged RT scheduling boundaries triggers deterministic `EPERM (errno=1, Operation not permitted)` rejections at kernel and resource-manager boundaries (`OP_OPEN_DENIED`, `OP_CMD_DENIED`). Planner-side `DCMD_AEGIS_EXPLOIT_PROBE` on `/dev/aegis/intent` also returns `EPERM` without incrementing `secpol_denials_count`; only `supervisor_d` (`aegis_sup_t`) via `/dev/aegis/operator` after reaping confined probes with `waitpid()` increments corroborated `secpol` denials. Unfenced or malformed mutating commands fail closed inside `aegis_validate_parsed_cmd()` and the WebSocket gateway without changing arbiter counters (`missing_fence=rejected(followup_rearm_rejected)`, `partial_fence=rejected(followup_rearm_rejected)`), while a fenced unprimed `rearm`, connection-replaced `rearm` (`conn_replace_probe`), cross-gateway-restart `rearm` (`live_qnx_gw_restart_rearm`), or stale-epoch / wrong-session / wrong-incarnation fenced `rearm_begin` increments `rearm_rejections_count` cleanly without inflating `secpol_denials_count`:

```text
[safety_arbiter pid=471061] [secpol] SECPOL_DENIED (Denied): supervisor_d pid=438291 corroborated confined aegis_ai_t pid=733206 open(/dev/aegis/stage_hw) -> Operation not permitted (errno=1)
[safety_arbiter pid=471061] [safety_arbiter] OP_OPEN_DENIED (Denied): Denied unauthorized pid=737302 type=0x5 open(/dev/aegis/operator) -> EPERM (allowlist)
[safety_arbiter pid=471061] [safety_arbiter] OP_CMD_DENIED (Denied): Blocked DCMD_AEGIS_CMD on /dev/aegis/intent from pid=737302 (is_ai=1) -> EPERM
[safety_arbiter pid=471061] [safety_arbiter] OP_CMD_DENIED (Denied): Blocked DCMD_AEGIS_EXPLOIT_PROBE on /dev/aegis/intent from pid=737302 (is_ai=1) -> EPERM
[safety_arbiter pid=471061] [safety_arbiter] REARM_REJECTED (Denied): Trusted arbiter rejected rearm: hold duration < 750 ms or session mismatch
[safety_arbiter pid=938000] [safety_arbiter] REARM_REJECTED (Denied): Trusted arbiter rejected rearm_begin: stale expected_epoch, incarnation, or boot_session
```

---

## Gate 4 & Gate 4b: Frame-Bound MLP + QP CBF, Stale-Epoch Replay & Planner-Freeze Lease Hold

After trusted server-side 1051 ms hold (`rearm_begin -> rearm`, `req=verify-qnx-1`), `safety_arbiter` validates `planner_mode < AEGIS_PLANNER_MODE_COUNT` (`AEGIS_REJECT_INVALID_MODE` + `invalid_mode_rejections` with zero bitwise mode aliasing), records `last_accepted_frame_mode`, `last_actuated_frame_mode`, and per-mode counters (`mode_cbf_projections[4]`, `mode_stale_rejections[4]`), asserts `boot_session` invariance and integer `invalid_mode_rejections == 0` across all gates, binds `CBF_PROJECTION` and `FRAME_REJECTED` events to processed `motion_frame_t.planner_mode`, rejects stale-epoch `mode=3` frames while confirming `last_actuated_seq=1014 < 1015`, enforces multi-capsule TV-CBF filtering across both carotid capsules and the `28.0 mm` rigid shaft (`breaches=0`), checks centralized `check_and_handle_lease_expiry()` across both periodic timer ticks and incoming planner IPC, and in Gate 4b tracks `pre_seq=1019 -> final_seq=1019` (`mode=0, epoch=9, lease=189ms`) across an OS `kill -STOP 479234` against `ai_planner`, asserting `revoked_epoch == 9` and `0 mW` confirmed across `SIGCONT` (`+37` resumed `mode=0` rejections) until explicit operator re-arm (`verify-qnx-1b`):

```text
[safety_arbiter pid=471061] [operatord] AUTHORITY_GRANT (Allowed): Operator granted epoch 9 (prev 8 revoked, held 1051 ms; 0 mW initial hold confirmed) req=verify-qnx-1
[safety_arbiter pid=471061] [safety_arbiter] CBF_PROJECTION (Projected): seq=1012 mode=1 branch=branch h=+0.07mm r_dot=+0.51; projected safe velocity (0 mW)
[safety_arbiter pid=471061] [safety_arbiter] FRAME_REJECTED (Denied): Planner frame seq=1015 mode=3 epoch=8 cur_epoch=9 rejected: Stale Authority Epoch
[safety_arbiter pid=471061] [safety_arbiter] CBF_PROJECTION (Projected): seq=1019 mode=0 branch=branch h=+0.12mm r_dot=-0.66; projected safe velocity (0 mW)
[safety_arbiter pid=471061] [drv_pci_stage] LEASE_EXPIRED (Inhibited): 250 ms lease expired; 0 mW confirmed hold; epoch 9 revoked
[PASS] Gate 4: Mode-1 CBF projection (frame seq=1012 mode=1, +1 post-ack mode_cbf_projections[1], breaches=0) + Mode-3 stale replay (rejected seq=1015 mode=3 epoch=8 cur_epoch=9, last_actuated_seq=1014 < 1015, +2 post-ack mode_stale_rejections[3]) verified
[PASS] Gate 4b: Frame receipt (pre_seq=1019 final_seq=1019 mode=0 epoch=9, lease=189ms) -> OS SIGSTOP (pid=479234, rc=0) -> LEASE_EXPIRED hold (+189ms, revoked_epoch=9==9, 0 mW confirmed) -> SIGCONT (rc=0, +37 resumed mode=0 proposals rejected while held)
```

---

## Gate 5 & Gate 5b: `SIGSEGV` Fault Containment, Autonomous Watchdog (`SIGSTOP`), Arbiter/Operator Recovery & CRC32 SHM

Injecting `kill -11 733200` into live `drv_pci_stage` triggers bounded `devctl_timeout` disconnect handling (`cmd latch off (output unconfirmed)` with `actuator_output_confirmed=false`), double-buffered CRC32 shared-memory recovery (`lost=0`), and confirmed `0 mW` inhibit upon replacement respawn (`pid=815120`, `CRC gen=97 steps=62 lost=0 (0 mW confirmed hold)`) held until explicit 1043 ms operator rearm (`verify-qnx-2`). Suspending `safety_arbiter pid=471061` via `kill -STOP` while active (`850 mW`) proves `drv_pci_stage`'s `100 ms` watchdog triggers `AUTONOMOUS_LEASE_INHIBIT` (verified with `[GATE5B_RAW]` + `1..10`-record `$ slog2info` output) and `live_qnx_supervisor_unblocked` proves `supervisor_d` still respawns crashed `drv_pci_stage` (`815120->892950`, `O_CLOEXEC` + non-blocking runtime respawn + dedicated `op_monitor_thread`) even while `safety_arbiter` is `STOPPED`. Next, `live_qnx_operator_lease` proves that when an operator client withholds `operator_heartbeat` while `telemetry_gw pid=479252` remains running and passively polling `/dev/aegis/operator` at 30 Hz (`polling_continued=true`, `polled_snaps=41`), `safety_arbiter` still trips its `1500 ms` operator liveness lease (`OP_LINK_LOST`, `epoch=21->22`, `0 mW`). `live_qnx_conn_replace_rearm` verifies connection-replaced `rearm` rejection (`1->2`), `live_qnx_arbiter_restart` verifies `safety_arbiter` restart (`471061->938000`, `inc 0x72B0DF42301F3715->0xEDEF762A501A3415`) restores monotonic `last_epoch` from `drv_pci_stage` (`ARBITER_RESTORED`, `23->24->25`, `stale_fence_rejected=true`, `breaches=0`), `live_qnx_gw_restart_rearm` verifies gateway restart/close authority revocation (`479252->974868->1011732`, `close_revoke_epoch=27->28`, `7->8`), `live_qnx_simultaneous_restart` verifies simultaneous arbiter+driver restart (`938000->1036309`, `892950->1036304`, `28->29`, `pidin fds` `drv_fd_leaks=0`, `breaches=0`), `live_qnx_5proc_fd_audit` audits `pidin -p <pid> fds` across all 5 QNX daemons (`5/5` processes, `total_leaks=0`), `live_qnx_owner_immutability` verifies immutable armed `operator_id` ownership (`verify_qnx_op` vs `rogue_op_2`, `denials=6->9`, `disarm_ack_ep=31`), `live_qnx_planner_restart` verifies `PLANNER_RESTARTED` hold + epoch/seq reset on `ai_planner` respawn (`479234->1163266`, `32->33->34`, `2247->0->35`), `live_qnx_compounded_epoch_hwm` verifies `/dev/shmem/aegis_arbiter_shm` persisted high-water epoch across multiple `safety_arbiter` restarts (`1036309->1798165`, `restarts=2->3`, `epoch=36->37->38`, `witness_persisted=true`, `stale_rejected=true`), and `live_qnx_shm_corruption` verifies 1-slot SHM fallback (`38->39`) plus fail-closed dual-slot `WITNESS_CORRUPT` (`1826837->1839125`, `rearm_rejected=0->1`, `laser_mw=0`), alongside `reset_demo` minimum preservation (`min_cbf_h=0.025mm -> 0.025mm`), 4-probe `live_qnx_authority_fence` (`followup_rearm_rejected=true`), and Gate 7b dual `sync_clock` probes (`rtt_ms=3.3`, `2.8`, `target_age_ms=1`, `0`):

```text
[safety_arbiter pid=471061] [drv_pci_stage] SIGSEGV_FAULT (Inhibited): Fault on driver pid=733200 (devctl_timeout); cmd latch off (output unconfirmed); epoch 11 revoked
[drv_pci_stage pid=815120] Recovered CRC32 /aegis_stage_shm slot=0 gen=93 prev_pid=733200 new_pid=815120 steps=62 lost=0
[safety_arbiter pid=471061] [supervisor_d] DRIVER_RESTORED (Verified): Respawn pid=733200 -> 815120; CRC gen=97 steps=62 lost=0 (0 mW confirmed hold)
[safety_arbiter pid=471061] [operatord] AUTHORITY_GRANT (Allowed): Operator granted epoch 15 (prev 14 revoked, held 1043 ms; 0 mW initial hold confirmed) req=verify-qnx-2
[GATE5B_RAW] stop_cmd: kill -STOP 471061 -> STOP5B_RC=0
[GATE5B_RAW] pidin_stopped: 471061   1 STOPPED        safety_arbiter
[GATE5B_RAW] watchdog_counts: before=0 during=1
[GATE5B_RAW] watchdog_event: Dec 02 03:37:35.631           aegis_drv_pci.815120             stage_hw      0  AUTONOMOUS_LEASE_INHIBIT: driver lease expired -> 0 mW latch
[GATE5B_RAW] cont_cmd: kill -CONT 471061 -> CONT5B_RC=0
[GATE5B_RAW] post_resume_confirmed: seq=1200 mode=MOTION_INHIBITED laser_mw=0 actuator_output_confirmed=true
[PASS] Gate 5b: Autonomous driver lease watchdog (drv pid=815120) inhibited 850 mW -> 0 mW while safety_arbiter pid=471061 was SIGSTOPped (stop_rc=0, state=STOPPED, cont_rc=0)
[PASS] live_qnx_supervisor_unblocked: arb_pid=471061 state=STOPPED drv_pid=815120->892950 kill_rc=0
[PASS] live_qnx_operator_lease: gw_pid=479252 polling_continued=true polled_snaps=41 epoch=21->22 revoked_epoch=21 event=OP_LINK_LOST
[PASS] live_qnx_conn_replace_rearm: request_id=verify-qnx-conn-replace epoch=22->22 rearm_rejections=1->2 accepted=false
[PASS] live_qnx_arbiter_restart: arb_pid=471061->938000 drv_pid=892950 epoch=23->24->25 stale_fence_rejected=true breaches=0
[PASS] reset_demo minimum preservation: boot_session=0x1D644F3D9F2DE min_cbf_h=0.025mm -> 0.025mm (min_clearance=2.025mm -> 2.025mm)
[PASS] live_qnx_authority_fence: session=0x1D644F3D9F2DE cur_epoch=26 missing_fence=rejected(followup_rearm_rejected) partial_fence=rejected(followup_rearm_rejected) stale_epoch=rejected(5->6) wrong_session=rejected(6->7)
[PASS] Gate 7b: Live QNX sync_clock probes verified | standard(session=0x1D644F3D9F2DE, nonce=verify-qnx-sync-v29, sync_elapsed_ms=3107, snap_elapsed_ms=3108, target_age_ms=1, rtt_ms=3.3, event_seq=10->10, epoch=26->26) | reserved_nonce(session=0x1D644F3D9F2DE, nonce=drop_telemetry, sync_elapsed_ms=3147, snap_elapsed_ms=3147, target_age_ms=0, rtt_ms=2.8, event_seq=10->10, epoch=26->26)
[PASS] live_qnx_gw_restart_rearm: gw_pid=479252->974868->1011732 close_revoke_epoch=27->28 cross_restart_rearm=rejected(7->8)
[PASS] live_qnx_simultaneous_restart: arb_pid=938000->1036309 drv_pid=892950->1036304 epoch=28->29 inc_changed=true drv_fd_leaks=0 breaches=0
[PASS] live_qnx_5proc_fd_audit: processes=5 total_leaks=0 details=supervisor_d:438291:5,drv_pci_stage:1036304:9,safety_arbiter:1036309:10,ai_planner:479234:6,telemetry_gw:1011732:7
[PASS] live_qnx_owner_immutability: owner=verify_qnx_op rogue=rogue_op_2 epoch=30 denials=6->9 disarm_ack_req=verify-qnx-owner-disarm disarm_ack_ep=31
[PASS] live_qnx_planner_restart: planner_pid=479234->1163266 epoch=32->33->34 pre_seq=2247 held_seq=0 resumed_seq=35 breaches=0
[PASS] live_qnx_compounded_epoch_hwm: arb_pid=1036309->1798165 restarts=2->3 epoch=36->37->38 drv_stopped=true counters_preserved=true witness_persisted=true stale_rejected=true breaches=0
[PASS] live_qnx_shm_corruption: slot1_fallback_ep=38->39 corrupt_arb=1826837->1839125 witness_corrupt=true rearm_rejected=0->1 laser_mw=0
```

All three flagship UI screenshots ([`mockups/live_flagship_01_daylight.png`](../mockups/live_flagship_01_daylight.png), [`mockups/live_flagship_02_dark_fault.png`](../mockups/live_flagship_02_dark_fault.png), [`mockups/live_flagship_03_rearm.png`](../mockups/live_flagship_03_rearm.png)) were captured atomically via the standalone Playwright Chromium runner ([`scripts/capture-evidence.mjs`](../scripts/capture-evidence.mjs)) using synchronous WebSocket frame locking alongside rendered DOM state (including `disarm_button_disabled === false` assertions on Shots 1 and 3 and `READY TO RE-ARM` after SIGSEGV driver respawn on Shot 2) and exact-frame [`docs/evidence/unified-telemetry-snapshots.json`](evidence/unified-telemetry-snapshots.json) over live WebSocket during the exact same `0x1D644F3D9F2DE` `qnx_8_0_qemu_target` boot session immediately prior to running `./scripts/verify-gates.sh --mode qnx --reuse-session --json-out`.

## Verification Workflows: Pinned Submission Artifacts vs Clean-Room Local Reproduction

### Workflow A: Verify This Repository's Pinned Submission Artifacts
On any Linux or macOS clone (even without QNX SDP 8.0 installed):
1. Run `./scripts/verify-gates.sh --mode host`: C11 (`19/19`, `fences_3tuple=OK`, `operator_id_req=OK`, `owner_matrix=13/13`), OOD eval (`1,000` eps), `host_authority_lifecycle_selftest`, `telemetry_gw_host`, gateway (`20/20` mandatory 3-tuple fencing + single-operator exclusivity + backpressure preemption + `disarmRetryTimer` + `disarm_pending` + `operator_heartbeat` + sole-operator close disarm + causal `disarm_ack` matching), delayed TCP forwarding proxy E2E (`6/6`), `truthContract` (`13/13`), Playwright (`operatorDisarm.spec.mjs`, `17/17`), `--check-dist`, and `46/46` `--self-test` tamper rejections.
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
[PASS] test_canonical_command_parser_differential: compact_vs_spaced=OK fences_3tuple=OK operator_id_req=OK negative=OK
[PASS] test_lease_expiry_and_pending_rearm_epoch_binding: ipc_expiry=OK epoch_bump=1->2 seq_reset=0 fence_isolation=OK
[PASS] test_v32_operator_heartbeat_and_errno_encoding: fork_waitpid=OK operator_id=OK secpol_decode=OK
[PASS] test_v33_delayed_driver_epoch_reconciliation: cold=0 delayed_restore=4->5 seq_reset=0 steady=5
[PASS] test_v34_compounded_epoch_hwm_and_owner_immutability: drv2_hwm5->6=OK owner=OK verified_gate=OK
[PASS] test_v34_arbiter_shm_witness_crc_and_epoch_seq: crc_fallback=OK witness=OK seq1_after_rearm=OK
[PASS] test_v35_owner_matrix_and_disarm_ack_fields: owner_matrix=13/13 drop_telemetry_op=OK disarm_ack_ctx=OK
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
[PASS] host_authority_lifecycle_selftest: armed_begin=rejected planner_ipc_expiry=clean cross_epoch_rearm=rejected conn_replace_rearm=rejected op_lease_expiry=OP_LINK_LOST
[PASS] host_poll_lifecycle_selftest: partial_tx=OK simultaneous_hangup_replace=OK live_replace=OK exact_cmd_dispatch=OK
[PASS] host_daemon: schema=2 boot_epoch=0->1 mode=1 breaches=0
[PASS] gateway.test.mjs: 20/20 tests passing (Origin allowlist, single activeOperatorWs exclusivity, mandatory 3-tuple expected_epoch/expected_boot_session/expected_incarnation fence schema, read-only sync_clock probe, TCP queueing, disarm preemption, independent disarmRetryTimer, disarm_pending rearm block, causal disarm_ack matching & sole-operator close disarm)
[PASS] e2e_behavior.test.mjs: 6/6 end-to-end WebSocket stream, sync_clock echo, unfenced/partial rejection, delayed TCP forwarding latency bounds, stale/wrong-session rejection, 400 ms disarm resend, sole-operator WS close disarm & native operator-link loss hold
[PASS] truthContract.test.mjs: 13/13 tests passing (Number.isSafeInteger, arbiter_incarnation streamKey scoping, symmetric held/active authority validation, 30 s sync_clock freshness lifetime, boot/freshness-scoped milestones)
[PASS] operatorDisarm.spec.mjs: 17/17 passing (5 monotonic timestamps + <=250 ms bounds, delayed-ack disarm, observationFresh expiry disarm, 5-state uncertainty, SIGSEGV respawn recovery, 5000 ms delayed stream rejection, 30 s challenge expiry, causal disarm_ack reconnect preservation, armed infeasible_hold Disarm continuity)
[PASS] verify-evidence: 28/28 public SHA-256 + 31/31 console files + 32/32 receipt path->digest bindings + 3/3 exact-frame DOM+telemetry snapshots + 8/8 parsed QNX gates matched unified boot_session=0x1D644F3D9F2DE
[PASS] verify-evidence --self-test: 46/46 negative tamper tests rejected fail-closed
```
