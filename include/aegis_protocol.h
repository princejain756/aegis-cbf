#ifndef AEGIS_PROTOCOL_H
#define AEGIS_PROTOCOL_H

#include <stdbool.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define AEGIS_PROTO_MAGIC           0x41454738u /* "AEG8" */
#define AEGIS_PROTO_VERSION         1u
#define AEGIS_MAX_LEASE_NS          250000000LL /* 250 ms hard upper bound */
#define AEGIS_MIN_SAFETY_MARGIN_MM  2.00
#define AEGIS_LASER_INTERLOCK_MM    2.50
#define AEGIS_MAX_TIP_SPEED_MM_S    25.00
#define AEGIS_MAX_LASER_MW          1500u

/* QNX Resource Manager mount points (all attached under secpol_resmgr_attach) */
#define AEGIS_DEV_INTENT            "/dev/aegis/intent"
#define AEGIS_DEV_STAGE_HW          "/dev/aegis/stage_hw"
#define AEGIS_DEV_OPERATOR          "/dev/aegis/operator"
#define AEGIS_DEV_FAULT_INJECT      "/dev/aegis/fault_inject"
#define AEGIS_SHM_STAGE_STATE       "/aegis_stage_shm"
#define AEGIS_SHM_TELEMETRY         "/aegis_telemetry_shm"

/* Stock QEMU PCI edu device (0x1234:0x11e8) registers */
#define AEGIS_EDU_VENDOR_ID         0x1234u
#define AEGIS_EDU_DEVICE_ID         0x11e8u
#define AEGIS_EDU_REG_ID            0x00u
#define AEGIS_EDU_REG_LIVENESS      0x04u
#define AEGIS_EDU_REG_IRQ_STATUS    0x24u
#define AEGIS_EDU_REG_IRQ_RAISE     0x60u
#define AEGIS_EDU_REG_IRQ_ACK       0x64u
#define AEGIS_EDU_EXPECTED_ID       0x010000EDu

/* Message / devctl opcodes */
typedef enum {
    AEGIS_OP_PROPOSE_MOTION = 1,
    AEGIS_OP_ACTUATE_FRAME  = 2,
    AEGIS_OP_OPERATOR_ARM   = 3,
    AEGIS_OP_OPERATOR_HOLD  = 4,
    AEGIS_OP_FAULT_INJECT   = 5,
    AEGIS_OP_SNAPSHOT       = 6
} aegis_op_t;

typedef enum {
    AEGIS_AUTH_DISARMED = 0,
    AEGIS_AUTH_ARMED = 1,
    AEGIS_AUTH_HOLD_LEASE_EXPIRED = 2,
    AEGIS_AUTH_HOLD_PLANNER_FAULT = 3,
    AEGIS_AUTH_HOLD_DRIVER_RECOVERY = 4,
    AEGIS_AUTH_HOLD_OPERATOR = 5
} authority_state_t;

typedef enum {
    AEGIS_REJECT_NONE = 0,
    AEGIS_REJECT_BAD_MAGIC = 1,
    AEGIS_REJECT_BAD_VERSION = 2,
    AEGIS_REJECT_BAD_SESSION = 3,
    AEGIS_REJECT_STALE_EPOCH = 4,
    AEGIS_REJECT_STALE_SEQUENCE = 5,
    AEGIS_REJECT_LEASE_EXPIRED = 6,
    AEGIS_REJECT_LEASE_OVERSIZED = 7,
    AEGIS_REJECT_NOT_ARMED = 8,
    AEGIS_REJECT_NONFINITE_INPUT = 9,
    AEGIS_REJECT_SECPOL_DENIED = 10
} aegis_reject_reason_t;

typedef struct {
    double x;
    double y;
    double z;
} aegis_vec3_t;

typedef struct {
    uint32_t magic;
    uint32_t version;
    uint64_t boot_session;
    uint64_t authority_epoch;
    uint64_t sequence;
    int64_t  valid_until_ns;
    double   vel_mm_s[3];
    uint32_t laser_req_mw;
    uint32_t flags;
} motion_frame_t;

typedef struct {
    double   raw_vel_mm_s[3];
    double   safe_vel_mm_s[3];
    double   signed_dist_mm;
    double   cbf_h_mm;
    double   cbf_psi;
    bool     cbf_active;
    bool     laser_latched_off;
    uint32_t applied_laser_mw;
} cbf_result_t;

typedef struct {
    uint64_t boot_session;
    uint64_t authority_epoch;
    uint64_t last_sequence;
    int64_t  lease_deadline_ns;
    authority_state_t state;
    uint32_t last_reject_reason;
    uint64_t frames_accepted;
    uint64_t frames_rejected;
    uint64_t stale_epochs_rejected;
    uint64_t lease_expiries;
    uint64_t driver_recoveries;
} authority_ctx_t;

