#include <errno.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#include "aegis_protocol.h"

#ifdef __QNX__
#include <secpol/secpol.h>
#include <spawn.h>
#include <sys/slog2.h>

typedef struct {
    const char *name;
    const char *bin_name;
    const char *secpol_type;
    const char *wait_dev;
    pid_t       pid;
    int64_t     respawn_at_ns;
} child_proc_t;

static volatile sig_atomic_t g_running = 1;
static void on_sigterm(int sig) {
    (void)sig;
    g_running = 0;
}

static int64_t monotonic_ns(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000000000LL + (int64_t)ts.tv_nsec;
}

static pid_t spawn_role(const char *bin_dir, child_proc_t *c) {
    char path[256];
    snprintf(path, sizeof(path), "%s/%s", bin_dir, c->bin_name);

    posix_spawnattr_t attr;
    if (posix_spawnattr_init(&attr) != 0) {
        perror("posix_spawnattr_init");
        return -1;
    }

    int sec_rc = secpol_posix_spawnattr_settypeid(NULL, &attr, c->secpol_type, 0);
    if (sec_rc != 0) {
        fprintf(stderr, "[supervisor_d] note: secpol_posix_spawnattr_settypeid(%s) returned %d (%s); spawning with inherited type\n",
                c->secpol_type, sec_rc, strerror(sec_rc));
    }

    char *argv[2];
    argv[0] = path;
    argv[1] = NULL;
    extern char **environ;

    pid_t pid = -1;
    int rc = posix_spawn(&pid, path, NULL, &attr, argv, environ);
    posix_spawnattr_destroy(&attr);
    if (rc != 0) {
        fprintf(stderr, "[supervisor_d] posix_spawn(%s) failed: %s\n", path, strerror(rc));
        return -1;
    }

    c->pid = pid;
    c->respawn_at_ns = 0;
    fprintf(stdout, "[supervisor_d pid=%d] spawned %s as pid=%d type=%s\n",
            (int)getpid(), c->name, (int)pid, c->secpol_type);
    fflush(stdout);

    if (c->wait_dev != NULL) {
        struct stat st;
        for (int i = 0; i < 60; i++) {
            if (stat(c->wait_dev, &st) == 0) break;
            usleep(50000);
        }
    }
    return pid;
}

int main(int argc, char **argv) {
    const char *bin_dir = "/system/bin";
    for (int i = 1; i + 1 < argc; i++) {
        if (strcmp(argv[i], "--bin-dir") == 0) {
            bin_dir = argv[i + 1];
        }
    }

    signal(SIGTERM, on_sigterm);
    signal(SIGINT, on_sigterm);

    child_proc_t procs[4] = {
        { "drv_pci_stage",  "drv_pci_stage",  "aegis_drv_t", AEGIS_DEV_STAGE_HW, -1, 0 },
        { "safety_arbiter", "safety_arbiter", "aegis_arb_t", AEGIS_DEV_INTENT,   -1, 0 },
        { "ai_planner",     "ai_planner",     "aegis_ai_t",  NULL,               -1, 0 },
        { "telemetry_gw",   "telemetry_gw",   "aegis_net_t", NULL,               -1, 0 }
    };

    for (int i = 0; i < 4; i++) {
        spawn_role(bin_dir, &procs[i]);
    }

    while (g_running) {
        int status = 0;
        pid_t dead = waitpid(-1, &status, WNOHANG);
        if (dead > 0 && (WIFEXITED(status) || WIFSIGNALED(status))) {
            int sig = WIFSIGNALED(status) ? WTERMSIG(status) : 0;
            int code = WIFEXITED(status) ? WEXITSTATUS(status) : 0;
            for (int i = 0; i < 4; i++) {
                if (procs[i].pid == dead) {
                    procs[i].pid = -1;
                    procs[i].respawn_at_ns = monotonic_ns() + 800000000LL;
                    fprintf(stdout,
                            "[supervisor_d] %s pid=%d exited (sig=%d code=%d); scheduling respawn in 800ms (authority stays held)\n",
                            procs[i].name, (int)dead, sig, code);
                    fflush(stdout);
                    break;
                }
            }
        }

        int64_t now = monotonic_ns();
        for (int i = 0; i < 4; i++) {
            if (procs[i].pid < 0 && procs[i].respawn_at_ns > 0 && now >= procs[i].respawn_at_ns) {
                spawn_role(bin_dir, &procs[i]);
            }
        }
        usleep(50000);
    }

    for (int i = 3; i >= 0; i--) {
        if (procs[i].pid > 0) {
            kill(procs[i].pid, SIGTERM);
        }
    }
    return 0;
}
#else
int main(void) {
    printf("supervisor_d targets QNX 8.0.\n");
    return 0;
}
#endif
