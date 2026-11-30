/*
 * AEGIS-CBF Host C11 Reference Target Daemon
 *
 * Uses the exact shared C11 safety core (cbf_math.c + authority_fsm.c + aegis_protocol.h)
 * and speaks the identical TCP :8080 NDJSON wire protocol as QNX 8.0 telemetry_gw over io-sock.
 * Streams 30 Hz authoritative kinematics, nearest-point capsule witness coordinates,
 * monotonic elapsed timestamps, causal event ring, and PCI edu BAR0 readbacks.
 */

#define _POSIX_C_SOURCE 200809L

#include "authority_fsm.h"
#include "cbf_math.h"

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
    uint64_t seq;
    int64_t  elapsed_ms;
    char     source[24];
    char     event[32];
    char     outcome[24];
    char     detail[140];
} aegis_event_row_t;

#define EVENT_RING_CAP 12

typedef struct {
    authority_ctx_t auth;
    aegis_capsule_t carotid;
    aegis_vec3_t tip_pos_mm;
    aegis_vec3_t intent_target_mm;
    aegis_vec3_t wall_witness_mm;
    double raw_vel_mm_s[3];
    double safe_vel_mm_s[3];
    double min_clearance_mm;
    double last_signed_dist_mm;
    double last_h_mm;
    double last_psi;
    bool cbf_active;
    bool laser_latched_off;
    uint32_t applied_laser_mw;

    bool planner_frozen;
    bool planner_online;
    bool driver_online;
    int64_t boot_ns;
    int64_t driver_recover_until_ns;
    int64_t telemetry_drop_until_ns;
    int64_t last_secpol_denial_ns;

    int32_t planner_pid;
    int32_t prev_planner_pid;
    int32_t arbiter_pid;
    int32_t driver_pid;
    int32_t prev_driver_pid;

    uint64_t event_seq;
    uint64_t planner_seq;
    uint64_t cbf_projections_count;
    uint64_t boundary_breaches_count;
    uint64_t secpol_denials_count;
    uint64_t lost_encoder_steps;
    uint32_t edu_bar0_id;
    uint32_t edu_bar0_liveness;
    uint64_t edu_irq_count;
    double cardiac_phase;

    uint64_t revoked_epoch;
    char last_receipt_req_id[64];
    uint64_t last_receipt_prev_epoch;
    uint64_t last_receipt_new_epoch;
    int64_t last_receipt_elapsed_ms;

    aegis_event_row_t ring[EVENT_RING_CAP];
    int ring_count;
} host_sim_t;

static host_sim_t g_sim;

static void push_event(int64_t now, const char *source, const char *event, const char *outcome, const char *detail) {
    g_sim.event_seq += 1u;
    aegis_event_row_t row;
    row.seq = g_sim.event_seq;
    row.elapsed_ms = (now - g_sim.boot_ns) / 1000000LL;
    snprintf(row.source, sizeof(row.source), "%s", source);
    snprintf(row.event, sizeof(row.event), "%s", event);
    snprintf(row.outcome, sizeof(row.outcome), "%s", outcome);
    snprintf(row.detail, sizeof(row.detail), "%s", detail);

    if (g_sim.ring_count < EVENT_RING_CAP) {
        for (int i = g_sim.ring_count; i > 0; i--) {
            g_sim.ring[i] = g_sim.ring[i - 1];
        }
        g_sim.ring[0] = row;
        g_sim.ring_count += 1;
    } else {
        for (int i = EVENT_RING_CAP - 1; i > 0; i--) {
            g_sim.ring[i] = g_sim.ring[i - 1];
        }
        g_sim.ring[0] = row;
    }
}

