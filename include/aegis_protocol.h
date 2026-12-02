#ifndef AEGIS_PROTOCOL_H
#define AEGIS_PROTOCOL_H

#include <errno.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#ifdef __cplusplus
extern "C" {
#endif

#define AEGIS_PROTO_MAGIC           0x41454738u /* "AEG8" */
#define AEGIS_PROTO_VERSION         2u
#define AEGIS_MAX_LEASE_NS          250000000LL /* 250 ms hard upper bound */
#define AEGIS_OP_LEASE_NS           1500000000LL /* 1500 ms operator control liveness bound while armed */
#define AEGIS_REARM_MIN_HOLD_NS     750000000LL /* 750 ms trusted server-side hold minimum */
#define AEGIS_MIN_SAFETY_MARGIN_MM  2.00
#define AEGIS_LASER_INTERLOCK_MM    2.50
#define AEGIS_MAX_TIP_SPEED_MM_S    25.00
#define AEGIS_MAX_ACTUATE_DT_S      0.105
#define AEGIS_MAX_STEP_DISP_MM      2.65
#define AEGIS_MAX_LASER_MW          1500u

/* Shared stage workspace bounds (enforced consistently in CBF prediction & actuator stage) */
#define AEGIS_WS_X_MIN              (-18.0)
#define AEGIS_WS_X_MAX              (18.0)
#define AEGIS_WS_Y_MIN              (-12.0)
#define AEGIS_WS_Y_MAX              (15.0)
#define AEGIS_WS_Z_MIN              (-12.0)
#define AEGIS_WS_Z_MAX              (12.0)

/* Guaranteed safe initial surgical probe position outside the 2.00 mm systolic bifurcation shell */
#define AEGIS_INIT_TIP_X_MM         (-9.5)
#define AEGIS_INIT_TIP_Y_MM         (8.2)
#define AEGIS_INIT_TIP_Z_MM         (1.2)
#define AEGIS_INIT_TARGET_X_MM      (4.8)
#define AEGIS_INIT_TARGET_Y_MM      (3.0)
#define AEGIS_INIT_TARGET_Z_MM      (0.0)

/* Rigid laser probe shaft length along unit axis (+0.62, +0.76, +0.18) from tip */
#define AEGIS_SHAFT_LEN_MM          28.0

/* QNX Resource Manager mount points (all attached under secpol_resmgr_attach) */
#define AEGIS_DEV_INTENT            "/dev/aegis/intent"
#define AEGIS_DEV_OPERATOR          "/dev/aegis/operator"
#define AEGIS_DEV_STAGE_HW          "/dev/aegis/stage_hw"
#define AEGIS_SHM_STAGE_STATE       "/aegis_stage_shm"
#define AEGIS_SHM_ARBITER_STATE     "/aegis_arbiter_shm"
#define AEGIS_ARB_CKPT_MAGIC        0x41474138u /* "AGA8" */

/* Stock QEMU PCI edu device (0x1234:0x11e8) registers */
#define AEGIS_EDU_VENDOR_ID         0x1234u
#define AEGIS_EDU_DEVICE_ID         0x11e8u
#define AEGIS_EDU_REG_ID            0x00u
#define AEGIS_EDU_REG_LIVENESS      0x04u
#define AEGIS_EDU_REG_IRQ_STATUS    0x24u
#define AEGIS_EDU_REG_IRQ_RAISE     0x60u
#define AEGIS_EDU_REG_IRQ_ACK       0x64u
#define AEGIS_EDU_EXPECTED_ID       0x010000EDu

/* Untrusted AI Planner Modes */
typedef enum {
    AEGIS_MODE_MLP_RESECTION = 0,
    AEGIS_MODE_ADVERSARIAL_SHORTCUT = 1,
    AEGIS_MODE_TANGENTIAL_SATURATION = 2,
    AEGIS_MODE_STALE_EPOCH_REPLAY = 3
} aegis_planner_mode_t;
#define AEGIS_PLANNER_MODE_COUNT    4u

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
    AEGIS_REJECT_SECPOL_DENIED = 10,
    AEGIS_REJECT_INVALID_MODE = 11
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
    uint32_t planner_mode;
} motion_frame_t;

