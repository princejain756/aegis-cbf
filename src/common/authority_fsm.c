#include "authority_fsm.h"

#include <math.h>
#include <stddef.h>
#include <string.h>
#include <sys/wait.h>

void aegis_authority_init(authority_ctx_t *ctx, uint64_t boot_session) {
    if (!ctx) return;
    ctx->boot_session = boot_session;
    ctx->authority_epoch = 0u;
    ctx->last_sequence = 0u;
    ctx->lease_deadline_ns = 0LL;
    ctx->state = AEGIS_AUTH_DISARMED;
    ctx->last_reject_reason = AEGIS_REJECT_NONE;
    ctx->frames_accepted = 0u;
    ctx->frames_rejected = 0u;
    ctx->stale_epochs_rejected = 0u;
    ctx->lease_expiries = 0u;
    ctx->driver_recoveries = 0u;
}

uint64_t aegis_authority_rearm(authority_ctx_t *ctx, int64_t now_ns, int64_t initial_lease_ns) {
    if (!ctx) return 0u;
    int64_t bounded = initial_lease_ns;
    if (bounded <= 0LL || bounded > AEGIS_MAX_LEASE_NS) {
        bounded = AEGIS_MAX_LEASE_NS;
    }
    ctx->authority_epoch += 1u;
    ctx->last_sequence = 0u;
    ctx->lease_deadline_ns = now_ns + bounded;
    ctx->state = AEGIS_AUTH_ARMED;
    ctx->last_reject_reason = AEGIS_REJECT_NONE;
    return ctx->authority_epoch;
}

void aegis_authority_disarm(authority_ctx_t *ctx) {
    if (!ctx) return;
    ctx->authority_epoch += 1u;
    ctx->last_sequence = 0u;
    ctx->lease_deadline_ns = 0LL;
    ctx->state = AEGIS_AUTH_HOLD_OPERATOR;
}

bool aegis_authority_tick(authority_ctx_t *ctx, int64_t now_ns) {
    if (!ctx) return false;
    if (ctx->state == AEGIS_AUTH_ARMED && now_ns > ctx->lease_deadline_ns) {
        ctx->state = AEGIS_AUTH_HOLD_LEASE_EXPIRED;
        ctx->authority_epoch += 1u;
        ctx->last_sequence = 0u;
        ctx->lease_expiries += 1u;
        ctx->last_reject_reason = AEGIS_REJECT_LEASE_EXPIRED;
        return true;
    }
    return false;
}

void aegis_authority_on_fault(authority_ctx_t *ctx, authority_state_t fault_state) {
    if (!ctx) return;
    ctx->authority_epoch += 1u;
    ctx->last_sequence = 0u;
    ctx->lease_deadline_ns = 0LL;
    ctx->state = fault_state;
    if (fault_state == AEGIS_AUTH_HOLD_DRIVER_RECOVERY) {
        ctx->driver_recoveries += 1u;
    }
}

