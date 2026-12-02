/*
 * AEGIS-CBF Host C11 Reference Target Daemon
 *
 * Uses the exact shared C11 safety core (cbf_math.c + authority_fsm.c + aegis_protocol.h)
 * and speaks the identical TCP :8080 NDJSON wire protocol as QNX 8.0 telemetry_gw.
 */

#define _POSIX_C_SOURCE 200809L

#include "authority_fsm.h"
#include "cbf_math.h"
#include "trained_policy_weights.h"

#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <netinet/in.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>

static volatile sig_atomic_t g_running = 1;

static void on_sigint(int sig) {
    (void)sig;
    g_running = 0;
}

static int64_t monotonic_ns(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000000000LL + (int64_t)ts.tv_nsec;
}

typedef struct {
    authority_ctx_t auth;
    uint64_t arbiter_incarnation;
    aegis_bifurcation_t carotid_bif;
    aegis_ckpt_t ckpt;
    uint32_t active_slot;
    uint64_t ckpt_gen;
    aegis_vec3_t tip_pos_mm;
    aegis_vec3_t intent_target_mm;
    aegis_vec3_t wall_witness_mm;
    double raw_vel_mm_s[3];
    double safe_vel_mm_s[3];
    double min_clearance_mm;
    double min_cbf_h_mm;
    double last_signed_dist_mm;
    double tip_clearance_mm;
    double shaft_clearance_mm;
    int32_t active_branch;
    double last_h_mm;
    double last_psi;
    bool cbf_active;
    bool laser_latched_off;
    bool actuator_output_confirmed;
    bool driver_actuated_tick;
    bool infeasible_hold;
    uint32_t applied_laser_mw;
    aegis_planner_mode_t planner_mode;

    bool planner_frozen;
    bool planner_online;
    bool driver_online;
    int64_t boot_ns;
    int64_t driver_recover_until_ns;
    int64_t telemetry_drop_until_ns;
    int64_t last_secpol_denial_ns;
    int64_t last_operator_liveness_ns;

    int32_t planner_pid;
    int32_t prev_planner_pid;
    int32_t arbiter_pid;
    int32_t driver_pid;
    int32_t prev_driver_pid;

    uint64_t event_seq;
    uint64_t planner_seq;
    uint64_t actuated_seq;
    uint64_t cbf_projections_count;
    uint64_t total_control_ticks;
    uint64_t boundary_breaches_count;
    uint64_t secpol_denials_count;
    uint64_t arbiter_role_denials_count;
    uint64_t rearm_rejections_count;
    int32_t  last_secpol_errno;
    uint64_t lost_encoder_steps;
    uint32_t edu_bar0_id;
    uint32_t edu_bar0_liveness;
    uint64_t edu_irq_raised;
    uint64_t edu_irq_handled;
    double cardiac_phase;
    double t_sec;
    char pending_rearm_id[64];
    int64_t pending_rearm_start_ns;
    uint64_t pending_rearm_epoch;
    uint64_t pending_rearm_boot_session;
    uint64_t pending_rearm_conn_gen;
    char pending_rearm_operator_id[40];
    uint64_t active_op_conn_gen;
    char active_op_operator_id[40];

    uint64_t revoked_epoch;
    char last_disarm_req_id[64];
    uint64_t last_disarm_epoch;
    int64_t last_disarm_elapsed_ms;
    char last_disarm_operator_id[40];
    uint64_t last_disarm_boot_session;
    uint64_t last_disarm_incarnation;
    char last_receipt_req_id[64];
    uint64_t last_receipt_prev_epoch;
    uint64_t last_receipt_new_epoch;
    int64_t last_receipt_elapsed_ms;
    char sync_nonce[40];
    int64_t sync_elapsed_ms;

    aegis_event_row_t ring[AEGIS_MAX_EVENTS_RING];
    int ring_count;
} host_sim_t;

static host_sim_t g_sim;

static void push_event(int64_t now, const char *source, const char *event, const char *outcome, const char *detail) {
    g_sim.event_seq += 1u;
    aegis_event_row_t row;
    memset(&row, 0, sizeof(row));
    row.seq = g_sim.event_seq;
    row.elapsed_ms = (now - g_sim.boot_ns) / 1000000LL;
    snprintf(row.source, sizeof(row.source), "%s", source);
    snprintf(row.event, sizeof(row.event), "%s", event);
    snprintf(row.outcome, sizeof(row.outcome), "%s", outcome);
    snprintf(row.detail, sizeof(row.detail), "%s", detail);

    int move = g_sim.ring_count < AEGIS_MAX_EVENTS_RING ? g_sim.ring_count : (AEGIS_MAX_EVENTS_RING - 1);
    for (int i = move; i > 0; i--) {
        g_sim.ring[i] = g_sim.ring[i - 1];
    }
    if (g_sim.ring_count < AEGIS_MAX_EVENTS_RING) g_sim.ring_count += 1;
    g_sim.ring[0] = row;
}

static void compute_wall_witness(void) {
    aegis_vec3_t grad = { 0.0, 1.0, 0.0 };
    aegis_vec3_t ppt = g_sim.tip_pos_mm;
    aegis_vec3_t wpt = g_sim.tip_pos_mm;
    double d = aegis_bifurcation_probe_sdf(
        &g_sim.tip_pos_mm, &g_sim.carotid_bif, g_sim.cardiac_phase,
        &grad, &ppt, &wpt, NULL, &g_sim.tip_clearance_mm, &g_sim.shaft_clearance_mm, &g_sim.active_branch
    );
    g_sim.last_signed_dist_mm = d;
    g_sim.last_h_mm = d - AEGIS_MIN_SAFETY_MARGIN_MM;
    g_sim.wall_witness_mm = wpt;
    if (d < g_sim.min_clearance_mm) g_sim.min_clearance_mm = d;
    if (g_sim.last_h_mm < g_sim.min_cbf_h_mm) g_sim.min_cbf_h_mm = g_sim.last_h_mm;
    if (d < AEGIS_MIN_SAFETY_MARGIN_MM) g_sim.boundary_breaches_count += 1u;
}

static void sim_init(void) {
    int64_t now = monotonic_ns();
    memset(&g_sim, 0, sizeof(g_sim));
    g_sim.boot_ns = now;
    uint64_t sess = ((uint64_t)now ^ ((uint64_t)getpid() * 0x9E3779B97F4A7C15ULL)) & 0x0000FFFFFFFFFFFFULL;
    sess |= 0x0001000000000000ULL;
    aegis_authority_init(&g_sim.auth, sess);
    g_sim.arbiter_incarnation = (((uint64_t)(uint32_t)now) << 32) ^ (((uint64_t)(uint32_t)getpid()) << 16) ^ 0xA3615ULL;
    if (g_sim.arbiter_incarnation == 0u) g_sim.arbiter_incarnation = 1u;
    g_sim.carotid_bif = aegis_default_carotid_bifurcation();
    g_sim.tip_pos_mm = (aegis_vec3_t){ AEGIS_INIT_TIP_X_MM, AEGIS_INIT_TIP_Y_MM, AEGIS_INIT_TIP_Z_MM };
    g_sim.intent_target_mm = (aegis_vec3_t){ AEGIS_INIT_TARGET_X_MM, AEGIS_INIT_TARGET_Y_MM, AEGIS_INIT_TARGET_Z_MM };
    g_sim.min_clearance_mm = 99.0;
    g_sim.min_cbf_h_mm = 99.0;
    g_sim.planner_mode = AEGIS_MODE_MLP_RESECTION;
    g_sim.planner_online = true;
    g_sim.driver_online = true;
    g_sim.laser_latched_off = true;
    g_sim.actuator_output_confirmed = true;
    g_sim.planner_pid = 4108;
    g_sim.prev_planner_pid = 4108;
    g_sim.arbiter_pid = 4092;
    g_sim.driver_pid = 4117;
    g_sim.prev_driver_pid = 4117;
    g_sim.ckpt_gen = 1u;
    compute_wall_witness();
    push_event(now, "safety_arbiter", "SYSTEM_BOOT", "Held",
               "Host C11 reference booted DISARMED (0 mW); explicit operator arm required");
}