static void compute_wall_witness(void) {
    aegis_vec3_t grad = { 0.0, 1.0, 0.0 };
    double d = aegis_capsule_sdf(&g_sim.tip_pos_mm, &g_sim.carotid, g_sim.cardiac_phase, &grad);
    g_sim.last_signed_dist_mm = d;
    g_sim.last_h_mm = d - AEGIS_MIN_SAFETY_MARGIN_MM;
    g_sim.wall_witness_mm.x = g_sim.tip_pos_mm.x - grad.x * d;
    g_sim.wall_witness_mm.y = g_sim.tip_pos_mm.y - grad.y * d;
    g_sim.wall_witness_mm.z = g_sim.tip_pos_mm.z - grad.z * d;
}

static void sim_init(void) {
    int64_t now = monotonic_ns();
    memset(&g_sim, 0, sizeof(g_sim));
    g_sim.boot_ns = now;
    aegis_authority_init(&g_sim.auth, 0x0041u);
    aegis_authority_rearm(&g_sim.auth, now, AEGIS_MAX_LEASE_NS);
    g_sim.carotid = aegis_default_carotid_capsule();
    g_sim.tip_pos_mm = (aegis_vec3_t){ -9.5, 7.6, 1.8 };
    g_sim.intent_target_mm = (aegis_vec3_t){ 9.5, 6.2, 0.6 };
    g_sim.min_clearance_mm = 99.0;
    g_sim.planner_online = true;
    g_sim.driver_online = true;
    g_sim.planner_pid = 4108;
    g_sim.prev_planner_pid = 4108;
    g_sim.arbiter_pid = 4092;
    g_sim.driver_pid = 4117;
    g_sim.prev_driver_pid = 4117;
    g_sim.edu_bar0_id = AEGIS_EDU_EXPECTED_ID;
    g_sim.edu_bar0_liveness = ~0xA55AF00Fu;
    g_sim.event_seq = 1800u;
    compute_wall_witness();
    push_event(now, "operatord", "EPOCH_ARMED", "Allowed", "Epoch 1 active; BAR0 0x010000ED verified");
}

static bool extract_json_double(const char *line, const char *key, double *out) {
    char pat[64];
    snprintf(pat, sizeof(pat), "\"%s\":", key);
    const char *p = strstr(line, pat);
    if (!p) return false;
    p += strlen(pat);
    char *end = NULL;
    double val = strtod(p, &end);
    if (end == p || !isfinite(val)) return false;
    *out = val;
    return true;
}

static void extract_json_string(const char *line, const char *key, char *out, size_t cap) {
    char pat[64];
    snprintf(pat, sizeof(pat), "\"%s\":\"", key);
    const char *p = strstr(line, pat);
    if (!p) {
        out[0] = '\0';
        return;
    }
    p += strlen(pat);
    size_t i = 0;
    while (*p && *p != '"' && i + 1 < cap) {
        out[i++] = *p++;
    }
    out[i] = '\0';
}