/* EULA Section 4.6(i) compliant telemetry snapshot: application invariants ONLY, zero OS timing benchmarks */
typedef struct {
    uint32_t schema_version;
    uint64_t boot_session;
    uint64_t authority_epoch;
    uint64_t event_seq;
    int32_t  planner_pid;
    int32_t  arbiter_pid;
    int32_t  driver_pid;
    uint32_t authority_state;
    uint32_t last_reject_reason;
    double   tip_pos_mm[3];
    double   raw_vel_mm_s[3];
    double   safe_vel_mm_s[3];
    double   carotid_clearance_mm;
    double   min_clearance_mm;
    uint8_t  cbf_active;
    uint8_t  laser_latched_off;
    uint32_t applied_laser_mw;
    uint64_t cbf_projections_count;
    uint64_t boundary_breaches_count;
    uint64_t secpol_denials_count;
    uint64_t stale_epochs_rejected;
    uint64_t lease_expiries_count;
    uint64_t driver_recoveries_count;
    uint64_t lost_encoder_steps;
    uint32_t edu_bar0_id;
    uint32_t edu_bar0_liveness;
    uint64_t edu_irq_count;
} telemetry_snapshot_t;

#define AEGIS_CKPT_MAGIC            0x41434B50u /* "ACKP" */
#define AEGIS_MAX_EVENTS_RING       8
#define AEGIS_CMD_LINE_MAX          256

typedef struct {
    uint64_t seq;
    int64_t  elapsed_ms;
    char     source[24];
    char     event[32];
    char     outcome[24];
    char     detail[160];
} aegis_event_row_t;

typedef struct {
    uint32_t magic;
    uint32_t version;
    uint64_t boot_session;
    uint64_t encoder_steps;
    uint64_t lost_encoder_steps;
    double   tip_pos_mm[3];
    uint32_t edu_bar0_id;
    uint32_t edu_bar0_liveness;
    uint64_t edu_irq_count;
    int32_t  last_driver_pid;
    int32_t  prev_driver_pid;
    uint64_t driver_recoveries;
} aegis_ckpt_t;

typedef struct {
    motion_frame_t frame;
    double         dt_sec;
    uint32_t       reset_pos;
} aegis_hw_actuate_req_t;

typedef struct {
    int32_t  ok;
    int32_t  err_code;
    int32_t  driver_pid;
    uint32_t edu_bar0_id;
    uint32_t edu_bar0_liveness;
    uint64_t edu_irq_count;
    uint64_t encoder_steps;
    uint64_t lost_encoder_steps;
    double   tip_pos_mm[3];
} aegis_hw_reply_t;

typedef union {
    aegis_hw_actuate_req_t req;
    aegis_hw_reply_t       reply;
} aegis_hw_devctl_t;

typedef struct {
    int32_t        planner_pid;
    motion_frame_t frame;
    uint32_t       secpol_probe_errno;
} aegis_propose_req_t;

typedef struct {
    int32_t  accepted;
    uint32_t authority_state;
    uint64_t authority_epoch;
    uint64_t boot_session;
    double   tip_pos_mm[3];
    int32_t  planner_frozen;
    int32_t  run_exploit_probe;
} aegis_propose_reply_t;

typedef union {
    aegis_propose_req_t   req;
    aegis_propose_reply_t reply;
} aegis_intent_devctl_t;

typedef struct {
    char json_line[AEGIS_CMD_LINE_MAX];
} aegis_cmd_req_t;

typedef struct {
    telemetry_snapshot_t base;
    uint64_t revoked_epoch;
    int32_t  prev_planner_pid;
    int32_t  prev_driver_pid;
    int32_t  planner_frozen;
    int32_t  driver_online;
    int32_t  rearm_eligible;
    int32_t  recent_secpol_denial;
    int64_t  elapsed_ms;
    int64_t  lease_remaining_ms;
    double   cardiac_phase;
    double   wall_witness_mm[3];
    double   intent_target_mm[3];
    double   carotid_radius_mm;
    double   signed_dist_mm;
    double   cbf_h_mm;
    double   cbf_psi;
    char     motion_mode[24];
    char     authority_label[32];
    char     last_reject_reason_str[32];
    char     rearm_block_reason[96];
    char     receipt_req_id[64];
    uint64_t receipt_prev_epoch;
    uint64_t receipt_new_epoch;
    int64_t  receipt_elapsed_ms;
    int32_t  ring_count;
    aegis_event_row_t events[AEGIS_MAX_EVENTS_RING];
} aegis_full_snapshot_t;

#ifdef __QNX__
#include <devctl.h>
#define DCMD_AEGIS_HW_ACTUATE      __DIOTF(_DCMD_MISC, 0x10, aegis_hw_devctl_t)
#define DCMD_AEGIS_HW_STATUS       __DIOF(_DCMD_MISC, 0x11, aegis_hw_devctl_t)
#define DCMD_AEGIS_HW_RESET        __DIOTF(_DCMD_MISC, 0x12, aegis_hw_devctl_t)
#define DCMD_AEGIS_PROPOSE         __DIOTF(_DCMD_MISC, 0x20, aegis_intent_devctl_t)
#define DCMD_AEGIS_CMD             __DIOT(_DCMD_MISC, 0x21, aegis_cmd_req_t)
#define DCMD_AEGIS_SNAPSHOT        __DIOF(_DCMD_MISC, 0x22, aegis_full_snapshot_t)
#define DCMD_AEGIS_EXPLOIT_PROBE   __DIOT(_DCMD_MISC, 0x23, int32_t)
#endif

#ifdef __cplusplus
}
#endif

#endif /* AEGIS_PROTOCOL_H */
