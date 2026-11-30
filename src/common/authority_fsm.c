#include "authority_fsm.h"

#include <math.h>
#include <stddef.h>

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
    ctx->authority_epoch += 1u; /* Invalidate prior planner epochs on disarm */
    ctx->lease_deadline_ns = 0LL;
    ctx->state = AEGIS_AUTH_HOLD_OPERATOR;
}

bool aegis_authority_tick(authority_ctx_t *ctx, int64_t now_ns) {
    if (!ctx) return false;
    if (ctx->state == AEGIS_AUTH_ARMED && now_ns > ctx->lease_deadline_ns) {
        ctx->state = AEGIS_AUTH_HOLD_LEASE_EXPIRED;
        ctx->authority_epoch += 1u; /* Revoke active epoch on expiry */
        ctx->lease_expiries += 1u;
        ctx->last_reject_reason = AEGIS_REJECT_LEASE_EXPIRED;
        return true;
    }
    return false;
}

void aegis_authority_on_fault(authority_ctx_t *ctx, authority_state_t fault_state) {
    if (!ctx) return;
    ctx->authority_epoch += 1u; /* Restarting a crashed process must never inherit old epoch */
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

    /* Check independent monotonic expiry first */
    aegis_authority_tick(ctx, now_ns);

    aegis_reject_reason_t rej = AEGIS_REJECT_NONE;
    if (frame->magic != AEGIS_PROTO_MAGIC) {
        rej = AEGIS_REJECT_BAD_MAGIC;
    } else if (frame->version != AEGIS_PROTO_VERSION) {
        rej = AEGIS_REJECT_BAD_VERSION;
    } else if (frame->boot_session != ctx->boot_session) {
        rej = AEGIS_REJECT_BAD_SESSION;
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

const char *aegis_authority_state_label(authority_state_t state) {
    switch (state) {
        case AEGIS_AUTH_DISARMED:              return "Disarmed";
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
        default:                            return "Rejected";
    }
}