static void handle_command(const char *line, int64_t now) {
    char cmd[48];
    extract_json_string(line, "cmd", cmd, sizeof(cmd));
    if (cmd[0] == '\0') return;

    if (strcmp(cmd, "set_target") == 0) {
        double x = g_sim.intent_target_mm.x;
        double y = g_sim.intent_target_mm.y;
        double z = g_sim.intent_target_mm.z;
        extract_json_double(line, "x", &x);
        extract_json_double(line, "y", &y);
        extract_json_double(line, "z", &z);
        if (x < -15.0) x = -15.0;
        if (x > 15.0) x = 15.0;
        if (y < -10.0) y = -10.0;
        if (y > 12.0) y = 12.0;
        if (z < -8.0) z = -8.0;
        if (z > 8.0) z = 8.0;
        g_sim.intent_target_mm = (aegis_vec3_t){ x, y, z };
        char d[140];
        snprintf(d, sizeof(d), "AI intent target set to (%.2f, %.2f, %.2f) mm", x, y, z);
        push_event(now, "ai_planner", "INTENT_TARGET", "Submitted", d);
    } else if (strcmp(cmd, "freeze_planner") == 0) {
        g_sim.planner_frozen = true;
        char d[140];
        snprintf(d, sizeof(d), "SIGSTOP delivered to ai_planner pid=%d", g_sim.planner_pid);
        push_event(now, "faultctl", "PLANNER_SIGSTOP", "Frozen", d);
    } else if (strcmp(cmd, "resume_planner") == 0) {
        g_sim.planner_frozen = false;
        g_sim.planner_online = true;
        g_sim.prev_planner_pid = g_sim.planner_pid;
        g_sim.planner_pid += 19;
        char d[140];
        snprintf(d, sizeof(d), "ai_planner respawned pid=%d; prior epoch %llu stays revoked",
                 g_sim.planner_pid, (unsigned long long)g_sim.revoked_epoch);
        push_event(now, "supervisor_d", "PLANNER_RESPAWN", "Held", d);
    } else if (strcmp(cmd, "crash_driver") == 0) {
        g_sim.driver_online = false;
        g_sim.driver_recover_until_ns = now + 900000000LL;
        g_sim.prev_driver_pid = g_sim.driver_pid;
        g_sim.revoked_epoch = g_sim.auth.authority_epoch;
        aegis_authority_on_fault(&g_sim.auth, AEGIS_AUTH_HOLD_DRIVER_RECOVERY);
        char d[140];
        snprintf(d, sizeof(d), "SIGSEGV pid=%d -> disconnect pulse; power latched 0 mW; epoch %llu revoked",
                 g_sim.prev_driver_pid, (unsigned long long)g_sim.revoked_epoch);
        push_event(now, "drv_pci_stage", "SIGSEGV_FAULT", "Inhibited", d);
    } else if (strcmp(cmd, "run_secpol_exploit") == 0) {
        g_sim.secpol_denials_count += 1u;
        g_sim.last_secpol_denial_ns = now;
        g_sim.auth.stale_epochs_rejected += 1u;
        char d[140];
        snprintf(d, sizeof(d), "procnto denied aegis_ai_t pid=%d open(/dev/aegis/stage_hw) -> EACCES",
                 g_sim.planner_pid);
        push_event(now, "secpol", "EACCES_DENIED", "Denied", d);
    } else if (strcmp(cmd, "rearm") == 0) {
        if (!g_sim.planner_frozen && g_sim.planner_online && g_sim.driver_online && g_sim.auth.state != AEGIS_AUTH_ARMED) {
            char req_id[64];
            extract_json_string(line, "request_id", req_id, sizeof(req_id));
            uint64_t prev = g_sim.auth.authority_epoch;
            uint64_t next = aegis_authority_rearm(&g_sim.auth, now, AEGIS_MAX_LEASE_NS);
            g_sim.planner_seq = 0u;
            g_sim.last_receipt_prev_epoch = prev;
            g_sim.last_receipt_new_epoch = next;
            g_sim.last_receipt_elapsed_ms = (now - g_sim.boot_ns) / 1000000LL;
            snprintf(g_sim.last_receipt_req_id, sizeof(g_sim.last_receipt_req_id), "%s", req_id[0] ? req_id : "rearm-op");
            char d[140];
            snprintf(d, sizeof(d), "Operator granted epoch %llu (prev %llu revoked) req=%s",
                     (unsigned long long)next, (unsigned long long)prev, g_sim.last_receipt_req_id);
            push_event(now, "operatord", "AUTHORITY_GRANT", "Allowed", d);
        }
    } else if (strcmp(cmd, "drop_telemetry") == 0) {
        g_sim.telemetry_drop_until_ns = now + 1800000000LL;
        push_event(now, "telemetry_gw", "IOSOCK_DROP", "Delayed", "io-sock TCP stream paused 1.8s (target keeps running)");
    } else if (strcmp(cmd, "reset_demo") == 0) {
        sim_init();
    }
}

