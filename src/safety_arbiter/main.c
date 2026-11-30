#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#include "aegis_protocol.h"
#include "authority_fsm.h"
#include "cbf_math.h"

static int64_t monotonic_ns(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000000000LL + (int64_t)ts.tv_nsec;
}

#ifdef __QNX__
#include <secpol/secpol.h>
#include <sys/dispatch.h>
#include <sys/iofunc.h>
#include <sys/neutrino.h>
#include <sys/resmgr.h>
#include <sys/slog2.h>

typedef struct {
    authority_ctx_t   auth;
    aegis_capsule_t   carotid;
    int64_t           boot_ns;
    double            cardiac_phase;
    aegis_vec3_t      tip_pos_mm;
    aegis_vec3_t      wall_witness_mm;
    aegis_vec3_t      intent_target_mm;
    double            raw_vel_mm_s[3];
    double            safe_vel_mm_s[3];
    double            last_signed_dist_mm;
    double            last_h_mm;
    double            min_clearance_mm;
    double            last_psi;
    bool              cbf_active;
    bool              laser_latched_off;
    uint32_t          applied_laser_mw;

    uint64_t          event_seq;
    uint64_t          revoked_epoch;
    uint64_t          cbf_projections_count;
    uint64_t          boundary_breaches_count;
    uint64_t          secpol_denials_count;
    uint64_t          lost_encoder_steps;
    uint64_t          encoder_steps;
    uint64_t          edu_irq_count;
    uint32_t          edu_bar0_id;
    uint32_t          edu_bar0_liveness;

    int32_t           planner_pid;
    int32_t           prev_planner_pid;
    int32_t           arbiter_pid;
    int32_t           driver_pid;
    int32_t           prev_driver_pid;
    bool              planner_frozen;
    bool              driver_online;
    bool              exploit_probe_pending;
    int               drv_fd;

    int64_t           last_planner_msg_ns;
    int64_t           last_secpol_denial_ns;
    int64_t           last_tick_ns;
    uint64_t          last_frame_seq;

    char              receipt_req_id[64];
    uint64_t          receipt_prev_epoch;
    uint64_t          receipt_new_epoch;
    int64_t           receipt_elapsed_ms;

    aegis_event_row_t ring[AEGIS_MAX_EVENTS_RING];
    int               ring_count;
    slog2_buffer_t    slog;
} arbiter_state_t;

static arbiter_state_t g_arb = {0};

static void arb_slog_init(void) {
    slog2_buffer_set_config_t cfg;
    memset(&cfg, 0, sizeof(cfg));
    cfg.num_buffers = 1;
    cfg.buffer_set_name = "aegis_arbiter";
    cfg.verbosity_level = SLOG2_INFO;
    cfg.buffer_config[0].buffer_name = "cbf_ipc";
    cfg.buffer_config[0].num_pages = 1;
    if (slog2_register(&cfg, &g_arb.slog, 0) != 0) {
        g_arb.slog = NULL;
    }
}

static void push_event(int64_t now, const char *src, const char *ev, const char *out, const char *detail) {
    g_arb.event_seq += 1u;
    int move = g_arb.ring_count < AEGIS_MAX_EVENTS_RING ? g_arb.ring_count : (AEGIS_MAX_EVENTS_RING - 1);
    for (int i = move; i > 0; i--) {
        g_arb.ring[i] = g_arb.ring[i - 1];
    }
    if (g_arb.ring_count < AEGIS_MAX_EVENTS_RING) {
        g_arb.ring_count += 1;
    }
    aegis_event_row_t *r = &g_arb.ring[0];
    r->seq = g_arb.event_seq;
    r->elapsed_ms = (now - g_arb.boot_ns) / 1000000LL;
    snprintf(r->source, sizeof(r->source), "%s", src);
    snprintf(r->event, sizeof(r->event), "%s", ev);
    snprintf(r->outcome, sizeof(r->outcome), "%s", out);
    snprintf(r->detail, sizeof(r->detail), "%s", detail);

    if (g_arb.slog != NULL) {
        slog2f(g_arb.slog, 0, SLOG2_INFO, "[%s] %s (%s): %s", src, ev, out, detail);
    }
    fprintf(stdout, "[safety_arbiter pid=%d] [%s] %s (%s): %s\n",
            (int)g_arb.arbiter_pid, src, ev, out, detail);
    fflush(stdout);
}

static void compute_wall_witness(void) {
    aegis_vec3_t grad = {0};
    double d = aegis_capsule_sdf(&g_arb.tip_pos_mm, &g_arb.carotid, g_arb.cardiac_phase, &grad);
    g_arb.last_signed_dist_mm = d;
    g_arb.last_h_mm = d - AEGIS_MIN_SAFETY_MARGIN_MM;
    if (d < g_arb.min_clearance_mm) {
        g_arb.min_clearance_mm = d;
    }
    g_arb.wall_witness_mm.x = g_arb.tip_pos_mm.x - grad.x * d;
    g_arb.wall_witness_mm.y = g_arb.tip_pos_mm.y - grad.y * d;
    g_arb.wall_witness_mm.z = g_arb.tip_pos_mm.z - grad.z * d;
}

