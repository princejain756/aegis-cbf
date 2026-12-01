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
#include "authority_fsm.h"

#ifdef __QNX__
#include <pthread.h>
#include <secpol/secpol.h>
#include <spawn.h>
#include <sys/neutrino.h>
#include <sys/slog2.h>

typedef struct {
    const char *name;
    const char *bin_name;
    const char *secpol_type;
    const char *wait_dev_a;
    const char *wait_dev_b;
    pid_t       pid;
    int64_t     respawn_at_ns;
    bool        awaiting_ready;
    int64_t     ready_deadline_ns;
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
    int fd = open("/dev/urandom", O_RDONLY | O_CLOEXEC);
    if (fd >= 0) {
        (void)fcntl(fd, F_SETFD, FD_CLOEXEC);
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

typedef enum {
    SUP_PROBE_IDLE = 0,
    SUP_PROBE_HW_RUNNING = 1,
    SUP_PROBE_OP_RUNNING = 2
} sup_probe_stage_t;

static int sup_open_operator_bounded(void) {
    uint64_t tmo_ns = 15000000ULL;
    TimerTimeout(CLOCK_MONOTONIC, _NTO_TIMEOUT_SEND | _NTO_TIMEOUT_REPLY, NULL, &tmo_ns, NULL);
    int fd = open(AEGIS_DEV_OPERATOR, O_RDWR | O_CLOEXEC);
    if (fd >= 0) {
        (void)fcntl(fd, F_SETFD, FD_CLOEXEC);
    }
    return fd;
}

static int sup_devctl_bounded(int fd, int dcmd, void *buf, size_t len) {
    uint64_t tmo_ns = 50000000ULL;
    TimerTimeout(CLOCK_MONOTONIC, _NTO_TIMEOUT_SEND | _NTO_TIMEOUT_REPLY, NULL, &tmo_ns, NULL);
    return devctl(fd, dcmd, buf, len, NULL);
}

static void sup_close_bounded(int fd) {
    if (fd < 0) return;
    uint64_t tmo_ns = 50000000ULL;
    TimerTimeout(CLOCK_MONOTONIC, _NTO_TIMEOUT_SEND | _NTO_TIMEOUT_REPLY, NULL, &tmo_ns, NULL);
    if (close(fd) != 0) {
        ConnectDetach(fd);
    }
}

typedef struct {
    pthread_mutex_t mu;
    int             running;
    uint32_t        arbiter_gen;
    uint32_t        latest_probe_req_seq;
    int             pending_report;
    int32_t         report_pid;
    int32_t         report_errno;
} sup_ipc_shared_t;

static void *op_monitor_thread(void *arg) {
    sup_ipc_shared_t *sh = (sup_ipc_shared_t *)arg;
    int op_fd = -1;
    uint32_t seen_arb_gen = 0u;
    int64_t next_retry_ns = 0;

    while (1) {
        pthread_mutex_lock(&sh->mu);
        int running = sh->running;
        uint32_t cur_arb_gen = sh->arbiter_gen;
        int has_report = sh->pending_report;
        int32_t rep_pid = sh->report_pid;
        int32_t rep_errno = sh->report_errno;
        pthread_mutex_unlock(&sh->mu);

        if (!running) break;

        if (cur_arb_gen != seen_arb_gen) {
            seen_arb_gen = cur_arb_gen;
            if (op_fd >= 0) {
                sup_close_bounded(op_fd);
                op_fd = -1;
            }
            next_retry_ns = 0;
        }

        int64_t now = monotonic_ns();
        if (op_fd < 0 && now >= next_retry_ns) {
            op_fd = sup_open_operator_bounded();
            if (op_fd < 0) {
                next_retry_ns = now + 200000000LL;
            }
        }

        if (op_fd >= 0 && now >= next_retry_ns) {
            if (has_report) {
                aegis_sup_probe_report_t rep = { rep_pid, rep_errno };
                int rc = sup_devctl_bounded(op_fd, DCMD_AEGIS_EXPLOIT_PROBE, &rep, sizeof(rep));
                if (rc == EOK) {
                    pthread_mutex_lock(&sh->mu);
                    sh->pending_report = 0;
                    pthread_mutex_unlock(&sh->mu);
                } else if (rc == ETIMEDOUT) {
                    next_retry_ns = now + 200000000LL;
                } else {
                    sup_close_bounded(op_fd);
                    op_fd = -1;
                    next_retry_ns = now + 200000000LL;
                }
            }

            if (op_fd >= 0 && now >= next_retry_ns) {
                aegis_full_snapshot_t snap;
                memset(&snap, 0, sizeof(snap));
                int rc = sup_devctl_bounded(op_fd, DCMD_AEGIS_SNAPSHOT, &snap, sizeof(snap));
                if (rc == EOK) {
                    pthread_mutex_lock(&sh->mu);
                    sh->latest_probe_req_seq = snap.exploit_probe_req_seq;
                    pthread_mutex_unlock(&sh->mu);
                } else if (rc == ETIMEDOUT) {
                    next_retry_ns = now + 200000000LL;
                } else {
                    sup_close_bounded(op_fd);
                    op_fd = -1;
                    next_retry_ns = now + 200000000LL;
                }
            }
        }
        usleep(50000);
    }

    if (op_fd >= 0) {
        sup_close_bounded(op_fd);
    }
    return NULL;
}

static pid_t spawn_confined_ai_probe(const char *bin_dir, const char *session_arg, const char *flag, bool with_errno_exit) {
    char path[256];
    snprintf(path, sizeof(path), "%s/ai_planner", bin_dir);
    char *argv[6];
    int idx = 0;
    argv[idx++] = path;
    argv[idx++] = (char *)flag;
    if (with_errno_exit) {
        argv[idx++] = (char *)"--probe-errno-exit";
    }
    argv[idx++] = (char *)"--boot-session";
    argv[idx++] = (char *)session_arg;
    argv[idx] = NULL;
    pid_t child_pid = -1;
    if (spawn_confined_argv(path, argv, "aegis_ai_t", &child_pid) != 0) {
        return -1;
    }
    return child_pid;
}

static int sup_stat_bounded(const char *path, struct stat *st) {
    uint64_t tmo_ns = 15000000ULL;
    TimerTimeout(CLOCK_MONOTONIC, _NTO_TIMEOUT_SEND | _NTO_TIMEOUT_REPLY, NULL, &tmo_ns, NULL);
    return stat(path, st);
}

static bool child_devices_ready(const child_proc_t *c) {
    struct stat st;
    bool ok_a = (c->wait_dev_a == NULL) ||
                (sup_stat_bounded(c->wait_dev_a, &st) == 0 || errno == EPERM || errno == EACCES);
    bool ok_b = (c->wait_dev_b == NULL) ||
                (sup_stat_bounded(c->wait_dev_b, &st) == 0 || errno == EPERM || errno == EACCES);
    return ok_a && ok_b;
}

static pid_t spawn_role(const char *bin_dir, const char *session_arg, child_proc_t *c, bool wait_sync) {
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
    c->awaiting_ready = false;
    c->ready_deadline_ns = 0;
    fprintf(stdout, "[supervisor_d pid=%d] spawned %s as pid=%d type=%s session=%s\n",
            (int)getpid(), c->name, (int)pid, c->secpol_type, session_arg);
    fflush(stdout);

    if (c->wait_dev_a != NULL || c->wait_dev_b != NULL) {
        if (!wait_sync) {
            c->awaiting_ready = true;
            c->ready_deadline_ns = monotonic_ns() + 4000000000LL;
            return pid;
        }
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
            if (child_devices_ready(c)) break;
            usleep(50000);
        }
        if (!child_devices_ready(c)) {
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
        { "drv_pci_stage",  "drv_pci_stage",  "aegis_drv_t", AEGIS_DEV_STAGE_HW, NULL,               -1, 0, false, 0 },
        { "safety_arbiter", "safety_arbiter", "aegis_arb_t", AEGIS_DEV_INTENT,   AEGIS_DEV_OPERATOR, -1, 0, false, 0 },
        { "ai_planner",     "ai_planner",     "aegis_ai_t",  NULL,               NULL,               -1, 0, false, 0 },
        { "telemetry_gw",   "telemetry_gw",   "aegis_net_t", NULL,               NULL,               -1, 0, false, 0 }
    };

    for (int i = 0; i < 4; i++) {
        if (spawn_role(bin_dir, session_arg, &procs[i], true) <= 0) {
            fprintf(stderr, "[supervisor_d FATAL] startup aborted because %s failed closed\n", procs[i].name);
            fflush(stderr);
            for (int j = i - 1; j >= 0; j--) {
                if (procs[j].pid > 0) kill(procs[j].pid, SIGTERM);
            }
            return EXIT_FAILURE;
        }
    }

    sup_ipc_shared_t shared;
    memset(&shared, 0, sizeof(shared));
    pthread_mutex_init(&shared.mu, NULL);
    shared.running = 1;

    pthread_t ipc_tid;
    if (pthread_create(&ipc_tid, NULL, op_monitor_thread, &shared) == 0) {
        pthread_detach(ipc_tid);
    }

    uint32_t last_probe_seq = 0u;
    sup_probe_stage_t probe_stage = SUP_PROBE_IDLE;
    pid_t probe_pid = -1;
    int64_t probe_deadline_ns = 0;

    while (g_running) {
        int status = 0;
        pid_t dead = -1;
        while ((dead = waitpid(-1, &status, WNOHANG)) > 0) {
            if (dead == probe_pid && (WIFEXITED(status) || WIFSIGNALED(status))) {
                if (probe_stage == SUP_PROBE_HW_RUNNING) {
                    bool is_denial = false;
                    int obs_errno = aegis_decode_probe_wait_status(status, &is_denial);
                    if (is_denial) {
                        pthread_mutex_lock(&shared.mu);
                        shared.report_pid = (int32_t)dead;
                        shared.report_errno = (int32_t)obs_errno;
                        shared.pending_report = 1;
                        pthread_mutex_unlock(&shared.mu);
                    }
                    probe_pid = spawn_confined_ai_probe(bin_dir, session_arg, "--probe-operator", false);
                    if (probe_pid > 0) {
                        probe_stage = SUP_PROBE_OP_RUNNING;
                        probe_deadline_ns = monotonic_ns() + 2000000000LL;
                    } else {
                        probe_stage = SUP_PROBE_IDLE;
                        probe_deadline_ns = 0;
                    }
                } else {
                    probe_pid = -1;
                    probe_stage = SUP_PROBE_IDLE;
                    probe_deadline_ns = 0;
                }
                continue;
            }
            if (WIFEXITED(status) || WIFSIGNALED(status)) {
                int sig = WIFSIGNALED(status) ? WTERMSIG(status) : 0;
                int code = WIFEXITED(status) ? WEXITSTATUS(status) : 0;
                for (int i = 0; i < 4; i++) {
                    if (procs[i].pid == dead) {
                        procs[i].pid = -1;
                        procs[i].awaiting_ready = false;
                        procs[i].ready_deadline_ns = 0;
                        procs[i].respawn_at_ns = monotonic_ns() + 800000000LL;
                        if (i == 1) {
                            pthread_mutex_lock(&shared.mu);
                            shared.arbiter_gen += 1u;
                            pthread_mutex_unlock(&shared.mu);
                        }
                        fprintf(stdout,
                                "[supervisor_d] %s pid=%d exited (sig=%d code=%d); scheduling respawn in 800ms (authority stays held)\n",
                                procs[i].name, (int)dead, sig, code);
                        fflush(stdout);
                        break;
                    }
                }
            }
        }

        int64_t now = monotonic_ns();
        if (probe_pid > 0 && probe_deadline_ns > 0 && now >= probe_deadline_ns) {
            kill(probe_pid, SIGKILL);
            probe_deadline_ns = now + 200000000LL;
        }

        pthread_mutex_lock(&shared.mu);
        uint32_t req_seq = shared.latest_probe_req_seq;
        pthread_mutex_unlock(&shared.mu);

        if (req_seq < last_probe_seq) {
            last_probe_seq = req_seq;
        }
        if (probe_stage == SUP_PROBE_IDLE && req_seq > last_probe_seq) {
            last_probe_seq = req_seq;
            probe_pid = spawn_confined_ai_probe(bin_dir, session_arg, "--probe-once", true);
            if (probe_pid > 0) {
                probe_stage = SUP_PROBE_HW_RUNNING;
                probe_deadline_ns = now + 2000000000LL;
            }
        }

        now = monotonic_ns();
        for (int i = 0; i < 4; i++) {
            if (procs[i].pid < 0 && procs[i].respawn_at_ns > 0 && now >= procs[i].respawn_at_ns) {
                if (spawn_role(bin_dir, session_arg, &procs[i], false) <= 0) {
                    fprintf(stderr, "[supervisor_d FATAL] respawn of %s failed closed; aborting supervisor\n", procs[i].name);
                    fflush(stderr);
                    g_running = 0;
                    break;
                }
            }
            if (procs[i].pid > 0 && procs[i].awaiting_ready) {
                if (child_devices_ready(&procs[i])) {
                    procs[i].awaiting_ready = false;
                    procs[i].ready_deadline_ns = 0;
                } else if (now >= procs[i].ready_deadline_ns) {
                    fprintf(stderr, "[supervisor_d FATAL] timed out waiting for respawned %s device nodes (%s %s)\n",
                            procs[i].name,
                            procs[i].wait_dev_a ? procs[i].wait_dev_a : "-",
                            procs[i].wait_dev_b ? procs[i].wait_dev_b : "-");
                    fflush(stderr);
                    kill(procs[i].pid, SIGTERM);
                    procs[i].pid = -1;
                    procs[i].awaiting_ready = false;
                    g_running = 0;
                    break;
                }
            }
        }
        usleep(50000);
    }

    pthread_mutex_lock(&shared.mu);
    shared.running = 0;
    pthread_mutex_unlock(&shared.mu);

    if (probe_pid > 0) kill(probe_pid, SIGTERM);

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
