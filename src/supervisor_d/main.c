#include <errno.h>
#include <fcntl.h>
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
    const char *wait_dev_a;
    const char *wait_dev_b;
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

static uint64_t mint_boot_session(void) {
    uint64_t s = 0u;
    int fd = open("/dev/urandom", O_RDONLY);
    if (fd >= 0) {
        ssize_t n = read(fd, &s, sizeof(s));
        close(fd);
        if (n == (ssize_t)sizeof(s) && s != 0u) {
            return (s & 0x0000FFFFFFFFFFFFULL) | 0x0001000000000000ULL;
        }
    }
    fprintf(stderr, "[supervisor_d] FATAL: /dev/urandom entropy read failed; failing closed\n");
    exit(EXIT_FAILURE);
}

static int spawn_confined_argv(const char *path, char *const argv[], const char *secpol_type, pid_t *out_pid) {
    posix_spawnattr_t attr;
    if (posix_spawnattr_init(&attr) != 0) {
        perror("posix_spawnattr_init");
        return -1;
    }

    int sec_rc = secpol_posix_spawnattr_settypeid(NULL, &attr, secpol_type, 0);
    if (sec_rc != 0) {
        fprintf(stderr,
                "[supervisor_d FATAL] secpol_posix_spawnattr_settypeid(%s) failed: rc=%d (%s); failing closed (zero inherited type fallback)\n",
                secpol_type, sec_rc, strerror(sec_rc));
        fflush(stderr);
        posix_spawnattr_destroy(&attr);
        return -1;
    }

    extern char **environ;
    pid_t pid = -1;
    int rc = posix_spawn(&pid, path, NULL, &attr, argv, environ);
    posix_spawnattr_destroy(&attr);
    if (rc != 0) {
        fprintf(stderr, "[supervisor_d FATAL] posix_spawn(%s) failed: %s\n", path, strerror(rc));
        fflush(stderr);
        return -1;
    }
    *out_pid = pid;
    return 0;
}

static int run_confined_ai_probe(const char *bin_dir, const char *session_arg, const char *flag, pid_t *out_pid) {
    char path[256];
    snprintf(path, sizeof(path), "%s/ai_planner", bin_dir);
    char *argv[5];
    argv[0] = path;
    argv[1] = (char *)flag;
    argv[2] = (char *)"--boot-session";
    argv[3] = (char *)session_arg;
    argv[4] = NULL;
    pid_t child_pid = -1;
    if (spawn_confined_argv(path, argv, "aegis_ai_t", &child_pid) != 0) {
        return -1;
    }
    if (out_pid) *out_pid = child_pid;
    int wstatus = 0;
    if (waitpid(child_pid, &wstatus, 0) != child_pid) {
        return -1;
    }
    return WIFEXITED(wstatus) ? WEXITSTATUS(wstatus) : -1;
}