static void sync_reply_from_drv(const aegis_hw_reply_t *rep) {
    g_arb.driver_pid = rep->driver_pid;
    g_arb.edu_bar0_id = rep->edu_bar0_id;
    g_arb.edu_bar0_liveness = rep->edu_bar0_liveness;
    g_arb.edu_irq_count = rep->edu_irq_count;
    g_arb.encoder_steps = rep->encoder_steps;
    g_arb.lost_encoder_steps = rep->lost_encoder_steps;
    g_arb.tip_pos_mm.x = rep->tip_pos_mm[0];
    g_arb.tip_pos_mm.y = rep->tip_pos_mm[1];
    g_arb.tip_pos_mm.z = rep->tip_pos_mm[2];
}

static void handle_driver_disconnect(int64_t now, const char *via) {
    if (g_arb.drv_fd >= 0) {
        close(g_arb.drv_fd);
        g_arb.drv_fd = -1;
    }
    if (!g_arb.driver_online) {
        return;
    }
    g_arb.driver_online = false;
    g_arb.prev_driver_pid = g_arb.driver_pid;
    g_arb.revoked_epoch = g_arb.auth.authority_epoch;
    aegis_authority_on_fault(&g_arb.auth, AEGIS_AUTH_HOLD_DRIVER_RECOVERY);
    g_arb.raw_vel_mm_s[0] = g_arb.raw_vel_mm_s[1] = g_arb.raw_vel_mm_s[2] = 0.0;
    g_arb.safe_vel_mm_s[0] = g_arb.safe_vel_mm_s[1] = g_arb.safe_vel_mm_s[2] = 0.0;
    g_arb.laser_latched_off = true;
    g_arb.applied_laser_mw = 0u;
    g_arb.cbf_active = false;

    char d[156];
    snprintf(d, sizeof(d),
             "SIGSEGV pid=%d -> %s; power latched 0 mW; epoch %llu revoked",
             g_arb.prev_driver_pid, via, (unsigned long long)g_arb.revoked_epoch);
    push_event(now, "drv_pci_stage", "SIGSEGV_FAULT", "Inhibited", d);
}

static void try_connect_driver(int64_t now, bool initial_boot) {
    if (g_arb.drv_fd >= 0) return;
    int fd = open(AEGIS_DEV_STAGE_HW, O_RDWR);
    if (fd < 0) return;

    aegis_hw_devctl_t d;
    memset(&d, 0, sizeof(d));
    int rc = devctl(fd, DCMD_AEGIS_HW_STATUS, &d, sizeof(d), NULL);
    if (rc != EOK || d.reply.ok == 0) {
        close(fd);
        return;
    }

    g_arb.drv_fd = fd;
    bool was_fault = (!initial_boot && g_arb.prev_driver_pid > 0 && d.reply.driver_pid != g_arb.prev_driver_pid);
    sync_reply_from_drv(&d.reply);
    g_arb.driver_online = true;

    if (initial_boot) {
        g_arb.prev_driver_pid = g_arb.driver_pid;
        aegis_authority_rearm(&g_arb.auth, now, AEGIS_MAX_LEASE_NS);
        g_arb.last_planner_msg_ns = now;
        char msg[156];
        snprintf(msg, sizeof(msg),
                 "Epoch %llu active; drv pid=%d BAR0 0x%08X Liveness 0x%08X",
                 (unsigned long long)g_arb.auth.authority_epoch,
                 g_arb.driver_pid, g_arb.edu_bar0_id, g_arb.edu_bar0_liveness);
        push_event(now, "operatord", "EPOCH_ARMED", "Allowed", msg);
    } else if (was_fault) {
        g_arb.auth.driver_recoveries += 1u;
        char msg[156];
        snprintf(msg, sizeof(msg),
                 "Respawn pid=%d -> %d; BAR0 0x%08X; shm %llu steps, %llu lost steps (held)",
                 g_arb.prev_driver_pid, g_arb.driver_pid, g_arb.edu_bar0_id,
                 (unsigned long long)g_arb.encoder_steps,
                 (unsigned long long)g_arb.lost_encoder_steps);
        push_event(now, "supervisor_d", "DRIVER_RESTORED", "Verified", msg);
    }
    compute_wall_witness();
}

static int on_coid_death(message_context_t *ctp, int code, unsigned flags, void *handle) {
    (void)flags;
    (void)handle;
    int dead_coid = ctp->msg->pulse.value.sival_int;
    if (code == _PULSE_CODE_COIDDEATH && g_arb.drv_fd >= 0 && dead_coid == g_arb.drv_fd) {
        handle_driver_disconnect(monotonic_ns(), "_PULSE_CODE_COIDDEATH");
    }
    return 0;
}

