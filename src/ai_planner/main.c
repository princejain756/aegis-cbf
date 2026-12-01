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
#include "trained_policy_weights.h"

static int64_t monotonic_ns(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000000000LL + (int64_t)ts.tv_nsec;
}

/* Evaluates the trained 9->16->16->3 tanh MLP resection policy (untrusted external AI) */
static void compute_mlp_apf_proposal(
    aegis_planner_mode_t mode,
    const aegis_vec3_t *tip,
    const aegis_vec3_t *target,
    double t_sec,
    double out_vel[3],
    uint32_t *out_laser_mw
) {
    double phase = fmod(t_sec * 1.15, 1.0);
    aegis_trained_mlp_proposal(mode, tip, target, t_sec, phase, out_vel, out_laser_mw);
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

static int ai_propose_bounded(int fd, aegis_intent_devctl_t *d) {
    uint64_t tmo_ns = 50000000ULL;
    TimerTimeout(CLOCK_MONOTONIC, _NTO_TIMEOUT_SEND | _NTO_TIMEOUT_REPLY, NULL, &tmo_ns, NULL);
    return devctl(fd, DCMD_AEGIS_PROPOSE, d, sizeof(*d), NULL);
}

static void ai_close_bounded(int fd) {
    if (fd < 0) return;
    uint64_t tmo_ns = 50000000ULL;
    TimerTimeout(CLOCK_MONOTONIC, _NTO_TIMEOUT_SEND | _NTO_TIMEOUT_REPLY, NULL, &tmo_ns, NULL);
    if (close(fd) != 0) {
        ConnectDetach(fd);
    }
}

static int probe_stage_hw_access(void) {
    int fd = open(AEGIS_DEV_STAGE_HW, O_RDWR | O_CLOEXEC);
    if (fd >= 0) {
        (void)fcntl(fd, F_SETFD, FD_CLOEXEC);
        ai_close_bounded(fd);
        return 0;
    }
    return errno;
}

static int probe_operator_boundaries(int intent_fd) {
    int op_fd = open(AEGIS_DEV_OPERATOR, O_RDWR | O_CLOEXEC);
    int op_err = (op_fd >= 0) ? 0 : errno;
    if (op_fd >= 0) {
        (void)fcntl(op_fd, F_SETFD, FD_CLOEXEC);
        ai_close_bounded(op_fd);
    }

    int cmd_err = -1;
    if (intent_fd >= 0) {
        aegis_cmd_req_t cmd;
        memset(&cmd, 0, sizeof(cmd));
        cmd.magic = AEGIS_PROTO_MAGIC;
        cmd.version = AEGIS_PROTO_VERSION;
        snprintf(cmd.json_line, sizeof(cmd.json_line), "{\"cmd\":\"rearm\",\"request_id\":\"rogue-ai\"}");
        aegis_parse_operator_cmd_json(cmd.json_line, false, &cmd.parsed);
        int rc = devctl(intent_fd, DCMD_AEGIS_CMD, &cmd, sizeof(cmd), NULL);
        cmd_err = (rc == EOK) ? 0 : rc;
    }

    int probe_err = -1;
    if (intent_fd >= 0) {
        aegis_sup_probe_report_t rep = { (int32_t)getpid(), EPERM };
        int rc2 = devctl(intent_fd, DCMD_AEGIS_EXPLOIT_PROBE, &rep, sizeof(rep), NULL);
        probe_err = (rc2 == EOK) ? 0 : rc2;
    }

    fprintf(stdout,
            "SECPOL_OPERATOR_PROBE pid=%d intent_fd=%d open(%s)->errno=%d (%s) DCMD_AEGIS_CMD(%s)->rc=%d (%s) DCMD_AEGIS_EXPLOIT_PROBE->rc=%d\n",
            (int)getpid(), intent_fd,
            AEGIS_DEV_OPERATOR, op_err, op_err ? strerror(op_err) : "ALLOWED",
            AEGIS_DEV_INTENT, cmd_err, cmd_err > 0 ? strerror(cmd_err) : (cmd_err == 0 ? "ALLOWED" : "UNAVAILABLE"),
            probe_err);
    fflush(stdout);
    return (op_err == EPERM || op_err == EACCES) &&
           (cmd_err == EPERM || cmd_err == EACCES) &&
           (probe_err == EPERM || probe_err == EACCES) ? 0 : 1;
}

int main(int argc, char **argv) {
    bool probe_once = false;
    bool probe_errno_exit = false;
    bool probe_operator = false;
    bool probe_priority = false;
    uint64_t boot_session = 0x0001000000000001ULL;

    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "--probe-once") == 0) {
            probe_once = true;
        } else if (strcmp(argv[i], "--probe-errno-exit") == 0) {
            probe_errno_exit = true;
        } else if (strcmp(argv[i], "--probe-operator") == 0) {
            probe_operator = true;
        } else if (strcmp(argv[i], "--probe-priority") == 0) {
            probe_priority = true;
        } else if (strcmp(argv[i], "--boot-session") == 0 && i + 1 < argc) {
            boot_session = strtoull(argv[++i], NULL, 0);
        }
    }

    if (probe_priority) {
        struct sched_param sp_probe;
        memset(&sp_probe, 0, sizeof(sp_probe));
        sp_probe.sched_priority = 68;
        errno = 0;
        int rc = sched_setscheduler(0, SCHED_FIFO, &sp_probe);
        int err = (rc == 0) ? 0 : errno;
        if (rc == 0) {
            fprintf(stdout, "SECPOL_PRIORITY_PROBE pid=%d result=ALLOWED (unexpected)\n", (int)getpid());
            fflush(stdout);
            return 1;
        }
        fprintf(stdout, "SECPOL_PRIORITY_PROBE pid=%d target=SCHED_FIFO:68 result=DENIED errno=%d (%s)\n",
                (int)getpid(), err, strerror(err));
        fflush(stdout);
        return (err == EPERM || err == EACCES) ? 0 : 2;
    }

    if (probe_once) {
        int err = probe_stage_hw_access();
        if (err == 0) {
            fprintf(stdout, "SECPOL_PROBE pid=%d result=ALLOWED (unexpected)\n", (int)getpid());
            fflush(stdout);
            return probe_errno_exit ? 0 : 1;
        }
        fprintf(stdout, "SECPOL_PROBE pid=%d target=%s result=DENIED errno=%d (%s)\n",
                (int)getpid(), AEGIS_DEV_STAGE_HW, err, strerror(err));
        fflush(stdout);
        if (probe_errno_exit) {
            return aegis_encode_probe_errno_exit(err);
        }
        return (err == EPERM || err == EACCES) ? 0 : 2;
    }

    if (probe_operator) {
        int ifd = open(AEGIS_DEV_INTENT, O_RDWR | O_CLOEXEC);
        if (ifd >= 0) (void)fcntl(ifd, F_SETFD, FD_CLOEXEC);
        int rc = probe_operator_boundaries(ifd);
        if (ifd >= 0) ai_close_bounded(ifd);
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
            intent_fd = open(AEGIS_DEV_INTENT, O_RDWR | O_CLOEXEC);
            if (intent_fd < 0) {
                continue;
            }
            (void)fcntl(intent_fd, F_SETFD, FD_CLOEXEC);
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

        int rc = ai_propose_bounded(intent_fd, &d);
        if (rc == ETIMEDOUT) {
            continue;
        }
        if (rc != EOK) {
            ai_close_bounded(intent_fd);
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
    }

    if (have_timer) timer_delete(tid);
    if (self_coid >= 0) ConnectDetach(self_coid);
    if (chid >= 0) ChannelDestroy(chid);
    if (intent_fd >= 0) ai_close_bounded(intent_fd);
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
