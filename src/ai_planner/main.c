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

static int64_t monotonic_ns(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000000000LL + (int64_t)ts.tv_nsec;
}

#ifdef __QNX__
#include <secpol/secpol.h>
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

int main(int argc, char **argv) {
    bool probe_once = false;
    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "--probe-once") == 0) {
            probe_once = true;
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

    signal(SIGTERM, on_sigterm);
    signal(SIGINT, on_sigterm);

    int intent_fd = -1;
    uint64_t seq = 0u;
    uint64_t known_epoch = 0u;
    fprintf(stdout, "[ai_planner pid=%d] daemon online; proposing trajectory intents to %s\n",
            (int)getpid(), AEGIS_DEV_INTENT);
    fflush(stdout);

    double t_sec = 0.0;
    while (g_running) {
        if (intent_fd < 0) {
            intent_fd = open(AEGIS_DEV_INTENT, O_RDWR);
            if (intent_fd < 0) {
                usleep(50000);
                continue;
            }
        }

        int64_t now = monotonic_ns();
        seq += 1u;
        t_sec += 0.033;

        aegis_intent_devctl_t d;
        memset(&d, 0, sizeof(d));
        d.req.planner_pid = (int32_t)getpid();
        d.req.secpol_probe_errno = 0u;

        d.req.frame.magic = AEGIS_PROTO_MAGIC;
        d.req.frame.version = AEGIS_PROTO_VERSION;
        d.req.frame.boot_session = 0x0041u;
        d.req.frame.authority_epoch = known_epoch;
        d.req.frame.sequence = seq;
        d.req.frame.valid_until_ns = now + 200000000LL;
        d.req.frame.vel_mm_s[0] = 4.0 * cos(t_sec * 0.7);
        d.req.frame.vel_mm_s[1] = -3.0 * sin(t_sec * 0.9);
        d.req.frame.vel_mm_s[2] = 2.0 * sin(t_sec * 0.5);
        d.req.frame.laser_req_mw = 850u;

        int rc = devctl(intent_fd, DCMD_AEGIS_PROPOSE, &d, sizeof(d), NULL);
        if (rc != EOK) {
            close(intent_fd);
            intent_fd = -1;
            usleep(50000);
            continue;
        }

        if (d.reply.authority_state == AEGIS_AUTH_ARMED) {
            known_epoch = d.reply.authority_epoch;
        }

        if (d.reply.run_exploit_probe != 0) {
            int probe_err = probe_stage_hw_access();
            int32_t report = (int32_t)probe_err;
            devctl(intent_fd, DCMD_AEGIS_EXPLOIT_PROBE, &report, sizeof(report), NULL);
            fprintf(stdout, "[ai_planner pid=%d] live exploit open(%s) -> errno=%d (%s)\n",
                    (int)getpid(), AEGIS_DEV_STAGE_HW, probe_err, strerror(probe_err));
            fflush(stdout);
        }

        usleep(33333);
    }

    if (intent_fd >= 0) close(intent_fd);
    return 0;
}
#else
int main(int argc, char **argv) {
    (void)argc;
    (void)argv;
    printf("ai_planner targets QNX 8.0 under type aegis_ai_t (mon=%lld).\n", (long long)monotonic_ns());
    return 0;
}
#endif