static const char *motion_mode_string(void) {
    if (g_arb.auth.state != AEGIS_AUTH_ARMED || !g_arb.driver_online) {
        return "MOTION_INHIBITED";
    }
    if (g_arb.cbf_active) {
        return "MOTION_LIMITED";
    }
    return "MOTION_ALLOWED";
}

static const char *rearm_block_reason(void) {
    if (g_arb.auth.state == AEGIS_AUTH_ARMED && g_arb.driver_online) return "";
    if (!g_arb.driver_online) return "Waiting for replacement PCI driver verification";
    if (g_arb.planner_frozen) return "Planner frozen (SIGSTOP); resume planner first";
    return "";
}

static void step_control(int64_t now, double dt) {
    g_arb.cardiac_phase = fmod(g_arb.cardiac_phase + dt * 1.15, 1.0);

    if (!g_arb.driver_online) {
        try_connect_driver(now, false);
        if (!g_arb.driver_online) {
            g_arb.raw_vel_mm_s[0] = g_arb.raw_vel_mm_s[1] = g_arb.raw_vel_mm_s[2] = 0.0;
            g_arb.safe_vel_mm_s[0] = g_arb.safe_vel_mm_s[1] = g_arb.safe_vel_mm_s[2] = 0.0;
            g_arb.laser_latched_off = true;
            g_arb.applied_laser_mw = 0u;
            compute_wall_witness();
            return;
        }
    }

    uint64_t pre_epoch = g_arb.auth.authority_epoch;
    if (aegis_authority_tick(&g_arb.auth, now)) {
        g_arb.revoked_epoch = pre_epoch;
        g_arb.safe_vel_mm_s[0] = g_arb.safe_vel_mm_s[1] = g_arb.safe_vel_mm_s[2] = 0.0;
        g_arb.laser_latched_off = true;
        g_arb.applied_laser_mw = 0u;
        char d[156];
        snprintf(d, sizeof(d),
                 "250 ms lease expired; actuator HOLD + 0 mW latch; epoch %llu revoked",
                 (unsigned long long)pre_epoch);
        push_event(now, "drv_pci_stage", "LEASE_EXPIRED", "Inhibited", d);
    }

    double dx = g_arb.intent_target_mm.x - g_arb.tip_pos_mm.x;
    double dy = g_arb.intent_target_mm.y - g_arb.tip_pos_mm.y;
    double dz = g_arb.intent_target_mm.z - g_arb.tip_pos_mm.z;
    double d_goal = sqrt(dx * dx + dy * dy + dz * dz);

    double raw_v[3] = {0.0, 0.0, 0.0};
    if (d_goal > 0.20) {
        double gain = 2.6;
        raw_v[0] = dx * gain;
        raw_v[1] = dy * gain;
        raw_v[2] = dz * gain;
    }

    bool planner_alive = (!g_arb.planner_frozen) &&
                         (g_arb.last_planner_msg_ns > 0) &&
                         ((now - g_arb.last_planner_msg_ns) < AEGIS_MAX_LEASE_NS);

    if (planner_alive && g_arb.auth.state == AEGIS_AUTH_ARMED) {
        g_arb.last_frame_seq += 1u;
        motion_frame_t frame;
        memset(&frame, 0, sizeof(frame));
        frame.magic = AEGIS_PROTO_MAGIC;
        frame.version = AEGIS_PROTO_VERSION;
        frame.boot_session = g_arb.auth.boot_session;
        frame.authority_epoch = g_arb.auth.authority_epoch;
        frame.sequence = g_arb.last_frame_seq;
        frame.valid_until_ns = now + 200000000LL;
        frame.vel_mm_s[0] = raw_v[0];
        frame.vel_mm_s[1] = raw_v[1];
        frame.vel_mm_s[2] = raw_v[2];
        frame.laser_req_mw = 850u;

        cbf_result_t cbf = aegis_cbf_project(
            &g_arb.tip_pos_mm,
            frame.vel_mm_s,
            &g_arb.carotid,
            g_arb.cardiac_phase,
            AEGIS_MIN_SAFETY_MARGIN_MM,
            4.5,
            frame.laser_req_mw
        );

        g_arb.raw_vel_mm_s[0] = cbf.raw_vel_mm_s[0];
        g_arb.raw_vel_mm_s[1] = cbf.raw_vel_mm_s[1];
        g_arb.raw_vel_mm_s[2] = cbf.raw_vel_mm_s[2];
        g_arb.last_psi = cbf.cbf_psi;
        bool was_cbf = g_arb.cbf_active;
        g_arb.cbf_active = cbf.cbf_active;

        frame.vel_mm_s[0] = cbf.safe_vel_mm_s[0];
        frame.vel_mm_s[1] = cbf.safe_vel_mm_s[1];
        frame.vel_mm_s[2] = cbf.safe_vel_mm_s[2];
        frame.laser_req_mw = cbf.applied_laser_mw;

        aegis_reject_reason_t rej = aegis_authority_validate_frame(&g_arb.auth, &frame, now);
        if (rej == AEGIS_REJECT_NONE) {
            if (cbf.cbf_active) {
                g_arb.cbf_projections_count += 1u;
                if (!was_cbf) {
                    char d[156];
                    snprintf(d, sizeof(d),
                             "h(x)=%+.2f mm; projected inward velocity tangent, laser %u mW",
                             cbf.cbf_h_mm, cbf.applied_laser_mw);
                    push_event(now, "safety_arbiter", "CBF_PROJECTION", "Projected", d);
                }
            }

            aegis_hw_devctl_t hw;
            memset(&hw, 0, sizeof(hw));
            hw.req.frame = frame;
            hw.req.dt_sec = dt;
            int rc = devctl(g_arb.drv_fd, DCMD_AEGIS_HW_ACTUATE, &hw, sizeof(hw), NULL);
            if (rc != EOK || hw.reply.ok == 0) {
                handle_driver_disconnect(now, "devctl_disconnect");
                return;
            }
            sync_reply_from_drv(&hw.reply);
            g_arb.safe_vel_mm_s[0] = cbf.safe_vel_mm_s[0];
            g_arb.safe_vel_mm_s[1] = cbf.safe_vel_mm_s[1];
            g_arb.safe_vel_mm_s[2] = cbf.safe_vel_mm_s[2];
            g_arb.laser_latched_off = cbf.laser_latched_off;
            g_arb.applied_laser_mw = cbf.applied_laser_mw;
            compute_wall_witness();
            if (g_arb.last_signed_dist_mm < AEGIS_MIN_SAFETY_MARGIN_MM - 0.05) {
                g_arb.boundary_breaches_count += 1u;
            }
            return;
        }
    }

    g_arb.safe_vel_mm_s[0] = g_arb.safe_vel_mm_s[1] = g_arb.safe_vel_mm_s[2] = 0.0;
    g_arb.laser_latched_off = true;
    g_arb.applied_laser_mw = 0u;
    g_arb.cbf_active = false;
    compute_wall_witness();
}