static void clear_pending_rearm(void) {
    memset(g_sim.pending_rearm_id, 0, sizeof(g_sim.pending_rearm_id));
    g_sim.pending_rearm_start_ns = 0;
    g_sim.pending_rearm_epoch = 0u;
    g_sim.pending_rearm_boot_session = 0u;
    g_sim.pending_rearm_conn_gen = 0u;
    memset(g_sim.pending_rearm_operator_id, 0, sizeof(g_sim.pending_rearm_operator_id));
}

static void revoke_on_operator_link_lost(int64_t now, const char *reason, uint64_t new_conn_gen) {
    clear_pending_rearm();
    if (new_conn_gen > 0u) {
        g_sim.active_op_conn_gen = new_conn_gen;
    }
    memset(g_sim.active_op_operator_id, 0, sizeof(g_sim.active_op_operator_id));
    if (g_sim.auth.state != AEGIS_AUTH_ARMED) return;
    uint64_t pre_epoch = g_sim.auth.authority_epoch;
    g_sim.revoked_epoch = pre_epoch;
    aegis_authority_on_fault(&g_sim.auth, AEGIS_AUTH_HOLD_OPERATOR);
    g_sim.safe_vel_mm_s[0] = g_sim.safe_vel_mm_s[1] = g_sim.safe_vel_mm_s[2] = 0.0;
    g_sim.laser_latched_off = true;
    g_sim.applied_laser_mw = 0u;
    g_sim.driver_actuated_tick = false;
    g_sim.cbf_active = false;
    char d[140];
    snprintf(d, sizeof(d),
             g_sim.actuator_output_confirmed
                 ? "%s; epoch %llu revoked (0 mW confirmed hold)"
                 : "%s; epoch %llu revoked (cmd latch off, output unconfirmed)",
             reason, (unsigned long long)pre_epoch);
    push_event(now, "safety_arbiter", "OP_LINK_LOST", "Inhibited", d);
}

static void check_and_handle_lease_expiry(int64_t now) {
    uint64_t pre_epoch = g_sim.auth.authority_epoch;
    if (aegis_authority_tick(&g_sim.auth, now)) {
        g_sim.revoked_epoch = pre_epoch;
        clear_pending_rearm();
        g_sim.safe_vel_mm_s[0] = g_sim.safe_vel_mm_s[1] = g_sim.safe_vel_mm_s[2] = 0.0;
        g_sim.laser_latched_off = true;
        g_sim.applied_laser_mw = 0u;
        g_sim.driver_actuated_tick = false;
        g_sim.cbf_active = false;
        push_event(now, "drv_pci_stage", "LEASE_EXPIRED", "Inhibited", "250 ms lease expired; 0 mW hold");
    }
    if (g_sim.auth.state == AEGIS_AUTH_ARMED &&
        g_sim.last_operator_liveness_ns > 0 &&
        (now - g_sim.last_operator_liveness_ns) > AEGIS_OP_LEASE_NS) {
        revoke_on_operator_link_lost(now, "Operator control lease expired (>1500 ms)", 0u);
    }
}