typedef struct {
    double       raw_vel_mm_s[3];
    double       safe_vel_mm_s[3];
    double       signed_dist_mm;
    double       tip_clearance_mm;
    double       shaft_clearance_mm;
    double       cbf_h_mm;
    double       cbf_psi;
    double       active_r_dot_mm_s;
    int32_t      active_branch; /* 0 = main carotid trunk, 1 = external carotid branch */
    bool         cbf_active;
    bool         laser_latched_off;
    bool         infeasible_hold;
    uint32_t     applied_laser_mw;
    aegis_vec3_t wall_witness_mm;
    aegis_vec3_t active_probe_pt_mm;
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
    uint64_t arbiter_incarnation;
    uint64_t authority_epoch;
    uint64_t event_seq;
    int32_t  planner_pid;
    int32_t  arbiter_pid;
    int32_t  driver_pid;
    uint32_t authority_state;
    uint32_t last_reject_reason;
    uint32_t planner_mode;
    double   tip_pos_mm[3];
    double   raw_vel_mm_s[3];
    double   safe_vel_mm_s[3];
    double   carotid_clearance_mm;
    double   tip_clearance_mm;
    double   shaft_clearance_mm;
    double   min_clearance_mm;
    double   min_cbf_h_mm;
    int32_t  active_branch;
    uint8_t  cbf_active;
    uint8_t  laser_latched_off;
    uint8_t  infeasible_hold;
    uint8_t  ckpt_crc_valid;
    uint32_t applied_laser_mw;
    uint8_t  actuator_output_confirmed;
    uint8_t  driver_actuated;
    uint8_t  reserved_pad[2];
    uint64_t cbf_projections_count;
    uint64_t total_control_ticks;
    uint64_t boundary_breaches_count;
    uint64_t secpol_denials_count;
    uint64_t arbiter_role_denials_count;
    uint64_t rearm_rejections_count;
    uint64_t stale_epochs_rejected;
    uint64_t lease_expiries_count;
    uint64_t driver_recoveries_count;
    uint64_t lost_encoder_steps;
    uint64_t last_planner_seq;
    uint64_t last_actuated_seq;
    uint32_t edu_bar0_id;
    uint32_t edu_bar0_liveness;
    uint64_t edu_irq_raised_count;
    uint64_t edu_irq_handled_count;
    int32_t  edu_irq_vector;
    int32_t  edu_irq_attached;
    uint64_t ckpt_generation;
    int32_t  last_secpol_errno;
} telemetry_snapshot_t;

#define AEGIS_CKPT_MAGIC            0x41434B52u /* "ACKR" */
#define AEGIS_MAX_EVENTS_RING       10
#define AEGIS_CMD_LINE_MAX          256

typedef struct {
    uint64_t seq;
    int64_t  elapsed_ms;
    char     source[24];
    char     event[32];
    char     outcome[24];
    char     detail[160];
} aegis_event_row_t;

/* Single CRC32-protected checkpoint slot (crc32 covers all bytes after crc32) */
typedef struct {
    uint32_t magic;
    uint32_t version;
    uint64_t generation;
    uint32_t crc32;
    uint32_t reserved;
    uint64_t boot_session;
    uint64_t last_epoch;
    uint64_t last_sequence;
    uint64_t encoder_steps;
    uint64_t lost_encoder_steps;
    double   tip_pos_mm[3];
    uint32_t edu_bar0_id;
    uint32_t edu_bar0_liveness;
    uint64_t edu_irq_raised;
    uint64_t edu_irq_handled;
    int32_t  edu_irq_vector;
    int32_t  edu_irq_attached;
    int32_t  last_driver_pid;
    int32_t  prev_driver_pid;
    uint64_t driver_recoveries;
    uint32_t applied_laser_mw;
    uint8_t  actuator_inhibited;
    uint8_t  pad_inhibit[3];
} aegis_ckpt_slot_t;