static int on_timer_pulse(message_context_t *ctp, int code, unsigned flags, void *handle) {
    (void)ctp;
    (void)code;
    (void)flags;
    (void)handle;
    int64_t now = monotonic_ns();
    double dt = (double)(now - g_arb.last_tick_ns) / 1e9;
    if (dt <= 0.0 || dt > 0.1) dt = 0.033;
    g_arb.last_tick_ns = now;
    step_control(now, dt);
    return 0;
}

static bool extract_json_double(const char *line, const char *key, double *out) {
    char pat[64];
    snprintf(pat, sizeof(pat), "\"%s\":", key);
    const char *p = strstr(line, pat);
    if (!p) return false;
    p += strlen(pat);
    while (*p == ' ' || *p == '\t') p++;
    char *end = NULL;
    double val = strtod(p, &end);
    if (end == p || !isfinite(val)) return false;
    *out = val;
    return true;
}

static void extract_json_string(const char *line, const char *key, char *out, size_t cap) {
    char pat[64];
    snprintf(pat, sizeof(pat), "\"%s\":", key);
    const char *p = strstr(line, pat);
    if (!p) {
        out[0] = '\0';
        return;
    }
    p += strlen(pat);
    while (*p == ' ' || *p == '\t') p++;
    if (*p != '"') {
        out[0] = '\0';
        return;
    }
    p++;
    size_t i = 0;
    while (*p && *p != '"' && i + 1 < cap) {
        out[i++] = *p++;
    }
    out[i] = '\0';
}