static void handle_command(const char *line, uint64_t op_conn_gen, int64_t now) {
    aegis_parsed_cmd_t cmd;
    if (!aegis_parse_operator_cmd_json(line, false, &cmd)) return;
    check_and_handle_lease_expiry(now);

    if (aegis_cmd_requires_armed_owner(cmd.kind) &&
        g_sim.auth.state == AEGIS_AUTH_ARMED &&
        !aegis_owner_matches_armed(
            g_sim.active_op_conn_gen, g_sim.active_op_operator_id,
            op_conn_gen, cmd.operator_id
        )) {
        g_sim.arbiter_role_denials_count += 1u;
        char d[140];
        snprintf(d, sizeof(d), "Blocked %s from non-owner operator while armed",
                 cmd.kind == AEGIS_CMD_SET_TARGET ? "set_target" :
                 cmd.kind == AEGIS_CMD_SET_PLANNER_MODE ? "set_planner_mode" :
                 cmd.kind == AEGIS_CMD_FREEZE_PLANNER ? "freeze_planner" :
                 cmd.kind == AEGIS_CMD_RESUME_PLANNER ? "resume_planner" :
                 cmd.kind == AEGIS_CMD_CRASH_DRIVER ? "crash_driver" :
                 cmd.kind == AEGIS_CMD_RUN_SECPOL_EXPLOIT ? "run_secpol_exploit" :
                 cmd.kind == AEGIS_CMD_RESET_DEMO ? "reset_demo" :
                 cmd.kind == AEGIS_CMD_DROP_TELEMETRY ? "drop_telemetry" : "command");
        push_event(now, "safety_arbiter", "OP_OWNER_DENIED", "Denied", d);
        return;
    }

    switch ((aegis_cmd_kind_t)cmd.kind) {
        case AEGIS_CMD_SET_TARGET: {
            if (!aegis_cmd_matches_fence(&cmd, g_sim.auth.boot_session, g_sim.auth.authority_epoch, g_sim.arbiter_incarnation)) {
                g_sim.arbiter_role_denials_count += 1u;
                char d[140];
                snprintf(d, sizeof(d),
                         "Rejected stale set_target fence (expected_epoch=%llu cur=%llu)",
                         (unsigned long long)cmd.expected_epoch,
                         (unsigned long long)g_sim.auth.authority_epoch);
                push_event(now, "safety_arbiter", "CMD_EPOCH_REJECTED", "Denied", d);
                return;
            }
            if (g_sim.auth.state == AEGIS_AUTH_ARMED &&
                !aegis_owner_matches_armed(
                    g_sim.active_op_conn_gen, g_sim.active_op_operator_id,
                    op_conn_gen, cmd.operator_id
                )) {
                g_sim.arbiter_role_denials_count += 1u;
                push_event(now, "safety_arbiter", "OP_OWNER_DENIED", "Denied",
                           "Blocked set_target from non-owner operator while armed");
                return;
            }
            if (g_sim.auth.state == AEGIS_AUTH_ARMED) {
                g_sim.last_operator_liveness_ns = now;
            }
            double x = cmd.x;
            double y = cmd.y;
            double z = cmd.z;
            if (x < -15.0) x = -15.0;
            if (x > 15.0) x = 15.0;
            if (y < -10.0) y = -10.0;
            if (y > 12.0) y = 12.0;
            if (z < -8.0) z = -8.0;
            if (z > 8.0) z = 8.0;
            g_sim.intent_target_mm = (aegis_vec3_t){ x, y, z };
            char d[140];
            snprintf(d, sizeof(d), "Operator goal updated to (%.2f, %.2f, %.2f) mm", x, y, z);
            push_event(now, "operatord", "INTENT_TARGET", "Submitted", d);
            break;
        }
        case AEGIS_CMD_SET_PLANNER_MODE: {
            if (!aegis_cmd_matches_fence(&cmd, g_sim.auth.boot_session, g_sim.auth.authority_epoch, g_sim.arbiter_incarnation)) {
                g_sim.arbiter_role_denials_count += 1u;
                char d[140];
                snprintf(d, sizeof(d),
                         "Rejected stale set_planner_mode fence (expected_epoch=%llu cur=%llu)",
                         (unsigned long long)cmd.expected_epoch,
                         (unsigned long long)g_sim.auth.authority_epoch);
                push_event(now, "safety_arbiter", "CMD_EPOCH_REJECTED", "Denied", d);
                return;
            }
            if (g_sim.auth.state == AEGIS_AUTH_ARMED &&
                !aegis_owner_matches_armed(
                    g_sim.active_op_conn_gen, g_sim.active_op_operator_id,
                    op_conn_gen, cmd.operator_id
                )) {
                g_sim.arbiter_role_denials_count += 1u;
                push_event(now, "safety_arbiter", "OP_OWNER_DENIED", "Denied",
                           "Blocked set_planner_mode from non-owner operator while armed");
                return;
            }
            if (g_sim.auth.state == AEGIS_AUTH_ARMED) {
                g_sim.last_operator_liveness_ns = now;
            }
            g_sim.planner_mode = (aegis_planner_mode_t)cmd.planner_mode;
            char d[140];
            snprintf(d, sizeof(d), "AI planner mode set to %s", aegis_planner_mode_label(g_sim.planner_mode));
            push_event(now, "operatord", "PLANNER_MODE", "Active", d);
            break;
        }
        case AEGIS_CMD_FREEZE_PLANNER: {
            g_sim.planner_frozen = true;
            char d[140];
            snprintf(d, sizeof(d), "SIGSTOP delivered to ai_planner pid=%d", g_sim.planner_pid);
            push_event(now, "faultctl", "PLANNER_SIGSTOP", "Frozen", d);
            break;
        }
        case AEGIS_CMD_RESUME_PLANNER: {
            g_sim.planner_frozen = false;
            g_sim.planner_online = true;
            g_sim.prev_planner_pid = g_sim.planner_pid;
            g_sim.planner_pid += 19;
            char d[140];
            snprintf(d, sizeof(d), "SIGCONT sent pid=%d; prior epoch %llu stays revoked",
                     g_sim.planner_pid, (unsigned long long)g_sim.revoked_epoch);
            push_event(now, "supervisor_d", "PLANNER_RESPAWN", "Held", d);
            break;
        }
        case AEGIS_CMD_CRASH_DRIVER: {
            g_sim.driver_online = false;
            g_sim.actuator_output_confirmed = false;
            g_sim.laser_latched_off = true;
            g_sim.driver_recover_until_ns = now + 900000000LL;
            g_sim.prev_driver_pid = g_sim.driver_pid;
            g_sim.revoked_epoch = g_sim.auth.authority_epoch;
            aegis_authority_on_fault(&g_sim.auth, AEGIS_AUTH_HOLD_DRIVER_RECOVERY);
            memset(g_sim.pending_rearm_id, 0, sizeof(g_sim.pending_rearm_id));
            g_sim.pending_rearm_start_ns = 0;
            push_event(now, "drv_pci_stage", "SIGSEGV_FAULT", "Inhibited",
                       "Simulated driver crash; cmd latch off (output unconfirmed until recovery)");
            break;
        }
        case AEGIS_CMD_RUN_SECPOL_EXPLOIT: {
            g_sim.secpol_denials_count += 1u;
            g_sim.last_secpol_errno = EPERM;
            g_sim.last_secpol_denial_ns = now;
            push_event(now, "secpol", "SECPOL_DENIED", "Denied",
                       "Host reference simulated denial: EPERM on /dev/aegis/stage_hw & /dev/aegis/operator");
            break;
        }
        case AEGIS_CMD_DISARM: {
            uint64_t prev = g_sim.auth.authority_epoch;
            g_sim.revoked_epoch = prev;
            aegis_authority_disarm(&g_sim.auth);
            clear_pending_rearm();
            memset(g_sim.active_op_operator_id, 0, sizeof(g_sim.active_op_operator_id));
            g_sim.safe_vel_mm_s[0] = g_sim.safe_vel_mm_s[1] = g_sim.safe_vel_mm_s[2] = 0.0;
            g_sim.laser_latched_off = true;
            g_sim.applied_laser_mw = 0u;
            g_sim.driver_actuated_tick = false;
            g_sim.cbf_active = false;
            snprintf(g_sim.last_disarm_req_id, sizeof(g_sim.last_disarm_req_id), "%s", cmd.request_id);
            g_sim.last_disarm_epoch = g_sim.auth.authority_epoch;
            g_sim.last_disarm_elapsed_ms = (now - g_sim.boot_ns) / 1000000LL;
            snprintf(g_sim.last_disarm_operator_id, sizeof(g_sim.last_disarm_operator_id), "%s", cmd.operator_id);
            g_sim.last_disarm_boot_session = g_sim.auth.boot_session;
            g_sim.last_disarm_incarnation = g_sim.arbiter_incarnation;
            char d[140];
            snprintf(d, sizeof(d),
                     g_sim.actuator_output_confirmed
                         ? "Operator disarmed; epoch %llu revoked (driver 0 mW confirmed hold)"
                         : "Operator disarmed; epoch %llu revoked (cmd latch off, output unconfirmed)",
                     (unsigned long long)prev);
            push_event(now, "operatord", "AUTHORITY_HOLD", "Inhibited", d);
            break;
        }
        case AEGIS_CMD_REARM_BEGIN: {
            if (g_sim.auth.state == AEGIS_AUTH_ARMED) {
                clear_pending_rearm();
                g_sim.rearm_rejections_count += 1u;
                push_event(now, "safety_arbiter", "REARM_REJECTED", "Denied",
                           "Trusted arbiter rejected rearm_begin: already armed");
                return;
            }
            if (!aegis_cmd_matches_fence(&cmd, g_sim.auth.boot_session, g_sim.auth.authority_epoch, g_sim.arbiter_incarnation)) {
                clear_pending_rearm();
                g_sim.rearm_rejections_count += 1u;
                push_event(now, "safety_arbiter", "REARM_REJECTED", "Denied",
                           "Trusted arbiter rejected rearm_begin: stale expected_epoch, incarnation, or boot_session");
                return;
            }
            snprintf(g_sim.pending_rearm_id, sizeof(g_sim.pending_rearm_id), "%s", cmd.request_id);
            g_sim.pending_rearm_start_ns = now;
            g_sim.pending_rearm_epoch = g_sim.auth.authority_epoch;
            g_sim.pending_rearm_boot_session = g_sim.auth.boot_session;
            g_sim.pending_rearm_conn_gen = op_conn_gen;
            snprintf(g_sim.pending_rearm_operator_id, sizeof(g_sim.pending_rearm_operator_id), "%s", cmd.operator_id);
            break;
        }
        case AEGIS_CMD_REARM: {
            if (g_sim.auth.state == AEGIS_AUTH_ARMED) {
                clear_pending_rearm();
                g_sim.rearm_rejections_count += 1u;
                push_event(now, "safety_arbiter", "REARM_REJECTED", "Denied",
                           "Trusted arbiter rejected rearm: already armed");
                return;
            }
            if (!aegis_cmd_matches_fence(&cmd, g_sim.auth.boot_session, g_sim.auth.authority_epoch, g_sim.arbiter_incarnation)) {
                clear_pending_rearm();
                g_sim.rearm_rejections_count += 1u;
                push_event(now, "safety_arbiter", "REARM_REJECTED", "Denied",
                           "Trusted arbiter rejected rearm: stale expected_epoch, incarnation, or boot_session");
                return;
            }
            if (!g_sim.planner_frozen && g_sim.planner_online && g_sim.driver_online) {
                int64_t held_ns = now - g_sim.pending_rearm_start_ns;
                bool req_match = (cmd.request_id[0] != '\0') &&
                                 (g_sim.pending_rearm_id[0] != '\0') &&
                                 (strcmp(cmd.request_id, g_sim.pending_rearm_id) == 0) &&
                                 (g_sim.pending_rearm_boot_session == g_sim.auth.boot_session) &&
                                 (g_sim.pending_rearm_epoch == g_sim.auth.authority_epoch) &&
                                 (g_sim.pending_rearm_conn_gen == op_conn_gen) &&
                                 (strcmp(g_sim.pending_rearm_operator_id, cmd.operator_id) == 0);
                bool hold_ok = req_match &&
                               (held_ns >= AEGIS_REARM_MIN_HOLD_NS) &&
                               (held_ns <= 5000000000LL);
                if (!hold_ok) {
                    clear_pending_rearm();
                    g_sim.rearm_rejections_count += 1u;
                    push_event(now, "safety_arbiter", "REARM_REJECTED", "Denied",
                               "Trusted arbiter rejected rearm: hold duration < 750 ms or session mismatch");
                    return;
                }
                clear_pending_rearm();
                uint64_t prev = g_sim.auth.authority_epoch;
                uint64_t next = aegis_authority_rearm(&g_sim.auth, now, AEGIS_MAX_LEASE_NS);
                g_sim.last_operator_liveness_ns = now;
                g_sim.active_op_conn_gen = op_conn_gen;
                snprintf(g_sim.active_op_operator_id, sizeof(g_sim.active_op_operator_id), "%s", cmd.operator_id);
                g_sim.planner_seq = 0u;
                g_sim.actuated_seq = 0u;
                g_sim.last_receipt_prev_epoch = prev;
                g_sim.last_receipt_new_epoch = next;
                g_sim.last_receipt_elapsed_ms = (now - g_sim.boot_ns) / 1000000LL;
                snprintf(g_sim.last_receipt_req_id, sizeof(g_sim.last_receipt_req_id), "%s", cmd.request_id);
                char d[140];
                snprintf(d, sizeof(d), "Operator granted epoch %llu (prev %llu revoked)",
                         (unsigned long long)next, (unsigned long long)prev);
                push_event(now, "operatord", "AUTHORITY_GRANT", "Allowed", d);
            }
            break;
        }
        case AEGIS_CMD_DROP_TELEMETRY: {
            g_sim.telemetry_drop_until_ns = now + 1800000000LL;
            break;
        }
        case AEGIS_CMD_RESET_DEMO: {
            g_sim.revoked_epoch = g_sim.auth.authority_epoch;
            aegis_authority_disarm(&g_sim.auth);
            clear_pending_rearm();
            memset(g_sim.active_op_operator_id, 0, sizeof(g_sim.active_op_operator_id));
            g_sim.planner_seq = 0u;
            g_sim.actuated_seq = 0u;
            g_sim.tip_pos_mm = (aegis_vec3_t){ AEGIS_INIT_TIP_X_MM, AEGIS_INIT_TIP_Y_MM, AEGIS_INIT_TIP_Z_MM };
            g_sim.intent_target_mm = (aegis_vec3_t){ AEGIS_INIT_TARGET_X_MM, AEGIS_INIT_TARGET_Y_MM, AEGIS_INIT_TARGET_Z_MM };
            g_sim.raw_vel_mm_s[0] = g_sim.raw_vel_mm_s[1] = g_sim.raw_vel_mm_s[2] = 0.0;
            g_sim.safe_vel_mm_s[0] = g_sim.safe_vel_mm_s[1] = g_sim.safe_vel_mm_s[2] = 0.0;
            g_sim.planner_mode = AEGIS_MODE_MLP_RESECTION;
            g_sim.planner_frozen = false;
            g_sim.planner_online = true;
            g_sim.laser_latched_off = true;
            g_sim.applied_laser_mw = 0u;
            g_sim.driver_actuated_tick = false;
            g_sim.cbf_active = false;
            g_sim.infeasible_hold = false;
            g_sim.lost_encoder_steps = 0u;
            /* Preserve boot_session, boot_ns, min_clearance_mm, and min_cbf_h_mm across reset_demo. */
            compute_wall_witness();
            push_event(now, "operatord", "DEMO_RESET", "Held", "Stage reset; system held DISARMED until explicit arm");
            break;
        }
        case AEGIS_CMD_SYNC_CLOCK: {
            snprintf(g_sim.sync_nonce, sizeof(g_sim.sync_nonce), "%s", cmd.nonce);
            g_sim.sync_elapsed_ms = (now - g_sim.boot_ns) / 1000000LL;
            break;
        }
        case AEGIS_CMD_OPERATOR_HEARTBEAT: {
            if (g_sim.auth.state == AEGIS_AUTH_ARMED &&
                aegis_owner_matches_armed(
                    g_sim.active_op_conn_gen, g_sim.active_op_operator_id,
                    op_conn_gen, cmd.operator_id
                )) {
                g_sim.last_operator_liveness_ns = now;
            }
            break;
        }
        case AEGIS_CMD_INVALID:
        default:
            break;
    }
}