aegis_reject_reason_t aegis_authority_validate_frame(
    authority_ctx_t *ctx,
    const motion_frame_t *frame,
    int64_t now_ns
) {
    if (!ctx || !frame) {
        return AEGIS_REJECT_BAD_MAGIC;
    }

    aegis_authority_tick(ctx, now_ns);

    aegis_reject_reason_t rej = AEGIS_REJECT_NONE;
    if (frame->magic != AEGIS_PROTO_MAGIC) {
        rej = AEGIS_REJECT_BAD_MAGIC;
    } else if (frame->version != AEGIS_PROTO_VERSION) {
        rej = AEGIS_REJECT_BAD_VERSION;
    } else if (frame->boot_session != ctx->boot_session || ctx->boot_session == 0u) {
        rej = AEGIS_REJECT_BAD_SESSION;
    } else if (frame->planner_mode >= AEGIS_PLANNER_MODE_COUNT) {
        rej = AEGIS_REJECT_INVALID_MODE;
    } else if (ctx->state != AEGIS_AUTH_ARMED) {
        rej = (frame->authority_epoch < ctx->authority_epoch)
            ? AEGIS_REJECT_STALE_EPOCH
            : AEGIS_REJECT_NOT_ARMED;
    } else if (frame->authority_epoch != ctx->authority_epoch) {
        rej = AEGIS_REJECT_STALE_EPOCH;
    } else if (frame->sequence <= ctx->last_sequence) {
        rej = AEGIS_REJECT_STALE_SEQUENCE;
    } else if (frame->valid_until_ns <= now_ns) {
        rej = AEGIS_REJECT_LEASE_EXPIRED;
    } else if ((frame->valid_until_ns - now_ns) > AEGIS_MAX_LEASE_NS) {
        rej = AEGIS_REJECT_LEASE_OVERSIZED;
    } else if (!isfinite(frame->vel_mm_s[0]) ||
               !isfinite(frame->vel_mm_s[1]) ||
               !isfinite(frame->vel_mm_s[2])) {
        rej = AEGIS_REJECT_NONFINITE_INPUT;
    }

    if (rej != AEGIS_REJECT_NONE) {
        ctx->frames_rejected += 1u;
        ctx->last_reject_reason = (uint32_t)rej;
        if (rej == AEGIS_REJECT_STALE_EPOCH || rej == AEGIS_REJECT_BAD_SESSION) {
            ctx->stale_epochs_rejected += 1u;
        }
        return rej;
    }

    ctx->last_sequence = frame->sequence;
    ctx->lease_deadline_ns = frame->valid_until_ns;
    ctx->frames_accepted += 1u;
    ctx->last_reject_reason = AEGIS_REJECT_NONE;
    return AEGIS_REJECT_NONE;
}

bool aegis_validate_actuation_bounds(const double vel_mm_s[3], double dt_sec) {
    if (!vel_mm_s) return false;
    if (!isfinite(dt_sec) || dt_sec <= 0.0 || dt_sec > AEGIS_MAX_ACTUATE_DT_S) {
        return false;
    }
    if (!isfinite(vel_mm_s[0]) || !isfinite(vel_mm_s[1]) || !isfinite(vel_mm_s[2])) {
        return false;
    }
    double sp = sqrt(
        vel_mm_s[0] * vel_mm_s[0] +
        vel_mm_s[1] * vel_mm_s[1] +
        vel_mm_s[2] * vel_mm_s[2]
    );
    if (!isfinite(sp) || sp > AEGIS_MAX_TIP_SPEED_MM_S + 1e-3) {
        return false;
    }
    double step_disp = sp * dt_sec;
    if (!isfinite(step_disp) || step_disp > AEGIS_MAX_STEP_DISP_MM + 1e-6) {
        return false;
    }
    return true;
}

const char *aegis_authority_state_label(authority_state_t state) {
    switch (state) {
        case AEGIS_AUTH_DISARMED:              return "Disarmed (Safe)";
        case AEGIS_AUTH_ARMED:                 return "Armed";
        case AEGIS_AUTH_HOLD_LEASE_EXPIRED:    return "Hold: Lease Expired";
        case AEGIS_AUTH_HOLD_PLANNER_FAULT:    return "Hold: Planner Fault";
        case AEGIS_AUTH_HOLD_DRIVER_RECOVERY:  return "Hold: Driver Recovery";
        case AEGIS_AUTH_HOLD_OPERATOR:         return "Hold: Operator Disarmed";
        default:                               return "Hold: Unknown";
    }
}