static void handle_operator_cmd(const char *line, int64_t now) {
    char cmd[48];
    extract_json_string(line, "cmd", cmd, sizeof(cmd));
    if (cmd[0] == '\0') return;

    if (strcmp(cmd, "set_target") == 0) {
        double x = g_arb.intent_target_mm.x;
        double y = g_arb.intent_target_mm.y;
        double z = g_arb.intent_target_mm.z;
        extract_json_double(line, "x", &x);
        extract_json_double(line, "y", &y);
        extract_json_double(line, "z", &z);
        if (x < -15.0) x = -15.0;
        if (x > 15.0) x = 15.0;
        if (y < -10.0) y = -10.0;
        if (y > 12.0) y = 12.0;
        if (z < -8.0) z = -8.0;
        if (z > 8.0) z = 8.0;
        g_arb.intent_target_mm = (aegis_vec3_t){ x, y, z };
        char d[156];
        snprintf(d, sizeof(d), "AI intent target set to (%.2f, %.2f, %.2f) mm", x, y, z);
        push_event(now, "ai_planner", "INTENT_TARGET", "Submitted", d);
    } else if (strcmp(cmd, "freeze_planner") == 0) {
        g_arb.planner_frozen = true;
        if (g_arb.planner_pid > 0) {
            kill(g_arb.planner_pid, SIGSTOP);
        }
        char d[156];
        snprintf(d, sizeof(d), "SIGSTOP delivered to ai_planner pid=%d", g_arb.planner_pid);
        push_event(now, "faultctl", "PLANNER_SIGSTOP", "Frozen", d);
    } else if (strcmp(cmd, "resume_planner") == 0) {
        g_arb.planner_frozen = false;
        if (g_arb.planner_pid > 0) {
            kill(g_arb.planner_pid, SIGCONT);
        }
        g_arb.last_planner_msg_ns = now;
        char d[156];
        snprintf(d, sizeof(d), "SIGCONT sent to ai_planner pid=%d; prior epoch %llu stays revoked",
                 g_arb.planner_pid, (unsigned long long)g_arb.revoked_epoch);
        push_event(now, "supervisor_d", "PLANNER_RESPAWN", "Held", d);
    } else if (strcmp(cmd, "crash_driver") == 0) {
        if (g_arb.driver_pid > 0 && kill(g_arb.driver_pid, SIGSEGV) == 0) {
            /* Real SIGSEGV delivered; _PULSE_CODE_COIDDEATH handles inhibition */
        } else {
            handle_driver_disconnect(now, "operator_fault_inject");
        }
    } else if (strcmp(cmd, "run_secpol_exploit") == 0) {
        g_arb.exploit_probe_pending = true;
    } else if (strcmp(cmd, "rearm") == 0) {
        if (!g_arb.planner_frozen && g_arb.driver_online && g_arb.auth.state != AEGIS_AUTH_ARMED) {
            char req_id[64];
            extract_json_string(line, "request_id", req_id, sizeof(req_id));
            uint64_t prev = g_arb.auth.authority_epoch;
            uint64_t next = aegis_authority_rearm(&g_arb.auth, now, AEGIS_MAX_LEASE_NS);
            g_arb.last_frame_seq = 0u;
            g_arb.last_planner_msg_ns = now;
            g_arb.receipt_prev_epoch = prev;
            g_arb.receipt_new_epoch = next;
            g_arb.receipt_elapsed_ms = (now - g_arb.boot_ns) / 1000000LL;
            snprintf(g_arb.receipt_req_id, sizeof(g_arb.receipt_req_id), "%s", req_id[0] ? req_id : "rearm-op");
            char d[156];
            snprintf(d, sizeof(d), "Operator granted epoch %llu (prev %llu revoked) req=%s",
                     (unsigned long long)next, (unsigned long long)prev, g_arb.receipt_req_id);
            push_event(now, "operatord", "AUTHORITY_GRANT", "Allowed", d);
        }
    } else if (strcmp(cmd, "reset_demo") == 0) {
        if (g_arb.drv_fd >= 0) {
            aegis_hw_devctl_t hw;
            memset(&hw, 0, sizeof(hw));
            if (devctl(g_arb.drv_fd, DCMD_AEGIS_HW_RESET, &hw, sizeof(hw), NULL) == EOK) {
                sync_reply_from_drv(&hw.reply);
            }
        }
        g_arb.intent_target_mm = (aegis_vec3_t){ 4.8, 2.2, 0.0 };
        g_arb.min_clearance_mm = 100.0;
        g_arb.planner_frozen = false;
        if (g_arb.planner_pid > 0) kill(g_arb.planner_pid, SIGCONT);
        aegis_authority_rearm(&g_arb.auth, now, AEGIS_MAX_LEASE_NS);
        g_arb.last_frame_seq = 0u;
        g_arb.last_planner_msg_ns = now;
        compute_wall_witness();
        push_event(now, "operatord", "DEMO_RESET", "Allowed", "Stage reset and epoch re-armed");
    }
}