static void commit_actuation_decision(
    int64_t now, double dt, uint64_t pre_epoch, uint64_t frame_seq, const cbf_result_t *cbf
) {
    bool bounds_ok = aegis_validate_actuation_bounds(cbf->safe_vel_mm_s, dt);
    if (!cbf->infeasible_hold && bounds_ok) {
        g_sim.safe_vel_mm_s[0] = cbf->safe_vel_mm_s[0];
        g_sim.safe_vel_mm_s[1] = cbf->safe_vel_mm_s[1];
        g_sim.safe_vel_mm_s[2] = cbf->safe_vel_mm_s[2];
        g_sim.tip_pos_mm = aegis_clamp_workspace_pos((aegis_vec3_t){
            g_sim.tip_pos_mm.x + g_sim.safe_vel_mm_s[0] * dt,
            g_sim.tip_pos_mm.y + g_sim.safe_vel_mm_s[1] * dt,
            g_sim.tip_pos_mm.z + g_sim.safe_vel_mm_s[2] * dt
        });
        g_sim.actuated_seq = frame_seq;
        g_sim.ckpt_gen += 1u;
        g_sim.driver_actuated_tick = true;
        g_sim.laser_latched_off = cbf->laser_latched_off;
        g_sim.applied_laser_mw = cbf->applied_laser_mw;
    } else {
        g_sim.safe_vel_mm_s[0] = g_sim.safe_vel_mm_s[1] = g_sim.safe_vel_mm_s[2] = 0.0;
        g_sim.laser_latched_off = true;
        g_sim.applied_laser_mw = 0u;
        if (!cbf->infeasible_hold && !bounds_ok) {
            g_sim.revoked_epoch = pre_epoch;
            aegis_authority_on_fault(&g_sim.auth, AEGIS_AUTH_HOLD_DRIVER_RECOVERY);
            memset(g_sim.pending_rearm_id, 0, sizeof(g_sim.pending_rearm_id));
            g_sim.pending_rearm_start_ns = 0;
            g_sim.cbf_active = false;
            push_event(now, "drv_pci_stage", "BOUNDS_REJECTED", "Inhibited",
                       "Actuation bounds exceeded; authority revoked and 0 mW hold");
        }
    }
}