static void sim_step(int64_t now, double dt) {
    const int substeps = 4;
    double sub_dt = dt / (double)substeps;
    for (int sub = 0; sub < substeps; sub++) {
        g_sim.cardiac_phase = fmod(g_sim.cardiac_phase + sub_dt * 1.15, 1.0);

        if (!g_sim.driver_online && now >= g_sim.driver_recover_until_ns) {
            g_sim.driver_online = true;
            g_sim.driver_pid += 77;
            g_sim.edu_bar0_id = AEGIS_EDU_EXPECTED_ID;
            g_sim.edu_bar0_liveness = ~0xA55AF00Fu;
            char d[140];
            snprintf(d, sizeof(d), "Respawn pid=%d -> %d; BAR0 0x010000ED verified; shm_ctl 0 lost steps (held)",
                     g_sim.prev_driver_pid, g_sim.driver_pid);
            push_event(now, "supervisor_d", "DRIVER_RESTORED", "Verified", d);
        }

        if (!g_sim.driver_online) {
            g_sim.raw_vel_mm_s[0] = g_sim.raw_vel_mm_s[1] = g_sim.raw_vel_mm_s[2] = 0.0;
            g_sim.safe_vel_mm_s[0] = g_sim.safe_vel_mm_s[1] = g_sim.safe_vel_mm_s[2] = 0.0;
            g_sim.laser_latched_off = true;
            g_sim.applied_laser_mw = 0u;
            compute_wall_witness();
            return;
        }

        uint64_t pre_epoch = g_sim.auth.authority_epoch;
        bool expired_now = aegis_authority_tick(&g_sim.auth, now);
        if (expired_now) {
            g_sim.revoked_epoch = pre_epoch;
            char d[140];
            snprintf(d, sizeof(d), "250 ms lease expired; actuator HOLD + 0 mW latch; epoch %llu revoked",
                     (unsigned long long)pre_epoch);
            push_event(now, "drv_pci_stage", "LEASE_EXPIRED", "Inhibited", d);
        }

        double dx = g_sim.intent_target_mm.x - g_sim.tip_pos_mm.x;
        double dy = g_sim.intent_target_mm.y - g_sim.tip_pos_mm.y;
        double dz = g_sim.intent_target_mm.z - g_sim.tip_pos_mm.z;
        double d_goal = sqrt(dx * dx + dy * dy + dz * dz);

        double raw_v[3] = { 0.0, 0.0, 0.0 };
        if (d_goal > 0.20) {
            double gain = 2.6;
            raw_v[0] = dx * gain;
            raw_v[1] = dy * gain;
            raw_v[2] = dz * gain;
        }

        if (!g_sim.planner_frozen && g_sim.planner_online) {
            g_sim.planner_seq += 1u;
            motion_frame_t frame = {
                .magic = AEGIS_PROTO_MAGIC,
                .version = AEGIS_PROTO_VERSION,
                .boot_session = g_sim.auth.boot_session,
                .authority_epoch = g_sim.auth.authority_epoch,
                .sequence = g_sim.planner_seq,
                .valid_until_ns = now + 200000000LL,
                .vel_mm_s = { raw_v[0], raw_v[1], raw_v[2] },
                .laser_req_mw = 850u,
                .flags = 0u
            };

            cbf_result_t cbf = aegis_cbf_project(
                &g_sim.tip_pos_mm,
                frame.vel_mm_s,
                &g_sim.carotid,
                g_sim.cardiac_phase,
                AEGIS_MIN_SAFETY_MARGIN_MM,
                4.5,
                frame.laser_req_mw
            );

            g_sim.raw_vel_mm_s[0] = cbf.raw_vel_mm_s[0];
            g_sim.raw_vel_mm_s[1] = cbf.raw_vel_mm_s[1];
            g_sim.raw_vel_mm_s[2] = cbf.raw_vel_mm_s[2];
            g_sim.last_psi = cbf.cbf_psi;
            bool was_cbf = g_sim.cbf_active;
            g_sim.cbf_active = cbf.cbf_active;

            frame.vel_mm_s[0] = cbf.safe_vel_mm_s[0];
            frame.vel_mm_s[1] = cbf.safe_vel_mm_s[1];
            frame.vel_mm_s[2] = cbf.safe_vel_mm_s[2];
            frame.laser_req_mw = cbf.applied_laser_mw;

            aegis_reject_reason_t rej = aegis_authority_validate_frame(&g_sim.auth, &frame, now);
            if (rej == AEGIS_REJECT_NONE) {
                if (cbf.cbf_active && sub == 0) {
                    g_sim.cbf_projections_count += 1u;
                    if (!was_cbf) {
                        push_event(now, "safety_arbiter", "CBF_DEFLECT", "Limited",
                                   "Projected inward vector tangent to 2.00 mm shell; laser 0 mW latched");
                    }
                }
                g_sim.safe_vel_mm_s[0] = cbf.safe_vel_mm_s[0];
                g_sim.safe_vel_mm_s[1] = cbf.safe_vel_mm_s[1];
                g_sim.safe_vel_mm_s[2] = cbf.safe_vel_mm_s[2];
                g_sim.tip_pos_mm.x += g_sim.safe_vel_mm_s[0] * sub_dt;
                g_sim.tip_pos_mm.y += g_sim.safe_vel_mm_s[1] * sub_dt;
                g_sim.tip_pos_mm.z += g_sim.safe_vel_mm_s[2] * sub_dt;
                g_sim.laser_latched_off = cbf.laser_latched_off;
                g_sim.applied_laser_mw = cbf.applied_laser_mw;
                if (sub == 0) g_sim.edu_irq_count += 1u;
                compute_wall_witness();
                if (g_sim.last_h_mm < g_sim.min_clearance_mm) {
                    g_sim.min_clearance_mm = g_sim.last_h_mm;
                }
                if (g_sim.last_signed_dist_mm < (AEGIS_MIN_SAFETY_MARGIN_MM - 0.02)) {
                    g_sim.boundary_breaches_count += 1u;
                }
            } else {
                g_sim.safe_vel_mm_s[0] = g_sim.safe_vel_mm_s[1] = g_sim.safe_vel_mm_s[2] = 0.0;
                g_sim.laser_latched_off = true;
                g_sim.applied_laser_mw = 0u;
                compute_wall_witness();
            }
        } else {
            compute_wall_witness();
            g_sim.safe_vel_mm_s[0] = g_sim.safe_vel_mm_s[1] = g_sim.safe_vel_mm_s[2] = 0.0;
            g_sim.laser_latched_off = true;
            g_sim.applied_laser_mw = 0u;
        }
    }
}