static pid_t spawn_role(const char *bin_dir, const char *session_arg, child_proc_t *c) {
    char path[256];
    snprintf(path, sizeof(path), "%s/%s", bin_dir, c->bin_name);

    char *argv[4];
    argv[0] = path;
    argv[1] = (char *)"--boot-session";
    argv[2] = (char *)session_arg;
    argv[3] = NULL;

    pid_t pid = -1;
    if (spawn_confined_argv(path, argv, c->secpol_type, &pid) != 0) {
        return -1;
    }

    c->pid = pid;
    c->respawn_at_ns = 0;
    fprintf(stdout, "[supervisor_d pid=%d] spawned %s as pid=%d type=%s session=%s\n",
            (int)getpid(), c->name, (int)pid, c->secpol_type, session_arg);
    fflush(stdout);

    if (c->wait_dev_a != NULL || c->wait_dev_b != NULL) {
        struct stat st;
        for (int i = 0; i < 80; i++) {
            int wstatus = 0;
            pid_t dead = waitpid(pid, &wstatus, WNOHANG);
            if (dead == pid) {
                fprintf(stderr, "[supervisor_d FATAL] %s pid=%d exited before attaching device nodes (fail closed)\n",
                        c->name, (int)pid);
                fflush(stderr);
                c->pid = -1;
                return -1;
            }
            bool ok_a = (c->wait_dev_a == NULL) || (stat(c->wait_dev_a, &st) == 0 || errno == EPERM || errno == EACCES);
            bool ok_b = (c->wait_dev_b == NULL) || (stat(c->wait_dev_b, &st) == 0 || errno == EPERM || errno == EACCES);
            if (ok_a && ok_b) break;
            usleep(50000);
        }
        bool fin_a = (c->wait_dev_a == NULL) || (stat(c->wait_dev_a, &st) == 0 || errno == EPERM || errno == EACCES);
        bool fin_b = (c->wait_dev_b == NULL) || (stat(c->wait_dev_b, &st) == 0 || errno == EPERM || errno == EACCES);
        if (!fin_a || !fin_b) {
            fprintf(stderr, "[supervisor_d FATAL] timed out waiting for %s device nodes (%s %s)\n",
                    c->name,
                    c->wait_dev_a ? c->wait_dev_a : "-",
                    c->wait_dev_b ? c->wait_dev_b : "-");
            fflush(stderr);
            kill(pid, SIGTERM);
            c->pid = -1;
            return -1;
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

    uint64_t boot_session = mint_boot_session();
    char session_arg[32];
    snprintf(session_arg, sizeof(session_arg), "0x%012llX", (unsigned long long)boot_session);

    child_proc_t procs[4] = {
        { "drv_pci_stage",  "drv_pci_stage",  "aegis_drv_t", AEGIS_DEV_STAGE_HW, NULL,               -1, 0 },
        { "safety_arbiter", "safety_arbiter", "aegis_arb_t", AEGIS_DEV_INTENT,   AEGIS_DEV_OPERATOR, -1, 0 },
        { "ai_planner",     "ai_planner",     "aegis_ai_t",  NULL,               NULL,               -1, 0 },
        { "telemetry_gw",   "telemetry_gw",   "aegis_net_t", NULL,               NULL,               -1, 0 }
    };

    for (int i = 0; i < 4; i++) {
        if (spawn_role(bin_dir, session_arg, &procs[i]) <= 0) {
            fprintf(stderr, "[supervisor_d FATAL] startup aborted because %s failed closed\n", procs[i].name);
            fflush(stderr);
            for (int j = i - 1; j >= 0; j--) {
                if (procs[j].pid > 0) kill(procs[j].pid, SIGTERM);
            }
            return EXIT_FAILURE;
        }
    }

    int op_fd = -1;
    uint32_t last_probe_seq = 0u;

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

        if (op_fd < 0) {
            op_fd = open(AEGIS_DEV_OPERATOR, O_RDWR);
        }
        if (op_fd >= 0) {
            aegis_full_snapshot_t snap;
            memset(&snap, 0, sizeof(snap));
            if (devctl(op_fd, DCMD_AEGIS_SNAPSHOT, &snap, sizeof(snap), NULL) == EOK) {
                if (snap.exploit_probe_req_seq > last_probe_seq) {
                    last_probe_seq = snap.exploit_probe_req_seq;
                    pid_t hw_probe_pid = -1;
                    if (run_confined_ai_probe(bin_dir, session_arg, "--probe-once", &hw_probe_pid) == 0 && hw_probe_pid > 0) {
                        aegis_sup_probe_report_t rep = { (int32_t)hw_probe_pid, EPERM };
                        devctl(op_fd, DCMD_AEGIS_EXPLOIT_PROBE, &rep, sizeof(rep), NULL);
                    }
                    (void)run_confined_ai_probe(bin_dir, session_arg, "--probe-operator", NULL);
                }
            } else {
                close(op_fd);
                op_fd = -1;
            }
        }

        int64_t now = monotonic_ns();
        for (int i = 0; i < 4; i++) {
            if (procs[i].pid < 0 && procs[i].respawn_at_ns > 0 && now >= procs[i].respawn_at_ns) {
                if (spawn_role(bin_dir, session_arg, &procs[i]) <= 0) {
                    fprintf(stderr, "[supervisor_d FATAL] respawn of %s failed closed; aborting supervisor\n", procs[i].name);
                    fflush(stderr);
                    g_running = 0;
                    break;
                }
            }
        }
        usleep(50000);
    }

    if (op_fd >= 0) close(op_fd);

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