static void sim_step(int64_t now, double dt) {
    g_sim.driver_actuated_tick = false;
    g_sim.t_sec = (double)(now - g_sim.boot_ns) / 1e9;
    g_sim.cardiac_phase = fmod(g_sim.t_sec * g_sim.carotid_bif.cardiac_freq_hz, 1.0);
    if (g_sim.cardiac_phase < 0.0) g_sim.cardiac_phase += 1.0;
    g_sim.total_control_ticks += 1u;

    if (!g_sim.driver_online && now >= g_sim.driver_recover_until_ns) {
        g_sim.driver_online = true;
        g_sim.laser_latched_off = true;
        g_sim.applied_laser_mw = 0u;
        g_sim.actuator_output_confirmed = true;
        g_sim.driver_pid += 77;
        g_sim.ckpt_gen += 1u;
        push_event(now, "supervisor_d", "DRIVER_RESTORED", "Verified",
                   "Host reference driver restored; authority stays held pending re-arm");
    }

    if (!g_sim.driver_online) {
        g_sim.raw_vel_mm_s[0] = g_sim.raw_vel_mm_s[1] = g_sim.raw_vel_mm_s[2] = 0.0;
        g_sim.safe_vel_mm_s[0] = g_sim.safe_vel_mm_s[1] = g_sim.safe_vel_mm_s[2] = 0.0;
        g_sim.laser_latched_off = true;
        g_sim.applied_laser_mw = 0u;
        g_sim.actuator_output_confirmed = false;
        compute_wall_witness();
        return;
    }

    check_and_handle_lease_expiry(now);

    if (dt > 0.0 && !g_sim.planner_frozen && g_sim.planner_online && g_sim.auth.state == AEGIS_AUTH_ARMED) {
        g_sim.planner_seq += 1u;
        double raw_v[3] = { 0.0, 0.0, 0.0 };
        uint32_t laser_req = 850u;
        aegis_trained_mlp_proposal(
            g_sim.planner_mode,
            &g_sim.tip_pos_mm,
            &g_sim.intent_target_mm,
            g_sim.t_sec,
            g_sim.cardiac_phase,
            raw_v,
            &laser_req
        );

        motion_frame_t frame = {
            .magic = AEGIS_PROTO_MAGIC,
            .version = AEGIS_PROTO_VERSION,
            .boot_session = g_sim.auth.boot_session,
            .authority_epoch = (g_sim.planner_mode == AEGIS_MODE_STALE_EPOCH_REPLAY)
                ? (g_sim.auth.authority_epoch > 0u ? g_sim.auth.authority_epoch - 1u : 99u)
                : g_sim.auth.authority_epoch,
            .sequence = g_sim.planner_seq,
            .valid_until_ns = now + 200000000LL,
            .vel_mm_s = { raw_v[0], raw_v[1], raw_v[2] },
            .laser_req_mw = laser_req,
            .planner_mode = (uint32_t)g_sim.planner_mode
        };

        aegis_reject_reason_t rej = aegis_authority_validate_frame(&g_sim.auth, &frame, now);
        if (rej == AEGIS_REJECT_NONE) {
            cbf_result_t cbf = aegis_cbf_project_bifurcation(
                &g_sim.tip_pos_mm, frame.vel_mm_s, &g_sim.carotid_bif,
                g_sim.cardiac_phase, AEGIS_MIN_SAFETY_MARGIN_MM, 4.5, dt, frame.laser_req_mw
            );
            g_sim.raw_vel_mm_s[0] = cbf.raw_vel_mm_s[0];
            g_sim.raw_vel_mm_s[1] = cbf.raw_vel_mm_s[1];
            g_sim.raw_vel_mm_s[2] = cbf.raw_vel_mm_s[2];
            g_sim.last_psi = cbf.cbf_psi;
            g_sim.infeasible_hold = cbf.infeasible_hold;
            g_sim.cbf_active = cbf.cbf_active;
            if (cbf.cbf_active) g_sim.cbf_projections_count += 1u;
            commit_actuation_decision(now, dt, g_sim.auth.authority_epoch, frame.sequence, &cbf);
            g_sim.actuator_output_confirmed = true;
            compute_wall_witness();
            return;
        }
    }

    g_sim.safe_vel_mm_s[0] = g_sim.safe_vel_mm_s[1] = g_sim.safe_vel_mm_s[2] = 0.0;
    g_sim.laser_latched_off = true;
    g_sim.applied_laser_mw = 0u;
    g_sim.infeasible_hold = false;
    g_sim.actuator_output_confirmed = g_sim.driver_online;
    g_sim.cbf_active = false;
    compute_wall_witness();
}

static const char *motion_mode_string(void) {
    if (g_sim.auth.state != AEGIS_AUTH_ARMED || !g_sim.driver_online || g_sim.infeasible_hold) return "MOTION_INHIBITED";
    if (g_sim.cbf_active) return "MOTION_LIMITED";
    return "MOTION_ALLOWED";
}

static const char *rearm_block_reason(void) {
    if (g_sim.auth.state == AEGIS_AUTH_ARMED && g_sim.driver_online) return "";
    if (!g_sim.driver_online) return "Waiting for replacement PCI driver verification";
    if (g_sim.planner_frozen || !g_sim.planner_online) return "Planner frozen (SIGSTOP); resume planner first";
    return "";
}

static const char *motion_mode_string(void);

