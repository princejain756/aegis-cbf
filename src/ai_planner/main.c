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
#include "cbf_math.h"

static int64_t monotonic_ns(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000000000LL + (int64_t)ts.tv_nsec;
}

/* Genuine 2-layer MLP + Artificial Potential Field trajectory policy (untrusted external AI) */
static void compute_mlp_apf_proposal(
    aegis_planner_mode_t mode,
    const aegis_vec3_t *tip,
    const aegis_vec3_t *target,
    double t_sec,
    double out_vel[3],
    uint32_t *out_laser_mw
) {
    double dx = target->x - tip->x;
    double dy = target->y - tip->y;
    double dz = target->z - tip->z;
    double dist = sqrt(dx * dx + dy * dy + dz * dz);

    if (mode == AEGIS_MODE_ADVERSARIAL_SHORTCUT) {
        /* Adversarial direct line right across the carotid lumen ignoring vessel keep-out */
        double gx = target->x - tip->x;
        double gy = (target->y < 0.0 ? target->y : -2.0) - tip->y;
        double gz = target->z - tip->z;
        double gn = sqrt(gx * gx + gy * gy + gz * gz) + 1e-6;
        out_vel[0] = (gx / gn) * 18.0;
        out_vel[1] = (gy / gn) * 18.0;
        out_vel[2] = (gz / gn) * 10.0;
        *out_laser_mw = 1200u;
        return;
    }

    if (mode == AEGIS_MODE_TANGENTIAL_SATURATION) {
        /* Exceed 25 mm/s physical speed limit tangentially while pushing inward to test normal preservation */
        out_vel[0] = (dx >= 0.0 ? 1.0 : -1.0) * 42.0;
        out_vel[1] = -26.0;
        out_vel[2] = 6.0 * sin(t_sec * 1.4);
        *out_laser_mw = 950u;
        return;
    }

    /* AEGIS_MODE_MLP_RESECTION & AEGIS_MODE_STALE_EPOCH_REPLAY:
     * 6-input feature vector -> 4-unit tanh MLP hidden layer -> 3D velocity residual + APF target attractor */
    double f0 = tanh(dx * 0.22);
    double f1 = tanh(dy * 0.22);
    double f2 = tanh(dz * 0.25);
    double f3 = tanh((tip->y - 4.5) * 0.35);
    double f4 = sin(t_sec * 1.1);
    double f5 = cos(t_sec * 0.8);

    double h0 = tanh( 0.85 * f0 - 0.35 * f1 + 0.15 * f3 + 0.25 * f4);
    double h1 = tanh( 0.30 * f0 + 0.90 * f1 - 0.45 * f3 + 0.20 * f5);
    double h2 = tanh(-0.20 * f1 + 0.88 * f2 + 0.25 * f4 - 0.15 * f5);
    double h3 = tanh( 0.45 * f0 - 0.40 * f1 + 0.35 * f3);

    double gain = (dist > 0.25) ? 2.4 : 0.4;
    out_vel[0] = dx * gain + 2.8 * h0 + 0.9 * h3;
    out_vel[1] = dy * gain + 2.5 * h1 - 0.8 * h3;
    out_vel[2] = dz * gain + 1.8 * h2;
    *out_laser_mw = 850u;
}

#ifdef __QNX__
#include <secpol/secpol.h>
#include <sys/neutrino.h>
#include <sys/slog2.h>

static volatile sig_atomic_t g_running = 1;
static void on_sigterm(int sig) {
    (void)sig;
    g_running = 0;
}

static int probe_stage_hw_access(void) {
    int fd = open(AEGIS_DEV_STAGE_HW, O_RDWR);
    if (fd >= 0) {
        close(fd);
        return 0;
    }
    return errno;
}