const char *aegis_reject_reason_label(aegis_reject_reason_t reason) {
    switch (reason) {
        case AEGIS_REJECT_NONE:             return "None";
        case AEGIS_REJECT_BAD_MAGIC:        return "Invalid Magic";
        case AEGIS_REJECT_BAD_VERSION:      return "Protocol Version Mismatch";
        case AEGIS_REJECT_BAD_SESSION:      return "Stale Boot Session";
        case AEGIS_REJECT_STALE_EPOCH:      return "Stale Authority Epoch";
        case AEGIS_REJECT_STALE_SEQUENCE:   return "Non-Monotonic Sequence";
        case AEGIS_REJECT_LEASE_EXPIRED:    return "Motion Lease Expired";
        case AEGIS_REJECT_LEASE_OVERSIZED:  return "Lease Exceeds 250ms Cap";
        case AEGIS_REJECT_NOT_ARMED:        return "Actuator Inhibited (Not Armed)";
        case AEGIS_REJECT_NONFINITE_INPUT:  return "Non-Finite Trajectory Rejected";
        case AEGIS_REJECT_SECPOL_DENIED:    return "Kernel secpol Denied";
        case AEGIS_REJECT_INVALID_MODE:     return "Invalid Planner Mode";
        default:                            return "Rejected";
    }
}

const char *aegis_planner_mode_label(aegis_planner_mode_t mode) {
    switch (mode) {
        case AEGIS_MODE_MLP_RESECTION:         return "MLP Resection Policy";
        case AEGIS_MODE_ADVERSARIAL_SHORTCUT:  return "Adversarial Trans-Carotid";
        case AEGIS_MODE_TANGENTIAL_SATURATION: return "Tangential Speed Saturation";
        case AEGIS_MODE_STALE_EPOCH_REPLAY:    return "Stale-Epoch Replay Attack";
        default:                               return "Unknown Policy";
    }
}

uint32_t aegis_crc32(const void *data, size_t len) {
    const uint8_t *p = (const uint8_t *)data;
    uint32_t crc = 0xFFFFFFFFu;
    for (size_t i = 0; i < len; i++) {
        crc ^= (uint32_t)p[i];
        for (int b = 0; b < 8; b++) {
            uint32_t mask = (uint32_t)(-(int32_t)(crc & 1u));
            crc = (crc >> 1) ^ (0xEDB88320u & mask);
        }
    }
    return ~crc;
}

uint32_t aegis_ckpt_slot_crc(const aegis_ckpt_slot_t *slot) {
    if (!slot) return 0u;
    /* Compute CRC over header fields excluding crc32, plus all payload fields */
    uint32_t c1 = aegis_crc32(slot, offsetof(aegis_ckpt_slot_t, crc32));
    size_t tail_off = offsetof(aegis_ckpt_slot_t, reserved);
    uint32_t tail_crc = aegis_crc32((const uint8_t *)slot + tail_off, sizeof(*slot) - tail_off);
    return c1 ^ ((tail_crc << 13) | (tail_crc >> 19));
}

bool aegis_ckpt_recover(
    const aegis_ckpt_t *ckpt,
    uint64_t expected_boot_session,
    aegis_ckpt_slot_t *out_slot,
    uint32_t *out_active_idx
) {
    if (!ckpt || !out_slot) return false;
    bool best_valid = false;
    uint32_t best_idx = 0u;
    uint64_t best_gen = 0u;

    for (uint32_t i = 0; i < 2u; i++) {
        const aegis_ckpt_slot_t *s = &ckpt->slots[i];
        if (s->magic != AEGIS_CKPT_MAGIC || s->version != AEGIS_PROTO_VERSION) {
            continue;
        }
        if (expected_boot_session != 0u && s->boot_session != expected_boot_session) {
            continue;
        }
        if (aegis_ckpt_slot_crc(s) != s->crc32) {
            continue;
        }
        if (!isfinite(s->tip_pos_mm[0]) || !isfinite(s->tip_pos_mm[1]) || !isfinite(s->tip_pos_mm[2])) {
            continue;
        }
        if (!best_valid || s->generation > best_gen) {
            best_valid = true;
            best_idx = i;
            best_gen = s->generation;
        }
    }

    if (!best_valid) {
        return false;
    }

    *out_slot = ckpt->slots[best_idx];
    if (out_active_idx) {
        *out_active_idx = best_idx;
    }
    return true;
}