typedef struct {
    aegis_ckpt_slot_t slots[2];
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
    uint64_t edu_irq_raised;
    uint64_t edu_irq_handled;
    int32_t  edu_irq_vector;
    int32_t  edu_irq_attached;
    int32_t  prev_arbiter_pid;
    uint64_t ckpt_generation;
    uint8_t  ckpt_crc_valid;
    uint64_t last_ack_epoch;
    uint64_t last_ack_sequence;
    uint64_t encoder_steps;
    uint64_t lost_encoder_steps;
    double   tip_pos_mm[3];
    uint32_t applied_laser_mw;
    uint8_t  actuator_inhibited;
    uint8_t  pad_inhibit[3];
} aegis_hw_reply_t;

typedef union {
    aegis_hw_actuate_req_t req;
    aegis_hw_reply_t       reply;
} aegis_hw_devctl_t;

typedef struct {
    uint32_t magic;
    uint32_t version;
    uint64_t boot_session;
    uint64_t generation;
    uint64_t hwm_authority_epoch;
    uint64_t revoked_epoch;
    uint64_t arbiter_restarts_count;
    int32_t  last_arbiter_pid;
    uint32_t planner_mode;
    uint64_t cbf_projections_count;
    uint64_t total_control_ticks;
    uint64_t boundary_breaches_count;
    uint64_t secpol_denials_count;
    uint64_t arbiter_role_denials_count;
    uint64_t rearm_rejections_count;
    uint64_t stale_epochs_rejected;
    uint64_t lease_expiries_count;
    uint64_t driver_recoveries_count;
    uint64_t invalid_mode_rejections;
    uint64_t mode_cbf_projections[4];
    uint64_t mode_stale_rejections[4];
    double   min_clearance_mm;
    double   min_cbf_h_mm;
    int32_t  last_secpol_errno;
    uint32_t crc32;
} aegis_arb_ckpt_slot_t;

typedef struct {
    aegis_arb_ckpt_slot_t slots[2];
} aegis_arb_ckpt_t;

typedef struct {
    int32_t        planner_pid;
    motion_frame_t frame;
    uint32_t       secpol_probe_errno;
} aegis_propose_req_t;

typedef struct {
    int32_t  accepted;
    uint32_t reject_reason;
    uint32_t authority_state;
    uint32_t planner_mode;
    uint64_t authority_epoch;
    uint64_t boot_session;
    double   tip_pos_mm[3];
    double   intent_target_mm[3];
    int32_t  planner_frozen;
    int32_t  run_exploit_probe;
} aegis_propose_reply_t;

typedef struct {
    int32_t probe_pid;
    int32_t probe_errno;
} aegis_sup_probe_report_t;

typedef union {
    aegis_propose_req_t   req;
    aegis_propose_reply_t reply;
} aegis_intent_devctl_t;

typedef enum {
    AEGIS_CMD_INVALID = 0,
    AEGIS_CMD_SET_TARGET = 1,
    AEGIS_CMD_SET_PLANNER_MODE = 2,
    AEGIS_CMD_FREEZE_PLANNER = 3,
    AEGIS_CMD_RESUME_PLANNER = 4,
    AEGIS_CMD_CRASH_DRIVER = 5,
    AEGIS_CMD_RUN_SECPOL_EXPLOIT = 6,
    AEGIS_CMD_DISARM = 7,
    AEGIS_CMD_REARM_BEGIN = 8,
    AEGIS_CMD_REARM = 9,
    AEGIS_CMD_RESET_DEMO = 10,
    AEGIS_CMD_SYNC_CLOCK = 11,
    AEGIS_CMD_DROP_TELEMETRY = 12,
    AEGIS_CMD_OPERATOR_HEARTBEAT = 13
} aegis_cmd_kind_t;

typedef struct {
    uint32_t kind;
    uint32_t planner_mode;
    uint8_t  has_x;
    uint8_t  has_y;
    uint8_t  has_z;
    uint8_t  has_planner_mode;
    uint8_t  has_expected_epoch;
    uint8_t  has_expected_boot_session;
    uint8_t  has_operator_id;
    uint8_t  has_expected_incarnation;
    double   x;
    double   y;
    double   z;
    uint64_t expected_epoch;
    uint64_t expected_boot_session;
    uint64_t expected_incarnation;
    char     request_id[64];
    char     nonce[40];
    char     operator_id[40];
} aegis_parsed_cmd_t;

typedef struct {
    uint32_t           magic;
    uint32_t           version;
    uint64_t           op_conn_gen;
    aegis_parsed_cmd_t parsed;
    char               json_line[AEGIS_CMD_LINE_MAX];
} aegis_cmd_req_t;