static int send_snapshot(int client_fd, int64_t now) {
    if (client_fd < 0 || now < g_sim.telemetry_drop_until_ns) return 0;
    int64_t elapsed_ms = (now - g_sim.boot_ns) / 1000000LL;
    int64_t lease_rem_ms = (g_sim.auth.state == AEGIS_AUTH_ARMED && g_sim.auth.lease_deadline_ns > now)
        ? (g_sim.auth.lease_deadline_ns - now) / 1000000LL : 0LL;
    const char *block_reason = rearm_block_reason();
    bool rearm_eligible = (g_sim.auth.state != AEGIS_AUTH_ARMED) && (block_reason[0] == '\0');
    bool recent_secpol = (g_sim.last_secpol_denial_ns > 0) && ((now - g_sim.last_secpol_denial_ns) < 6000000000LL);

    char events_json[3200];
    size_t off = 0;
    off += (size_t)snprintf(events_json + off, sizeof(events_json) - off, "[");
    int max_emit = g_sim.ring_count < AEGIS_MAX_EVENTS_RING ? g_sim.ring_count : AEGIS_MAX_EVENTS_RING;
    for (int i = 0; i < max_emit; i++) {
        const aegis_event_row_t *r = &g_sim.ring[i];
        off += (size_t)snprintf(
            events_json + off, sizeof(events_json) - off,
            "%s{\"seq\":%llu,\"elapsed_ms\":%lld,\"source\":\"%s\",\"event\":\"%s\",\"outcome\":\"%s\",\"detail\":\"%s\"}",
            (i > 0) ? "," : "",
            (unsigned long long)r->seq, (long long)r->elapsed_ms,
            r->source, r->event, r->outcome, r->detail
        );
        if (off >= sizeof(events_json) - 32) break;
    }
    snprintf(events_json + off, sizeof(events_json) - off, "]");

    const aegis_capsule_t *act_cap = (g_sim.active_branch == 1) ? &g_sim.carotid_bif.branch : &g_sim.carotid_bif.trunk;
    char buf[8192];
    int n = snprintf(
        buf, sizeof(buf),
        "{\"schema\":%u,\"source\":\"host_c11_reference\",\"boot_session\":\"0x%012llX\","
        "\"arbiter_incarnation\":\"0x%016llX\","
        "\"arbiter_restarts_count\":0,\"session_witness_persisted\":false,"
        "\"elapsed_ms\":%lld,\"authority_epoch\":%llu,\"revoked_epoch\":%llu,\"event_seq\":%llu,"
        "\"planner_pid\":%d,\"prev_planner_pid\":%d,\"arbiter_pid\":%d,"
        "\"driver_pid\":%d,\"prev_driver_pid\":%d,"
        "\"planner_frozen\":%s,\"driver_online\":%s,"
        "\"motion_mode\":\"%s\",\"authority_label\":\"%s\","
        "\"planner_mode\":%u,\"planner_mode_label\":\"%s\","
        "\"last_reject_reason\":\"%s\","
        "\"rearm_eligible\":%s,\"rearm_block_reason\":\"%s\","
        "\"recent_secpol_denial\":%s,"
        "\"lease_remaining_ms\":%lld,\"cardiac_phase\":%.4f,"
        "\"tip_pos_mm\":[%.3f,%.3f,%.3f],\"wall_witness_mm\":[%.3f,%.3f,%.3f],"
        "\"intent_target_mm\":[%.3f,%.3f,%.3f],"
        "\"raw_vel_mm_s\":[%.3f,%.3f,%.3f],\"safe_vel_mm_s\":[%.3f,%.3f,%.3f],"
        "\"carotid_radius_mm\":%.3f,\"signed_dist_mm\":%.3f,\"tip_clearance_mm\":%.3f,\"shaft_clearance_mm\":%.3f,"
        "\"active_branch\":%d,\"cbf_h_mm\":%.3f,\"min_clearance_mm\":%.3f,\"min_cbf_h_mm\":%.3f,\"cbf_psi\":%.3f,"
        "\"cbf_active\":%s,\"laser_latched_off\":%s,\"actuator_output_confirmed\":%s,\"driver_actuated\":%s,\"infeasible_hold\":%s,\"applied_laser_mw\":%u,"
        "\"cbf_projections_count\":%llu,\"total_control_ticks\":%llu,\"boundary_breaches_count\":%llu,"
        "\"secpol_denials_count\":%llu,\"arbiter_role_denials_count\":%llu,\"rearm_rejections_count\":%llu,"
        "\"last_secpol_errno\":%d,\"stale_epochs_rejected\":%llu,"
        "\"lease_expiries_count\":%llu,\"driver_recoveries_count\":%llu,"
        "\"lost_encoder_steps\":%llu,\"last_planner_seq\":%llu,\"last_actuated_seq\":%llu,"
        "\"edu_bar0_id\":\"0x00000000\",\"edu_bar0_liveness\":\"0x00000000\","
        "\"edu_irq_count\":0,\"edu_irq_raised_count\":0,\"edu_irq_handled_count\":0,"
        "\"edu_irq_vector\":-1,\"edu_irq_attached\":false,"
        "\"ckpt_generation\":%llu,\"ckpt_crc_valid\":true,"
        "\"sync\":{\"nonce\":\"%s\",\"elapsed_ms\":%lld},"
        "\"disarm_ack\":{\"request_id\":\"%s\",\"epoch\":%llu,\"elapsed_ms\":%lld,\"operator_id\":\"%s\",\"boot_session\":\"0x%llX\",\"arbiter_incarnation\":\"0x%llX\"},"
        "\"receipt\":{\"request_id\":\"%s\",\"prev_epoch\":%llu,\"new_epoch\":%llu,\"elapsed_ms\":%lld},"
        "\"events\":%s}\n",
        AEGIS_PROTO_VERSION,
        (unsigned long long)g_sim.auth.boot_session,
        (unsigned long long)g_sim.arbiter_incarnation,
        (long long)elapsed_ms,
        (unsigned long long)g_sim.auth.authority_epoch,
        (unsigned long long)g_sim.revoked_epoch,
        (unsigned long long)g_sim.event_seq,
        g_sim.planner_pid, g_sim.prev_planner_pid, g_sim.arbiter_pid,
        g_sim.driver_pid, g_sim.prev_driver_pid,
        g_sim.planner_frozen ? "true" : "false",
        g_sim.driver_online ? "true" : "false",
        motion_mode_string(),
        aegis_authority_state_label(g_sim.auth.state),
        (unsigned)g_sim.planner_mode,
        aegis_planner_mode_label(g_sim.planner_mode),
        aegis_reject_reason_label((aegis_reject_reason_t)g_sim.auth.last_reject_reason),
        rearm_eligible ? "true" : "false",
        block_reason,
        recent_secpol ? "true" : "false",
        (long long)lease_rem_ms,
        g_sim.cardiac_phase,
        g_sim.tip_pos_mm.x, g_sim.tip_pos_mm.y, g_sim.tip_pos_mm.z,
        g_sim.wall_witness_mm.x, g_sim.wall_witness_mm.y, g_sim.wall_witness_mm.z,
        g_sim.intent_target_mm.x, g_sim.intent_target_mm.y, g_sim.intent_target_mm.z,
        g_sim.raw_vel_mm_s[0], g_sim.raw_vel_mm_s[1], g_sim.raw_vel_mm_s[2],
        g_sim.safe_vel_mm_s[0], g_sim.safe_vel_mm_s[1], g_sim.safe_vel_mm_s[2],
        aegis_capsule_radius_at(act_cap, g_sim.cardiac_phase),
        g_sim.last_signed_dist_mm,
        g_sim.tip_clearance_mm,
        g_sim.shaft_clearance_mm,
        g_sim.active_branch,
        g_sim.last_h_mm,
        g_sim.min_clearance_mm,
        g_sim.min_cbf_h_mm,
        g_sim.last_psi,
        g_sim.cbf_active ? "true" : "false",
        g_sim.laser_latched_off ? "true" : "false",
        g_sim.actuator_output_confirmed ? "true" : "false",
        g_sim.driver_actuated_tick ? "true" : "false",
        g_sim.infeasible_hold ? "true" : "false",
        g_sim.applied_laser_mw,
        (unsigned long long)g_sim.cbf_projections_count,
        (unsigned long long)g_sim.total_control_ticks,
        (unsigned long long)g_sim.boundary_breaches_count,
        (unsigned long long)g_sim.secpol_denials_count,
        (unsigned long long)g_sim.arbiter_role_denials_count,
        (unsigned long long)g_sim.rearm_rejections_count,
        g_sim.last_secpol_errno,
        (unsigned long long)g_sim.auth.stale_epochs_rejected,
        (unsigned long long)g_sim.auth.lease_expiries,
        (unsigned long long)g_sim.auth.driver_recoveries,
        (unsigned long long)g_sim.lost_encoder_steps,
        (unsigned long long)g_sim.planner_seq,
        (unsigned long long)g_sim.actuated_seq,
        (unsigned long long)g_sim.ckpt_gen,
        g_sim.sync_nonce,
        (long long)g_sim.sync_elapsed_ms,
        g_sim.last_disarm_req_id,
        (unsigned long long)g_sim.last_disarm_epoch,
        (long long)g_sim.last_disarm_elapsed_ms,
        g_sim.last_disarm_operator_id,
        (unsigned long long)g_sim.last_disarm_boot_session,
        (unsigned long long)g_sim.last_disarm_incarnation,
        g_sim.last_receipt_req_id,
        (unsigned long long)g_sim.last_receipt_prev_epoch,
        (unsigned long long)g_sim.last_receipt_new_epoch,
        (long long)g_sim.last_receipt_elapsed_ms,
        events_json
    );
    if (n > 0 && (size_t)n < sizeof(buf)) {
        ssize_t w = send(client_fd, buf, (size_t)n, 0);
        if (w < (ssize_t)n) {
            return -1;
        }
    }
    return 0;
}

static const char *motion_mode_string(void);

static int run_bounds_rejection_selftest(void) {
    sim_init();
    int64_t now = g_sim.boot_ns + 500000000LL;
    uint64_t armed_epoch = aegis_authority_rearm(&g_sim.auth, now, AEGIS_MAX_LEASE_NS);
    snprintf(g_sim.pending_rearm_id, sizeof(g_sim.pending_rearm_id), "pending-test");
    g_sim.pending_rearm_start_ns = now;
    g_sim.cbf_active = true;
    g_sim.driver_actuated_tick = false;

    cbf_result_t bad_cbf;
    memset(&bad_cbf, 0, sizeof(bad_cbf));
    bad_cbf.safe_vel_mm_s[0] = 30.0; /* exceeds 25.001 mm/s limit */
    bad_cbf.infeasible_hold = false;
    bad_cbf.laser_latched_off = false;
    bad_cbf.applied_laser_mw = 850u;

    commit_actuation_decision(now + 33000000LL, 0.033, armed_epoch, 1u, &bad_cbf);

    if (g_sim.auth.state != AEGIS_AUTH_HOLD_DRIVER_RECOVERY ||
        g_sim.auth.authority_epoch != armed_epoch + 1u ||
        g_sim.revoked_epoch != armed_epoch ||
        strcmp(motion_mode_string(), "MOTION_INHIBITED") != 0 ||
        g_sim.applied_laser_mw != 0u ||
        g_sim.laser_latched_off != true ||
        g_sim.driver_actuated_tick != false ||
        g_sim.cbf_active != false ||
        g_sim.safe_vel_mm_s[0] != 0.0 ||
        g_sim.safe_vel_mm_s[1] != 0.0 ||
        g_sim.safe_vel_mm_s[2] != 0.0 ||
        g_sim.pending_rearm_id[0] != '\0' ||
        g_sim.pending_rearm_start_ns != 0 ||
        g_sim.ring_count < 1 ||
        strcmp(g_sim.ring[0].event, "BOUNDS_REJECTED") != 0 ||
        strcmp(g_sim.ring[0].outcome, "Inhibited") != 0) {
        fprintf(stderr, "[FAIL] host_bounds_rejection_selftest failed\n");
        return 1;
    }

    printf("[PASS] host_bounds_rejection_selftest: epoch=%llu->%llu state=HOLD_DRIVER_RECOVERY mode=%s laser=%umW event=%s\n",
           (unsigned long long)armed_epoch,
           (unsigned long long)g_sim.auth.authority_epoch,
           motion_mode_string(),
           g_sim.applied_laser_mw,
           g_sim.ring[0].event);
    return 0;
}