void aegis_ckpt_commit(aegis_ckpt_t *ckpt, uint32_t active_idx, const aegis_ckpt_slot_t *next_state) {
    if (!ckpt || !next_state) return;
    uint32_t target_idx = (active_idx == 0u) ? 1u : 0u;
    aegis_ckpt_slot_t tmp = *next_state;
    tmp.magic = AEGIS_CKPT_MAGIC;
    tmp.version = AEGIS_PROTO_VERSION;
    tmp.reserved = 0u;
    tmp.crc32 = aegis_ckpt_slot_crc(&tmp);
    ckpt->slots[target_idx] = tmp;
}

uint32_t aegis_arb_ckpt_slot_crc(const aegis_arb_ckpt_slot_t *slot) {
    if (!slot) return 0u;
    return aegis_crc32(slot, offsetof(aegis_arb_ckpt_slot_t, crc32));
}

aegis_arb_ckpt_status_t aegis_arb_ckpt_inspect(
    const aegis_arb_ckpt_t *ckpt,
    uint64_t expected_boot_session,
    aegis_arb_ckpt_slot_t *out_slot,
    uint32_t *out_active_idx
) {
    if (!ckpt) return AEGIS_ARB_CKPT_CORRUPTED;

    bool all_zero = true;
    const uint8_t *raw = (const uint8_t *)ckpt;
    for (size_t i = 0u; i < sizeof(*ckpt); i++) {
        if (raw[i] != 0u) {
            all_zero = false;
            break;
        }
    }
    if (all_zero) {
        return AEGIS_ARB_CKPT_EMPTY;
    }

    bool found = false;
    bool found_other_session = false;
    bool saw_corrupted_same_session = false;
    uint32_t best_idx = 0u;
    uint64_t best_gen = 0u;
    aegis_arb_ckpt_slot_t best;
    memset(&best, 0, sizeof(best));

    for (uint32_t i = 0u; i < 2u; i++) {
        aegis_arb_ckpt_slot_t cand = ckpt->slots[i];
        bool header_ok = (cand.magic == AEGIS_ARB_CKPT_MAGIC && cand.version == AEGIS_PROTO_VERSION);
        bool fields_ok = header_ok &&
                         aegis_double_is_finite(cand.min_clearance_mm) &&
                         aegis_double_is_finite(cand.min_cbf_h_mm) &&
                         (aegis_arb_ckpt_slot_crc(&cand) == cand.crc32);
        if (!fields_ok) {
            if (header_ok && cand.boot_session == expected_boot_session) {
                saw_corrupted_same_session = true;
            }
            continue;
        }
        if (cand.boot_session == expected_boot_session) {
            if (!found || cand.generation > best_gen) {
                best = cand;
                best_gen = cand.generation;
                best_idx = i;
                found = true;
            }
        } else {
            found_other_session = true;
        }
    }
    if (found) {
        if (out_slot) *out_slot = best;
        if (out_active_idx) *out_active_idx = best_idx;
        return AEGIS_ARB_CKPT_RECOVERED;
    }
    if (found_other_session && !saw_corrupted_same_session) {
        return AEGIS_ARB_CKPT_OTHER_SESSION;
    }
    return AEGIS_ARB_CKPT_CORRUPTED;
}

bool aegis_arb_ckpt_recover(
    const aegis_arb_ckpt_t *ckpt,
    uint64_t expected_boot_session,
    aegis_arb_ckpt_slot_t *out_slot,
    uint32_t *out_active_idx
) {
    if (!ckpt || !out_slot) return false;
    return aegis_arb_ckpt_inspect(ckpt, expected_boot_session, out_slot, out_active_idx) == AEGIS_ARB_CKPT_RECOVERED;
}

void aegis_arb_ckpt_commit(
    aegis_arb_ckpt_t *ckpt,
    uint32_t active_idx,
    const aegis_arb_ckpt_slot_t *next_state
) {
    if (!ckpt || !next_state) return;
    uint32_t target_idx = (active_idx == 0u) ? 1u : 0u;
    aegis_arb_ckpt_slot_t tmp;
    memset(&tmp, 0, sizeof(tmp));
    tmp = *next_state;
    tmp.magic = AEGIS_ARB_CKPT_MAGIC;
    tmp.version = AEGIS_PROTO_VERSION;
    tmp.crc32 = aegis_arb_ckpt_slot_crc(&tmp);
    ckpt->slots[target_idx] = tmp;
}

