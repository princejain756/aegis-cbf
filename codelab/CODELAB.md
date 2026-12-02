# Building a Least-Privilege Robotics Safety Filter on QNX Neutrino RTOS 8.0

**Revision V35** | **Build Commit:** `5c2c4f2` (`5c2c4f29f141d12eeb6a69bd9209cd59bce2ff28`) | **Unified QNX 8.0 Boot Session:** `0x1D644F3D9F2DE`

**Estimated Lab Time:** 50 minutes | **Target:** QNX SDP 8.0 (`x86_64` QEMU / hardware) | **Repository:** [princejain756/aegis-cbf](https://github.com/princejain756/aegis-cbf)

This standalone tutorial teaches you how to isolate an untrusted AI motion planner (trained `9->16->16->3` `tanh` MLP in `ai_planner`: `57.25%` pure neural OOD breach rate unfiltered, `65.80%` combined mixed suite) from simulated surgical actuator hardware on **QNX Neutrino RTOS 8.0** using compiled `secpol` type enforcement, privileged-band `SCHED_FIFO` priority partitioning (`72f > 68f > 63 > 10`), `_NTO_CHF_FIXED_PRIORITY` resource manager channels, split resource managers, kernel-attested caller identity checks, trusted server-side 750 ms operator hold verification, user-space PCI MMIO with `InterruptAttachEvent`, double-buffered CRC32 shared memory checkpoints, independent driver actuation bounds, and a 16-substep continuous-time Lipschitz swept-clearance TV-CBF filter (`solve_dual_cbf_qp()`).

> **Research & Scope Notice:** This guide uses synthetic surgical carotid geometry, simulated actuator power telemetry, and QEMU PCI `edu` (`0x1234:0x11e8`) hardware. `supervisor_d`, `safety_arbiter`, and `drv_pci_stage` form the trusted computing base (TCB). Not a medical device.

---

## Module 0: Clean-Room Setup, Base QNX 8.0 QEMU Image & Policy Merge

Starting from a clean QNX SDP 8.0 workstation without an existing `merged.secpol`, bootstrap the QEMU workspace, export the generated base policy from the running guest once, transfer it back to your host, and merge `qnx/policy/aegis.secpol`:

```bash
# 1. Source QNX SDP 8.0 and generate a base --secpol=open QEMU image
source ~/qnx800/qnxsdp-env.sh
mkdir -p /tmp/aegis-qemu && cd /tmp/aegis-qemu
mkqnximage --type=qemu --arch=x86_64 --secpol=open --build

# 2. Boot the generated --secpol=open guest once (secpolgenerate runs automatically and publishes /dev/secpolgenerate/policy)
qemu-system-x86_64 -m 1G -smp 2 -nographic \
  -kernel /tmp/aegis-qemu/output/ifs.bin \
  -drive file=/tmp/aegis-qemu/output/disk-qemu.vmdk,if=ide,id=drv0 \
  -netdev user,id=n0,hostfwd=tcp:127.0.0.1:22222-:22 \
  -device virtio-net-pci,netdev=n0

# Once the guest finishes booting (you can verify base services inside the guest shell with `cat /dev/secpolgenerate/policy`),
# export the generated plain-text base policy from a second host terminal and stop the temporary open-mode VM:
ssh -p 22222 root@127.0.0.1 'cat /dev/secpolgenerate/policy' > /tmp/aegis-qemu/base.secpol

# 3. Cross-compile AEGIS-CBF binaries and merge base.secpol + aegis.secpol
cd /path/to/aegis-cbf
./scripts/build-qnx.sh --image-dir /tmp/aegis-qemu
./scripts/merge-secpol.sh --base /tmp/aegis-qemu/base.secpol --out /tmp/aegis-qemu/merged.secpol

# 4. Rebuild the QEMU image in strict enforcing (--secpol=secure) mode
(cd /tmp/aegis-qemu && mkqnximage --type=qemu --arch=x86_64 --secpol=secure --policy=/tmp/aegis-qemu/merged.secpol --build)
```

**Verify & Expected Failure:** Running `./scripts/merge-secpol.sh` invokes `secpolcompile -m` to compile-check the merged policy AST and prints `[merge-secpol] Verified binary policy compilation cleanly via secpolcompile -m.` Skipping step 2 (`./scripts/merge-secpol.sh --out /tmp/aegis-qemu/merged.secpol` without `--base`) exits immediately with `Error: base QNX QEMU policy text file not found.` so you never overwrite the VM with an unbootable policy missing base system types.

---

## What You Will Build (5-Process Microkernel Topology)

| Binary | Security Type (`secpol`) | Privilege & Responsibility |
| :--- | :--- | :--- |
| `supervisor_d` | `aegis_sup_t` | Mints random `/dev/urandom` `boot_session`; spawns children fail-closed via `secpol_posix_spawnattr_settypeid`; restarts crashed driver after `800 ms` without re-arming motion. |
| `drv_pci_stage` | `aegis_sup_t__aegis_drv_t` | Owns `/dev/aegis/stage_hw`, maps QEMU PCI `edu` BAR0 via `mmap_device_memory()`, attaches MSI/IRQ pulses via `InterruptAttachEvent()`, verifies arbiter `type_id`, commits CRC32 `/aegis_stage_shm`. |
| `safety_arbiter` | `aegis_sup_t__aegis_arb_t` | Owns `/dev/aegis/intent` (AI planner) and `/dev/aegis/operator` (operator console), validates `motion_frame_t`, runs 2-capsule bifurcation + 28 mm shaft TV-CBF, enforces `250 ms` leases and `15 ms` `TimerTimeout()`. |
| `ai_planner` | `aegis_sup_t__aegis_ai_t` | Runs 30 Hz MLP+APF motion planning; zero permission to open `/dev/aegis/stage_hw` or `/dev/aegis/operator` (`procnto` returns `EPERM`). |
| `telemetry_gw` | `aegis_sup_t__aegis_net_t` | Unauthenticated local-QEMU TCP `:8080` telemetry stream & allowlisted JSON operator command bridge (`--read-only` and fail-closed `--bind <ipv4>`). |

---

## Module 1: Architectural Separation & Fail-Closed Supervisor (`supervisor_d`)

A common bug in safety demos is **fail-open initialization**: if setting a security type fails or a boot ID is constant (`0x0041`), stale commands from a previous run can pass checks after restart, or child processes inherit parent privileges.

1. **Mint a unique cryptographic boot session (strictly fail-closed)** from `/dev/urandom` in `src/supervisor_d/main.c`:
```c
static uint64_t mint_boot_session(void) {
    uint64_t s = 0u;
    int fd = open("/dev/urandom", O_RDONLY);
    if (fd >= 0) {
        ssize_t n = read(fd, &s, sizeof(s));
        close(fd);
        if (n == (ssize_t)sizeof(s) && s != 0u) {
            return (s & 0x0000FFFFFFFFFFFFULL) | 0x0001000000000000ULL;
        }
    }
    fprintf(stderr, "[supervisor_d FATAL] /dev/urandom failed to provide boot_session (%s); failing closed\n",
            strerror(errno));
    exit(EXIT_FAILURE);
}
```

2. **Fail closed on `secpol_posix_spawnattr_settypeid()`**: never log a warning and spawn with the supervisor's type:
```c
int sec_rc = secpol_posix_spawnattr_settypeid(NULL, &attr, c->secpol_type, 0);
if (sec_rc != 0) {
    fprintf(stderr,
            "[supervisor_d FATAL] secpol_posix_spawnattr_settypeid(%s) failed: rc=%d (%s); failing closed\n",
            c->secpol_type, sec_rc, strerror(sec_rc));
    posix_spawnattr_destroy(&attr);
    return -1;
}
```

3. **Wait on restricted device paths (`EPERM` / `EACCES` Aware)**: `supervisor_d` runs as `aegis_sup_t`, which does not need read/write access to `/dev/aegis/intent`. Wait using `stat()`, accepting `errno == EPERM || errno == EACCES` as proof that the resource manager already registered the node.

---

## Module 2: Compiled `secpol` Boundaries & Split Resource Managers

Never place untrusted AI proposals and operator commands (`rearm`, `disarm`, `reset_demo`) on the same device node without kernel-verified caller checks.

### 2.1 `qnx/policy/aegis.secpol`
Restrict physical memory strictly to the QEMU PCI `edu` BAR0 window (`0xfea00000..0xfeafffff` = `4271898624-4272947199`), split `/dev/aegis/intent` and `/dev/aegis/operator`, and omit `aegis_ai_t -> aegis_drv_t`:
```secpol
allow_attach aegis_arb_t /dev/aegis/intent;
allow_attach aegis_arb_t /dev/aegis/operator;
allow_attach aegis_drv_t /dev/aegis/stage_hw;

allow aegis_ai_t  aegis_arb_t:channel connect;
allow aegis_arb_t aegis_drv_t:channel connect;
allow aegis_net_t aegis_arb_t:channel connect;

allow aegis_drv_t self:ability {
    nonroot
    pathspace
    io
    interrupt
    mem_phys:4271898624-4272947199
    priority:64-75
    schedule
    prot_exec
    map_fixed
    public_channel
};

allow aegis_arb_t self:ability {
    nonroot
    pathspace
    priority:64-70
    schedule
    prot_exec
    map_fixed
    public_channel
};
```

Compile the binary policy cleanly:
```bash
secpolcompile -m -o build/qnx/aegis.secpol.bin qnx/policy/aegis.secpol
```

### 2.2 Engineering Pitfall: QNX 8.0 Derived Types Inside `secpol_get_type_id`
When a process spawns under a rule hierarchy, QNX 8.0 creates a derived type such as `aegis_sup_t__aegis_arb_t`. Inside an already-confined process (`aegis_drv_t`), calling `secpol_get_type_id(NULL, "aegis_arb_t")` often returns `SECPOL_INVALID_TYPE` (`0xFFFFFFFFu`) because local visibility strips parent names, while `"aegis_sup_t__aegis_arb_t"` resolves cleanly (`0x4`).

**Verified pattern in `src/drv_pci_stage/main.c` and `src/safety_arbiter/main.c`:**
1. Open the kernel policy handle at startup via `secpol_open(NULL, 0)`.
2. Cache both `"aegis_sup_t__aegis_arb_t"` and `"aegis_arb_t"`.
3. On every `io_open` and `io_devctl`, check `ctp->info.type_id` directly (fallback `secpol_get_type_name(sec_hdl, tid)`), and validate `msg->i.nbytes` before casting `_DEVCTL_DATA(msg->i)`.

```c
static bool caller_is_authorized_arbiter(resmgr_context_t *ctp, pid_t *pid_out) {
    if (!ctp) return false;
    if (pid_out) *pid_out = ctp->info.pid;
    uint32_t tid = (uint32_t)ctp->info.type_id;
    if (tid == SECPOL_INVALID_TYPE) return false;
    if (g_drv.arb_type_derived != SECPOL_INVALID_TYPE && tid == g_drv.arb_type_derived) return true;
    if (g_drv.arb_type_plain != SECPOL_INVALID_TYPE && tid == g_drv.arb_type_plain) return true;
    const char *tname = secpol_get_type_name(g_drv.sec_hdl, tid);
    return (tname != NULL &&
            (strcmp(tname, "aegis_sup_t__aegis_arb_t") == 0 ||
             strcmp(tname, "aegis_arb_t") == 0));
}
```

---

## Module 3: Confined PCI MMIO, `CAPID_MSI` & `InterruptAttachEvent` (`drv_pci_stage`)

User-space QNX drivers attach to PCI hardware without kernel code using `libpci` and `mmap_device_memory()`:

1. Locate QEMU `-device edu` (`0x1234:0x11e8`) via `pci_device_find()`, enable Memory Space + Bus Master + MSI (`CAPID_MSI`, verifying `err=0` and a dynamically assigned positive `irq_vector`). Fail closed if probe or ID check (`0x010000ED`) fails.
2. Map BAR0 (`PROT_READ | PROT_WRITE | PROT_NOCACHE`), write `0xA55AF00Fu` to `0x04`, and verify hardware liveness invert reads back `0x5AA50FF0u`.
3. Attach QNX interrupt pulses instead of spin-polling IRQ status:
```c
g_drv.irq_pulse_code = pulse_attach(dpp, MSG_FLAG_ALLOC_PULSE, 0, on_edu_irq_pulse, NULL);
g_drv.self_coid = message_connect(dpp, MSG_FLAG_SIDE_CHANNEL);

struct sigevent sev;
SIGEV_PULSE_INIT(&sev, g_drv.self_coid, 72, g_drv.irq_pulse_code, 0);
g_drv.irq_id = InterruptAttachEvent(g_drv.irq_vector, &sev, _NTO_INTR_FLAGS_TRK_MSK);
```
Inside `on_edu_irq_pulse`, read `AEGIS_EDU_REG_IRQ_STATUS` (`0x24`), write `AEGIS_EDU_REG_IRQ_ACK` (`0x64`), update the checkpoint counter, and call `InterruptUnmask(g_drv.irq_vector, g_drv.irq_id)`. On QNX 8.0 QEMU, this spawns a dedicated second thread (`pidin` shows threads `1` and `2` on `drv_pci_stage`) and delivers MSI pulses on the assigned `CAPID_MSI` IRQ vector (for example `259` in session `0x1D644F3D9F2DE`).

---

## Module 4: Crash-Resilient Double-Buffered CRC32 Shared Memory (`/aegis_stage_shm`)

When `drv_pci_stage` is terminated mid-trajectory (`kill -11 <pid>`), two mechanisms prevent hazard continuation and state loss:

1. **Bounded Disconnect & Output Confirmation in `safety_arbiter`**: Attach `_NTO_CHF_DISCONNECT | _NTO_CHF_COID_DISCONNECT` with `_PULSE_CODE_COIDDEATH` (on idle disconnect) alongside a `15 ms` `TimerTimeout()` (`devctl_timeout` during active RPC). As soon as `drv_pci_stage` stops responding or dies, `safety_arbiter` enters `AEGIS_AUTH_HOLD_DRIVER_RECOVERY`, revokes the active epoch, latches command authority OFF, and sets `actuator_output_confirmed=false` until replacement driver verification (never asserting confirmed `0 mW` over lost IPC). Independently, `drv_pci_stage` enforces an autonomous `100 ms` lease-expiry watchdog (`AUTONOMOUS_LEASE_INHIBIT`) even if `safety_arbiter` stalls.
2. **Alternating CRC32 Slots (`include/authority_fsm.h`, `src/common/authority_fsm.c`)**: Writing directly over one SHM struct risks torn state if a signal lands mid-write. Store `slots[2]` each protected by IEEE CRC32 and `generation` sequence:
```c
uint32_t aegis_ckpt_slot_crc(const aegis_ckpt_slot_t *slot) {
    uint32_t c1 = aegis_crc32(slot, offsetof(aegis_ckpt_slot_t, crc32));
    size_t tail_off = offsetof(aegis_ckpt_slot_t, reserved);
    uint32_t tail_crc = aegis_crc32((const uint8_t *)slot + tail_off, sizeof(*slot) - tail_off);
    return c1 ^ ((tail_crc << 13) | (tail_crc >> 19));
}

void aegis_ckpt_commit(aegis_ckpt_t *ckpt, uint32_t active_idx, const aegis_ckpt_slot_t *next_state) {
    uint32_t target_idx = (active_idx == 0u) ? 1u : 0u;
    aegis_ckpt_slot_t tmp = *next_state;
    tmp.magic = AEGIS_CKPT_MAGIC;
    tmp.version = AEGIS_PROTO_VERSION;
    tmp.reserved = 0u;
    tmp.crc32 = aegis_ckpt_slot_crc(&tmp);
    ckpt->slots[target_idx] = tmp;
}
```
On respawn (`800 ms` later), `drv_pci_stage` calls `aegis_ckpt_recover()`, restores encoder steps (`lost_steps=0`), and leaves `safety_arbiter` in **held inhibit** until explicit operator `rearm`.

---

## Module 5: Bounded IPC Watchdogs (`TimerTimeout`) & Stale Epoch Fencing

Two classic RTOS traps must both be blocked:

1. **Synchronous Driver Stall**: Calling `devctl(g_arb.drv_fd, DCMD_AEGIS_HW_ACTUATE, ...)` without a kernel timeout can wedge the safety watchdog indefinitely. Guard every hardware `devctl` call with a `15 ms` kernel IPC timeout:
```c
uint64_t tmo_ns = 15000000ULL;
TimerTimeout(CLOCK_MONOTONIC, _NTO_TIMEOUT_SEND | _NTO_TIMEOUT_REPLY, NULL, &tmo_ns, NULL);
int rc = devctl(g_arb.drv_fd, DCMD_AEGIS_HW_ACTUATE, &hw, sizeof(hw), NULL);
```
2. **Double-Verified Epoch Fencing**: Validate `motion_frame_t` (`magic`, `version`, `boot_session`, `authority_epoch`, `sequence`, bounded `valid_until_ns <= 250 ms`) first inside `safety_arbiter`, and **re-verify independently** inside `drv_pci_stage` before updating actuator position or laser output.

---

## Module 6: Lipschitz-Continuous Nonsmooth Multi-Capsule TV-CBF (`cbf_math.c`)

Real end-effectors have rigid geometry, and vessels pulsate over time (`r(t)`). AEGIS-CBF avoids point-mass simplifications:

- **Carotid Bifurcation + 28 mm Laser Shaft SDF**: `aegis_bifurcation_probe_sdf()` computes exact 3D segment-to-segment distance between the `[tip, tip + 28 mm * u_axis]` laser probe and both pulsing capsules (`trunk R_0=3.20 mm`, `branch R_0=2.35 mm`, `1.15 Hz`).
- **Closed-Form 2-Constraint Active-Set KKT QP Subroutine + ZOH Refinement Heuristic**:
```c
/* Evaluates 0-active, 1-active (2 candidates), and 2-active Gram-matrix KKT QP */
double u_qp[3];
if (solve_dual_cbf_qp(u_des, gs, reqs, u_qp)) {
    out.cbf_active = true;
    u_safe[0] = u_qp[0];
    u_safe[1] = u_qp[1];
    u_safe[2] = u_qp[2];
}
```
- **Post-Projection Sampled-Data Check & Driver Power Latch**: Normal-preserving clamping limits only tangential speed to `sqrt(v_max^2 - u_perp^2)`, 4-pass ZOH swept midpoint and endpoint refinement guards discrete transitions under the shared workspace clamp, and a post-projection sampled-data clearance check fails closed (`infeasible_hold = true`, `DCMD_AEGIS_HW_INHIBIT -> 0 mW`) on any residual margin risk. Driver-owned simulated actuator power latches to `0 mW` unconditionally whenever clearance drops below `2.50 mm`, CBF is active, or a hold occurs.

---

**Verify & Expected Failure (Modules 1 to 6):**
- *Module 1*: Unlinking `/dev/urandom` or running without `random_t` connect rights causes `supervisor_d` to exit immediately (`FATAL`) rather than falling back to a constant session ID.
- *Module 2*: Run each isolated negative probe in sequence (`on -T aegis_sup_t__aegis_ai_t /system/bin/ai_planner --probe-once`, then `--probe-operator`, then `--probe-priority`), confirming every invocation fails with `errno=1 (Operation not permitted)`.
- *Module 3/4/5*: Executing `kill -11 <drv_pid>` revokes the active epoch, confirms `lost=0` across `/aegis_stage_shm`, and keeps motion `INHIBITED`. Sending an unfenced or malformed `{"cmd":"rearm"}` fails closed at parser/gateway validation before touching arbiter counters (`missing_expected_epoch` / `missing_expected_boot_session` / `missing_expected_incarnation`). Sending a validly fenced unprimed rearm (`{"cmd":"rearm","request_id":"qnx-bypass-test","operator_id":"codelab_op","expected_epoch":<ep>,"expected_boot_session":"<sess>","expected_incarnation":"<inc>"}`) without a `>= 750 ms` `rearm_begin` hold, or a stale-epoch/wrong-session/wrong-incarnation fenced `rearm_begin`, increments `rearm_rejections_count` inside `safety_arbiter` without moving `secpol_denials_count`.
- *Module 6/7*: `make host-test && make host-eval` must verify 19/19 C11 invariants (including 70,400 dense continuous probes: 64,000 motion + 6,400 stationary hold, driver bounds rejection, canonical command parser differential checks with `fences_3tuple=OK` + `operator_id_req=OK`, centralized IPC lease expiry + pending rearm epoch binding, real `fork`/`waitpid` + `operator_id` + `secpol_decode`, delayed driver epoch reconciliation, immutable armed `operator_id` owner enforcement + `disarm_ack` correlation across context, `/aegis_arbiter_shm` persisted high-water authority epoch across `arbiter` restarts, 13-action owner matrix + `drop_telemetry` op validation, and 4-baseline 200-step comparative evaluation) with `breaches=0`.

## Module 7: Reproducing All 8 Live QNX 8.0 Verification Gates & Artifact Provenance

AEGIS-CBF separates public repository verification (**Workflow A**) from clean-room local QNX 8.0 reconstruction (**Workflow B**):

### Workflow A: Verify This Repository's Pinned Submission Artifacts (Any Linux/macOS Host)
From the repository root, run the host and evidence verification suites to validate:
- **C11 & Neural Policy**: `19/19` C11 safety invariants (including canonical parser differential suite `fences_3tuple=OK` + `operator_id_req=OK`, Suite 14 centralized IPC expiry + cross-epoch handshake isolation, Suite 15 real `fork`/`waitpid` + `operator_id` + `secpol_decode`, Suite 16 `test_v33_delayed_driver_epoch_reconciliation`, Suite 17 immutable `operator_id` owner enforcement + causal `disarm_ack_id`, Suite 18 `/aegis_arbiter_shm` persisted `hwm_authority_epoch` + `arbiter_restarts_count` + `min_clearance_mm` recovery across multi-restart `safety_arbiter`, and Suite 19 `test_v35_owner_matrix_and_disarm_ack_fields` `owner_matrix=13/13`), `1,000`-episode neural OOD ablation, `host_authority_lifecycle_selftest`, and `host_poll_lifecycle_selftest` (`exact_cmd_dispatch=OK`).
- **Gateway & E2E Transport (`20/20` + `6/6`)**: Mandatory `expected_epoch`/`expected_boot_session` + `operator_id` + `expected_incarnation` schema on mutating commands, unconditional `disarm` (`disarm_ack` matching `request_id` + `epoch` + `boot_session` + `arbiter_incarnation`), non-mutating `sync_clock` read-only probe, per-WS `operatorId` + single `activeOperatorWs` exclusivity (`operator_session_conflict`), `ws.bufferedAmount` + upstream queue preemption + independent `disarmRetryTimer` (`disarmRetryMs ?? 400`) until strict `isDisarmConfirmed()` held snapshot + `disarm_pending` block on rearm + `400 ms` `operator_heartbeat` keepalive + sole-operator WS close `disarm` (`gateway.test.mjs` `20/20`), delayed TCP proxy forwarding with bounded Disarm latency + wrong-session/stale-epoch native rejection, and passive 30 Hz polling operator-link loss hold (`e2e_behavior.test.mjs` `6/6`).
- **Frontend Truth Contract & UI (`13/13` + `17/17`)**: Fail-closed mandatory fence stamping, `buildTelemetryStreamKey()` (including `arbiter_incarnation`) freshness/epoch scoping, `observationFresh`-first `ageTimer` immediate `disarm` + `operator_heartbeat` withdrawal, symmetric active/held authority validation, armed `infeasible_hold` Disarm availability, `DISARM_PENDING` `request_id` preservation across WS reconnects, `30 s` bounded-RTT `sync_clock` freshness lifetime, Chromium Playwright 5-state authority coherence (`operatorDisarm.spec.mjs` `17/17`), and `console/web/dist` asset digests (`--check-dist`).
- **Evidence Chain & Tamper Suite**: `28/28` public SHA-256 digests, `31/31` tracked `console/` files, `32/32` build receipt bindings, `3/3` atomic DOM+telemetry snapshots, `8/8` live QNX gates + `live_qnx_supervisor_unblocked` + `live_qnx_operator_lease` (`polling_continued=true`) + `live_qnx_conn_replace_rearm` + `live_qnx_arbiter_restart` + `live_qnx_gw_restart_rearm` + `live_qnx_simultaneous_restart` (`pidin fds`, `drv_fd_leaks=0`) + `live_qnx_5proc_fd_audit` (`5/5` processes, `total_leaks=0`) + `live_qnx_owner_immutability` + `live_qnx_planner_restart` (`PLANNER_RESTARTED` hold) + `live_qnx_compounded_epoch_hwm` + `live_qnx_shm_corruption` (`WITNESS_CORRUPT` fail-closed re-arm lock) + 4-probe followup-fenced `live_qnx_authority_fence` + section-scoped `[GATE5B_RAW]` / `$ slog2info`, fail-closed git ancestry, `PYTHONOPTIMIZE=1` guard, and `46/46` negative tamper `--self-test` rejections:
```bash
./scripts/verify-gates.sh --mode host
./scripts/verify-evidence.sh --check-dist
```
On the original build host carrying the matching QNX build directory and `/root/aegis-cbf-build/merged.secpol`, `./scripts/verify-evidence.sh --allow-no-git --qnx-artifacts --image-dir /root/aegis-cbf-build/qemu-vm --policy /root/aegis-cbf-build/merged.secpol --strict-preboot-disk` additionally binds local QNX binaries, `ifs.bin`, and unbooted disk images to `manifest.json`.

### Workflow B: Clean-Room Local QNX 8.0 Functional Reproduction
Inside a sourced QNX SDP 8.0 environment (`source ~/qnx800/qnxsdp-env.sh`), cross-compile the QNX 8.0 binaries, merge `qnx/policy/aegis.secpol`, build a fresh secure QEMU image in `/tmp/aegis-qemu`, boot QEMU, and run all 8 named live QNX gates directly against your booted guest (`scripts/verify-gates.sh --mode qnx` performs bounded serial readiness polling until `uname -a` confirms QNX 8.0). Optionally recapture the 3 flagship screenshots and DOM+telemetry snapshots using the standalone Playwright Chromium runner (`node scripts/capture-evidence.mjs --help`). Because `mkqnximage` embeds local build paths and timestamps into `ifs.bin` and `disk-qemu`, clean-room builders validate runtime equivalence via `--mode qnx` rather than matching the submission host's pre-boot disk hashes:
```bash
source ~/qnx800/qnxsdp-env.sh
./scripts/build-qnx.sh --image-dir /tmp/aegis-qemu
./scripts/merge-secpol.sh --base /tmp/aegis-qemu/base.secpol --out /tmp/aegis-qemu/merged.secpol
(cd /tmp/aegis-qemu && mkqnximage --type=qemu --arch=x86_64 --secpol=secure --policy=/tmp/aegis-qemu/merged.secpol --build)
QNX_IMAGE_DIR=/tmp/aegis-qemu/output AEGIS_TELEMETRY_PORT=28080 AEGIS_SERIAL_PORT=22223 ./scripts/run-qemu.sh --background
./scripts/verify-gates.sh --mode qnx --serial-port 22223 --telemetry-port 28080
```

### Verbatim Verified Output Excerpts (`QNX 8.0.0 x86_64`, Unified Session `0x1D644F3D9F2DE`)
```text
[PASS] Gate 1 & Gate 2: QNX 8.0 processes (session=0x1D644F3D9F2DE), SCHED_FIFO privileged RT priorities (72 > 68 > unprivileged 10), PCI BAR0, InterruptAttachEvent verified
[PASS] Gate 3: Negative secpol EPERM matrix (hardware, operator, SCHED_FIFO escalation) verified
[PASS] Gate 4: Mode-1 CBF projection (frame seq=1012 mode=1, +1 post-ack mode_cbf_projections[1], breaches=0) + Mode-3 stale replay (rejected seq=1015 mode=3 epoch=8 cur_epoch=9, last_actuated_seq=1014 < 1015, +2 post-ack mode_stale_rejections[3]) verified
[PASS] Gate 4b: Frame receipt (pre_seq=1019 final_seq=1019 mode=0 epoch=9, lease=189ms) -> OS SIGSTOP (pid=479234, rc=0) -> LEASE_EXPIRED hold (+189ms, revoked_epoch=9==9, 0 mW confirmed) -> SIGCONT (rc=0, +37 resumed mode=0 proposals rejected while held)
[PASS] Gate 5: SIGSEGV pid 733200 -> 815120, 0 lost steps, CRC valid, held until rearm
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
[PASS] verify-evidence: 28/28 public SHA-256 + 31/31 console files + 32/32 receipt path->digest bindings + 3/3 exact-frame DOM+telemetry snapshots + 8/8 parsed QNX gates matched unified boot_session=0x1D644F3D9F2DE
[PASS] verify-evidence --self-test: 46/46 negative tamper tests rejected fail-closed
```

**Final Self-Check Rubric:**
- [ ] All 5 `pidin` processes run under distinct confined `secpol` types with `drv_pci_stage` (`72f`) and `safety_arbiter` (`68f`) isolated above the `1..63` unprivileged band via `_NTO_CHF_FIXED_PRIORITY` and zero leaked fds across restarts (`5/5` processes, `total_leaks=0`).
- [ ] `ai_planner` returns `EPERM` on all 5 negative probes (`/dev/aegis/stage_hw`, `/dev/aegis/operator`, `DCMD_AEGIS_CMD`, `DCMD_AEGIS_EXPLOIT_PROBE`, and `SCHED_FIFO:68`), and only `supervisor_d` on `/dev/aegis/operator` corroborates confined exploit denials via shared `aegis_decode_probe_wait_status()`.
- [ ] `kill -11` revokes authority and recovers `/aegis_stage_shm` with `lost_encoder_steps == 0` while remaining `MOTION_INHIBITED`, and `ai_planner` restart triggers `PLANNER_RESTARTED` hold with epoch/sequence reset protection.
- [ ] C11 invariant suite records `19/19` passes (`50,000` bifurcation steps + `70,400` continuous dense probes [`64,000` motion + `6,400` stationary hold] + canonical command parser differential suite + centralized IPC lease expiry / pending rearm epoch binding + real `fork`/`waitpid` + `operator_id` + `secpol_decode` + delayed driver epoch reconciliation + immutable armed `operator_id` owner enforcement + `/aegis_arbiter_shm` persisted `hwm_authority_epoch` across multi-restart `safety_arbiter` + 13-action owner matrix and `disarm_ack` context, `breaches = 0`) and `1,000`-episode OOD eval matches unfiltered accuracy on feasible targets (`0.154 mm` vs `0.152 mm`, `100.00% < 1.0 mm`) with `0.00%` violations.
