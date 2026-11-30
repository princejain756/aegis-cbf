#ifndef AEGIS_AUTHORITY_FSM_H
#define AEGIS_AUTHORITY_FSM_H

#include "aegis_protocol.h"

#ifdef __cplusplus
extern "C" {
#endif

void aegis_authority_init(authority_ctx_t *ctx, uint64_t boot_session);

/* Explicit operator arming (increments authority_epoch, resets monotonic sequence) */
uint64_t aegis_authority_rearm(authority_ctx_t *ctx, int64_t now_ns, int64_t initial_lease_ns);

/* Explicit operator disarm / hold */
void aegis_authority_disarm(authority_ctx_t *ctx);

/* Independent monotonic clock check; expires motion even if planner & arbiter are frozen */
bool aegis_authority_tick(authority_ctx_t *ctx, int64_t now_ns);

/* Fault injection / disconnect handler: revokes authority so restart never auto-resumes */
void aegis_authority_on_fault(authority_ctx_t *ctx, authority_state_t fault_state);

/* Validates frame magic, version, boot_session, authority_epoch, sequence, bounded lease, and finite vectors */
aegis_reject_reason_t aegis_authority_validate_frame(
    authority_ctx_t *ctx,
    const motion_frame_t *frame,
    int64_t now_ns
);

const char *aegis_authority_state_label(authority_state_t state);
const char *aegis_reject_reason_label(aegis_reject_reason_t reason);

#ifdef __cplusplus
}
#endif

#endif /* AEGIS_AUTHORITY_FSM_H */