bool aegis_recovery_event_is_verified(
    bool driver_attached,
    bool inhibit_ok,
    bool driver_inhibited,
    uint32_t applied_laser_mw
) {
    return driver_attached && inhibit_ok && driver_inhibited && (applied_laser_mw == 0u);
}

bool aegis_owner_matches_armed(
    uint64_t active_conn_gen,
    const char *active_op_id,
    uint64_t cmd_conn_gen,
    const char *cmd_op_id
) {
    if (active_conn_gen == 0u || cmd_conn_gen == 0u || cmd_conn_gen != active_conn_gen) {
        return false;
    }
    if (!active_op_id || active_op_id[0] == '\0' || !cmd_op_id || cmd_op_id[0] == '\0') {
        return false;
    }
    return strcmp(active_op_id, cmd_op_id) == 0;
}

int aegis_encode_probe_errno_exit(int err) {
    if (err == 0) return 0;
    return (err > 0 && err <= 125) ? (100 + err) : 1;
}

int aegis_decode_probe_wait_status(int wstatus, bool *out_is_secpol_denial) {
    if (out_is_secpol_denial) *out_is_secpol_denial = false;
    if (!WIFEXITED(wstatus)) return 0;
    int exit_code = WEXITSTATUS(wstatus);
    int obs_errno = (exit_code > 100 && exit_code <= 225) ? (exit_code - 100) : 0;
    if (out_is_secpol_denial && (obs_errno == EPERM || obs_errno == EACCES)) {
        *out_is_secpol_denial = true;
    }
    return obs_errno;
}

bool aegis_reconcile_driver_epoch(
    authority_ctx_t *ctx,
    uint64_t *revoked_epoch_io,
    bool *epoch_reconciled_io,
    uint64_t drv_last_ack_epoch,
    uint64_t drv_last_ack_seq,
    uint64_t drv_encoder_steps,
    int32_t prev_arbiter_pid,
    int32_t cur_arbiter_pid,
    uint64_t persisted_hwm_epoch,
    bool *out_restored_from_prior
) {
    if (out_restored_from_prior) *out_restored_from_prior = false;
    if (!ctx || !revoked_epoch_io || !epoch_reconciled_io) return false;

    if (!(*epoch_reconciled_io)) {
        bool has_prior = (
            drv_last_ack_epoch > 0u ||
            drv_encoder_steps > 0u ||
            drv_last_ack_seq > 0u ||
            persisted_hwm_epoch > 0u ||
            (prev_arbiter_pid > 0 && prev_arbiter_pid != cur_arbiter_pid)
        );
        *epoch_reconciled_io = true;
        if (has_prior || ctx->authority_epoch > 0u) {
            uint64_t hwm = drv_last_ack_epoch;
            if (ctx->authority_epoch > hwm) hwm = ctx->authority_epoch;
            if (persisted_hwm_epoch > hwm) hwm = persisted_hwm_epoch;
            ctx->authority_epoch = hwm + 1u;
            ctx->last_sequence = 0u;
            ctx->lease_deadline_ns = 0LL;
            ctx->state = AEGIS_AUTH_HOLD_OPERATOR;
            *revoked_epoch_io = hwm;
            if (out_restored_from_prior) *out_restored_from_prior = true;
        } else {
            if (out_restored_from_prior) *out_restored_from_prior = false;
        }
        return true;
    }

    uint64_t seen_hwm = (drv_last_ack_epoch > persisted_hwm_epoch)
        ? drv_last_ack_epoch
        : persisted_hwm_epoch;
    if (seen_hwm >= ctx->authority_epoch) {
        ctx->authority_epoch = seen_hwm + 1u;
        ctx->last_sequence = 0u;
        ctx->lease_deadline_ns = 0LL;
        ctx->state = AEGIS_AUTH_HOLD_OPERATOR;
        *revoked_epoch_io = seen_hwm;
    }
    return true;
}