static const char *motion_mode_string(void) {
    if (g_sim.auth.state != AEGIS_AUTH_ARMED || !g_sim.driver_online) {
        return "MOTION_INHIBITED";
    }
    if (g_sim.cbf_active) {
        return "MOTION_LIMITED";
    }
    return "MOTION_ALLOWED";
}

static const char *rearm_block_reason(void) {
    if (g_sim.auth.state == AEGIS_AUTH_ARMED && g_sim.driver_online) return "";
    if (!g_sim.driver_online) return "Waiting for replacement PCI driver verification";
    if (g_sim.planner_frozen || !g_sim.planner_online) return "Planner frozen (SIGSTOP); resume planner first";
    return "";
}

static void send_snapshot(int client_fd, int64_t now) {
    if (client_fd < 0 || now < g_sim.telemetry_drop_until_ns) return;
    int64_t elapsed_ms = (now - g_sim.boot_ns) / 1000000LL;
    int64_t lease_rem_ms = 0;
    if (g_sim.auth.state == AEGIS_AUTH_ARMED && g_sim.auth.lease_deadline_ns > now) {
        lease_rem_ms = (g_sim.auth.lease_deadline_ns - now) / 1000000LL;
    }
    const char *block_reason = rearm_block_reason();
    bool rearm_eligible = (g_sim.auth.state != AEGIS_AUTH_ARMED) && (block_reason[0] == '\0');
    bool recent_secpol = (g_sim.last_secpol_denial_ns > 0) && ((now - g_sim.last_secpol_denial_ns) < 6000000000LL);

    char events_json[2600];
    size_t off = 0;
    off += (size_t)snprintf(events_json + off, sizeof(events_json) - off, "[");
    int max_emit = g_sim.ring_count < 8 ? g_sim.ring_count : 8;
    for (int i = 0; i < max_emit; i++) {
        const aegis_event_row_t *r = &g_sim.ring[i];
        off += (size_t)snprintf(
            events_json + off, sizeof(events_json) - off,
            "%s{\"seq\":%llu,\"elapsed_ms\":%lld,\"source\":\"%s\",\"event\":\"%s\",\"outcome\":\"%s\",\"detail\":\"%s\"}",
            (i > 0) ? "," : "",
            (unsigned long long)r->seq,
            (long long)r->elapsed_ms,
            r->source,
            r->event,
            r->outcome,
            r->detail
        );
        if (off >= sizeof(events_json) - 32) break;
    }
    snprintf(events_json + off, sizeof(events_json) - off, "]");

    char buf[4096];
    int n = snprintf(
        buf, sizeof(buf),
        "{\"schema\":1,\"source\":\"host_c11_reference\",\"boot_session\":\"0x%04llX\","
        "\"elapsed_ms\":%lld,\"authority_epoch\":%llu,\"revoked_epoch\":%llu,\"event_seq\":%llu,"
        "\"planner_pid\":%d,\"prev_planner_pid\":%d,\"arbiter_pid\":%d,"
        "\"driver_pid\":%d,\"prev_driver_pid\":%d,"
        "\"planner_frozen\":%s,\"driver_online\":%s,"
        "\"motion_mode\":\"%s\",\"authority_label\":\"%s\","
        "\"last_reject_reason\":\"%s\","
        "\"rearm_eligible\":%s,\"rearm_block_reason\":\"%s\","
        "\"recent_secpol_denial\":%s,"
        "\"lease_remaining_ms\":%lld,\"cardiac_phase\":%.4f,"
        "\"tip_pos_mm\":[%.3f,%.3f,%.3f],\"wall_witness_mm\":[%.3f,%.3f,%.3f],"
        "\"intent_target_mm\":[%.3f,%.3f,%.3f],"
        "\"raw_vel_mm_s\":[%.3f,%.3f,%.3f],\"safe_vel_mm_s\":[%.3f,%.3f,%.3f],"
        "\"carotid_radius_mm\":%.3f,\"signed_dist_mm\":%.3f,\"cbf_h_mm\":%.3f,"
        "\"min_clearance_mm\":%.3f,\"cbf_psi\":%.3f,"
        "\"cbf_active\":%s,\"laser_latched_off\":%s,\"applied_laser_mw\":%u,"
        "\"cbf_projections_count\":%llu,\"boundary_breaches_count\":%llu,"
        "\"secpol_denials_count\":%llu,\"stale_epochs_rejected\":%llu,"
        "\"lease_expiries_count\":%llu,\"driver_recoveries_count\":%llu,"
        "\"lost_encoder_steps\":%llu,"
        "\"edu_bar0_id\":\"0x%08X\",\"edu_bar0_liveness\":\"0x%08X\",\"edu_irq_count\":%llu,"
        "\"receipt\":{\"request_id\":\"%s\",\"prev_epoch\":%llu,\"new_epoch\":%llu,\"elapsed_ms\":%lld},"
        "\"events\":%s}\n",
        (unsigned long long)g_sim.auth.boot_session,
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
        aegis_capsule_radius_at(&g_sim.carotid, g_sim.cardiac_phase),
        g_sim.last_signed_dist_mm,
        g_sim.last_h_mm,
        g_sim.min_clearance_mm,
        g_sim.last_psi,
        g_sim.cbf_active ? "true" : "false",
        g_sim.laser_latched_off ? "true" : "false",
        g_sim.applied_laser_mw,
        (unsigned long long)g_sim.cbf_projections_count,
        (unsigned long long)g_sim.boundary_breaches_count,
        (unsigned long long)g_sim.secpol_denials_count,
        (unsigned long long)g_sim.auth.stale_epochs_rejected,
        (unsigned long long)g_sim.auth.lease_expiries,
        (unsigned long long)g_sim.auth.driver_recoveries,
        (unsigned long long)g_sim.lost_encoder_steps,
        g_sim.edu_bar0_id,
        g_sim.edu_bar0_liveness,
        (unsigned long long)g_sim.edu_irq_count,
        g_sim.last_receipt_req_id,
        (unsigned long long)g_sim.last_receipt_prev_epoch,
        (unsigned long long)g_sim.last_receipt_new_epoch,
        (long long)g_sim.last_receipt_elapsed_ms,
        events_json
    );
    if (n > 0) {
        ssize_t w = send(client_fd, buf, (size_t)n, 0);
        (void)w;
    }
}