static void populate_snapshot(aegis_full_snapshot_t *snap, int64_t now) {
    memset(snap, 0, sizeof(*snap));
    snap->base.schema_version = 1u;
    snap->base.boot_session = g_arb.auth.boot_session;
    snap->base.authority_epoch = g_arb.auth.authority_epoch;
    snap->base.event_seq = g_arb.event_seq;
    snap->base.planner_pid = g_arb.planner_pid;
    snap->base.arbiter_pid = g_arb.arbiter_pid;
    snap->base.driver_pid = g_arb.driver_pid;
    snap->base.authority_state = (uint32_t)g_arb.auth.state;
    snap->base.last_reject_reason = g_arb.auth.last_reject_reason;
    snap->base.tip_pos_mm[0] = g_arb.tip_pos_mm.x;
    snap->base.tip_pos_mm[1] = g_arb.tip_pos_mm.y;
    snap->base.tip_pos_mm[2] = g_arb.tip_pos_mm.z;
    snap->base.raw_vel_mm_s[0] = g_arb.raw_vel_mm_s[0];
    snap->base.raw_vel_mm_s[1] = g_arb.raw_vel_mm_s[1];
    snap->base.raw_vel_mm_s[2] = g_arb.raw_vel_mm_s[2];
    snap->base.safe_vel_mm_s[0] = g_arb.safe_vel_mm_s[0];
    snap->base.safe_vel_mm_s[1] = g_arb.safe_vel_mm_s[1];
    snap->base.safe_vel_mm_s[2] = g_arb.safe_vel_mm_s[2];
    snap->base.carotid_clearance_mm = g_arb.last_signed_dist_mm;
    snap->base.min_clearance_mm = g_arb.min_clearance_mm;
    snap->base.cbf_active = g_arb.cbf_active ? 1u : 0u;
    snap->base.laser_latched_off = g_arb.laser_latched_off ? 1u : 0u;
    snap->base.applied_laser_mw = g_arb.applied_laser_mw;
    snap->base.cbf_projections_count = g_arb.cbf_projections_count;
    snap->base.boundary_breaches_count = g_arb.boundary_breaches_count;
    snap->base.secpol_denials_count = g_arb.secpol_denials_count;
    snap->base.stale_epochs_rejected = g_arb.auth.stale_epochs_rejected;
    snap->base.lease_expiries_count = g_arb.auth.lease_expiries;
    snap->base.driver_recoveries_count = g_arb.auth.driver_recoveries;
    snap->base.lost_encoder_steps = g_arb.lost_encoder_steps;
    snap->base.edu_bar0_id = g_arb.edu_bar0_id;
    snap->base.edu_bar0_liveness = g_arb.edu_bar0_liveness;
    snap->base.edu_irq_count = g_arb.edu_irq_count;

    snap->revoked_epoch = g_arb.revoked_epoch;
    snap->prev_planner_pid = g_arb.prev_planner_pid;
    snap->prev_driver_pid = g_arb.prev_driver_pid;
    snap->planner_frozen = g_arb.planner_frozen ? 1 : 0;
    snap->driver_online = g_arb.driver_online ? 1 : 0;

    const char *block = rearm_block_reason();
    snap->rearm_eligible = (g_arb.auth.state != AEGIS_AUTH_ARMED && block[0] == '\0') ? 1 : 0;
    snap->recent_secpol_denial = (g_arb.last_secpol_denial_ns > 0 && (now - g_arb.last_secpol_denial_ns) < 6000000000LL) ? 1 : 0;
    snap->elapsed_ms = (now - g_arb.boot_ns) / 1000000LL;
    if (g_arb.auth.state == AEGIS_AUTH_ARMED && g_arb.auth.lease_deadline_ns > now) {
        snap->lease_remaining_ms = (g_arb.auth.lease_deadline_ns - now) / 1000000LL;
    } else {
        snap->lease_remaining_ms = 0;
    }

    snap->cardiac_phase = g_arb.cardiac_phase;
    snap->wall_witness_mm[0] = g_arb.wall_witness_mm.x;
    snap->wall_witness_mm[1] = g_arb.wall_witness_mm.y;
    snap->wall_witness_mm[2] = g_arb.wall_witness_mm.z;
    snap->intent_target_mm[0] = g_arb.intent_target_mm.x;
    snap->intent_target_mm[1] = g_arb.intent_target_mm.y;
    snap->intent_target_mm[2] = g_arb.intent_target_mm.z;
    snap->carotid_radius_mm = aegis_capsule_radius_at(&g_arb.carotid, g_arb.cardiac_phase);
    snap->signed_dist_mm = g_arb.last_signed_dist_mm;
    snap->cbf_h_mm = g_arb.last_h_mm;
    snap->cbf_psi = g_arb.last_psi;

    snprintf(snap->motion_mode, sizeof(snap->motion_mode), "%s", motion_mode_string());
    snprintf(snap->authority_label, sizeof(snap->authority_label), "%s", aegis_authority_state_label(g_arb.auth.state));
    snprintf(snap->last_reject_reason_str, sizeof(snap->last_reject_reason_str), "%s",
             aegis_reject_reason_label((aegis_reject_reason_t)g_arb.auth.last_reject_reason));
    snprintf(snap->rearm_block_reason, sizeof(snap->rearm_block_reason), "%s", block);
    snprintf(snap->receipt_req_id, sizeof(snap->receipt_req_id), "%s", g_arb.receipt_req_id);
    snap->receipt_prev_epoch = g_arb.receipt_prev_epoch;
    snap->receipt_new_epoch = g_arb.receipt_new_epoch;
    snap->receipt_elapsed_ms = g_arb.receipt_elapsed_ms;

    snap->ring_count = g_arb.ring_count;
    for (int i = 0; i < g_arb.ring_count && i < AEGIS_MAX_EVENTS_RING; i++) {
        snap->events[i] = g_arb.ring[i];
    }
}