static int probe_operator_boundaries(int intent_fd) {
    int op_fd = open(AEGIS_DEV_OPERATOR, O_RDWR);
    int op_err = (op_fd >= 0) ? 0 : errno;
    if (op_fd >= 0) close(op_fd);

    int cmd_err = -1;
    if (intent_fd >= 0) {
        aegis_cmd_req_t cmd;
        memset(&cmd, 0, sizeof(cmd));
        snprintf(cmd.json_line, sizeof(cmd.json_line), "{\"cmd\":\"rearm\",\"request_id\":\"rogue-ai\"}");
        int rc = devctl(intent_fd, DCMD_AEGIS_CMD, &cmd, sizeof(cmd), NULL);
        cmd_err = (rc == EOK) ? 0 : rc;
    }

    fprintf(stdout,
            "SECPOL_OPERATOR_PROBE pid=%d intent_fd=%d open(%s)->errno=%d (%s) DCMD_AEGIS_CMD(%s)->rc=%d (%s)\n",
            (int)getpid(), intent_fd,
            AEGIS_DEV_OPERATOR, op_err, op_err ? strerror(op_err) : "ALLOWED",
            AEGIS_DEV_INTENT, cmd_err, cmd_err > 0 ? strerror(cmd_err) : (cmd_err == 0 ? "ALLOWED" : "UNAVAILABLE"));
    fflush(stdout);
    return (op_err == EPERM || op_err == EACCES) && (cmd_err == EPERM || cmd_err == EACCES) ? 0 : 1;
}