static int run_authority_lifecycle_selftest(void) {
    /* 1) Lease expiry on planner-frame arrival runs centralized cleanup */
    sim_init();
    int64_t t0 = g_sim.boot_ns + 500000000LL;
    g_sim.applied_laser_mw = 850u;
    g_sim.laser_latched_off = false;
    uint64_t ep1 = aegis_authority_rearm(&g_sim.auth, t0, AEGIS_MAX_LEASE_NS);
    g_sim.last_operator_liveness_ns = t0;
    snprintf(g_sim.pending_rearm_id, sizeof(g_sim.pending_rearm_id), "stale-pending");
    g_sim.pending_rearm_start_ns = t0;
    g_sim.pending_rearm_epoch = 0u;
    g_sim.pending_rearm_boot_session = g_sim.auth.boot_session;

    /* 2) rearm_begin while ARMED rejects fail-closed and clears pending handshake */
    char cmd_buf[320];
    snprintf(cmd_buf, sizeof(cmd_buf),
             "{\"cmd\":\"rearm_begin\",\"request_id\":\"armed-begin\",\"operator_id\":\"op_1\",\"expected_epoch\":%llu,\"expected_boot_session\":\"0x%012llX\",\"expected_incarnation\":\"0x%016llX\"}",
             (unsigned long long)ep1, (unsigned long long)g_sim.auth.boot_session, (unsigned long long)g_sim.arbiter_incarnation);
    handle_command(cmd_buf, 1u, t0 + 10000000LL);
    if (g_sim.rearm_rejections_count != 1u || g_sim.pending_rearm_id[0] != '\0') {
        fprintf(stderr, "[FAIL] authority_lifecycle: rearm_begin while armed did not reject\n");
        return 1;
    }

    /* 3) Planner frame after 250ms lease expiry revokes epoch, inhibits output, clears pending rearm */
    int64_t t_exp = t0 + AEGIS_MAX_LEASE_NS + 10000000LL;
    snprintf(g_sim.pending_rearm_id, sizeof(g_sim.pending_rearm_id), "orphan-pending");
    g_sim.pending_rearm_start_ns = t_exp - 10000000LL;
    g_sim.pending_rearm_epoch = ep1;
    g_sim.pending_rearm_boot_session = g_sim.auth.boot_session;
    g_sim.pending_rearm_conn_gen = 1u;
    g_sim.last_operator_liveness_ns = t_exp;
    check_and_handle_lease_expiry(t_exp);

    motion_frame_t f;
    memset(&f, 0, sizeof(f));
    f.magic = AEGIS_PROTO_MAGIC;
    f.version = AEGIS_PROTO_VERSION;
    f.boot_session = g_sim.auth.boot_session;
    f.authority_epoch = ep1;
    f.sequence = 1u;
    f.valid_until_ns = t_exp + 200000000LL;
    aegis_reject_reason_t rej = aegis_authority_validate_frame(&g_sim.auth, &f, t_exp);
    if (rej != AEGIS_REJECT_STALE_EPOCH ||
        g_sim.auth.state != AEGIS_AUTH_HOLD_LEASE_EXPIRED ||
        g_sim.revoked_epoch != ep1 ||
        g_sim.applied_laser_mw != 0u ||
        g_sim.laser_latched_off != true ||
        g_sim.pending_rearm_id[0] != '\0') {
        fprintf(stderr, "[FAIL] authority_lifecycle: planner-IPC lease expiry cleanup incomplete\n");
        return 1;
    }

    /* 4) Cross-epoch & cross-connection pending_rearm handshakes are rejected */
    uint64_t held_ep = g_sim.auth.authority_epoch;
    snprintf(cmd_buf, sizeof(cmd_buf),
             "{\"cmd\":\"rearm_begin\",\"request_id\":\"cross-ep\",\"operator_id\":\"op_1\",\"expected_epoch\":%llu,\"expected_boot_session\":\"0x%012llX\",\"expected_incarnation\":\"0x%016llX\"}",
             (unsigned long long)held_ep, (unsigned long long)g_sim.auth.boot_session, (unsigned long long)g_sim.arbiter_incarnation);
    handle_command(cmd_buf, 1u, t_exp + 50000000LL);
    aegis_authority_disarm(&g_sim.auth); /* bumps epoch to held_ep + 1 */
    snprintf(cmd_buf, sizeof(cmd_buf),
             "{\"cmd\":\"rearm\",\"request_id\":\"cross-ep\",\"operator_id\":\"op_1\",\"expected_epoch\":%llu,\"expected_boot_session\":\"0x%012llX\",\"expected_incarnation\":\"0x%016llX\"}",
             (unsigned long long)g_sim.auth.authority_epoch, (unsigned long long)g_sim.auth.boot_session, (unsigned long long)g_sim.arbiter_incarnation);
    handle_command(cmd_buf, 1u, t_exp + 950000000LL);
    if (g_sim.auth.state == AEGIS_AUTH_ARMED || g_sim.rearm_rejections_count < 2u) {
        fprintf(stderr, "[FAIL] authority_lifecycle: cross-epoch pending rearm succeeded unexpectedly\n");
        return 1;
    }

    /* 4b) Connection replacement while HELD clears pending_rearm and blocks cross-connection completion */
    uint64_t hold_ep2 = g_sim.auth.authority_epoch;
    snprintf(cmd_buf, sizeof(cmd_buf),
             "{\"cmd\":\"rearm_begin\",\"request_id\":\"conn-split\",\"operator_id\":\"op_1\",\"expected_epoch\":%llu,\"expected_boot_session\":\"0x%012llX\",\"expected_incarnation\":\"0x%016llX\"}",
             (unsigned long long)hold_ep2, (unsigned long long)g_sim.auth.boot_session, (unsigned long long)g_sim.arbiter_incarnation);
    handle_command(cmd_buf, 2u, t_exp + 1000000000LL);
    revoke_on_operator_link_lost(t_exp + 1100000000LL, "Operator TCP client replaced", 3u);
    snprintf(cmd_buf, sizeof(cmd_buf),
             "{\"cmd\":\"rearm\",\"request_id\":\"conn-split\",\"operator_id\":\"op_1\",\"expected_epoch\":%llu,\"expected_boot_session\":\"0x%012llX\",\"expected_incarnation\":\"0x%016llX\"}",
             (unsigned long long)g_sim.auth.authority_epoch, (unsigned long long)g_sim.auth.boot_session, (unsigned long long)g_sim.arbiter_incarnation);
    handle_command(cmd_buf, 3u, t_exp + 1900000000LL);
    if (g_sim.auth.state == AEGIS_AUTH_ARMED || g_sim.rearm_rejections_count < 3u) {
        fprintf(stderr, "[FAIL] authority_lifecycle: cross-connection rearm succeeded after link replacement\n");
        return 1;
    }

    /* 5) Operator liveness checked BEFORE command renewal + confirmation-aware OP_LINK_LOST wording */
    int64_t t_arm = t_exp + 2200000000LL;
    uint64_t ep_op = aegis_authority_rearm(&g_sim.auth, t_arm, AEGIS_MAX_LEASE_NS);
    g_sim.active_op_conn_gen = 3u;
    snprintf(g_sim.active_op_operator_id, sizeof(g_sim.active_op_operator_id), "op_1");
    g_sim.applied_laser_mw = 850u;
    g_sim.laser_latched_off = false;
    g_sim.actuator_output_confirmed = false;
    g_sim.last_operator_liveness_ns = t_arm;
    int64_t t_mid = t_arm + 1600000000LL;
    int64_t t_pre = t_arm + 150000000LL;
    f.authority_epoch = ep_op;
    f.sequence = 1u;
    f.valid_until_ns = t_pre + 200000000LL;
    if (aegis_authority_validate_frame(&g_sim.auth, &f, t_pre) != AEGIS_REJECT_NONE) {
        fprintf(stderr, "[FAIL] authority_lifecycle: healthy planner frame failed pre-op-timeout\n");
        return 1;
    }
    g_sim.auth.lease_deadline_ns = t_mid + 200000000LL; /* planner lease healthy! */
    /* P2-V34-03: Non-owner operator cannot execute fault-injection or reset commands while armed; emergency disarm remains unconditional */
    uint64_t armed_denials_before = g_sim.arbiter_role_denials_count;
    handle_command("{\"cmd\":\"freeze_planner\",\"operator_id\":\"rogue_op\"}", 3u, t_pre + 1000000LL);
    handle_command("{\"cmd\":\"resume_planner\",\"operator_id\":\"rogue_op\"}", 3u, t_pre + 2000000LL);
    handle_command("{\"cmd\":\"crash_driver\",\"operator_id\":\"rogue_op\"}", 3u, t_pre + 3000000LL);
    handle_command("{\"cmd\":\"run_secpol_exploit\",\"operator_id\":\"rogue_op\"}", 3u, t_pre + 4000000LL);
    handle_command("{\"cmd\":\"reset_demo\",\"operator_id\":\"rogue_op\"}", 3u, t_pre + 5000000LL);
    handle_command("{\"cmd\":\"drop_telemetry\",\"operator_id\":\"rogue_op\"}", 3u, t_pre + 6000000LL);
    if (g_sim.arbiter_role_denials_count != armed_denials_before + 6u ||
        g_sim.auth.state != AEGIS_AUTH_ARMED ||
        g_sim.planner_frozen) {
        fprintf(stderr, "[FAIL] authority_lifecycle: non-owner command was not blocked while armed (denials %llu->%llu)\n",
                (unsigned long long)armed_denials_before,
                (unsigned long long)g_sim.arbiter_role_denials_count);
        return 1;
    }

    handle_command("{\"cmd\":\"operator_heartbeat\",\"operator_id\":\"op_1\"}", 3u, t_mid);
    if (g_sim.auth.state != AEGIS_AUTH_HOLD_OPERATOR ||
        g_sim.revoked_epoch != ep_op ||
        g_sim.applied_laser_mw != 0u ||
        strcmp(g_sim.ring[0].event, "OP_LINK_LOST") != 0 ||
        strstr(g_sim.ring[0].detail, "output unconfirmed") == NULL) {
        fprintf(stderr, "[FAIL] authority_lifecycle: overdue heartbeat rescued expired lease or overclaimed confirmation: %s\n",
                g_sim.ring[0].detail);
        return 1;
    }

    printf("[PASS] host_authority_lifecycle_selftest: armed_begin=rejected planner_ipc_expiry=clean cross_epoch_rearm=rejected conn_replace_rearm=rejected op_lease_expiry=OP_LINK_LOST\n");
    return 0;
}

