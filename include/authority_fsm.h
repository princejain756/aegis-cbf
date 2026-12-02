#ifndef AEGIS_AUTHORITY_FSM_H
#define AEGIS_AUTHORITY_FSM_H

#include "aegis_protocol.h"
#include <stddef.h>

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

/* Independent driver-side check of dt_sec, |v| <= AEGIS_MAX_TIP_SPEED_MM_S, and per-step displacement */
bool aegis_validate_actuation_bounds(const double vel_mm_s[3], double dt_sec);

const char *aegis_authority_state_label(authority_state_t state);
const char *aegis_reject_reason_label(aegis_reject_reason_t reason);
const char *aegis_planner_mode_label(aegis_planner_mode_t mode);

/* Production probe errno exit encoding / waitpid status decoding helpers */
int aegis_encode_probe_errno_exit(int err);
int aegis_decode_probe_wait_status(int wstatus, bool *out_is_secpol_denial);

/* Epoch reconciliation against persistent driver & arbiter high-water marks (cold boot, restart, or delayed attach) */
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
);

bool aegis_recovery_event_is_verified(
    bool driver_attached,
    bool inhibit_ok,
    bool driver_inhibited,
    uint32_t applied_laser_mw
);

bool aegis_owner_matches_armed(
    uint64_t active_conn_gen,
    const char *active_op_id,
    uint64_t cmd_conn_gen,
    const char *cmd_op_id
);

/* Standard IEEE 802.3 CRC32 for SHM double-buffered checkpoint integrity */
uint32_t aegis_crc32(const void *data, size_t len);
uint32_t aegis_ckpt_slot_crc(const aegis_ckpt_slot_t *slot);
bool aegis_ckpt_recover(const aegis_ckpt_t *ckpt, uint64_t expected_boot_session, aegis_ckpt_slot_t *out_slot, uint32_t *out_active_idx);
void aegis_ckpt_commit(aegis_ckpt_t *ckpt, uint32_t active_idx, const aegis_ckpt_slot_t *next_state);

typedef enum {
    AEGIS_ARB_CKPT_EMPTY = 0,
    AEGIS_ARB_CKPT_RECOVERED = 1,
    AEGIS_ARB_CKPT_OTHER_SESSION = 2,
    AEGIS_ARB_CKPT_CORRUPTED = 3
} aegis_arb_ckpt_status_t;

uint32_t aegis_arb_ckpt_slot_crc(const aegis_arb_ckpt_slot_t *slot);
aegis_arb_ckpt_status_t aegis_arb_ckpt_inspect(
    const aegis_arb_ckpt_t *ckpt,
    uint64_t expected_boot_session,
    aegis_arb_ckpt_slot_t *out_slot,
    uint32_t *out_active_idx
);
bool aegis_arb_ckpt_recover(
    const aegis_arb_ckpt_t *ckpt,
    uint64_t expected_boot_session,
    aegis_arb_ckpt_slot_t *out_slot,
    uint32_t *out_active_idx
);
void aegis_arb_ckpt_commit(
    aegis_arb_ckpt_t *ckpt,
    uint32_t active_idx,
    const aegis_arb_ckpt_slot_t *next_state
);

#ifdef __cplusplus
}
#endif

#endif /* AEGIS_AUTHORITY_FSM_H */