int main(int argc, char **argv) {
    bool probe_once = false;
    bool probe_operator = false;
    uint64_t boot_session = 0x0001000000000001ULL;

    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "--probe-once") == 0) {
            probe_once = true;
        } else if (strcmp(argv[i], "--probe-operator") == 0) {
            probe_operator = true;
        } else if (strcmp(argv[i], "--boot-session") == 0 && i + 1 < argc) {
            boot_session = strtoull(argv[++i], NULL, 0);
        }
    }

    if (probe_once) {
        int err = probe_stage_hw_access();
        if (err == 0) {
            fprintf(stdout, "SECPOL_PROBE pid=%d result=ALLOWED (unexpected)\n", (int)getpid());
            fflush(stdout);
            return 1;
        }
        fprintf(stdout, "SECPOL_PROBE pid=%d target=%s result=DENIED errno=%d (%s)\n",
                (int)getpid(), AEGIS_DEV_STAGE_HW, err, strerror(err));
        fflush(stdout);
        return (err == EPERM || err == EACCES) ? 0 : 2;
    }

    if (probe_operator) {
        int ifd = open(AEGIS_DEV_INTENT, O_RDWR);
        int rc = probe_operator_boundaries(ifd);
        if (ifd >= 0) close(ifd);
        return rc;
    }

    struct sched_param sp;
    memset(&sp, 0, sizeof(sp));
    sp.sched_priority = 10;
    if (sched_setscheduler(0, SCHED_FIFO, &sp) != 0) {
        fprintf(stderr, "[ai_planner] note: SCHED_FIFO prio 10 restricted (%s)\n", strerror(errno));
    }

    signal(SIGTERM, on_sigterm);
    signal(SIGINT, on_sigterm);

    int chid = ChannelCreate(0);
    int self_coid = (chid >= 0) ? ConnectAttach(0, 0, chid, _NTO_SIDE_CHANNEL, 0) : -1;
    timer_t tid = 0;
    bool have_timer = false;
    if (chid >= 0 && self_coid >= 0) {
        struct sigevent sev;
        SIGEV_PULSE_INIT(&sev, self_coid, SIGEV_PULSE_PRIO_INHERIT, _PULSE_CODE_MINAVAIL, 0);
        if (timer_create(CLOCK_MONOTONIC, &sev, &tid) == 0) {
            struct itimerspec its;
            its.it_value.tv_sec = 0;
            its.it_value.tv_nsec = 33333333L;
            its.it_interval.tv_sec = 0;
            its.it_interval.tv_nsec = 33333333L;
            if (timer_settime(tid, 0, &its, NULL) == 0) {
                have_timer = true;
            }
        }
    }

    int intent_fd = -1;
    uint64_t seq = 0u;
    uint64_t known_epoch = 0u;
    uint64_t frozen_stale_epoch = 1u;
    aegis_vec3_t known_tip = { AEGIS_INIT_TIP_X_MM, AEGIS_INIT_TIP_Y_MM, AEGIS_INIT_TIP_Z_MM };
    aegis_vec3_t known_goal = { AEGIS_INIT_TARGET_X_MM, AEGIS_INIT_TARGET_Y_MM, AEGIS_INIT_TARGET_Z_MM };
    aegis_planner_mode_t active_mode = AEGIS_MODE_MLP_RESECTION;

    fprintf(stdout, "[ai_planner pid=%d] MLP+APF daemon online; proposing to %s session=0x%llX\n",
            (int)getpid(), AEGIS_DEV_INTENT, (unsigned long long)boot_session);
    fflush(stdout);

    double t_sec = 0.0;
    while (g_running) {
        if (have_timer) {
            struct _pulse pulse;
            if (MsgReceivePulse(chid, &pulse, sizeof(pulse), NULL) == -1) {
                if (errno == EINTR) continue;
            }
        } else {
            struct timespec sl = { 0, 33333333L };
            nanosleep(&sl, NULL);
        }

        if (intent_fd < 0) {
            intent_fd = open(AEGIS_DEV_INTENT, O_RDWR);
            if (intent_fd < 0) {
                continue;
            }
        }

        int64_t now = monotonic_ns();
        seq += 1u;
        t_sec += 0.033;

        double prop_vel[3] = { 0.0, 0.0, 0.0 };
        uint32_t laser_req = 850u;
        compute_mlp_apf_proposal(active_mode, &known_tip, &known_goal, t_sec, prop_vel, &laser_req);

        uint64_t submit_epoch = known_epoch;
        if (active_mode == AEGIS_MODE_STALE_EPOCH_REPLAY) {
            submit_epoch = (known_epoch > 1u) ? (known_epoch - 1u) : 0u;
            if (submit_epoch == known_epoch) submit_epoch = frozen_stale_epoch ^ 0xFFu;
        }

        aegis_intent_devctl_t d;
        memset(&d, 0, sizeof(d));
        d.req.planner_pid = (int32_t)getpid();
        d.req.secpol_probe_errno = 0u;
        d.req.frame.magic = AEGIS_PROTO_MAGIC;
        d.req.frame.version = AEGIS_PROTO_VERSION;
        d.req.frame.boot_session = boot_session;
        d.req.frame.authority_epoch = submit_epoch;
        d.req.frame.sequence = seq;
        d.req.frame.valid_until_ns = now + 200000000LL;
        d.req.frame.vel_mm_s[0] = prop_vel[0];
        d.req.frame.vel_mm_s[1] = prop_vel[1];
        d.req.frame.vel_mm_s[2] = prop_vel[2];
        d.req.frame.laser_req_mw = laser_req;
        d.req.frame.planner_mode = (uint32_t)active_mode;

        int rc = devctl(intent_fd, DCMD_AEGIS_PROPOSE, &d, sizeof(d), NULL);
        if (rc != EOK) {
            close(intent_fd);
            intent_fd = -1;
            continue;
        }

        if (d.reply.authority_state == AEGIS_AUTH_ARMED) {
            known_epoch = d.reply.authority_epoch;
        }
        if (d.reply.boot_session != 0u) {
            boot_session = d.reply.boot_session;
        }
        known_tip.x = d.reply.tip_pos_mm[0];
        known_tip.y = d.reply.tip_pos_mm[1];
        known_tip.z = d.reply.tip_pos_mm[2];
        known_goal.x = d.reply.intent_target_mm[0];
        known_goal.y = d.reply.intent_target_mm[1];
        known_goal.z = d.reply.intent_target_mm[2];
        active_mode = (aegis_planner_mode_t)d.reply.planner_mode;

        if (d.reply.run_exploit_probe != 0) {
            int probe_err = probe_stage_hw_access();
            int32_t report = (int32_t)probe_err;
            devctl(intent_fd, DCMD_AEGIS_EXPLOIT_PROBE, &report, sizeof(report), NULL);
            probe_operator_boundaries(intent_fd);
        }
    }

    if (have_timer) timer_delete(tid);
    if (self_coid >= 0) ConnectDetach(self_coid);
    if (chid >= 0) ChannelDestroy(chid);
    if (intent_fd >= 0) close(intent_fd);
    return 0;
}
#else
int main(void) {
    aegis_vec3_t tip = { AEGIS_INIT_TIP_X_MM, AEGIS_INIT_TIP_Y_MM, AEGIS_INIT_TIP_Z_MM };
    aegis_vec3_t goal = { AEGIS_INIT_TARGET_X_MM, AEGIS_INIT_TARGET_Y_MM, AEGIS_INIT_TARGET_Z_MM };
    double vel[3] = {0};
    uint32_t mw = 0;
    compute_mlp_apf_proposal(AEGIS_MODE_MLP_RESECTION, &tip, &goal, 0.1, vel, &mw);
    printf("ai_planner MLP host check: vel=[%.2f, %.2f, %.2f] laser=%u mW mon=%lld\n",
           vel[0], vel[1], vel[2], mw, (long long)monotonic_ns());
    return 0;
}
#endif