static int io_devctl_intent(resmgr_context_t *ctp, io_devctl_t *msg, RESMGR_OCB_T *ocb) {
    int status = iofunc_devctl_default(ctp, msg, ocb);
    if (status != _RESMGR_DEFAULT) {
        return status;
    }

    int64_t now = monotonic_ns();
    unsigned dcmd = (unsigned)msg->i.dcmd;

    if (dcmd == (unsigned)DCMD_AEGIS_PROPOSE) {
        aegis_intent_devctl_t *d = (aegis_intent_devctl_t *)_DEVCTL_DATA(msg->i);
        aegis_propose_req_t req = d->req;

        if (req.planner_pid > 0) {
            if (g_arb.planner_pid != req.planner_pid) {
                g_arb.prev_planner_pid = (g_arb.planner_pid > 0) ? g_arb.planner_pid : req.planner_pid;
                g_arb.planner_pid = req.planner_pid;
            }
        }
        g_arb.last_planner_msg_ns = now;

        int32_t accepted = 1;
        if (g_arb.auth.state != AEGIS_AUTH_ARMED) {
            accepted = 0;
            if (g_arb.revoked_epoch > 0u && req.frame.authority_epoch <= g_arb.revoked_epoch) {
                g_arb.auth.stale_epochs_rejected += 1u;
                g_arb.auth.last_reject_reason = (uint32_t)AEGIS_REJECT_STALE_EPOCH;
            }
        }

        memset(&d->reply, 0, sizeof(d->reply));
        d->reply.accepted = accepted;
        d->reply.authority_state = (uint32_t)g_arb.auth.state;
        d->reply.authority_epoch = g_arb.auth.authority_epoch;
        d->reply.boot_session = g_arb.auth.boot_session;
        d->reply.tip_pos_mm[0] = g_arb.tip_pos_mm.x;
        d->reply.tip_pos_mm[1] = g_arb.tip_pos_mm.y;
        d->reply.tip_pos_mm[2] = g_arb.tip_pos_mm.z;
        d->reply.planner_frozen = g_arb.planner_frozen ? 1 : 0;
        d->reply.run_exploit_probe = g_arb.exploit_probe_pending ? 1 : 0;
        g_arb.exploit_probe_pending = false;

        msg->o.ret_val = EOK;
        msg->o.nbytes = (int32_t)sizeof(aegis_intent_devctl_t);
        return _RESMGR_PTR(ctp, &msg->o, sizeof(msg->o) + sizeof(aegis_intent_devctl_t));
    }

    if (dcmd == (unsigned)DCMD_AEGIS_EXPLOIT_PROBE) {
        int32_t probe_err = *(int32_t *)_DEVCTL_DATA(msg->i);
        if (probe_err == EPERM || probe_err == EACCES) {
            g_arb.secpol_denials_count += 1u;
            g_arb.last_secpol_denial_ns = now;
            g_arb.auth.stale_epochs_rejected += 1u;
            const char *ename = (probe_err == EPERM) ? "EPERM" : "EACCES";
            char detail[156];
            snprintf(detail, sizeof(detail),
                     "procnto denied aegis_ai_t pid=%d open(/dev/aegis/stage_hw) -> %s (errno=%d)",
                     g_arb.planner_pid, ename, (int)probe_err);
            push_event(now, "secpol", "SECPOL_DENIED", "Denied", detail);
        } else {
            char detail[156];
            snprintf(detail, sizeof(detail),
                     "aegis_ai_t pid=%d probe open(/dev/aegis/stage_hw) returned errno=%d",
                     g_arb.planner_pid, (int)probe_err);
            push_event(now, "secpol", "SECPOL_PROBE", "Checked", detail);
        }
        msg->o.ret_val = EOK;
        msg->o.nbytes = 0;
        return _RESMGR_PTR(ctp, &msg->o, sizeof(msg->o));
    }

    if (dcmd == (unsigned)DCMD_AEGIS_CMD) {
        aegis_cmd_req_t *cmd = (aegis_cmd_req_t *)_DEVCTL_DATA(msg->i);
        cmd->json_line[AEGIS_CMD_LINE_MAX - 1] = '\0';
        handle_operator_cmd(cmd->json_line, now);
        msg->o.ret_val = EOK;
        msg->o.nbytes = 0;
        return _RESMGR_PTR(ctp, &msg->o, sizeof(msg->o));
    }

    if (dcmd == (unsigned)DCMD_AEGIS_SNAPSHOT) {
        aegis_full_snapshot_t *snap = (aegis_full_snapshot_t *)_DEVCTL_DATA(msg->i);
        populate_snapshot(snap, now);
        msg->o.ret_val = EOK;
        msg->o.nbytes = (int32_t)sizeof(aegis_full_snapshot_t);
        return _RESMGR_PTR(ctp, &msg->o, sizeof(msg->o) + sizeof(aegis_full_snapshot_t));
    }

    return ENOSYS;
}