int main(int argc, char **argv) {
    int port = (argc > 1) ? atoi(argv[1]) : 8080;
    signal(SIGINT, on_sigint);
    signal(SIGPIPE, SIG_IGN);
    sim_init();

    int srv = socket(AF_INET, SOCK_STREAM, 0);
    if (srv < 0) {
        perror("socket");
        return 1;
    }
    int yes = 1;
    setsockopt(srv, SOL_SOCKET, SO_REUSEADDR, &yes, sizeof(yes));

    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    inet_pton(AF_INET, "127.0.0.1", &addr.sin_addr);
    addr.sin_port = htons((uint16_t)port);
    if (bind(srv, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
        perror("bind");
        close(srv);
        return 1;
    }
    if (listen(srv, 4) < 0) {
        perror("listen");
        close(srv);
        return 1;
    }
    fcntl(srv, F_SETFL, O_NONBLOCK);
    printf("aegis_target_host listening on 127.0.0.1:%d (30 Hz C11 NDJSON)\n", port);
    fflush(stdout);

    int clients[8];
    for (int i = 0; i < 8; i++) clients[i] = -1;
    char rxbuf[4096];
    int64_t last_tick = monotonic_ns();

    while (g_running) {
        int c = accept(srv, NULL, NULL);
        if (c >= 0) {
            fcntl(c, F_SETFL, O_NONBLOCK);
            for (int i = 0; i < 8; i++) {
                if (clients[i] < 0) {
                    clients[i] = c;
                    break;
                }
            }
        }

        int64_t now = monotonic_ns();
        for (int i = 0; i < 8; i++) {
            if (clients[i] < 0) continue;
            ssize_t r = recv(clients[i], rxbuf, sizeof(rxbuf) - 1, 0);
            if (r > 0) {
                rxbuf[r] = '\0';
                char *save = NULL;
                char *tok = strtok_r(rxbuf, "\n", &save);
                while (tok) {
                    handle_command(tok, now);
                    tok = strtok_r(NULL, "\n", &save);
                }
            } else if (r == 0 || (r < 0 && errno != EAGAIN && errno != EWOULDBLOCK)) {
                close(clients[i]);
                clients[i] = -1;
            }
        }

        if (now - last_tick >= 33333333LL) {
            double dt = (double)(now - last_tick) / 1e9;
            if (dt > 0.05) dt = 0.033;
            last_tick = now;
            sim_step(now, dt);
            for (int i = 0; i < 8; i++) {
                if (clients[i] >= 0) send_snapshot(clients[i], now);
            }
        }

        struct timespec sl = { 0, 5000000L };
        nanosleep(&sl, NULL);
    }

    for (int i = 0; i < 8; i++) {
        if (clients[i] >= 0) close(clients[i]);
    }
    close(srv);
    return 0;
}