int main(int argc, char **argv) {
    if (argc > 1 && strcmp(argv[1], "--selftest-bounds-rejection") == 0) {
        return run_bounds_rejection_selftest();
    }
    if (argc > 1 && strcmp(argv[1], "--selftest-authority-lifecycle") == 0) {
        return run_authority_lifecycle_selftest();
    }
    int port = (argc > 1) ? atoi(argv[1]) : 8080;
    signal(SIGINT, on_sigint);
    signal(SIGPIPE, SIG_IGN);
    sim_init();

    int srv = socket(AF_INET, SOCK_STREAM, 0);
    if (srv < 0) { perror("socket"); return 1; }
    int yes = 1;
    setsockopt(srv, SOL_SOCKET, SO_REUSEADDR, &yes, sizeof(yes));

    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    inet_pton(AF_INET, "127.0.0.1", &addr.sin_addr);
    addr.sin_port = htons((uint16_t)port);
    if (bind(srv, (struct sockaddr *)&addr, sizeof(addr)) < 0) { perror("bind"); close(srv); return 1; }
    if (listen(srv, 4) < 0) { perror("listen"); close(srv); return 1; }
    int srv_flags = fcntl(srv, F_GETFL, 0);
    if (srv_flags < 0 || fcntl(srv, F_SETFL, srv_flags | O_NONBLOCK) != 0) {
        perror("fcntl(srv, O_NONBLOCK)");
        close(srv);
        return 1;
    }
    printf("aegis_target_host listening on 127.0.0.1:%d (30 Hz C11 NDJSON, disarmed boot)\n", port);
    fflush(stdout);

    int client_fd = -1;
    char rxbuf[4096];
    size_t rx_len = 0u;
    uint64_t conn_gen = 0u;
    int64_t last_tick = monotonic_ns();

    while (g_running) {
        int64_t now = monotonic_ns();
        bool disconnected = false;
        if (client_fd >= 0) {
            ssize_t r = recv(client_fd, rxbuf + rx_len, sizeof(rxbuf) - 1u - rx_len, 0);
            if (r > 0) {
                rx_len += (size_t)r;
                rxbuf[rx_len] = '\0';
                char *nl = NULL;
                while ((nl = strchr(rxbuf, '\n')) != NULL) {
                    *nl = '\0';
                    handle_command(rxbuf, conn_gen, now);
                    size_t rem = rx_len - (size_t)(nl - rxbuf + 1);
                    memmove(rxbuf, nl + 1, rem);
                    rx_len = rem;
                    rxbuf[rx_len] = '\0';
                }
                if (rx_len >= sizeof(rxbuf) - 1u) {
                    close(client_fd);
                    client_fd = -1;
                    rx_len = 0u;
                    disconnected = true;
                }
            } else if (r == 0 || (r < 0 && errno != EAGAIN && errno != EWOULDBLOCK)) {
                close(client_fd);
                client_fd = -1;
                rx_len = 0u;
                disconnected = true;
            }
        }

        int c = accept(srv, NULL, NULL);
        if (c >= 0) {
            int c_flags = fcntl(c, F_GETFL, 0);
            if (c_flags < 0 || fcntl(c, F_SETFL, c_flags | O_NONBLOCK) != 0) {
                close(c);
            } else {
                bool replaced = (client_fd >= 0);
                if (replaced) close(client_fd);
                client_fd = c;
                rx_len = 0u;
                conn_gen += 1u;
                if (replaced || disconnected) {
                    revoke_on_operator_link_lost(
                        now,
                        replaced ? "Operator TCP client replaced" : "Operator TCP link disconnected",
                        conn_gen
                    );
                    disconnected = false;
                }
            }
        }
        if (disconnected) {
            conn_gen += 1u;
            revoke_on_operator_link_lost(now, "Operator TCP link disconnected", conn_gen);
        }

        now = monotonic_ns();
        if (now - last_tick >= 33333333LL) {
            double dt = (double)(now - last_tick) / 1e9;
            if (dt > 0.1) {
                if (g_sim.auth.state == AEGIS_AUTH_ARMED) {
                    uint64_t prev = g_sim.auth.authority_epoch;
                    aegis_authority_on_fault(&g_sim.auth, AEGIS_AUTH_HOLD_LEASE_EXPIRED);
                    g_sim.revoked_epoch = prev;
                    clear_pending_rearm();
                    g_sim.laser_latched_off = true;
                    g_sim.applied_laser_mw = 0u;
                    char d[156];
                    snprintf(d, sizeof(d),
                             "Control tick overrun %.1f ms; epoch %llu revoked -> fail-closed hold",
                             dt * 1000.0, (unsigned long long)prev);
                    push_event(now, "safety_arbiter", "DEADLINE_MISS", "Inhibited", d);
                }
                dt = 0.0;
            } else if (dt <= 0.0) {
                dt = 0.0;
            }
            last_tick = now;
            sim_step(now, dt);
            if (client_fd >= 0 && send_snapshot(client_fd, now) != 0) {
                close(client_fd);
                client_fd = -1;
                rx_len = 0u;
                conn_gen += 1u;
                revoke_on_operator_link_lost(now, "Operator TCP link disconnected", conn_gen);
            }
        }

        struct timespec sl = { 0, 5000000L };
        nanosleep(&sl, NULL);
    }

    if (client_fd >= 0) close(client_fd);
    close(srv);
    return 0;
}