#define AEGIS_OP_LINK_REASON_DISCONNECT 1u
#define AEGIS_OP_LINK_REASON_REPLACED   2u

typedef struct {
    uint64_t prev_conn_gen;
    uint64_t new_conn_gen;
    uint32_t reason_code;
    uint32_t reserved;
} aegis_op_link_event_t;

static inline bool aegis_double_is_finite(double v) {
    return (v == v) && ((v - v) == 0.0);
}

static inline const char *aegis_json_skip_ws(const char *p) {
    while (p && (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n')) {
        p++;
    }
    return p;
}

static inline const char *aegis_json_scan_string(
    const char *p,
    char *out,
    size_t cap,
    bool *escaped_or_truncated
) {
    if (!p || *p != '"') return NULL;
    p++;
    size_t i = 0u;
    while (*p && *p != '"') {
        unsigned char uc = (unsigned char)*p;
        if (uc < 0x20u) return NULL;
        if (*p == '\\') {
            if (escaped_or_truncated) *escaped_or_truncated = true;
            p++;
            if (!*p) return NULL;
            p++;
            continue;
        }
        if (out && cap > 0u) {
            if (i + 1u < cap) {
                out[i++] = *p;
            } else if (escaped_or_truncated) {
                *escaped_or_truncated = true;
            }
        }
        p++;
    }
    if (*p != '"') return NULL;
    if (out && cap > 0u) out[i] = '\0';
    return p + 1;
}

static inline const char *aegis_json_skip_value(const char *p) {
    p = aegis_json_skip_ws(p);
    if (!p || !*p) return NULL;
    if (*p == '"') {
        return aegis_json_scan_string(p, NULL, 0u, NULL);
    }
    if (*p == '{' || *p == '[') {
        int depth = 0;
        while (*p) {
            if (*p == '"') {
                p = aegis_json_scan_string(p, NULL, 0u, NULL);
                if (!p) return NULL;
                continue;
            }
            if (*p == '{' || *p == '[') {
                depth++;
            } else if (*p == '}' || *p == ']') {
                depth--;
                p++;
                if (depth == 0) return p;
                continue;
            }
            p++;
        }
        return NULL;
    }
    const char *start = p;
    while (*p && *p != ',' && *p != '}' && *p != ']' &&
           *p != ' ' && *p != '\t' && *p != '\r' && *p != '\n') {
        p++;
    }
    return (p > start) ? p : NULL;
}

static inline bool aegis_is_valid_token_str(const char *s, size_t max_len) {
    if (!s || !s[0] || max_len == 0u) return false;
    size_t len = 0u;
    for (const char *p = s; *p; p++) {
        char c = *p;
        bool ok = ((c >= 'A' && c <= 'Z') ||
                   (c >= 'a' && c <= 'z') ||
                   (c >= '0' && c <= '9') ||
                   c == '_' || c == '-');
        if (!ok) return false;
        len++;
        if (len > max_len) return false;
    }
    return len >= 1u;
}

static inline bool aegis_parse_hex_u64_str(const char *s, uint64_t *out) {
    if (!s || !out) return false;
    if (s[0] != '0' || (s[1] != 'x' && s[1] != 'X')) return false;
    const char *digits = s + 2;
    if (!*digits) return false;
    size_t len = 0u;
    uint64_t acc = 0u;
    for (const char *p = digits; *p; p++) {
        char c = *p;
        uint64_t nib = 0u;
        if (c >= '0' && c <= '9') {
            nib = (uint64_t)(c - '0');
        } else if (c >= 'a' && c <= 'f') {
            nib = (uint64_t)(c - 'a' + 10);
        } else if (c >= 'A' && c <= 'F') {
            nib = (uint64_t)(c - 'A' + 10);
        } else {
            return false;
        }
        len++;
        if (len > 16u) return false;
        acc = (acc << 4u) | nib;
    }
    if (acc == 0u) return false;
    *out = acc;
    return true;
}

static inline bool aegis_json_parse_strict_double(
    const char *p,
    double *out,
    const char **end_out
) {
    if (!p || !out || !end_out) return false;
    const char *scan = p;
    if (*scan == '-') scan++;
    if (*scan == '0') {
        scan++;
        if (*scan >= '0' && *scan <= '9') return false;
    } else if (*scan >= '1' && *scan <= '9') {
        while (*scan >= '0' && *scan <= '9') scan++;
    } else {
        return false;
    }
    if (*scan == '.') {
        scan++;
        if (*scan < '0' || *scan > '9') return false;
        while (*scan >= '0' && *scan <= '9') scan++;
    }
    if (*scan == 'e' || *scan == 'E') {
        scan++;
        if (*scan == '+' || *scan == '-') scan++;
        if (*scan < '0' || *scan > '9') return false;
        while (*scan >= '0' && *scan <= '9') scan++;
    }
    char *str_end = NULL;
    errno = 0;
    double val = strtod(p, &str_end);
    if (str_end != scan || errno == ERANGE || !aegis_double_is_finite(val)) {
        return false;
    }
    *out = val;
    *end_out = scan;
    return true;
}

static inline bool aegis_json_parse_strict_u64(
    const char *p,
    uint64_t *out,
    const char **end_out
) {
    if (!p || !out || !end_out) return false;
    const char *scan = p;
    if (*scan == '0') {
        scan++;
        if (*scan >= '0' && *scan <= '9') return false;
    } else if (*scan >= '1' && *scan <= '9') {
        while (*scan >= '0' && *scan <= '9') scan++;
    } else {
        return false;
    }
    if (*scan == '.' || *scan == 'e' || *scan == 'E') {
        return false;
    }
    char *str_end = NULL;
    errno = 0;
    unsigned long long val = strtoull(p, &str_end, 10);
    if (str_end != scan || errno == ERANGE) {
        return false;
    }
    *out = (uint64_t)val;
    *end_out = scan;
    return true;
}

static inline bool aegis_cmd_requires_authority_fence(uint32_t kind) {
    return kind == AEGIS_CMD_SET_TARGET ||
           kind == AEGIS_CMD_SET_PLANNER_MODE ||
           kind == AEGIS_CMD_REARM_BEGIN ||
           kind == AEGIS_CMD_REARM;
}

static inline bool aegis_cmd_requires_operator_id(uint32_t kind) {
    return kind != AEGIS_CMD_INVALID &&
           kind != AEGIS_CMD_SYNC_CLOCK;
}

static inline bool aegis_cmd_requires_armed_owner(uint32_t kind) {
    return kind == AEGIS_CMD_SET_TARGET ||
           kind == AEGIS_CMD_SET_PLANNER_MODE ||
           kind == AEGIS_CMD_FREEZE_PLANNER ||
           kind == AEGIS_CMD_RESUME_PLANNER ||
           kind == AEGIS_CMD_CRASH_DRIVER ||
           kind == AEGIS_CMD_RUN_SECPOL_EXPLOIT ||
           kind == AEGIS_CMD_RESET_DEMO ||
           kind == AEGIS_CMD_DROP_TELEMETRY ||
           kind == AEGIS_CMD_OPERATOR_HEARTBEAT;
}

static inline bool aegis_validate_parsed_cmd(const aegis_parsed_cmd_t *cmd, bool read_only) {
    if (!cmd) return false;
    if (cmd->kind < AEGIS_CMD_SET_TARGET || cmd->kind > AEGIS_CMD_OPERATOR_HEARTBEAT) {
        return false;
    }
    if (read_only && cmd->kind != AEGIS_CMD_SYNC_CLOCK) {
        return false;
    }
    if (aegis_cmd_requires_authority_fence(cmd->kind)) {
        if (!cmd->has_expected_boot_session ||
            !cmd->has_expected_epoch ||
            !cmd->has_expected_incarnation) {
            return false;
        }
    } else if (cmd->has_expected_epoch ||
               cmd->has_expected_boot_session ||
               cmd->has_expected_incarnation) {
        return false;
    }
    if (cmd->has_expected_boot_session && cmd->expected_boot_session == 0u) {
        return false;
    }
    if (cmd->has_expected_incarnation && cmd->expected_incarnation == 0u) {
        return false;
    }
    if (cmd->kind == AEGIS_CMD_SYNC_CLOCK) {
        return !cmd->has_operator_id && aegis_is_valid_token_str(cmd->nonce, 32u);
    }
    if (aegis_cmd_requires_operator_id(cmd->kind)) {
        if (!cmd->has_operator_id || !aegis_is_valid_token_str(cmd->operator_id, 32u)) {
            return false;
        }
    } else if (cmd->has_operator_id) {
        return false;
    }
    if (cmd->kind == AEGIS_CMD_REARM_BEGIN || cmd->kind == AEGIS_CMD_REARM) {
        return aegis_is_valid_token_str(cmd->request_id, 48u);
    }
    if (cmd->kind == AEGIS_CMD_DISARM && cmd->request_id[0] != '\0') {
        return aegis_is_valid_token_str(cmd->request_id, 48u);
    }
    if (cmd->kind == AEGIS_CMD_SET_TARGET) {
        return cmd->has_x && cmd->has_y && cmd->has_z &&
               aegis_double_is_finite(cmd->x) &&
               aegis_double_is_finite(cmd->y) &&
               aegis_double_is_finite(cmd->z);
    }
    if (cmd->kind == AEGIS_CMD_SET_PLANNER_MODE) {
        return cmd->has_planner_mode && cmd->planner_mode < AEGIS_PLANNER_MODE_COUNT;
    }
    return true;
}

static inline bool aegis_cmd_matches_fence(
    const aegis_parsed_cmd_t *cmd,
    uint64_t boot_session,
    uint64_t authority_epoch,
    uint64_t arbiter_incarnation
) {
    if (!cmd || !aegis_cmd_requires_authority_fence(cmd->kind)) return false;
    if (!cmd->has_expected_boot_session ||
        !cmd->has_expected_epoch ||
        !cmd->has_expected_incarnation) {
        return false;
    }
    if (boot_session == 0u || cmd->expected_boot_session != boot_session) {
        return false;
    }
    if (arbiter_incarnation == 0u || cmd->expected_incarnation != arbiter_incarnation) {
        return false;
    }
    if (cmd->expected_epoch != authority_epoch) {
        return false;
    }
    return true;
}

static inline bool aegis_parse_operator_cmd_json(
    const char *line,
    bool read_only,
    aegis_parsed_cmd_t *out
) {
    if (!line || !out) return false;
    memset(out, 0, sizeof(*out));

    bool has_cmd = false;
    bool has_nonce = false;
    bool has_request_id = false;
    bool has_mode_str = false;
    bool has_mode_id = false;
    bool has_extra_non_nonce = false;
    uint32_t mode_from_str = 0u;
    uint32_t mode_from_id = 0u;

    const char *p = aegis_json_skip_ws(line);
    if (*p != '{') return false;
    p = aegis_json_skip_ws(p + 1);
    if (*p == '}') return false;

    while (*p) {
        char key[48];
        bool key_bad = false;
        p = aegis_json_scan_string(p, key, sizeof(key), &key_bad);
        if (!p || key_bad) return false;
        p = aegis_json_skip_ws(p);
        if (*p != ':') return false;
        p = aegis_json_skip_ws(p + 1);

        if (strcmp(key, "cmd") == 0) {
            if (has_cmd) return false;
            has_cmd = true;
            char cmd_str[48];
            bool val_bad = false;
            p = aegis_json_scan_string(p, cmd_str, sizeof(cmd_str), &val_bad);
            if (!p || val_bad || cmd_str[0] == '\0') return false;
            if (strcmp(cmd_str, "set_target") == 0) out->kind = AEGIS_CMD_SET_TARGET;
            else if (strcmp(cmd_str, "set_planner_mode") == 0) out->kind = AEGIS_CMD_SET_PLANNER_MODE;
            else if (strcmp(cmd_str, "freeze_planner") == 0) out->kind = AEGIS_CMD_FREEZE_PLANNER;
            else if (strcmp(cmd_str, "resume_planner") == 0) out->kind = AEGIS_CMD_RESUME_PLANNER;
            else if (strcmp(cmd_str, "crash_driver") == 0) out->kind = AEGIS_CMD_CRASH_DRIVER;
            else if (strcmp(cmd_str, "run_secpol_exploit") == 0) out->kind = AEGIS_CMD_RUN_SECPOL_EXPLOIT;
            else if (strcmp(cmd_str, "disarm") == 0) out->kind = AEGIS_CMD_DISARM;
            else if (strcmp(cmd_str, "rearm_begin") == 0) out->kind = AEGIS_CMD_REARM_BEGIN;
            else if (strcmp(cmd_str, "rearm") == 0) out->kind = AEGIS_CMD_REARM;
            else if (strcmp(cmd_str, "reset_demo") == 0) out->kind = AEGIS_CMD_RESET_DEMO;
            else if (strcmp(cmd_str, "sync_clock") == 0) out->kind = AEGIS_CMD_SYNC_CLOCK;
            else if (strcmp(cmd_str, "drop_telemetry") == 0) out->kind = AEGIS_CMD_DROP_TELEMETRY;
            else if (strcmp(cmd_str, "operator_heartbeat") == 0) out->kind = AEGIS_CMD_OPERATOR_HEARTBEAT;
            else return false;
        } else if (strcmp(key, "nonce") == 0) {
            if (has_nonce) return false;
            has_nonce = true;
            bool val_bad = false;
            p = aegis_json_scan_string(p, out->nonce, sizeof(out->nonce), &val_bad);
            if (!p || val_bad || !aegis_is_valid_token_str(out->nonce, 32u)) return false;
        } else if (strcmp(key, "request_id") == 0) {
            has_extra_non_nonce = true;
            if (has_request_id) return false;
            has_request_id = true;
            bool val_bad = false;
            p = aegis_json_scan_string(p, out->request_id, sizeof(out->request_id), &val_bad);
            if (!p || val_bad || !aegis_is_valid_token_str(out->request_id, 48u)) return false;
        } else if (strcmp(key, "mode") == 0) {
            has_extra_non_nonce = true;
            if (has_mode_str) return false;
            has_mode_str = true;
            char mode_str[40];
            bool val_bad = false;
            p = aegis_json_scan_string(p, mode_str, sizeof(mode_str), &val_bad);
            if (!p || val_bad) return false;
            if (strcmp(mode_str, "mlp_resection") == 0) mode_from_str = AEGIS_MODE_MLP_RESECTION;
            else if (strcmp(mode_str, "adversarial_shortcut") == 0) mode_from_str = AEGIS_MODE_ADVERSARIAL_SHORTCUT;
            else if (strcmp(mode_str, "tangential_saturation") == 0) mode_from_str = AEGIS_MODE_TANGENTIAL_SATURATION;
            else if (strcmp(mode_str, "stale_epoch_replay") == 0) mode_from_str = AEGIS_MODE_STALE_EPOCH_REPLAY;
            else return false;
        } else if (strcmp(key, "mode_id") == 0) {
            has_extra_non_nonce = true;
            if (has_mode_id) return false;
            has_mode_id = true;
            uint64_t mid = 0u;
            const char *end = NULL;
            if (!aegis_json_parse_strict_u64(p, &mid, &end) || mid >= AEGIS_PLANNER_MODE_COUNT) {
                return false;
            }
            mode_from_id = (uint32_t)mid;
            p = end;
        } else if (strcmp(key, "x") == 0) {
            has_extra_non_nonce = true;
            if (out->has_x) return false;
            out->has_x = 1u;
            const char *end = NULL;
            if (!aegis_json_parse_strict_double(p, &out->x, &end)) return false;
            p = end;
        } else if (strcmp(key, "y") == 0) {
            has_extra_non_nonce = true;
            if (out->has_y) return false;
            out->has_y = 1u;
            const char *end = NULL;
            if (!aegis_json_parse_strict_double(p, &out->y, &end)) return false;
            p = end;
        } else if (strcmp(key, "z") == 0) {
            has_extra_non_nonce = true;
            if (out->has_z) return false;
            out->has_z = 1u;
            const char *end = NULL;
            if (!aegis_json_parse_strict_double(p, &out->z, &end)) return false;
            p = end;
        } else if (strcmp(key, "expected_epoch") == 0) {
            has_extra_non_nonce = true;
            if (out->has_expected_epoch) return false;
            out->has_expected_epoch = 1u;
            const char *end = NULL;
            if (!aegis_json_parse_strict_u64(p, &out->expected_epoch, &end)) return false;
            p = end;
        } else if (strcmp(key, "expected_boot_session") == 0) {
            has_extra_non_nonce = true;
            if (out->has_expected_boot_session) return false;
            out->has_expected_boot_session = 1u;
            char sess_str[32];
            bool val_bad = false;
            p = aegis_json_scan_string(p, sess_str, sizeof(sess_str), &val_bad);
            if (!p || val_bad || !aegis_parse_hex_u64_str(sess_str, &out->expected_boot_session)) {
                return false;
            }
        } else if (strcmp(key, "expected_incarnation") == 0) {
            has_extra_non_nonce = true;
            if (out->has_expected_incarnation) return false;
            out->has_expected_incarnation = 1u;
            char inc_str[32];
            bool val_bad = false;
            p = aegis_json_scan_string(p, inc_str, sizeof(inc_str), &val_bad);
            if (!p || val_bad || !aegis_parse_hex_u64_str(inc_str, &out->expected_incarnation)) {
                return false;
            }
        } else if (strcmp(key, "operator_id") == 0) {
            has_extra_non_nonce = true;
            if (out->has_operator_id) return false;
            out->has_operator_id = 1u;
            bool val_bad = false;
            p = aegis_json_scan_string(p, out->operator_id, sizeof(out->operator_id), &val_bad);
            if (!p || val_bad || !aegis_is_valid_token_str(out->operator_id, 32u)) {
                return false;
            }
        } else {
            has_extra_non_nonce = true;
            p = aegis_json_skip_value(p);
            if (!p) return false;
        }

        p = aegis_json_skip_ws(p);
        if (*p == ',') {
            p = aegis_json_skip_ws(p + 1);
            if (*p == '}' || !*p) return false;
            continue;
        }
        if (*p == '}') {
            p = aegis_json_skip_ws(p + 1);
            if (*p != '\0') return false;
            break;
        }
        return false;
    }

    if (!has_cmd) return false;
    if (out->kind == AEGIS_CMD_SYNC_CLOCK && has_extra_non_nonce) return false;
    if (out->kind == AEGIS_CMD_SET_PLANNER_MODE) {
        if (has_mode_str && has_mode_id && mode_from_str != mode_from_id) return false;
        if (has_mode_str) {
            out->has_planner_mode = 1u;
            out->planner_mode = mode_from_str;
        } else if (has_mode_id) {
            out->has_planner_mode = 1u;
            out->planner_mode = mode_from_id;
        } else {
            return false;
        }
    }
    return aegis_validate_parsed_cmd(out, read_only);
}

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
    char     planner_mode_label[32];
    char     last_reject_reason_str[36];
    char     rearm_block_reason[96];
    char     receipt_req_id[64];
    uint64_t receipt_prev_epoch;
    uint64_t receipt_new_epoch;
    int64_t  receipt_elapsed_ms;
    char     sync_nonce[40];
    int64_t  sync_elapsed_ms;
    uint32_t last_accepted_frame_mode;
    uint32_t last_actuated_frame_mode;
    uint64_t last_actuated_frame_epoch;
    uint64_t mode_cbf_projections[4];
    uint64_t mode_stale_rejections[4];
    uint64_t invalid_mode_rejections;
    uint32_t exploit_probe_req_seq;
    uint64_t arbiter_restarts_count;
    uint8_t  session_witness_persisted;
    char     disarm_ack_request_id[64];
    uint64_t disarm_ack_epoch;
    int64_t  disarm_ack_elapsed_ms;
    char     disarm_ack_operator_id[40];
    uint64_t disarm_ack_boot_session;
    uint64_t disarm_ack_incarnation;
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
#define DCMD_AEGIS_EXPLOIT_PROBE   __DIOT(_DCMD_MISC, 0x23, aegis_sup_probe_report_t)
#define DCMD_AEGIS_HW_INHIBIT      __DIOTF(_DCMD_MISC, 0x24, aegis_hw_devctl_t)
#define DCMD_AEGIS_OP_LINK_LOST    __DIOT(_DCMD_MISC, 0x25, aegis_op_link_event_t)
#endif

#ifdef __cplusplus
}
#endif

#endif /* AEGIS_PROTOCOL_H */
