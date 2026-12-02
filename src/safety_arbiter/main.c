#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <sched.h>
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

#ifdef __QNX__
#include <pthread.h>
#include <secpol/secpol.h>
#include <semaphore.h>
#include <sys/dispatch.h>
#include <sys/iofunc.h>
#include <sys/mman.h>
#include <sys/neutrino.h>
#include <sys/resmgr.h>
#include <sys/slog2.h>
#include <sys/stat.h>

typedef struct {
    authority_ctx_t   auth;
    uint64_t          arbiter_incarnation;
    bool              epoch_reconciled;
    aegis_bifurcation_t carotid_bif;
    int               drv_fd;
    int               self_coid;
    int               drv_fd_pulse_code;
    sem_t             drv_connect_sem;
    int               drv_connect_busy;
    int64_t           last_drv_probe_ns;
    int64_t           boot_ns;
    int64_t           plant_origin_ns;
    int64_t           last_tick_ns;
    double            cardiac_phase;
    aegis_vec3_t      tip_pos_mm;
    aegis_vec3_t      wall_witness_mm;
    aegis_vec3_t      intent_target_mm;
    double            raw_vel_mm_s[3];
    double            safe_vel_mm_s[3];
    double            last_signed_dist_mm;
    double            tip_clearance_mm;
    double            shaft_clearance_mm;
    double            last_h_mm;
    double            min_clearance_mm;
    double            min_cbf_h_mm;
    double            last_psi;
    int32_t           active_branch;
    bool              cbf_active;
    bool              laser_latched_off;
    bool              infeasible_hold;
    bool              actuator_output_confirmed;
    bool              driver_actuated_tick;
    uint32_t          applied_laser_mw;

    aegis_planner_mode_t planner_mode;
    bool              has_valid_planner_frame;
    motion_frame_t    last_planner_frame;
    uint64_t          last_planner_seq;
    uint64_t          last_actuated_seq;
    uint32_t          last_logged_reject;
    uint32_t          last_logged_reject_mode;
    uint32_t          last_cbf_proj_mode;
    uint32_t          last_accepted_frame_mode;
    uint32_t          last_actuated_frame_mode;
    uint64_t          last_actuated_frame_epoch;
    uint64_t          mode_cbf_projections[4];
    uint64_t          mode_stale_rejections[4];
    uint64_t          invalid_mode_rejections;

    uint64_t          event_seq;
    uint64_t          revoked_epoch;
    uint64_t          total_control_ticks;
    uint64_t          cbf_projections_count;
    uint64_t          boundary_breaches_count;
    uint64_t          secpol_denials_count;
    uint64_t          arbiter_role_denials_count;
    uint64_t          rearm_rejections_count;
    int32_t           last_secpol_errno;
    uint64_t          lost_encoder_steps;
    uint64_t          encoder_steps;
    uint64_t          expected_encoder_steps;
    uint64_t          edu_irq_raised_count;
    uint64_t          edu_irq_handled_count;
    int32_t           edu_irq_vector;
    int32_t           edu_irq_attached;
    uint64_t          ckpt_generation;
    uint8_t           ckpt_crc_valid;
    uint32_t          edu_bar0_id;
    uint32_t          edu_bar0_liveness;

    int32_t           planner_pid;
    int32_t           prev_planner_pid;
    int32_t           arbiter_pid;
    int32_t           driver_pid;
    int32_t           prev_driver_pid;

    bool              planner_frozen;
    bool              driver_online;
    uint32_t          exploit_probe_req_seq;
    int64_t           last_planner_msg_ns;
    int64_t           last_operator_liveness_ns;
    int64_t           last_secpol_denial_ns;

    char              receipt_req_id[64];
    char              pending_rearm_id[64];
    int64_t           pending_rearm_start_ns;
    uint64_t          pending_rearm_epoch;
    uint64_t          pending_rearm_boot_session;
    uint64_t          pending_rearm_conn_gen;
    int32_t           pending_rearm_gw_pid;
    char              pending_rearm_operator_id[40];
    uint64_t          active_op_conn_gen;
    int32_t           active_op_gw_pid;
    char              active_op_operator_id[40];
    uint64_t          last_synced_drv_epoch;
    aegis_arb_ckpt_t *arb_ckpt;
    uint32_t          arb_ckpt_active_idx;
    uint64_t          arb_ckpt_gen;
    uint64_t          persisted_hwm_epoch;
    uint64_t          arbiter_restarts_count;
    bool              session_witness_persisted;
    bool              witness_recovery_ok;
    bool              witness_corrupted;
    bool              witness_was_fresh_init;
    bool              ckpt_dirty;
    char              disarm_ack_request_id[64];
    uint64_t          disarm_ack_epoch;
    int64_t           disarm_ack_elapsed_ms;
    char              disarm_ack_operator_id[40];
    uint64_t          disarm_ack_boot_session;
    uint64_t          disarm_ack_incarnation;
    struct {
        const void   *ocb;
        pid_t         pid;
        bool          active;
    }                 op_ocbs[16];
    uint64_t          receipt_prev_epoch;
    uint64_t          receipt_new_epoch;
    int64_t           receipt_elapsed_ms;
    char              sync_nonce[40];
    int64_t           sync_elapsed_ms;

    unsigned          ai_type_derived;
    unsigned          ai_type_plain;
    unsigned          net_type_derived;
    unsigned          net_type_plain;
    unsigned          sup_type;
    secpol_file_t    *sec_hdl;

    aegis_event_row_t ring[AEGIS_MAX_EVENTS_RING];
    int               ring_count;
    slog2_buffer_t    slog;
} arbiter_state_t;

static arbiter_state_t g_arb;

static int64_t monotonic_ns(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000000000LL + (int64_t)ts.tv_nsec;
}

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
    g_arb.ckpt_dirty = true;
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
    aegis_vec3_t grad = { 0.0, 1.0, 0.0 };
    aegis_vec3_t ppt = g_arb.tip_pos_mm;
    aegis_vec3_t wpt = g_arb.tip_pos_mm;
    double tip_cl = 0.0, shaft_cl = 0.0;
    int32_t branch = 0;

    double d = aegis_bifurcation_probe_sdf(
        &g_arb.tip_pos_mm, &g_arb.carotid_bif, g_arb.cardiac_phase,
        &grad, &ppt, &wpt, NULL, &tip_cl, &shaft_cl, &branch
    );
    g_arb.last_signed_dist_mm = d;
    g_arb.tip_clearance_mm = tip_cl;
    g_arb.shaft_clearance_mm = shaft_cl;
    g_arb.active_branch = branch;
    g_arb.last_h_mm = d - AEGIS_MIN_SAFETY_MARGIN_MM;
    g_arb.wall_witness_mm = wpt;

    if (d < g_arb.min_clearance_mm) {
        g_arb.min_clearance_mm = d;
    }
    if (g_arb.last_h_mm < g_arb.min_cbf_h_mm) {
        g_arb.min_cbf_h_mm = g_arb.last_h_mm;
    }
    /* Strict 0.00 mm breach accounting across EVERY state (armed, limited, held, disconnected) */
    if (d < AEGIS_MIN_SAFETY_MARGIN_MM) {
        g_arb.boundary_breaches_count += 1u;
    }
}

static void sync_reply_from_drv(const aegis_hw_reply_t *rep) {
    if (!rep) return;
    g_arb.driver_pid = rep->driver_pid;
    g_arb.edu_bar0_id = rep->edu_bar0_id;
    g_arb.edu_bar0_liveness = rep->edu_bar0_liveness;
    g_arb.edu_irq_raised_count = rep->edu_irq_raised;
    g_arb.edu_irq_handled_count = rep->edu_irq_handled;
    g_arb.edu_irq_vector = rep->edu_irq_vector;
    g_arb.edu_irq_attached = rep->edu_irq_attached;
    g_arb.ckpt_generation = rep->ckpt_generation;
    g_arb.ckpt_crc_valid = rep->ckpt_crc_valid;
    g_arb.last_synced_drv_epoch = rep->last_ack_epoch;
    if (rep->last_ack_sequence > 0u && rep->last_ack_epoch == g_arb.auth.authority_epoch) {
        g_arb.last_actuated_seq = rep->last_ack_sequence;
    }
    g_arb.encoder_steps = rep->encoder_steps;
    g_arb.tip_pos_mm.x = rep->tip_pos_mm[0];
    g_arb.tip_pos_mm.y = rep->tip_pos_mm[1];
    g_arb.tip_pos_mm.z = rep->tip_pos_mm[2];
    g_arb.applied_laser_mw = rep->applied_laser_mw;
    g_arb.laser_latched_off = (rep->actuator_inhibited != 0u || rep->applied_laser_mw == 0u);
    g_arb.actuator_output_confirmed = true;
}

static const char *arb_hold_status_text(bool confirmed) {
    return confirmed ? "0 mW confirmed hold" : "cmd latch off, output unconfirmed";
}

static void arb_persist_checkpoint(void) {
    uint64_t hwm = g_arb.persisted_hwm_epoch;
    if (g_arb.auth.authority_epoch > hwm) hwm = g_arb.auth.authority_epoch;
    if (g_arb.revoked_epoch > hwm) hwm = g_arb.revoked_epoch;
    if (g_arb.last_synced_drv_epoch > hwm) hwm = g_arb.last_synced_drv_epoch;
    g_arb.persisted_hwm_epoch = hwm;

    if (g_arb.arb_ckpt == NULL || g_arb.witness_corrupted || !g_arb.witness_recovery_ok) {
        g_arb.session_witness_persisted = false;
        return;
    }
    g_arb.arb_ckpt_gen += 1u;

    aegis_arb_ckpt_slot_t slot;
    memset(&slot, 0, sizeof(slot));
    slot.boot_session = g_arb.auth.boot_session;
    slot.generation = g_arb.arb_ckpt_gen;
    slot.hwm_authority_epoch = g_arb.persisted_hwm_epoch;
    slot.revoked_epoch = g_arb.revoked_epoch;
    slot.arbiter_restarts_count = g_arb.arbiter_restarts_count;
    slot.last_arbiter_pid = g_arb.arbiter_pid;
    slot.planner_mode = (uint32_t)g_arb.planner_mode;
    slot.cbf_projections_count = g_arb.cbf_projections_count;
    slot.total_control_ticks = g_arb.total_control_ticks;
    slot.boundary_breaches_count = g_arb.boundary_breaches_count;
    slot.secpol_denials_count = g_arb.secpol_denials_count;
    slot.arbiter_role_denials_count = g_arb.arbiter_role_denials_count;
    slot.rearm_rejections_count = g_arb.rearm_rejections_count;
    slot.stale_epochs_rejected = g_arb.auth.stale_epochs_rejected;
    slot.lease_expiries_count = g_arb.auth.lease_expiries;
    slot.driver_recoveries_count = g_arb.auth.driver_recoveries;
    slot.invalid_mode_rejections = g_arb.invalid_mode_rejections;
    for (int i = 0; i < 4; i++) {
        slot.mode_cbf_projections[i] = g_arb.mode_cbf_projections[i];
        slot.mode_stale_rejections[i] = g_arb.mode_stale_rejections[i];
    }
    slot.min_clearance_mm = g_arb.min_clearance_mm;
    slot.min_cbf_h_mm = g_arb.min_cbf_h_mm;
    slot.last_secpol_errno = g_arb.last_secpol_errno;

    uint32_t target_idx = (g_arb.arb_ckpt_active_idx == 0u) ? 1u : 0u;
    aegis_arb_ckpt_commit(g_arb.arb_ckpt, g_arb.arb_ckpt_active_idx, &slot);
    aegis_arb_ckpt_slot_t verify_slot = g_arb.arb_ckpt->slots[target_idx];
    bool crc_ok = (verify_slot.magic == AEGIS_ARB_CKPT_MAGIC &&
                   verify_slot.version == AEGIS_PROTO_VERSION &&
                   verify_slot.boot_session == g_arb.auth.boot_session &&
                   verify_slot.generation == g_arb.arb_ckpt_gen &&
                   aegis_arb_ckpt_slot_crc(&verify_slot) == verify_slot.crc32);
    if (!crc_ok) {
        g_arb.witness_corrupted = true;
        g_arb.witness_recovery_ok = false;
        g_arb.session_witness_persisted = false;
        return;
    }
    g_arb.arb_ckpt_active_idx = target_idx;
    g_arb.session_witness_persisted = true;
    g_arb.ckpt_dirty = false;
}