int main(void) {
    arb_slog_init();
    int64_t now = monotonic_ns();
    g_arb.boot_ns = now;
    g_arb.last_tick_ns = now;
    g_arb.arbiter_pid = (int32_t)getpid();
    g_arb.drv_fd = -1;
    g_arb.carotid = aegis_default_carotid_capsule();
    aegis_authority_init(&g_arb.auth, 0x0041u);
    g_arb.tip_pos_mm = (aegis_vec3_t){ -7.0, 5.2, 0.8 };
    g_arb.intent_target_mm = (aegis_vec3_t){ 4.8, 2.2, 0.0 };
    g_arb.min_clearance_mm = 100.0;
    g_arb.event_seq = 1800u;

    int chid = ChannelCreate(_NTO_CHF_DISCONNECT | _NTO_CHF_COID_DISCONNECT);
    if (chid == -1) {
        perror("ChannelCreate");
        return EXIT_FAILURE;
    }

    dispatch_t *dpp = dispatch_create_channel(chid, 0);
    if (dpp == NULL) {
        perror("dispatch_create_channel");
        return EXIT_FAILURE;
    }

    if (pulse_attach(dpp, 0, _PULSE_CODE_COIDDEATH, on_coid_death, NULL) == -1) {
        perror("pulse_attach _PULSE_CODE_COIDDEATH");
        return EXIT_FAILURE;
    }

    int timer_code = pulse_attach(dpp, MSG_FLAG_ALLOC_PULSE, 0, on_timer_pulse, NULL);
    if (timer_code == -1) {
        perror("pulse_attach timer");
        return EXIT_FAILURE;
    }

    resmgr_attr_t rattr;
    memset(&rattr, 0, sizeof(rattr));
    rattr.nparts_max = 1;
    rattr.msg_max_size = 8192;

    resmgr_connect_funcs_t cfuncs;
    resmgr_io_funcs_t ifuncs;
    iofunc_attr_t attr;
    iofunc_func_init(_RESMGR_CONNECT_NFUNCS, &cfuncs, _RESMGR_IO_NFUNCS, &ifuncs);
    ifuncs.devctl = io_devctl_intent;
    iofunc_attr_init(&attr, S_IFNAM | 0666, 0, 0);

    int id = secpol_resmgr_attach(NULL, dpp, &rattr, AEGIS_DEV_INTENT,
                                  _FTYPE_ANY, 0, &cfuncs, &ifuncs, &attr, NULL);
    if (id == -1) {
        perror("secpol_resmgr_attach /dev/aegis/intent");
        return EXIT_FAILURE;
    }

    for (int retry = 0; retry < 50 && g_arb.drv_fd < 0; retry++) {
        try_connect_driver(monotonic_ns(), true);
        if (g_arb.drv_fd < 0) usleep(50000);
    }

    int self_coid = ConnectAttach(0, 0, chid, _NTO_SIDE_CHANNEL, 0);
    if (self_coid == -1) {
        perror("ConnectAttach");
        return EXIT_FAILURE;
    }

    struct sigevent sev;
    SIGEV_PULSE_INIT(&sev, self_coid, SIGEV_PULSE_PRIO_INHERIT, timer_code, 0);
    timer_t tid;
    if (timer_create(CLOCK_MONOTONIC, &sev, &tid) != 0) {
        perror("timer_create");
        return EXIT_FAILURE;
    }

    struct itimerspec its;
    its.it_value.tv_sec = 0;
    its.it_value.tv_nsec = 33333333L;
    its.it_interval.tv_sec = 0;
    its.it_interval.tv_nsec = 33333333L;
    timer_settime(tid, 0, &its, NULL);

    dispatch_context_t *ctp = dispatch_context_alloc(dpp);
    while (1) {
        if ((ctp = dispatch_block(ctp)) == NULL) break;
        dispatch_handler(ctp);
    }
    return EXIT_SUCCESS;
}
#else
int main(void) {
    aegis_capsule_t cap = aegis_default_carotid_capsule();
    aegis_vec3_t tip = { 0.0, 5.5, 0.0 };
    double raw[3] = { 0.0, -10.0, 0.0 };
    cbf_result_t res = aegis_cbf_project(&tip, raw, &cap, 0.0, AEGIS_MIN_SAFETY_MARGIN_MM, 4.5, 850u);
    printf("safety_arbiter host check: d=%.3f mm h=%.3f mm cbf_active=%d mon=%lld\n",
           res.signed_dist_mm, res.cbf_h_mm, (int)res.cbf_active, (long long)monotonic_ns());
    return 0;
}
#endif