static void arb_init_shm_checkpoint(uint64_t boot_session) {
    int64_t now = monotonic_ns();
    bool created_fresh = false;
    int fd = shm_open(AEGIS_SHM_ARBITER_STATE, O_RDWR | O_CREAT | O_EXCL | O_CLOEXEC, 0600);
    if (fd >= 0) {
        created_fresh = true;
        if (ftruncate(fd, (off_t)sizeof(aegis_arb_ckpt_t)) != 0) {
            close(fd);
            g_arb.arb_ckpt = NULL;
            g_arb.witness_recovery_ok = false;
            g_arb.witness_corrupted = true;
            g_arb.session_witness_persisted = false;
            push_event(now, "safety_arbiter", "WITNESS_CORRUPT", "Failed",
                       "Arbiter SHM witness ftruncate failed; re-arm blocked");
            return;
        }
    } else if (errno == EEXIST) {
        fd = shm_open(AEGIS_SHM_ARBITER_STATE, O_RDWR | O_CLOEXEC, 0600);
        if (fd < 0) {
            g_arb.arb_ckpt = NULL;
            g_arb.witness_recovery_ok = false;
            g_arb.witness_corrupted = true;
            g_arb.session_witness_persisted = false;
            push_event(now, "safety_arbiter", "WITNESS_CORRUPT", "Failed",
                       "Arbiter SHM witness open failed; re-arm blocked");
            return;
        }
        struct stat st;
        if (fstat(fd, &st) != 0 || (size_t)st.st_size < sizeof(aegis_arb_ckpt_t)) {
            close(fd);
            g_arb.arb_ckpt = NULL;
            g_arb.witness_recovery_ok = false;
            g_arb.witness_corrupted = true;
            g_arb.session_witness_persisted = false;
            push_event(now, "safety_arbiter", "WITNESS_CORRUPT", "Failed",
                       "Arbiter SHM witness truncated/invalid size; re-arm blocked");
            return;
        }
    } else {
        g_arb.arb_ckpt = NULL;
        g_arb.witness_recovery_ok = false;
        g_arb.witness_corrupted = true;
        g_arb.session_witness_persisted = false;
        push_event(now, "safety_arbiter", "WITNESS_CORRUPT", "Failed",
                   "Arbiter SHM witness creation failed; re-arm blocked");
        return;
    }

    (void)fcntl(fd, F_SETFD, FD_CLOEXEC);
    void *p = mmap(NULL, sizeof(aegis_arb_ckpt_t), PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    close(fd);
    if (p == MAP_FAILED || p == NULL) {
        g_arb.arb_ckpt = NULL;
        g_arb.witness_recovery_ok = false;
        g_arb.witness_corrupted = true;
        g_arb.session_witness_persisted = false;
        push_event(now, "safety_arbiter", "WITNESS_CORRUPT", "Failed",
                   "Arbiter SHM witness mmap failed; re-arm blocked");
        return;
    }

    g_arb.arb_ckpt = (aegis_arb_ckpt_t *)p;
    if (created_fresh) {
        memset(g_arb.arb_ckpt, 0, sizeof(aegis_arb_ckpt_t));
        g_arb.arb_ckpt_active_idx = 1u;
        g_arb.arb_ckpt_gen = 0u;
        g_arb.witness_was_fresh_init = true;
        g_arb.witness_recovery_ok = true;
        g_arb.witness_corrupted = false;
        arb_persist_checkpoint();
        return;
    }

    aegis_arb_ckpt_slot_t rec;
    uint32_t idx = 0u;
    aegis_arb_ckpt_status_t st = aegis_arb_ckpt_inspect(g_arb.arb_ckpt, boot_session, &rec, &idx);
    if (st == AEGIS_ARB_CKPT_RECOVERED) {
        g_arb.arb_ckpt_active_idx = idx;
        g_arb.arb_ckpt_gen = rec.generation;
        g_arb.persisted_hwm_epoch = rec.hwm_authority_epoch;
        g_arb.revoked_epoch = rec.revoked_epoch;
        if (rec.hwm_authority_epoch > g_arb.auth.authority_epoch) {
            g_arb.auth.authority_epoch = rec.hwm_authority_epoch;
            g_arb.auth.state = AEGIS_AUTH_HOLD_OPERATOR;
        }
        if (rec.last_arbiter_pid > 0 && rec.last_arbiter_pid != g_arb.arbiter_pid) {
            g_arb.arbiter_restarts_count = rec.arbiter_restarts_count + 1u;
        } else {
            g_arb.arbiter_restarts_count = rec.arbiter_restarts_count;
        }
        if (rec.planner_mode < AEGIS_PLANNER_MODE_COUNT) {
            g_arb.planner_mode = (aegis_planner_mode_t)rec.planner_mode;
        }
        g_arb.cbf_projections_count = rec.cbf_projections_count;
        g_arb.total_control_ticks = rec.total_control_ticks;
        g_arb.boundary_breaches_count = rec.boundary_breaches_count;
        g_arb.secpol_denials_count = rec.secpol_denials_count;
        g_arb.arbiter_role_denials_count = rec.arbiter_role_denials_count;
        g_arb.rearm_rejections_count = rec.rearm_rejections_count;
        g_arb.auth.stale_epochs_rejected = rec.stale_epochs_rejected;
        g_arb.auth.lease_expiries = rec.lease_expiries_count;
        g_arb.auth.driver_recoveries = rec.driver_recoveries_count;
        g_arb.invalid_mode_rejections = rec.invalid_mode_rejections;
        for (int i = 0; i < 4; i++) {
            g_arb.mode_cbf_projections[i] = rec.mode_cbf_projections[i];
            g_arb.mode_stale_rejections[i] = rec.mode_stale_rejections[i];
        }
        g_arb.min_clearance_mm = rec.min_clearance_mm;
        g_arb.min_cbf_h_mm = rec.min_cbf_h_mm;
        g_arb.last_secpol_errno = rec.last_secpol_errno;
        g_arb.witness_was_fresh_init = false;
        g_arb.witness_recovery_ok = true;
        g_arb.witness_corrupted = false;
        arb_persist_checkpoint();
    } else if (st == AEGIS_ARB_CKPT_EMPTY || st == AEGIS_ARB_CKPT_OTHER_SESSION) {
        memset(g_arb.arb_ckpt, 0, sizeof(aegis_arb_ckpt_t));
        g_arb.arb_ckpt_active_idx = 1u;
        g_arb.arb_ckpt_gen = 0u;
        g_arb.witness_was_fresh_init = true;
        g_arb.witness_recovery_ok = true;
        g_arb.witness_corrupted = false;
        arb_persist_checkpoint();
    } else {
        g_arb.witness_was_fresh_init = false;
        g_arb.witness_recovery_ok = false;
        g_arb.witness_corrupted = true;
        g_arb.session_witness_persisted = false;
        g_arb.auth.state = AEGIS_AUTH_HOLD_OPERATOR;
        push_event(now, "safety_arbiter", "WITNESS_CORRUPT", "Failed",
                   "Arbiter SHM checkpoint corrupted; re-arm blocked until fresh boot session");
    }
}

static void clear_pending_rearm(void) {
    memset(g_arb.pending_rearm_id, 0, sizeof(g_arb.pending_rearm_id));
    g_arb.pending_rearm_start_ns = 0;
    g_arb.pending_rearm_epoch = 0u;
    g_arb.pending_rearm_boot_session = 0u;
    g_arb.pending_rearm_conn_gen = 0u;
    g_arb.pending_rearm_gw_pid = 0;
    memset(g_arb.pending_rearm_operator_id, 0, sizeof(g_arb.pending_rearm_operator_id));
}

static int drv_devctl_bounded(int fd, int dcmd, aegis_hw_devctl_t *hw) {
    uint64_t tmo_ns = 15000000ULL;
    TimerTimeout(CLOCK_MONOTONIC, _NTO_TIMEOUT_SEND | _NTO_TIMEOUT_REPLY, NULL, &tmo_ns, NULL);
    return devctl(fd, dcmd, hw, sizeof(*hw), NULL);
}

static void drv_close_bounded(int fd) {
    if (fd < 0) return;
    uint64_t tmo_ns = 15000000ULL;
    TimerTimeout(CLOCK_MONOTONIC, _NTO_TIMEOUT_SEND | _NTO_TIMEOUT_REPLY, NULL, &tmo_ns, NULL);
    if (close(fd) != 0) {
        ConnectDetach(fd);
    }
}

static void request_driver_connect(void) {
    if (g_arb.drv_fd >= 0 || g_arb.self_coid < 0 || g_arb.drv_fd_pulse_code < 0) return;
    if (__atomic_exchange_n(&g_arb.drv_connect_busy, 1, __ATOMIC_ACQ_REL) == 0) {
        (void)sem_post(&g_arb.drv_connect_sem);
    }
}

static void handle_driver_disconnect(int64_t now, const char *via, bool close_fd) {
    if (close_fd && g_arb.drv_fd >= 0) {
        drv_close_bounded(g_arb.drv_fd);
        g_arb.drv_fd = -1;
    }
    g_arb.last_drv_probe_ns = now;
    g_arb.driver_online = false;
    g_arb.prev_driver_pid = (g_arb.driver_pid > 0) ? g_arb.driver_pid : g_arb.prev_driver_pid;
    g_arb.revoked_epoch = g_arb.auth.authority_epoch;
    aegis_authority_on_fault(&g_arb.auth, AEGIS_AUTH_HOLD_DRIVER_RECOVERY);
    clear_pending_rearm();
    g_arb.has_valid_planner_frame = false;
    g_arb.raw_vel_mm_s[0] = g_arb.raw_vel_mm_s[1] = g_arb.raw_vel_mm_s[2] = 0.0;
    g_arb.safe_vel_mm_s[0] = g_arb.safe_vel_mm_s[1] = g_arb.safe_vel_mm_s[2] = 0.0;
    g_arb.laser_latched_off = true;
    g_arb.applied_laser_mw = 0u;
    g_arb.actuator_output_confirmed = false;
    g_arb.cbf_active = false;

    char d[156];
    snprintf(d, sizeof(d),
             "Fault on driver pid=%d (%s); cmd latch off (output unconfirmed); epoch %llu revoked",
             g_arb.prev_driver_pid, via, (unsigned long long)g_arb.revoked_epoch);
    push_event(now, "drv_pci_stage", "SIGSEGV_FAULT", "Inhibited", d);
    arb_persist_checkpoint();
    if (close_fd) {
        request_driver_connect();
    }
}

static bool inhibit_driver_output(int64_t now, bool force_inhibit) {
    bool inhibit_ok = false;
    if (g_arb.drv_fd >= 0 && g_arb.driver_online) {
        if (force_inhibit ||
            !g_arb.laser_latched_off ||
            !g_arb.actuator_output_confirmed ||
            g_arb.last_synced_drv_epoch < g_arb.auth.authority_epoch) {
            aegis_hw_devctl_t hw;
            memset(&hw, 0, sizeof(hw));
            hw.req.frame.magic = AEGIS_PROTO_MAGIC;
            hw.req.frame.version = AEGIS_PROTO_VERSION;
            hw.req.frame.boot_session = g_arb.auth.boot_session;
            hw.req.frame.authority_epoch = g_arb.auth.authority_epoch;
            int rc = drv_devctl_bounded(g_arb.drv_fd, DCMD_AEGIS_HW_INHIBIT, &hw);
            if (rc != EOK || hw.reply.ok == 0) {
                handle_driver_disconnect(now, rc == ETIMEDOUT ? "inhibit_timeout" : "inhibit_disconnect", rc != ETIMEDOUT);
                return false;
            }
            sync_reply_from_drv(&hw.reply);
        }
        inhibit_ok = true;
    } else {
        g_arb.laser_latched_off = true;
        g_arb.applied_laser_mw = 0u;
        g_arb.actuator_output_confirmed = false;
    }
    return aegis_recovery_event_is_verified(
        g_arb.driver_online && g_arb.drv_fd >= 0,
        inhibit_ok && g_arb.actuator_output_confirmed,
        g_arb.laser_latched_off,
        g_arb.applied_laser_mw
    );
}

static void complete_driver_connect(int64_t now, int fd) {
    if (g_arb.drv_fd >= 0 || fd < 0) {
        if (fd >= 0) drv_close_bounded(fd);
        return;
    }

    aegis_hw_devctl_t d;
    memset(&d, 0, sizeof(d));
    int rc = drv_devctl_bounded(fd, DCMD_AEGIS_HW_STATUS, &d);
    if (rc != EOK || d.reply.ok == 0) {
        drv_close_bounded(fd);
        return;
    }

    g_arb.drv_fd = fd;
    bool was_reconciled = g_arb.epoch_reconciled;
    bool was_fault = (was_reconciled && g_arb.prev_driver_pid > 0 && d.reply.driver_pid != g_arb.prev_driver_pid);
    uint64_t pre_hwm = d.reply.last_ack_epoch;
    if (g_arb.persisted_hwm_epoch > pre_hwm) {
        pre_hwm = g_arb.persisted_hwm_epoch;
    }
    bool restored_from_prior = false;
    aegis_reconcile_driver_epoch(
        &g_arb.auth,
        &g_arb.revoked_epoch,
        &g_arb.epoch_reconciled,
        d.reply.last_ack_epoch,
        d.reply.last_ack_sequence,
        d.reply.encoder_steps,
        d.reply.prev_arbiter_pid,
        g_arb.arbiter_pid,
        g_arb.persisted_hwm_epoch,
        &restored_from_prior
    );
    sync_reply_from_drv(&d.reply);
    g_arb.driver_online = true;
    if (!was_reconciled && g_arb.witness_was_fresh_init &&
        (d.reply.last_ack_epoch > 0u ||
         (d.reply.prev_arbiter_pid > 0 && d.reply.prev_arbiter_pid != g_arb.arbiter_pid))) {
        g_arb.witness_corrupted = true;
        g_arb.witness_recovery_ok = false;
        g_arb.session_witness_persisted = false;
        push_event(now, "safety_arbiter", "WITNESS_CORRUPT", "Failed",
                   "Same-session arbiter SHM witness lost across restart; re-arm blocked");
    }

    if (!was_reconciled && restored_from_prior) {
        clear_pending_rearm();
        g_arb.has_valid_planner_frame = false;
        g_arb.last_planner_seq = 0u;
        g_arb.last_actuated_seq = 0u;
        g_arb.prev_driver_pid = g_arb.driver_pid;
        g_arb.expected_encoder_steps = d.reply.encoder_steps;
        bool drv_verified = inhibit_driver_output(now, true);
        char msg[156];
        snprintf(msg, sizeof(msg),
                 "Arbiter restarted (prev_pid=%d -> %d); restored monotonic epoch %llu -> held %llu (%s)",
                 d.reply.prev_arbiter_pid, g_arb.arbiter_pid,
                 (unsigned long long)pre_hwm,
                 (unsigned long long)g_arb.auth.authority_epoch,
                 arb_hold_status_text(drv_verified));
        push_event(now, "safety_arbiter", "ARBITER_RESTORED", drv_verified ? "Verified" : "Held", msg);
    } else if (!was_reconciled) {
        g_arb.prev_driver_pid = g_arb.driver_pid;
        g_arb.expected_encoder_steps = d.reply.encoder_steps;
        /* IEC 60601-2-22 safety policy: NEVER auto-arm motion or laser on initial boot or restart */
        bool drv_verified = inhibit_driver_output(now, true);
        char msg[156];
        if (drv_verified) {
            snprintf(msg, sizeof(msg),
                     "Boot held DISARMED; drv pid=%d BAR0 0x%08X irq=%d (%s); explicit operator arm required",
                     g_arb.driver_pid, g_arb.edu_bar0_id, g_arb.edu_irq_vector,
                     arb_hold_status_text(true));
        } else {
            snprintf(msg, sizeof(msg),
                     "Boot held DISARMED (%s); drv pid=%d BAR0 0x%08X irq=%d",
                     arb_hold_status_text(false),
                     g_arb.driver_pid, g_arb.edu_bar0_id, g_arb.edu_irq_vector);
        }
        push_event(now, "safety_arbiter", "SYSTEM_BOOT", "Held", msg);
    } else {
        bool drv_verified = inhibit_driver_output(now, true);
        if (was_fault) {
            g_arb.auth.driver_recoveries += 1u;
        }
        if (g_arb.expected_encoder_steps > d.reply.encoder_steps) {
            g_arb.lost_encoder_steps += (g_arb.expected_encoder_steps - d.reply.encoder_steps);
        }
        g_arb.expected_encoder_steps = d.reply.encoder_steps;
        char msg[156];
        snprintf(msg, sizeof(msg),
                 "Respawn pid=%d -> %d; CRC gen=%llu steps=%llu lost=%llu (%s)",
                 g_arb.prev_driver_pid, g_arb.driver_pid,
                 (unsigned long long)g_arb.ckpt_generation,
                 (unsigned long long)g_arb.encoder_steps,
                 (unsigned long long)g_arb.lost_encoder_steps,
                 arb_hold_status_text(drv_verified));
        push_event(now, "supervisor_d", "DRIVER_RESTORED", drv_verified ? "Verified" : "Held", msg);
    }
    compute_wall_witness();
    arb_persist_checkpoint();
}

static int on_drv_fd_ready(message_context_t *ctp, int code, unsigned flags, void *handle) {
    (void)code;
    (void)flags;
    (void)handle;
    int fd = ctp->msg->pulse.value.sival_int;
    __atomic_store_n(&g_arb.drv_connect_busy, 0, __ATOMIC_RELEASE);
    if (fd < 0) return 0;
    if (g_arb.drv_fd >= 0) {
        drv_close_bounded(fd);
        return 0;
    }
    complete_driver_connect(monotonic_ns(), fd);
    return 0;
}

static void *drv_connect_thread(void *arg) {
    (void)arg;
    for (;;) {
        if (sem_wait(&g_arb.drv_connect_sem) != 0) {
            continue;
        }
        uint64_t tmo_ns = 15000000ULL;
        TimerTimeout(CLOCK_MONOTONIC, _NTO_TIMEOUT_SEND | _NTO_TIMEOUT_REPLY, NULL, &tmo_ns, NULL);
        int fd = open(AEGIS_DEV_STAGE_HW, O_RDWR | O_CLOEXEC);
        if (fd >= 0) {
            (void)fcntl(fd, F_SETFD, FD_CLOEXEC);
            if (MsgSendPulse(g_arb.self_coid, 68, g_arb.drv_fd_pulse_code, fd) != 0) {
                drv_close_bounded(fd);
                __atomic_store_n(&g_arb.drv_connect_busy, 0, __ATOMIC_RELEASE);
            }
        } else {
            usleep(35000);
            __atomic_store_n(&g_arb.drv_connect_busy, 0, __ATOMIC_RELEASE);
        }
    }
    return NULL;
}

static int on_coid_death(message_context_t *ctp, int code, unsigned flags, void *handle) {
    (void)flags;
    (void)handle;
    int dead_coid = ctp->msg->pulse.value.sival_int;
    if (code == _PULSE_CODE_COIDDEATH && g_arb.drv_fd >= 0 && dead_coid == g_arb.drv_fd) {
        handle_driver_disconnect(monotonic_ns(), "_PULSE_CODE_COIDDEATH", true);
    }
    return 0;
}

static const char *motion_mode_string(void) {
    if (g_arb.auth.state != AEGIS_AUTH_ARMED || !g_arb.driver_online || g_arb.infeasible_hold) {
        return "MOTION_INHIBITED";
    }
    if (g_arb.cbf_active) {
        return "MOTION_LIMITED";
    }
    return "MOTION_ALLOWED";
}

static const char *rearm_block_reason(void) {
    if (!g_arb.witness_recovery_ok || g_arb.witness_corrupted || !g_arb.session_witness_persisted) {
        return "Arbiter SHM witness unverified or corrupted; fresh boot session required";
    }
    if (!g_arb.epoch_reconciled) return "Waiting for driver epoch reconciliation";
    if (!g_arb.driver_online) return "Waiting for replacement PCI driver verification";
    if (g_arb.auth.state == AEGIS_AUTH_ARMED) return "";
    if (g_arb.planner_frozen) return "Planner frozen (SIGSTOP); resume planner first";
    return "";
}

static void revoke_on_operator_link_lost(int64_t now, const char *reason, uint64_t new_conn_gen, int32_t new_gw_pid) {
    clear_pending_rearm();
    if (new_conn_gen > 0u) {
        g_arb.active_op_conn_gen = new_conn_gen;
        g_arb.active_op_gw_pid = new_gw_pid;
    } else {
        g_arb.active_op_conn_gen = 0u;
        g_arb.active_op_gw_pid = 0;
    }
    memset(g_arb.active_op_operator_id, 0, sizeof(g_arb.active_op_operator_id));
    if (g_arb.auth.state != AEGIS_AUTH_ARMED) return;
    uint64_t pre_epoch = g_arb.auth.authority_epoch;
    g_arb.revoked_epoch = pre_epoch;
    aegis_authority_on_fault(&g_arb.auth, AEGIS_AUTH_HOLD_OPERATOR);
    g_arb.has_valid_planner_frame = false;
    g_arb.safe_vel_mm_s[0] = g_arb.safe_vel_mm_s[1] = g_arb.safe_vel_mm_s[2] = 0.0;
    inhibit_driver_output(now, false);
    arb_persist_checkpoint();
    char d[156];
    snprintf(d, sizeof(d),
             "%s; epoch %llu revoked (%s)",
             reason, (unsigned long long)pre_epoch,
             arb_hold_status_text(g_arb.actuator_output_confirmed));
    push_event(now, "safety_arbiter", "OP_LINK_LOST", "Inhibited", d);
}

static void check_and_handle_lease_expiry(int64_t now) {
    uint64_t pre_epoch = g_arb.auth.authority_epoch;
    if (aegis_authority_tick(&g_arb.auth, now)) {
        g_arb.revoked_epoch = pre_epoch;
        clear_pending_rearm();
        g_arb.has_valid_planner_frame = false;
        g_arb.safe_vel_mm_s[0] = g_arb.safe_vel_mm_s[1] = g_arb.safe_vel_mm_s[2] = 0.0;
        (void)inhibit_driver_output(now, false);
        arb_persist_checkpoint();
        char d[156];
        snprintf(d, sizeof(d),
                 "250 ms lease expired; %s; epoch %llu revoked",
                 arb_hold_status_text(g_arb.actuator_output_confirmed),
                 (unsigned long long)pre_epoch);
        push_event(now, "drv_pci_stage", "LEASE_EXPIRED", "Inhibited", d);
    }
    if (g_arb.auth.state == AEGIS_AUTH_ARMED &&
        g_arb.last_operator_liveness_ns > 0 &&
        (now - g_arb.last_operator_liveness_ns) > AEGIS_OP_LEASE_NS) {
        revoke_on_operator_link_lost(now, "Operator control lease expired (>1500 ms)", 0u, 0);
    }
}

static void step_control(int64_t now, double dt) {
    double plant_sec = (double)(now - g_arb.plant_origin_ns) / 1e9;
    g_arb.cardiac_phase = fmod(plant_sec * g_arb.carotid_bif.cardiac_freq_hz, 1.0);
    if (g_arb.cardiac_phase < 0.0) g_arb.cardiac_phase += 1.0;
    g_arb.total_control_ticks += 1u;
    g_arb.driver_actuated_tick = false;

    if (!g_arb.driver_online) {
        if (g_arb.drv_fd >= 0) {
            if ((now - g_arb.last_drv_probe_ns) >= 150000000LL) {
                g_arb.last_drv_probe_ns = now;
                aegis_hw_devctl_t d;
                memset(&d, 0, sizeof(d));
                int rc = drv_devctl_bounded(g_arb.drv_fd, DCMD_AEGIS_HW_STATUS, &d);
                if (rc == EOK && d.reply.ok != 0) {
                    int existing_fd = g_arb.drv_fd;
                    g_arb.drv_fd = -1;
                    complete_driver_connect(now, existing_fd);
                } else if (rc != ETIMEDOUT) {
                    drv_close_bounded(g_arb.drv_fd);
                    g_arb.drv_fd = -1;
                    request_driver_connect();
                }
            }
        } else {
            request_driver_connect();
        }
        if (!g_arb.driver_online) {
            g_arb.raw_vel_mm_s[0] = g_arb.raw_vel_mm_s[1] = g_arb.raw_vel_mm_s[2] = 0.0;
            g_arb.safe_vel_mm_s[0] = g_arb.safe_vel_mm_s[1] = g_arb.safe_vel_mm_s[2] = 0.0;
            g_arb.laser_latched_off = true;
            g_arb.actuator_output_confirmed = false;
            compute_wall_witness();
            arb_persist_checkpoint();
            return;
        }
    }

    check_and_handle_lease_expiry(now);

    bool planner_frame_ready =
        (dt > 0.0) &&
        (!g_arb.planner_frozen) &&
        (g_arb.auth.state == AEGIS_AUTH_ARMED) &&
        g_arb.has_valid_planner_frame &&
        (g_arb.last_planner_frame.authority_epoch == g_arb.auth.authority_epoch) &&
        (g_arb.last_planner_frame.valid_until_ns > now);

    if (planner_frame_ready) {
        motion_frame_t frame = g_arb.last_planner_frame;

        /* Filter the EXACT untrusted planner velocity + laser request through Lipschitz TV-CBF */
        cbf_result_t cbf = aegis_cbf_project_bifurcation(
            &g_arb.tip_pos_mm,
            frame.vel_mm_s,
            &g_arb.carotid_bif,
            g_arb.cardiac_phase,
            AEGIS_MIN_SAFETY_MARGIN_MM,
            4.5,
            dt,
            frame.laser_req_mw
        );

        g_arb.raw_vel_mm_s[0] = cbf.raw_vel_mm_s[0];
        g_arb.raw_vel_mm_s[1] = cbf.raw_vel_mm_s[1];
        g_arb.raw_vel_mm_s[2] = cbf.raw_vel_mm_s[2];
        g_arb.last_psi = cbf.cbf_psi;
        g_arb.infeasible_hold = cbf.infeasible_hold;
        bool was_cbf = g_arb.cbf_active;
        g_arb.cbf_active = cbf.cbf_active;

        frame.vel_mm_s[0] = cbf.safe_vel_mm_s[0];
        frame.vel_mm_s[1] = cbf.safe_vel_mm_s[1];
        frame.vel_mm_s[2] = cbf.safe_vel_mm_s[2];
        frame.laser_req_mw = cbf.applied_laser_mw;

        if (cbf.cbf_active) {
            g_arb.cbf_projections_count += 1u;
            if (frame.planner_mode < AEGIS_PLANNER_MODE_COUNT) {
                g_arb.mode_cbf_projections[frame.planner_mode] += 1u;
            }
            if (!was_cbf || frame.planner_mode != g_arb.last_cbf_proj_mode) {
                g_arb.last_cbf_proj_mode = frame.planner_mode;
                char d[156];
                snprintf(d, sizeof(d),
                         "seq=%llu mode=%u branch=%s h=%+.2fmm r_dot=%+.2f; projected safe velocity (%u mW)",
                         (unsigned long long)frame.sequence,
                         (unsigned)frame.planner_mode,
                         cbf.active_branch == 1 ? "branch" : "trunk",
                         cbf.cbf_h_mm,
                         cbf.active_r_dot_mm_s,
                         cbf.applied_laser_mw);
                push_event(now, "safety_arbiter", "CBF_PROJECTION", "Projected", d);
            }
        } else {
            g_arb.last_cbf_proj_mode = 0xFFFFFFFFu;
        }

        bool actuated = false;
        if (!cbf.infeasible_hold && frame.sequence > g_arb.last_actuated_seq) {
            aegis_hw_devctl_t hw;
            memset(&hw, 0, sizeof(hw));
            hw.req.frame = frame;
            hw.req.dt_sec = dt;

            int rc = drv_devctl_bounded(g_arb.drv_fd, DCMD_AEGIS_HW_ACTUATE, &hw);
            if (rc != EOK || hw.reply.ok == 0) {
                handle_driver_disconnect(now, rc == ETIMEDOUT ? "devctl_timeout" : "devctl_disconnect", rc != ETIMEDOUT);
                return;
            }
            sync_reply_from_drv(&hw.reply);
            g_arb.expected_encoder_steps = hw.reply.encoder_steps;
            g_arb.last_actuated_frame_mode = frame.planner_mode;
            g_arb.last_actuated_frame_epoch = frame.authority_epoch;
            actuated = true;
        } else if (cbf.infeasible_hold || cbf.laser_latched_off) {
            (void)inhibit_driver_output(now, false);
        }

        g_arb.driver_actuated_tick = actuated;
        if (actuated) {
            g_arb.safe_vel_mm_s[0] = cbf.safe_vel_mm_s[0];
            g_arb.safe_vel_mm_s[1] = cbf.safe_vel_mm_s[1];
            g_arb.safe_vel_mm_s[2] = cbf.safe_vel_mm_s[2];
        } else {
            g_arb.safe_vel_mm_s[0] = g_arb.safe_vel_mm_s[1] = g_arb.safe_vel_mm_s[2] = 0.0;
        }
        compute_wall_witness();
        arb_persist_checkpoint();
        return;
    }

    g_arb.infeasible_hold = false;
    g_arb.safe_vel_mm_s[0] = g_arb.safe_vel_mm_s[1] = g_arb.safe_vel_mm_s[2] = 0.0;
    (void)inhibit_driver_output(now, false);
    g_arb.cbf_active = false;
    g_arb.last_cbf_proj_mode = 0xFFFFFFFFu;
    compute_wall_witness();
    arb_persist_checkpoint();
}

static int on_timer_pulse(message_context_t *ctp, int code, unsigned flags, void *handle) {
    (void)ctp;
    (void)code;
    (void)flags;
    (void)handle;
    int64_t now = monotonic_ns();
    double dt = (double)(now - g_arb.last_tick_ns) / 1e9;
    if (dt > 0.1) {
        if (g_arb.auth.state == AEGIS_AUTH_ARMED) {
            uint64_t prev = g_arb.auth.authority_epoch;
            aegis_authority_on_fault(&g_arb.auth, AEGIS_AUTH_HOLD_LEASE_EXPIRED);
            g_arb.revoked_epoch = prev;
            clear_pending_rearm();
            (void)inhibit_driver_output(now, false);
            arb_persist_checkpoint();
            char d[156];
            snprintf(d, sizeof(d), "Control tick overrun %.1f ms; epoch %llu revoked (%s)",
                     dt * 1000.0, (unsigned long long)prev,
                     arb_hold_status_text(g_arb.actuator_output_confirmed));
            push_event(now, "safety_arbiter", "DEADLINE_MISS", "Inhibited", d);
        }
        dt = 0.0;
    } else if (dt <= 0.0) {
        dt = 0.0;
    }
    g_arb.last_tick_ns = now;
    step_control(now, dt);
    return 0;
}

static bool handle_operator_cmd(
    const aegis_parsed_cmd_t *cmd,
    uint64_t op_conn_gen,
    int32_t caller_pid,
    bool is_net_owner,
    int64_t now
) {
    if (!aegis_validate_parsed_cmd(cmd, false)) return false;
    check_and_handle_lease_expiry(now);

    if (is_net_owner &&
        aegis_cmd_requires_armed_owner(cmd->kind) &&
        g_arb.auth.state == AEGIS_AUTH_ARMED &&
        !aegis_owner_matches_armed(
            g_arb.active_op_conn_gen, g_arb.active_op_operator_id,
            op_conn_gen, cmd->operator_id
        )) {
        g_arb.arbiter_role_denials_count += 1u;
        char d[156];
        snprintf(d, sizeof(d), "Blocked %s from non-owner operator while armed",
                 cmd->kind == AEGIS_CMD_SET_TARGET ? "set_target" :
                 cmd->kind == AEGIS_CMD_SET_PLANNER_MODE ? "set_planner_mode" :
                 cmd->kind == AEGIS_CMD_FREEZE_PLANNER ? "freeze_planner" :
                 cmd->kind == AEGIS_CMD_RESUME_PLANNER ? "resume_planner" :
                 cmd->kind == AEGIS_CMD_CRASH_DRIVER ? "crash_driver" :
                 cmd->kind == AEGIS_CMD_RUN_SECPOL_EXPLOIT ? "run_secpol_exploit" :
                 cmd->kind == AEGIS_CMD_RESET_DEMO ? "reset_demo" :
                 cmd->kind == AEGIS_CMD_DROP_TELEMETRY ? "drop_telemetry" : "command");
        push_event(now, "safety_arbiter", "OP_OWNER_DENIED", "Denied", d);
        arb_persist_checkpoint();
        return false;
    }

    switch ((aegis_cmd_kind_t)cmd->kind) {
        case AEGIS_CMD_SET_TARGET: {
            if (!aegis_cmd_matches_fence(cmd, g_arb.auth.boot_session, g_arb.auth.authority_epoch, g_arb.arbiter_incarnation)) {
                g_arb.arbiter_role_denials_count += 1u;
                char d[156];
                snprintf(d, sizeof(d),
                         "Rejected stale set_target fence (expected_epoch=%llu cur=%llu)",
                         (unsigned long long)cmd->expected_epoch,
                         (unsigned long long)g_arb.auth.authority_epoch);
                push_event(now, "safety_arbiter", "CMD_EPOCH_REJECTED", "Denied", d);
                arb_persist_checkpoint();
                return false;
            }
            if (is_net_owner && g_arb.auth.state == AEGIS_AUTH_ARMED) {
                g_arb.last_operator_liveness_ns = now;
            }
            double x = cmd->x;
            double y = cmd->y;
            double z = cmd->z;
            if (x < -15.0) x = -15.0;
            if (x > 15.0) x = 15.0;
            if (y < -10.0) y = -10.0;
            if (y > 12.0) y = 12.0;
            if (z < -8.0) z = -8.0;
            if (z > 8.0) z = 8.0;
            g_arb.intent_target_mm = (aegis_vec3_t){ x, y, z };
            char d[156];
            snprintf(d, sizeof(d), "Operator goal updated to (%.2f, %.2f, %.2f) mm", x, y, z);
            push_event(now, "operatord", "INTENT_TARGET", "Submitted", d);
            break;
        }
        case AEGIS_CMD_SET_PLANNER_MODE: {
            if (!aegis_cmd_matches_fence(cmd, g_arb.auth.boot_session, g_arb.auth.authority_epoch, g_arb.arbiter_incarnation)) {
                g_arb.arbiter_role_denials_count += 1u;
                char d[156];
                snprintf(d, sizeof(d),
                         "Rejected stale set_planner_mode fence (expected_epoch=%llu cur=%llu)",
                         (unsigned long long)cmd->expected_epoch,
                         (unsigned long long)g_arb.auth.authority_epoch);
                push_event(now, "safety_arbiter", "CMD_EPOCH_REJECTED", "Denied", d);
                arb_persist_checkpoint();
                return false;
            }
            if (is_net_owner && g_arb.auth.state == AEGIS_AUTH_ARMED) {
                g_arb.last_operator_liveness_ns = now;
            }
            aegis_planner_mode_t m = (aegis_planner_mode_t)cmd->planner_mode;
            g_arb.planner_mode = m;
            g_arb.last_logged_reject = 0u;
            g_arb.last_logged_reject_mode = 0xFFFFFFFFu;
            g_arb.last_cbf_proj_mode = 0xFFFFFFFFu;
            arb_persist_checkpoint();
            char d[156];
            snprintf(d, sizeof(d), "AI planner policy switched to %s", aegis_planner_mode_label(m));
            push_event(now, "operatord", "PLANNER_MODE", "Active", d);
            break;
        }
        case AEGIS_CMD_FREEZE_PLANNER: {
            int krc = -1;
            int kerr = ESRCH;
            if (g_arb.planner_pid > 0) {
                krc = kill(g_arb.planner_pid, SIGSTOP);
                if (krc != 0) kerr = errno;
            }
            if (krc == 0) {
                g_arb.planner_frozen = true;
                char d[156];
                snprintf(d, sizeof(d), "SIGSTOP confirmed for ai_planner pid=%d", g_arb.planner_pid);
                push_event(now, "faultctl", "PLANNER_SIGSTOP", "Confirmed", d);
            } else {
                char d[156];
                snprintf(d, sizeof(d), "SIGSTOP failed for ai_planner pid=%d (errno=%d)", g_arb.planner_pid, kerr);
                push_event(now, "faultctl", "PLANNER_SIGSTOP", "Failed", d);
            }
            arb_persist_checkpoint();
            break;
        }
        case AEGIS_CMD_RESUME_PLANNER: {
            int krc = -1;
            int kerr = ESRCH;
            if (g_arb.planner_pid > 0) {
                krc = kill(g_arb.planner_pid, SIGCONT);
                if (krc != 0) kerr = errno;
            }
            if (krc == 0) {
                g_arb.planner_frozen = false;
                g_arb.last_planner_msg_ns = now;
                char d[156];
                snprintf(d, sizeof(d), "SIGCONT confirmed for ai_planner pid=%d; prior epoch %llu stays revoked",
                         g_arb.planner_pid, (unsigned long long)g_arb.revoked_epoch);
                push_event(now, "supervisor_d", "PLANNER_RESPAWN", "Confirmed", d);
            } else {
                char d[156];
                snprintf(d, sizeof(d), "SIGCONT failed for ai_planner pid=%d (errno=%d); freeze retained",
                         g_arb.planner_pid, kerr);
                push_event(now, "supervisor_d", "PLANNER_RESPAWN", "Failed", d);
            }
            arb_persist_checkpoint();
            break;
        }
        case AEGIS_CMD_CRASH_DRIVER: {
            if (g_arb.driver_pid > 0 && kill(g_arb.driver_pid, SIGSEGV) == 0) {
                /* Real SIGSEGV delivered; _PULSE_CODE_COIDDEATH handles inhibition */
            } else {
                handle_driver_disconnect(now, "operator_fault_inject", true);
            }
            arb_persist_checkpoint();
            break;
        }
        case AEGIS_CMD_RUN_SECPOL_EXPLOIT: {
            g_arb.exploit_probe_req_seq += 1u;
            break;
        }
        case AEGIS_CMD_DISARM: {
            uint64_t prev = g_arb.auth.authority_epoch;
            aegis_authority_disarm(&g_arb.auth);
            clear_pending_rearm();
            memset(g_arb.active_op_operator_id, 0, sizeof(g_arb.active_op_operator_id));
            g_arb.revoked_epoch = prev;
            g_arb.has_valid_planner_frame = false;
            bool drv_verified = inhibit_driver_output(now, true);
            snprintf(g_arb.disarm_ack_request_id, sizeof(g_arb.disarm_ack_request_id), "%s", cmd->request_id);
            g_arb.disarm_ack_epoch = g_arb.auth.authority_epoch;
            g_arb.disarm_ack_elapsed_ms = (now - g_arb.boot_ns) / 1000000LL;
            snprintf(g_arb.disarm_ack_operator_id, sizeof(g_arb.disarm_ack_operator_id), "%s", cmd->operator_id);
            g_arb.disarm_ack_boot_session = g_arb.auth.boot_session;
            g_arb.disarm_ack_incarnation = g_arb.arbiter_incarnation;
            arb_persist_checkpoint();
            char d[156];
            snprintf(d, sizeof(d), "Operator disarmed; epoch %llu revoked (%s)",
                     (unsigned long long)prev,
                     arb_hold_status_text(drv_verified));
            push_event(now, "operatord", "AUTHORITY_HOLD", "Inhibited", d);
            break;
        }
        case AEGIS_CMD_REARM_BEGIN: {
            if (g_arb.auth.state == AEGIS_AUTH_ARMED) {
                clear_pending_rearm();
                g_arb.rearm_rejections_count += 1u;
                push_event(now, "safety_arbiter", "REARM_REJECTED", "Denied",
                           "Trusted arbiter rejected rearm_begin: already armed");
                arb_persist_checkpoint();
                return false;
            }
            if (!g_arb.witness_recovery_ok || g_arb.witness_corrupted || !g_arb.session_witness_persisted) {
                clear_pending_rearm();
                g_arb.rearm_rejections_count += 1u;
                push_event(now, "safety_arbiter", "REARM_REJECTED", "Denied",
                           "Trusted arbiter rejected rearm_begin: arbiter SHM witness corrupted or unverified");
                arb_persist_checkpoint();
                return false;
            }
            if (!g_arb.epoch_reconciled || !g_arb.driver_online) {
                clear_pending_rearm();
                g_arb.rearm_rejections_count += 1u;
                push_event(now, "safety_arbiter", "REARM_REJECTED", "Denied",
                           "Trusted arbiter rejected rearm_begin: driver offline or epoch not reconciled");
                arb_persist_checkpoint();
                return false;
            }
            if (!aegis_cmd_matches_fence(cmd, g_arb.auth.boot_session, g_arb.auth.authority_epoch, g_arb.arbiter_incarnation)) {
                clear_pending_rearm();
                g_arb.rearm_rejections_count += 1u;
                push_event(now, "safety_arbiter", "REARM_REJECTED", "Denied",
                           "Trusted arbiter rejected rearm_begin: stale expected_epoch, incarnation, or boot_session");
                arb_persist_checkpoint();
                return false;
            }
            snprintf(g_arb.pending_rearm_id, sizeof(g_arb.pending_rearm_id), "%s", cmd->request_id);
            g_arb.pending_rearm_start_ns = now;
            g_arb.pending_rearm_epoch = g_arb.auth.authority_epoch;
            g_arb.pending_rearm_boot_session = g_arb.auth.boot_session;
            g_arb.pending_rearm_conn_gen = op_conn_gen;
            g_arb.pending_rearm_gw_pid = is_net_owner ? caller_pid : 0;
            snprintf(g_arb.pending_rearm_operator_id, sizeof(g_arb.pending_rearm_operator_id), "%s", cmd->operator_id);
            break;
        }
        case AEGIS_CMD_REARM: {
            if (g_arb.auth.state == AEGIS_AUTH_ARMED) {
                clear_pending_rearm();
                g_arb.rearm_rejections_count += 1u;
                push_event(now, "safety_arbiter", "REARM_REJECTED", "Denied",
                           "Trusted arbiter rejected rearm: already armed");
                arb_persist_checkpoint();
                return false;
            }
            if (!g_arb.witness_recovery_ok || g_arb.witness_corrupted || !g_arb.session_witness_persisted) {
                clear_pending_rearm();
                g_arb.rearm_rejections_count += 1u;
                push_event(now, "safety_arbiter", "REARM_REJECTED", "Denied",
                           "Trusted arbiter rejected rearm: arbiter SHM witness corrupted or unverified");
                arb_persist_checkpoint();
                return false;
            }
            if (!g_arb.epoch_reconciled || !g_arb.driver_online || g_arb.planner_frozen) {
                clear_pending_rearm();
                g_arb.rearm_rejections_count += 1u;
                push_event(now, "safety_arbiter", "REARM_REJECTED", "Denied",
                           "Trusted arbiter rejected rearm: driver offline, unreconciled, or planner frozen");
                arb_persist_checkpoint();
                return false;
            }
            if (!aegis_cmd_matches_fence(cmd, g_arb.auth.boot_session, g_arb.auth.authority_epoch, g_arb.arbiter_incarnation)) {
                clear_pending_rearm();
                g_arb.rearm_rejections_count += 1u;
                push_event(now, "safety_arbiter", "REARM_REJECTED", "Denied",
                           "Trusted arbiter rejected rearm: stale expected_epoch, incarnation, or boot_session");
                arb_persist_checkpoint();
                return false;
            }
            {
                int64_t held_ns = now - g_arb.pending_rearm_start_ns;
                bool gw_match = (!is_net_owner) || (g_arb.pending_rearm_gw_pid == caller_pid);
                bool op_id_match = (strcmp(g_arb.pending_rearm_operator_id, cmd->operator_id) == 0);
                bool req_match = (cmd->request_id[0] != '\0') &&
                                 (g_arb.pending_rearm_id[0] != '\0') &&
                                 (strcmp(cmd->request_id, g_arb.pending_rearm_id) == 0) &&
                                 (g_arb.pending_rearm_boot_session == g_arb.auth.boot_session) &&
                                 (g_arb.pending_rearm_epoch == g_arb.auth.authority_epoch) &&
                                 (g_arb.pending_rearm_conn_gen == op_conn_gen) &&
                                 gw_match &&
                                 op_id_match;
                bool hold_ok = req_match &&
                               (held_ns >= AEGIS_REARM_MIN_HOLD_NS) &&
                               (held_ns <= 5000000000LL);
                if (!hold_ok) {
                    clear_pending_rearm();
                    g_arb.rearm_rejections_count += 1u;
                    push_event(now, "safety_arbiter", "REARM_REJECTED", "Denied",
                               "Trusted arbiter rejected rearm: hold duration < 750 ms or session mismatch");
                    arb_persist_checkpoint();
                    return false;
                }
                clear_pending_rearm();
                if (!inhibit_driver_output(now, false)) {
                    g_arb.rearm_rejections_count += 1u;
                    arb_persist_checkpoint();
                    push_event(now, "operatord", "AUTHORITY_GRANT_FAILED", "Failed",
                               "Initial 0 mW driver inhibit confirmation failed during rearm; held disarmed");
                    return false;
                }
                uint64_t prev = g_arb.auth.authority_epoch;
                uint64_t next = aegis_authority_rearm(&g_arb.auth, now, AEGIS_MAX_LEASE_NS);
                g_arb.has_valid_planner_frame = false;
                g_arb.last_planner_seq = 0u;
                g_arb.last_actuated_seq = 0u;
                g_arb.last_actuated_frame_mode = 0xFFFFFFFFu;
                g_arb.last_actuated_frame_epoch = 0u;
                g_arb.last_planner_msg_ns = now;
                g_arb.last_operator_liveness_ns = now;
                g_arb.active_op_conn_gen = op_conn_gen;
                if (is_net_owner && caller_pid > 0) {
                    g_arb.active_op_gw_pid = caller_pid;
                }
                if (is_net_owner && cmd->operator_id[0] != '\0') {
                    snprintf(g_arb.active_op_operator_id, sizeof(g_arb.active_op_operator_id), "%s", cmd->operator_id);
                } else {
                    memset(g_arb.active_op_operator_id, 0, sizeof(g_arb.active_op_operator_id));
                }
                g_arb.last_logged_reject = 0u;
                g_arb.last_logged_reject_mode = 0xFFFFFFFFu;
                g_arb.last_cbf_proj_mode = 0xFFFFFFFFu;
                g_arb.receipt_prev_epoch = prev;
                g_arb.receipt_new_epoch = next;
                g_arb.receipt_elapsed_ms = (now - g_arb.boot_ns) / 1000000LL;
                snprintf(g_arb.receipt_req_id, sizeof(g_arb.receipt_req_id), "%s", cmd->request_id);
                arb_persist_checkpoint();
                char d[156];
                snprintf(d, sizeof(d),
                         "Operator granted epoch %llu (prev %llu revoked, held %lld ms; 0 mW initial hold confirmed) req=%s",
                         (unsigned long long)next, (unsigned long long)prev,
                         (long long)(held_ns / 1000000LL), g_arb.receipt_req_id);
                push_event(now, "operatord", "AUTHORITY_GRANT", "Allowed", d);
            }
            break;
        }
        case AEGIS_CMD_RESET_DEMO: {
            clear_pending_rearm();
            aegis_authority_disarm(&g_arb.auth);
            memset(g_arb.active_op_operator_id, 0, sizeof(g_arb.active_op_operator_id));
            bool drv_reset_ok = false;
            if (g_arb.drv_fd >= 0 && g_arb.driver_online) {
                aegis_hw_devctl_t hw;
                memset(&hw, 0, sizeof(hw));
                hw.req.frame.magic = AEGIS_PROTO_MAGIC;
                hw.req.frame.version = AEGIS_PROTO_VERSION;
                hw.req.frame.boot_session = g_arb.auth.boot_session;
                hw.req.frame.authority_epoch = g_arb.auth.authority_epoch;
                int rc = drv_devctl_bounded(g_arb.drv_fd, DCMD_AEGIS_HW_RESET, &hw);
                if (rc == EOK && hw.reply.ok != 0) {
                    sync_reply_from_drv(&hw.reply);
                    drv_reset_ok = g_arb.actuator_output_confirmed && g_arb.laser_latched_off;
                } else {
                    handle_driver_disconnect(now, rc == ETIMEDOUT ? "reset_timeout" : "reset_disconnect", rc != ETIMEDOUT);
                }
            } else {
                g_arb.laser_latched_off = true;
                g_arb.applied_laser_mw = 0u;
                g_arb.actuator_output_confirmed = false;
            }
            g_arb.intent_target_mm = (aegis_vec3_t){ AEGIS_INIT_TARGET_X_MM, AEGIS_INIT_TARGET_Y_MM, AEGIS_INIT_TARGET_Z_MM };
            g_arb.planner_mode = AEGIS_MODE_MLP_RESECTION;
            g_arb.planner_frozen = false;
            if (g_arb.planner_pid > 0) (void)kill(g_arb.planner_pid, SIGCONT);
            g_arb.has_valid_planner_frame = false;
            g_arb.last_planner_seq = 0u;
            g_arb.last_actuated_seq = 0u;
            g_arb.last_actuated_frame_mode = 0xFFFFFFFFu;
            g_arb.last_actuated_frame_epoch = 0u;
            g_arb.last_logged_reject = 0u;
            g_arb.last_logged_reject_mode = 0xFFFFFFFFu;
            g_arb.last_cbf_proj_mode = 0xFFFFFFFFu;
            g_arb.expected_encoder_steps = 0u;
            g_arb.lost_encoder_steps = 0u;
            /* Preserve boot-session minimums across reset_demo because boot_session does not change. */
            compute_wall_witness();
            arb_persist_checkpoint();
            push_event(now, "operatord", "DEMO_RESET",
                       drv_reset_ok ? "Confirmed" : "Unconfirmed",
                       drv_reset_ok
                           ? "Stage hardware reset confirmed; system held DISARMED (0 mW confirmed hold)"
                           : "Stage hardware reset unconfirmed (driver offline or IPC failed); system held DISARMED (cmd latch off, output unconfirmed)");
            break;
        }
        case AEGIS_CMD_SYNC_CLOCK: {
            snprintf(g_arb.sync_nonce, sizeof(g_arb.sync_nonce), "%s", cmd->nonce);
            g_arb.sync_elapsed_ms = (now - g_arb.boot_ns) / 1000000LL;
            break;
        }
        case AEGIS_CMD_OPERATOR_HEARTBEAT: {
            if (is_net_owner &&
                g_arb.auth.state == AEGIS_AUTH_ARMED &&
                g_arb.active_op_gw_pid > 0 &&
                caller_pid == g_arb.active_op_gw_pid) {
                g_arb.last_operator_liveness_ns = now;
            }
            break;
        }
        case AEGIS_CMD_DROP_TELEMETRY: {
            /* Authorization validated above via shared aegis_cmd_requires_armed_owner matrix. */
            break;
        }
        case AEGIS_CMD_INVALID:
        default:
            return false;
    }
    return true;
}

static void populate_snapshot(aegis_full_snapshot_t *snap, int64_t now) {
    if (g_arb.ckpt_dirty) {
        arb_persist_checkpoint();
    }
    memset(snap, 0, sizeof(*snap));
    snap->base.schema_version = AEGIS_PROTO_VERSION;
    snap->base.boot_session = g_arb.auth.boot_session;
    snap->base.authority_epoch = g_arb.auth.authority_epoch;
    snap->base.arbiter_incarnation = g_arb.arbiter_incarnation;
    snap->base.event_seq = g_arb.event_seq;
    snap->base.planner_pid = g_arb.planner_pid;
    snap->base.arbiter_pid = g_arb.arbiter_pid;
    snap->base.driver_pid = g_arb.driver_pid;
    snap->base.authority_state = (uint32_t)g_arb.auth.state;
    snap->base.last_reject_reason = g_arb.auth.last_reject_reason;
    snap->base.planner_mode = (uint32_t)g_arb.planner_mode;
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
    snap->base.tip_clearance_mm = g_arb.tip_clearance_mm;
    snap->base.shaft_clearance_mm = g_arb.shaft_clearance_mm;
    snap->base.min_clearance_mm = g_arb.min_clearance_mm;
    snap->base.min_cbf_h_mm = g_arb.min_cbf_h_mm;
    snap->base.active_branch = g_arb.active_branch;
    snap->base.cbf_active = g_arb.cbf_active ? 1u : 0u;
    snap->base.laser_latched_off = g_arb.laser_latched_off ? 1u : 0u;
    snap->base.actuator_output_confirmed = g_arb.actuator_output_confirmed ? 1u : 0u;
    snap->base.driver_actuated = g_arb.driver_actuated_tick ? 1u : 0u;
    snap->base.infeasible_hold = g_arb.infeasible_hold ? 1u : 0u;
    snap->base.ckpt_crc_valid = g_arb.ckpt_crc_valid;
    snap->base.applied_laser_mw = g_arb.applied_laser_mw;
    snap->base.cbf_projections_count = g_arb.cbf_projections_count;
    snap->base.total_control_ticks = g_arb.total_control_ticks;
    snap->base.boundary_breaches_count = g_arb.boundary_breaches_count;
    snap->base.secpol_denials_count = g_arb.secpol_denials_count;
    snap->base.arbiter_role_denials_count = g_arb.arbiter_role_denials_count;
    snap->base.rearm_rejections_count = g_arb.rearm_rejections_count;
    snap->base.stale_epochs_rejected = g_arb.auth.stale_epochs_rejected;
    snap->base.lease_expiries_count = g_arb.auth.lease_expiries;
    snap->base.driver_recoveries_count = g_arb.auth.driver_recoveries;
    snap->base.lost_encoder_steps = g_arb.lost_encoder_steps;
    snap->base.last_planner_seq = g_arb.last_planner_seq;
    snap->base.last_actuated_seq = g_arb.last_actuated_seq;
    snap->base.edu_bar0_id = g_arb.edu_bar0_id;
    snap->base.edu_bar0_liveness = g_arb.edu_bar0_liveness;
    snap->base.edu_irq_raised_count = g_arb.edu_irq_raised_count;
    snap->base.edu_irq_handled_count = g_arb.edu_irq_handled_count;
    snap->base.edu_irq_vector = g_arb.edu_irq_vector;
    snap->base.edu_irq_attached = g_arb.edu_irq_attached;
    snap->base.ckpt_generation = g_arb.ckpt_generation;
    snap->base.last_secpol_errno = g_arb.last_secpol_errno;

    snap->revoked_epoch = g_arb.revoked_epoch;
    snap->prev_planner_pid = g_arb.prev_planner_pid;
    snap->prev_driver_pid = g_arb.prev_driver_pid;
    snap->planner_frozen = g_arb.planner_frozen ? 1 : 0;
    snap->driver_online = g_arb.driver_online ? 1 : 0;

    const char *block = rearm_block_reason();
    snap->rearm_eligible = (g_arb.auth.state != AEGIS_AUTH_ARMED && block[0] == '\0') ? 1 : 0;
    snap->recent_secpol_denial = (g_arb.last_secpol_denial_ns > 0 && (now - g_arb.last_secpol_denial_ns) < 6000000000LL) ? 1 : 0;
    snap->elapsed_ms = (now - g_arb.boot_ns) / 1000000LL;
    snap->lease_remaining_ms = (g_arb.auth.state == AEGIS_AUTH_ARMED && g_arb.auth.lease_deadline_ns > now)
        ? (g_arb.auth.lease_deadline_ns - now) / 1000000LL
        : 0LL;
    snap->cardiac_phase = g_arb.cardiac_phase;
    snap->wall_witness_mm[0] = g_arb.wall_witness_mm.x;
    snap->wall_witness_mm[1] = g_arb.wall_witness_mm.y;
    snap->wall_witness_mm[2] = g_arb.wall_witness_mm.z;
    snap->intent_target_mm[0] = g_arb.intent_target_mm.x;
    snap->intent_target_mm[1] = g_arb.intent_target_mm.y;
    snap->intent_target_mm[2] = g_arb.intent_target_mm.z;
    const aegis_capsule_t *act_cap = (g_arb.active_branch == 1) ? &g_arb.carotid_bif.branch : &g_arb.carotid_bif.trunk;
    snap->carotid_radius_mm = aegis_capsule_radius_at(act_cap, g_arb.cardiac_phase);
    snap->signed_dist_mm = g_arb.last_signed_dist_mm;
    snap->cbf_h_mm = g_arb.last_h_mm;
    snap->cbf_psi = g_arb.last_psi;
    snprintf(snap->motion_mode, sizeof(snap->motion_mode), "%s", motion_mode_string());
    snprintf(snap->authority_label, sizeof(snap->authority_label), "%s", aegis_authority_state_label(g_arb.auth.state));
    snprintf(snap->planner_mode_label, sizeof(snap->planner_mode_label), "%s", aegis_planner_mode_label(g_arb.planner_mode));
    snprintf(snap->last_reject_reason_str, sizeof(snap->last_reject_reason_str), "%s",
             aegis_reject_reason_label((aegis_reject_reason_t)g_arb.auth.last_reject_reason));
    snprintf(snap->rearm_block_reason, sizeof(snap->rearm_block_reason), "%s", block);
    snprintf(snap->receipt_req_id, sizeof(snap->receipt_req_id), "%s", g_arb.receipt_req_id);
    snap->receipt_prev_epoch = g_arb.receipt_prev_epoch;
    snap->receipt_new_epoch = g_arb.receipt_new_epoch;
    snap->receipt_elapsed_ms = g_arb.receipt_elapsed_ms;
    snprintf(snap->sync_nonce, sizeof(snap->sync_nonce), "%s", g_arb.sync_nonce);
    snap->sync_elapsed_ms = g_arb.sync_elapsed_ms;
    snap->last_accepted_frame_mode = g_arb.last_accepted_frame_mode;
    snap->last_actuated_frame_mode = g_arb.last_actuated_frame_mode;
    snap->last_actuated_frame_epoch = g_arb.last_actuated_frame_epoch;
    for (int i = 0; i < 4; i++) {
        snap->mode_cbf_projections[i] = g_arb.mode_cbf_projections[i];
        snap->mode_stale_rejections[i] = g_arb.mode_stale_rejections[i];
    }
    snap->invalid_mode_rejections = g_arb.invalid_mode_rejections;
    snap->exploit_probe_req_seq = g_arb.exploit_probe_req_seq;
    snap->arbiter_restarts_count = g_arb.arbiter_restarts_count;
    snap->session_witness_persisted = g_arb.session_witness_persisted ? 1u : 0u;
    snprintf(snap->disarm_ack_request_id, sizeof(snap->disarm_ack_request_id), "%s", g_arb.disarm_ack_request_id);
    snap->disarm_ack_epoch = g_arb.disarm_ack_epoch;
    snap->disarm_ack_elapsed_ms = g_arb.disarm_ack_elapsed_ms;
    snprintf(snap->disarm_ack_operator_id, sizeof(snap->disarm_ack_operator_id), "%s", g_arb.disarm_ack_operator_id);
    snap->disarm_ack_boot_session = g_arb.disarm_ack_boot_session;
    snap->disarm_ack_incarnation = g_arb.disarm_ack_incarnation;

    snap->ring_count = g_arb.ring_count;
    for (int i = 0; i < g_arb.ring_count && i < AEGIS_MAX_EVENTS_RING; i++) {
        snap->events[i] = g_arb.ring[i];
    }
}

static bool caller_is_ai_planner(resmgr_context_t *ctp, pid_t *pid_out, unsigned *type_out) {
    if (!ctp) return false;
    if (pid_out) *pid_out = ctp->info.pid;
    uint32_t tid = (uint32_t)ctp->info.type_id;
    if (type_out) *type_out = tid;
    if (tid == SECPOL_INVALID_TYPE) return false;
    if (g_arb.ai_type_derived != SECPOL_INVALID_TYPE && tid == g_arb.ai_type_derived) return true;
    if (g_arb.ai_type_plain != SECPOL_INVALID_TYPE && tid == g_arb.ai_type_plain) return true;
    const char *tname = secpol_get_type_name(g_arb.sec_hdl, tid);
    if (tname != NULL &&
        (strcmp(tname, "aegis_sup_t__aegis_ai_t") == 0 ||
         strcmp(tname, "aegis_ai_t") == 0)) {
        return true;
    }
    return false;
}

static bool caller_is_net_operator(resmgr_context_t *ctp, pid_t *pid_out, unsigned *type_out) {
    if (!ctp) return false;
    if (pid_out) *pid_out = ctp->info.pid;
    uint32_t tid = (uint32_t)ctp->info.type_id;
    if (type_out) *type_out = tid;
    if (tid == SECPOL_INVALID_TYPE) return false;
    if (g_arb.net_type_derived != SECPOL_INVALID_TYPE && tid == g_arb.net_type_derived) return true;
    if (g_arb.net_type_plain != SECPOL_INVALID_TYPE && tid == g_arb.net_type_plain) return true;
    const char *tname = secpol_get_type_name(g_arb.sec_hdl, tid);
    if (tname != NULL &&
        (strcmp(tname, "aegis_sup_t__aegis_net_t") == 0 ||
         strcmp(tname, "aegis_net_t") == 0)) {
        return true;
    }
    return false;
}

static bool caller_is_supervisor(resmgr_context_t *ctp, pid_t *pid_out, unsigned *type_out) {
    if (!ctp) return false;
    if (pid_out) *pid_out = ctp->info.pid;
    uint32_t tid = (uint32_t)ctp->info.type_id;
    if (type_out) *type_out = tid;
    if (tid == SECPOL_INVALID_TYPE) return false;
    if (g_arb.sup_type != SECPOL_INVALID_TYPE && tid == g_arb.sup_type) return true;
    const char *tname = secpol_get_type_name(g_arb.sec_hdl, tid);
    if (tname != NULL && strcmp(tname, "aegis_sup_t") == 0) {
        return true;
    }
    return false;
}

static bool caller_is_authorized_operator(resmgr_context_t *ctp, pid_t *pid_out, unsigned *type_out) {
    return caller_is_net_operator(ctp, pid_out, type_out) ||
           caller_is_supervisor(ctp, pid_out, type_out);
}

/* Resource Manager 1: /dev/aegis/intent (AI planner proposals only; operator CMDs denied with EPERM) */
static int io_devctl_intent(resmgr_context_t *ctp, io_devctl_t *msg, RESMGR_OCB_T *ocb) {
    int status = iofunc_devctl_default(ctp, msg, ocb);
    if (status != _RESMGR_DEFAULT) {
        return status;
    }

    int64_t now = monotonic_ns();
    unsigned dcmd = (unsigned)msg->i.dcmd;
    pid_t caller_pid = 0;
    unsigned caller_type = 0u;
    bool is_ai = caller_is_ai_planner(ctp, &caller_pid, &caller_type);
    (void)caller_type;

    if (dcmd == (unsigned)DCMD_AEGIS_PROPOSE) {
        if (!is_ai) {
            g_arb.arbiter_role_denials_count += 1u;
            char detail[156];
            snprintf(detail, sizeof(detail),
                     "Blocked non-AI caller pid=%d on %s DCMD_AEGIS_PROPOSE -> EPERM",
                     (int)caller_pid, AEGIS_DEV_INTENT);
            push_event(now, "safety_arbiter", "INTENT_ROLE_DENIED", "Denied", detail);
            return EPERM;
        }
        if ((size_t)msg->i.nbytes < sizeof(aegis_propose_req_t)) {
            return EINVAL;
        }
        aegis_intent_devctl_t *d = (aegis_intent_devctl_t *)_DEVCTL_DATA(msg->i);
        aegis_propose_req_t req = d->req;

        /* Kernel-attested PID from ConnectClientInfoExtraArgs, ignoring client-spoofable payload PID */
        if (caller_pid > 0) {
            if (g_arb.planner_pid != caller_pid) {
                pid_t old_pid = g_arb.planner_pid;
                g_arb.prev_planner_pid = (old_pid > 0) ? old_pid : caller_pid;
                g_arb.planner_pid = caller_pid;
                g_arb.auth.last_sequence = 0u;
                g_arb.last_planner_seq = 0u;
                g_arb.last_actuated_seq = 0u;
                if (old_pid > 0) {
                    clear_pending_rearm();
                    if (g_arb.auth.state == AEGIS_AUTH_ARMED) {
                        uint64_t pre_ep = g_arb.auth.authority_epoch;
                        g_arb.revoked_epoch = pre_ep;
                        aegis_authority_on_fault(&g_arb.auth, AEGIS_AUTH_HOLD_PLANNER_FAULT);
                        bool drv_verified = inhibit_driver_output(now, false);
                        arb_persist_checkpoint();
                        char detail[156];
                        snprintf(detail, sizeof(detail),
                                 "Planner pid=%d replaced by pid=%d; epoch %llu revoked (%s) pending re-arm",
                                 (int)old_pid, (int)caller_pid, (unsigned long long)pre_ep,
                                 arb_hold_status_text(drv_verified));
                        push_event(now, "safety_arbiter", "PLANNER_RESTARTED",
                                   drv_verified ? "Confirmed" : "Unconfirmed", detail);
                    } else {
                        bool drv_verified = inhibit_driver_output(now, false);
                        arb_persist_checkpoint();
                        char detail[156];
                        snprintf(detail, sizeof(detail),
                                 "Planner pid=%d replaced by pid=%d; sequence reset (%s) pending re-arm",
                                 (int)old_pid, (int)caller_pid,
                                 arb_hold_status_text(drv_verified));
                        push_event(now, "safety_arbiter", "PLANNER_RESTARTED",
                                   drv_verified ? "Confirmed" : "Unconfirmed", detail);
                    }
                }
            }
        }
        g_arb.last_planner_msg_ns = now;

        check_and_handle_lease_expiry(now);
        aegis_reject_reason_t rej = aegis_authority_validate_frame(&g_arb.auth, &req.frame, now);
        int32_t accepted = (rej == AEGIS_REJECT_NONE) ? 1 : 0;
        if (accepted) {
            g_arb.has_valid_planner_frame = true;
            g_arb.last_planner_frame = req.frame;
            g_arb.last_planner_seq = req.frame.sequence;
            g_arb.last_accepted_frame_mode = req.frame.planner_mode;
            g_arb.last_logged_reject = 0u;
            g_arb.last_logged_reject_mode = 0xFFFFFFFFu;
        } else {
            if (rej == AEGIS_REJECT_INVALID_MODE) {
                g_arb.invalid_mode_rejections += 1u;
                arb_persist_checkpoint();
            } else if (rej == AEGIS_REJECT_STALE_EPOCH || rej == AEGIS_REJECT_BAD_SESSION) {
                if (req.frame.planner_mode < AEGIS_PLANNER_MODE_COUNT) {
                    g_arb.mode_stale_rejections[req.frame.planner_mode] += 1u;
                } else {
                    g_arb.invalid_mode_rejections += 1u;
                }
                arb_persist_checkpoint();
            }
            if (g_arb.auth.state == AEGIS_AUTH_ARMED &&
                ((uint32_t)rej != g_arb.last_logged_reject ||
                 req.frame.planner_mode != g_arb.last_logged_reject_mode)) {
                g_arb.last_logged_reject = (uint32_t)rej;
                g_arb.last_logged_reject_mode = req.frame.planner_mode;
                char detail[156];
                snprintf(detail, sizeof(detail),
                         "Planner frame seq=%llu mode=%u epoch=%llu cur_epoch=%llu rejected: %s",
                         (unsigned long long)req.frame.sequence,
                         (unsigned)req.frame.planner_mode,
                         (unsigned long long)req.frame.authority_epoch,
                         (unsigned long long)g_arb.auth.authority_epoch,
                         aegis_reject_reason_label(rej));
                push_event(now, "safety_arbiter", "FRAME_REJECTED", "Denied", detail);
                arb_persist_checkpoint();
            }
        }

        memset(&d->reply, 0, sizeof(d->reply));
        d->reply.accepted = accepted;
        d->reply.reject_reason = (uint32_t)rej;
        d->reply.authority_state = (uint32_t)g_arb.auth.state;
        d->reply.planner_mode = (uint32_t)g_arb.planner_mode;
        d->reply.authority_epoch = g_arb.auth.authority_epoch;
        d->reply.boot_session = g_arb.auth.boot_session;
        d->reply.tip_pos_mm[0] = g_arb.tip_pos_mm.x;
        d->reply.tip_pos_mm[1] = g_arb.tip_pos_mm.y;
        d->reply.tip_pos_mm[2] = g_arb.tip_pos_mm.z;
        d->reply.intent_target_mm[0] = g_arb.intent_target_mm.x;
        d->reply.intent_target_mm[1] = g_arb.intent_target_mm.y;
        d->reply.intent_target_mm[2] = g_arb.intent_target_mm.z;
        d->reply.planner_frozen = g_arb.planner_frozen ? 1 : 0;
        d->reply.run_exploit_probe = 0;

        msg->o.ret_val = EOK;
        msg->o.nbytes = (int32_t)sizeof(aegis_intent_devctl_t);
        return _RESMGR_PTR(ctp, &msg->o, sizeof(msg->o) + sizeof(aegis_intent_devctl_t));
    }

    if (dcmd == (unsigned)DCMD_AEGIS_EXPLOIT_PROBE) {
        /* Untrusted planner / intent channel cannot self-report secpol denial telemetry */
        g_arb.arbiter_role_denials_count += 1u;
        char detail[156];
        snprintf(detail, sizeof(detail),
                 "Blocked DCMD_AEGIS_EXPLOIT_PROBE on %s from pid=%d (is_ai=%d) -> EPERM",
                 AEGIS_DEV_INTENT, (int)caller_pid, is_ai ? 1 : 0);
        push_event(now, "safety_arbiter", "OP_CMD_DENIED", "Denied", detail);
        arb_persist_checkpoint();
        return EPERM;
    }

    if (dcmd == (unsigned)DCMD_AEGIS_CMD) {
        /* Planner / intent channel is strictly forbidden from invoking operator commands */
        g_arb.arbiter_role_denials_count += 1u;
        char detail[156];
        snprintf(detail, sizeof(detail),
                 "Blocked DCMD_AEGIS_CMD on %s from pid=%d (is_ai=%d) -> EPERM",
                 AEGIS_DEV_INTENT, (int)caller_pid, is_ai ? 1 : 0);
        push_event(now, "safety_arbiter", "OP_CMD_DENIED", "Denied", detail);
        arb_persist_checkpoint();
        return EPERM;
    }

    return ENOSYS;
}

/* Resource Manager 2: /dev/aegis/operator (allowlisted operator & telemetry_gw only) */
static int io_open_operator(resmgr_context_t *ctp, io_open_t *msg, RESMGR_HANDLE_T *handle, void *extra) {
    pid_t caller_pid = 0;
    unsigned caller_type = 0u;
    if (!caller_is_authorized_operator(ctp, &caller_pid, &caller_type)) {
        int64_t now = monotonic_ns();
        g_arb.arbiter_role_denials_count += 1u;
        char detail[156];
        snprintf(detail, sizeof(detail),
                 "Denied unauthorized pid=%d type=0x%X open(%s) -> EPERM (allowlist)",
                 (int)caller_pid, caller_type, AEGIS_DEV_OPERATOR);
        push_event(now, "safety_arbiter", "OP_OPEN_DENIED", "Denied", detail);
        arb_persist_checkpoint();
        return EPERM;
    }
    return iofunc_open_default(ctp, msg, handle, extra);
}

static void track_net_operator_ocb(const void *ocb, pid_t pid) {
    if (!ocb || pid <= 0) return;
    int free_idx = -1;
    for (int i = 0; i < 16; i++) {
        if (g_arb.op_ocbs[i].active) {
            if (g_arb.op_ocbs[i].ocb == ocb) {
                g_arb.op_ocbs[i].pid = pid;
                return;
            }
        } else if (free_idx < 0) {
            free_idx = i;
        }
    }
    if (free_idx >= 0) {
        g_arb.op_ocbs[free_idx].ocb = ocb;
        g_arb.op_ocbs[free_idx].pid = pid;
        g_arb.op_ocbs[free_idx].active = true;
    }
}

static int io_close_operator(resmgr_context_t *ctp, void *reserved, RESMGR_OCB_T *ocb) {
    pid_t closed_pid = 0;
    bool found = false;
    bool pid_still_open = false;
    for (int i = 0; i < 16; i++) {
        if (g_arb.op_ocbs[i].active && g_arb.op_ocbs[i].ocb == (const void *)ocb) {
            closed_pid = g_arb.op_ocbs[i].pid;
            g_arb.op_ocbs[i].active = false;
            g_arb.op_ocbs[i].ocb = NULL;
            g_arb.op_ocbs[i].pid = 0;
            found = true;
        }
    }
    if (found && closed_pid > 0) {
        for (int i = 0; i < 16; i++) {
            if (g_arb.op_ocbs[i].active && g_arb.op_ocbs[i].pid == closed_pid) {
                pid_still_open = true;
                break;
            }
        }
        if (!pid_still_open &&
            ((int32_t)closed_pid == g_arb.pending_rearm_gw_pid ||
             (int32_t)closed_pid == g_arb.active_op_gw_pid)) {
            revoke_on_operator_link_lost(monotonic_ns(),
                                         "Operator gateway closed /dev/aegis/operator",
                                         0u, 0);
        }
    }
    return iofunc_close_ocb_default(ctp, reserved, ocb);
}

static int io_devctl_operator(resmgr_context_t *ctp, io_devctl_t *msg, RESMGR_OCB_T *ocb) {
    int status = iofunc_devctl_default(ctp, msg, ocb);
    if (status != _RESMGR_DEFAULT) {
        return status;
    }

    pid_t caller_pid = 0;
    if (!caller_is_authorized_operator(ctp, &caller_pid, NULL)) {
        g_arb.arbiter_role_denials_count += 1u;
        return EPERM;
    }

    int64_t now = monotonic_ns();
    unsigned dcmd = (unsigned)msg->i.dcmd;
    const iofunc_ocb_t *op_ocb = (const iofunc_ocb_t *)ocb;
    bool has_wr = (op_ocb != NULL) && ((op_ocb->ioflag & _IO_FLAG_WR) != 0);
    bool is_net_op = caller_is_net_operator(ctp, NULL, NULL);
    if (is_net_op && has_wr) {
        track_net_operator_ocb((const void *)ocb, caller_pid);
    }

    if (dcmd == (unsigned)DCMD_AEGIS_CMD) {
        if ((size_t)msg->i.nbytes < sizeof(aegis_cmd_req_t)) {
            return EINVAL;
        }
        aegis_cmd_req_t *cmd = (aegis_cmd_req_t *)_DEVCTL_DATA(msg->i);
        cmd->json_line[AEGIS_CMD_LINE_MAX - 1] = '\0';
        cmd->parsed.request_id[sizeof(cmd->parsed.request_id) - 1] = '\0';
        cmd->parsed.nonce[sizeof(cmd->parsed.nonce) - 1] = '\0';
        cmd->parsed.operator_id[sizeof(cmd->parsed.operator_id) - 1] = '\0';
        bool cmd_read_only = !has_wr;
        if (cmd->magic != AEGIS_PROTO_MAGIC ||
            cmd->version != AEGIS_PROTO_VERSION ||
            !aegis_validate_parsed_cmd(&cmd->parsed, false)) {
            return EINVAL;
        }
        if (cmd_read_only && cmd->parsed.kind != AEGIS_CMD_SYNC_CLOCK) {
            g_arb.arbiter_role_denials_count += 1u;
            arb_persist_checkpoint();
            return EPERM;
        }
        bool cmd_ok = handle_operator_cmd(&cmd->parsed, cmd->op_conn_gen, (int32_t)caller_pid, is_net_op && has_wr, now);
        if (!cmd_ok && cmd->parsed.kind == AEGIS_CMD_DROP_TELEMETRY) {
            return EACCES;
        }
        msg->o.ret_val = EOK;
        msg->o.nbytes = 0;
        return _RESMGR_PTR(ctp, &msg->o, sizeof(msg->o));
    }

    if (dcmd == (unsigned)DCMD_AEGIS_SNAPSHOT) {
        check_and_handle_lease_expiry(now);
        aegis_full_snapshot_t *snap = (aegis_full_snapshot_t *)_DEVCTL_DATA(msg->i);
        populate_snapshot(snap, now);
        msg->o.ret_val = EOK;
        msg->o.nbytes = (int32_t)sizeof(aegis_full_snapshot_t);
        return _RESMGR_PTR(ctp, &msg->o, sizeof(msg->o) + sizeof(aegis_full_snapshot_t));
    }

    if (dcmd == (unsigned)DCMD_AEGIS_OP_LINK_LOST) {
        if (!is_net_op || !has_wr) {
            g_arb.arbiter_role_denials_count += 1u;
            arb_persist_checkpoint();
            return EPERM;
        }
        if ((size_t)msg->i.nbytes < sizeof(aegis_op_link_event_t)) {
            return EINVAL;
        }
        const aegis_op_link_event_t *ev = (const aegis_op_link_event_t *)_DEVCTL_DATA(msg->i);
        const char *reason = (ev->reason_code == AEGIS_OP_LINK_REASON_REPLACED)
            ? "Operator TCP client replaced"
            : "Operator TCP link disconnected";
        revoke_on_operator_link_lost(now, reason, ev->new_conn_gen, (int32_t)caller_pid);
        msg->o.ret_val = EOK;
        msg->o.nbytes = 0;
        return _RESMGR_PTR(ctp, &msg->o, sizeof(msg->o));
    }

    if (dcmd == (unsigned)DCMD_AEGIS_EXPLOIT_PROBE) {
        pid_t sup_pid = 0;
        if (!caller_is_supervisor(ctp, &sup_pid, NULL) || !has_wr) {
            g_arb.arbiter_role_denials_count += 1u;
            arb_persist_checkpoint();
            return EPERM;
        }
        if ((size_t)msg->i.nbytes < sizeof(aegis_sup_probe_report_t)) {
            return EINVAL;
        }
        const aegis_sup_probe_report_t *rep = (const aegis_sup_probe_report_t *)_DEVCTL_DATA(msg->i);
        if (rep->probe_errno == EPERM || rep->probe_errno == EACCES) {
            g_arb.secpol_denials_count += 1u;
            g_arb.last_secpol_errno = rep->probe_errno;
            g_arb.last_secpol_denial_ns = now;
            char detail[156];
            snprintf(detail, sizeof(detail),
                     "supervisor_d pid=%d corroborated confined aegis_ai_t pid=%d open(%s) -> %s (errno=%d)",
                     (int)sup_pid, (int)rep->probe_pid, AEGIS_DEV_STAGE_HW,
                     strerror(rep->probe_errno), (int)rep->probe_errno);
            push_event(now, "secpol", "SECPOL_DENIED", "Denied", detail);
            arb_persist_checkpoint();
        }
        msg->o.ret_val = EOK;
        msg->o.nbytes = 0;
        return _RESMGR_PTR(ctp, &msg->o, sizeof(msg->o));
    }

    return ENOSYS;
}

int main(int argc, char **argv) {
    uint64_t boot_session = 0x0001000000000001ULL;
    for (int i = 1; i + 1 < argc; i++) {
        if (strcmp(argv[i], "--boot-session") == 0) {
            boot_session = strtoull(argv[i + 1], NULL, 0);
        }
    }

    struct sched_param sp;
    memset(&sp, 0, sizeof(sp));
    sp.sched_priority = 68;
    if (sched_setscheduler(0, SCHED_FIFO, &sp) != 0) {
        perror("safety_arbiter sched_setscheduler(SCHED_FIFO, 68)");
        return EXIT_FAILURE;
    }

    arb_slog_init();
    int64_t now = monotonic_ns();
    g_arb.boot_ns = now;
    g_arb.plant_origin_ns = now;
    g_arb.last_tick_ns = now;
    g_arb.arbiter_pid = (int32_t)getpid();
    g_arb.arbiter_incarnation =
        (((uint64_t)(uint32_t)now) << 32) ^
        (((uint64_t)(uint32_t)g_arb.arbiter_pid) << 16) ^
        0xA3615ULL;
    if (g_arb.arbiter_incarnation == 0u) {
        g_arb.arbiter_incarnation = 1u;
    }
    g_arb.epoch_reconciled = false;
    g_arb.drv_fd = -1;
    g_arb.self_coid = -1;
    g_arb.drv_fd_pulse_code = -1;
    g_arb.drv_connect_busy = 0;
    g_arb.last_drv_probe_ns = 0;
    g_arb.carotid_bif = aegis_default_carotid_bifurcation();
    g_arb.sec_hdl = secpol_open(NULL, 0u);
    g_arb.ai_type_derived = secpol_get_type_id(g_arb.sec_hdl, "aegis_sup_t__aegis_ai_t");
    g_arb.ai_type_plain = secpol_get_type_id(g_arb.sec_hdl, "aegis_ai_t");
    g_arb.net_type_derived = secpol_get_type_id(g_arb.sec_hdl, "aegis_sup_t__aegis_net_t");
    g_arb.net_type_plain = secpol_get_type_id(g_arb.sec_hdl, "aegis_net_t");
    g_arb.sup_type = secpol_get_type_id(g_arb.sec_hdl, "aegis_sup_t");

    aegis_authority_init(&g_arb.auth, boot_session);
    g_arb.tip_pos_mm = (aegis_vec3_t){ AEGIS_INIT_TIP_X_MM, AEGIS_INIT_TIP_Y_MM, AEGIS_INIT_TIP_Z_MM };
    g_arb.intent_target_mm = (aegis_vec3_t){ AEGIS_INIT_TARGET_X_MM, AEGIS_INIT_TARGET_Y_MM, AEGIS_INIT_TARGET_Z_MM };
    g_arb.planner_mode = AEGIS_MODE_MLP_RESECTION;
    g_arb.min_clearance_mm = 100.0;
    g_arb.min_cbf_h_mm = 100.0;
    g_arb.event_seq = 0u;
    g_arb.last_logged_reject_mode = 0xFFFFFFFFu;
    g_arb.last_cbf_proj_mode = 0xFFFFFFFFu;
    g_arb.last_accepted_frame_mode = 0xFFFFFFFFu;
    g_arb.last_actuated_frame_mode = 0xFFFFFFFFu;
    g_arb.last_actuated_frame_epoch = 0u;
    arb_init_shm_checkpoint(boot_session);
    g_arb.arbiter_incarnation ^= ((g_arb.arbiter_restarts_count + 1u) << 8);
    if (g_arb.arbiter_incarnation == 0u) {
        g_arb.arbiter_incarnation = 1u;
    }

    int chid = ChannelCreate(_NTO_CHF_DISCONNECT | _NTO_CHF_COID_DISCONNECT | _NTO_CHF_FIXED_PRIORITY);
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

    g_arb.drv_fd_pulse_code = pulse_attach(dpp, MSG_FLAG_ALLOC_PULSE, 0, on_drv_fd_ready, NULL);
    if (g_arb.drv_fd_pulse_code == -1) {
        perror("pulse_attach drv_fd_ready");
        return EXIT_FAILURE;
    }

    int timer_code = pulse_attach(dpp, MSG_FLAG_ALLOC_PULSE, 0, on_timer_pulse, NULL);
    if (timer_code == -1) {
        perror("pulse_attach timer");
        return EXIT_FAILURE;
    }

    g_arb.self_coid = ConnectAttach(0, 0, chid, _NTO_SIDE_CHANNEL, 0);
    if (g_arb.self_coid == -1) {
        perror("ConnectAttach");
        return EXIT_FAILURE;
    }

    if (sem_init(&g_arb.drv_connect_sem, 0, 0) != 0) {
        perror("sem_init drv_connect_sem");
        return EXIT_FAILURE;
    }
    pthread_t conn_tid;
    if (pthread_create(&conn_tid, NULL, drv_connect_thread, NULL) == 0) {
        pthread_detach(conn_tid);
    } else {
        perror("pthread_create drv_connect_thread");
        return EXIT_FAILURE;
    }
    request_driver_connect();

    /* Attach /dev/aegis/intent (AI planner) */
    resmgr_attr_t rattr;
    memset(&rattr, 0, sizeof(rattr));
    rattr.nparts_max = 1;
    rattr.msg_max_size = 8192;

    resmgr_connect_funcs_t intent_cf;
    resmgr_io_funcs_t intent_if;
    iofunc_attr_t intent_attr;
    iofunc_func_init(_RESMGR_CONNECT_NFUNCS, &intent_cf, _RESMGR_IO_NFUNCS, &intent_if);
    intent_if.devctl = io_devctl_intent;
    iofunc_attr_init(&intent_attr, S_IFNAM | 0666, 0, 0);

    if (secpol_resmgr_attach(NULL, dpp, &rattr, AEGIS_DEV_INTENT,
                             _FTYPE_ANY, 0, &intent_cf, &intent_if, &intent_attr, NULL) == -1) {
        perror("secpol_resmgr_attach /dev/aegis/intent");
        return EXIT_FAILURE;
    }

    /* Attach /dev/aegis/operator (operator + telemetry_gw only) */
    resmgr_connect_funcs_t op_cf;
    resmgr_io_funcs_t op_if;
    iofunc_attr_t op_attr;
    iofunc_func_init(_RESMGR_CONNECT_NFUNCS, &op_cf, _RESMGR_IO_NFUNCS, &op_if);
    op_cf.open = io_open_operator;
    op_if.devctl = io_devctl_operator;
    op_if.close_ocb = io_close_operator;
    iofunc_attr_init(&op_attr, S_IFNAM | 0660, 0, 0);

    if (secpol_resmgr_attach(NULL, dpp, &rattr, AEGIS_DEV_OPERATOR,
                             _FTYPE_ANY, 0, &op_cf, &op_if, &op_attr, NULL) == -1) {
        perror("secpol_resmgr_attach /dev/aegis/operator");
        return EXIT_FAILURE;
    }

    struct sigevent sev;
    SIGEV_PULSE_INIT(&sev, g_arb.self_coid, 68, timer_code, 0);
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
    aegis_bifurcation_t bif = aegis_default_carotid_bifurcation();
    aegis_vec3_t tip = { AEGIS_INIT_TIP_X_MM, AEGIS_INIT_TIP_Y_MM, AEGIS_INIT_TIP_Z_MM };
    double raw[3] = { 0.0, -10.0, 0.0 };
    cbf_result_t res = aegis_cbf_project_bifurcation(&tip, raw, &bif, 0.0, AEGIS_MIN_SAFETY_MARGIN_MM, 4.5, 0.033, 850u);
    printf("safety_arbiter host check: d=%.3f mm h=%.3f mm cbf_active=%d mon=%lld\n",
           res.signed_dist_mm, res.cbf_h_mm, (int)res.cbf_active, (long long)monotonic_ns());
    return 0;
}
#endif
