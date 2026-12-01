#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <poll.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>

#include "aegis_protocol.h"

#ifdef __QNX__
#include <secpol/secpol.h>
#include <sys/slog2.h>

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

static int64_t g_drop_until_ns = 0;
static bool g_read_only = false;

static bool gw_cmd_allowed(const char *line) {
    const char *p = strstr(line, "\"cmd\":");
    if (!p) return false;
    p += 6;
    while (*p == ' ' || *p == '\t') p++;
    if (*p != '"') return false;
    p++;
    char cmd[48];
    size_t i = 0;
    while (*p && *p != '"' && i + 1 < sizeof(cmd)) {
        cmd[i++] = *p++;
    }
    cmd[i] = '\0';
    return (strcmp(cmd, "set_target") == 0 ||
            strcmp(cmd, "set_planner_mode") == 0 ||
            strcmp(cmd, "set_mode") == 0 ||
            strcmp(cmd, "freeze_planner") == 0 ||
            strcmp(cmd, "resume_planner") == 0 ||
            strcmp(cmd, "crash_driver") == 0 ||
            strcmp(cmd, "run_secpol_exploit") == 0 ||
            strcmp(cmd, "disarm") == 0 ||
            strcmp(cmd, "rearm_begin") == 0 ||
            strcmp(cmd, "rearm") == 0 ||
            strcmp(cmd, "reset_demo") == 0 ||
            strcmp(cmd, "drop_telemetry") == 0);
}

typedef struct {
    char   buf[6144];
    size_t len;
    size_t sent;
    int    stalled_ticks;
} gw_tx_state_t;

static void gw_tx_reset(gw_tx_state_t *tx) {
    tx->len = 0u;
    tx->sent = 0u;
    tx->stalled_ticks = 0;
}

static void gw_tx_flush(int *client_fd, gw_tx_state_t *tx, size_t *rx_len) {
    while (*client_fd >= 0 && tx->sent < tx->len) {
        ssize_t w = send(*client_fd, tx->buf + tx->sent, tx->len - tx->sent, 0);
        if (w > 0) {
            tx->sent += (size_t)w;
            tx->stalled_ticks = 0;
        } else if (w < 0 && errno == EINTR) {
            continue;
        } else if (w < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
            tx->stalled_ticks += 1;
            if (tx->stalled_ticks >= 30) {
                close(*client_fd);
                *client_fd = -1;
                *rx_len = 0u;
                gw_tx_reset(tx);
            }
            return;
        } else {
            close(*client_fd);
            *client_fd = -1;
            *rx_len = 0u;
            gw_tx_reset(tx);
            return;
        }
    }
    if (tx->sent >= tx->len) {
        gw_tx_reset(tx);
    }
}

static void queue_snapshot_json(int *client_fd, gw_tx_state_t *tx, size_t *rx_len, const aegis_full_snapshot_t *s) {
    if (*client_fd < 0 || tx->len > 0u) return;
    if (monotonic_ns() < g_drop_until_ns) return;

    char events_json[3200];
    size_t off = 0;
    off += (size_t)snprintf(events_json + off, sizeof(events_json) - off, "[");
    int max_emit = s->ring_count < AEGIS_MAX_EVENTS_RING ? s->ring_count : AEGIS_MAX_EVENTS_RING;
    for (int i = 0; i < max_emit; i++) {
        const aegis_event_row_t *r = &s->events[i];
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

    int n = snprintf(
        tx->buf, sizeof(tx->buf),
        "{\"schema\":%u,\"source\":\"qnx_8_0_qemu_target\",\"boot_session\":\"0x%012llX\","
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
        "\"edu_bar0_id\":\"0x%08X\",\"edu_bar0_liveness\":\"0x%08X\","
        "\"edu_irq_count\":%llu,\"edu_irq_raised_count\":%llu,\"edu_irq_handled_count\":%llu,"
        "\"edu_irq_vector\":%d,\"edu_irq_attached\":%s,"
        "\"ckpt_generation\":%llu,\"ckpt_crc_valid\":%s,"
        "\"last_accepted_frame_mode\":%u,\"last_actuated_frame_mode\":%u,\"last_actuated_frame_epoch\":%llu,"
        "\"mode_cbf_projections\":[%llu,%llu,%llu,%llu],"
        "\"mode_stale_rejections\":[%llu,%llu,%llu,%llu],"
        "\"invalid_mode_rejections\":%llu,"
        "\"receipt\":{\"request_id\":\"%s\",\"prev_epoch\":%llu,\"new_epoch\":%llu,\"elapsed_ms\":%lld},"
        "\"events\":%s}\n",
        s->base.schema_version,
        (unsigned long long)s->base.boot_session,
        (long long)s->elapsed_ms,
        (unsigned long long)s->base.authority_epoch,
        (unsigned long long)s->revoked_epoch,
        (unsigned long long)s->base.event_seq,
        s->base.planner_pid, s->prev_planner_pid, s->base.arbiter_pid,
        s->base.driver_pid, s->prev_driver_pid,
        s->planner_frozen ? "true" : "false",
        s->driver_online ? "true" : "false",
        s->motion_mode,
        s->authority_label,
        s->base.planner_mode,
        s->planner_mode_label,
        s->last_reject_reason_str,
        s->rearm_eligible ? "true" : "false",
        s->rearm_block_reason,
        s->recent_secpol_denial ? "true" : "false",
        (long long)s->lease_remaining_ms,
        s->cardiac_phase,
        s->base.tip_pos_mm[0], s->base.tip_pos_mm[1], s->base.tip_pos_mm[2],
        s->wall_witness_mm[0], s->wall_witness_mm[1], s->wall_witness_mm[2],
        s->intent_target_mm[0], s->intent_target_mm[1], s->intent_target_mm[2],
        s->base.raw_vel_mm_s[0], s->base.raw_vel_mm_s[1], s->base.raw_vel_mm_s[2],
        s->base.safe_vel_mm_s[0], s->base.safe_vel_mm_s[1], s->base.safe_vel_mm_s[2],
        s->carotid_radius_mm,
        s->signed_dist_mm,
        s->base.tip_clearance_mm,
        s->base.shaft_clearance_mm,
        s->base.active_branch,
        s->cbf_h_mm,
        s->base.min_clearance_mm,
        s->base.min_cbf_h_mm,
        s->cbf_psi,
        s->base.cbf_active ? "true" : "false",
        s->base.laser_latched_off ? "true" : "false",
        s->base.actuator_output_confirmed ? "true" : "false",
        s->base.driver_actuated ? "true" : "false",
        s->base.infeasible_hold ? "true" : "false",
        s->base.applied_laser_mw,
        (unsigned long long)s->base.cbf_projections_count,
        (unsigned long long)s->base.total_control_ticks,
        (unsigned long long)s->base.boundary_breaches_count,
        (unsigned long long)s->base.secpol_denials_count,
        (unsigned long long)s->base.arbiter_role_denials_count,
        (unsigned long long)s->base.rearm_rejections_count,
        s->base.last_secpol_errno,
        (unsigned long long)s->base.stale_epochs_rejected,
        (unsigned long long)s->base.lease_expiries_count,
        (unsigned long long)s->base.driver_recoveries_count,
        (unsigned long long)s->base.lost_encoder_steps,
        (unsigned long long)s->base.last_planner_seq,
        (unsigned long long)s->base.last_actuated_seq,
        s->base.edu_bar0_id,
        s->base.edu_bar0_liveness,
        (unsigned long long)s->base.edu_irq_handled_count,
        (unsigned long long)s->base.edu_irq_raised_count,
        (unsigned long long)s->base.edu_irq_handled_count,
        s->base.edu_irq_vector,
        s->base.edu_irq_attached ? "true" : "false",
        (unsigned long long)s->base.ckpt_generation,
        s->base.ckpt_crc_valid ? "true" : "false",
        s->last_accepted_frame_mode,
        s->last_actuated_frame_mode,
        (unsigned long long)s->last_actuated_frame_epoch,
        (unsigned long long)s->mode_cbf_projections[0],
        (unsigned long long)s->mode_cbf_projections[1],
        (unsigned long long)s->mode_cbf_projections[2],
        (unsigned long long)s->mode_cbf_projections[3],
        (unsigned long long)s->mode_stale_rejections[0],
        (unsigned long long)s->mode_stale_rejections[1],
        (unsigned long long)s->mode_stale_rejections[2],
        (unsigned long long)s->mode_stale_rejections[3],
        (unsigned long long)s->invalid_mode_rejections,
        s->receipt_req_id,
        (unsigned long long)s->receipt_prev_epoch,
        (unsigned long long)s->receipt_new_epoch,
        (long long)s->receipt_elapsed_ms,
        events_json
    );
    if (n > 0 && (size_t)n < sizeof(tx->buf)) {
        tx->len = (size_t)n;
        tx->sent = 0u;
        tx->stalled_ticks = 0;
        gw_tx_flush(client_fd, tx, rx_len);
    }
}

int main(int argc, char **argv) {
    int port = 8080;
    const char *bind_ip = "0.0.0.0";
    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "--boot-session") == 0 && i + 1 < argc) {
            i++;
        } else if (strcmp(argv[i], "--read-only") == 0) {
            g_read_only = true;
        } else if (strcmp(argv[i], "--bind") == 0 && i + 1 < argc) {
            bind_ip = argv[++i];
        } else if (argv[i][0] >= '0' && argv[i][0] <= '9') {
            port = atoi(argv[i]);
        }
    }

    signal(SIGTERM, on_sigterm);
    signal(SIGINT, on_sigterm);
    signal(SIGPIPE, SIG_IGN);

    int srv = socket(AF_INET, SOCK_STREAM, 0);
    if (srv < 0) {
        perror("socket");
        return EXIT_FAILURE;
    }
    int yes = 1;
    setsockopt(srv, SOL_SOCKET, SO_REUSEADDR, &yes, sizeof(yes));

    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_port = htons((uint16_t)port);
    if (inet_pton(AF_INET, bind_ip, &addr.sin_addr) != 1) {
        fprintf(stderr, "[telemetry_gw] FATAL: invalid --bind IPv4 address '%s'\n", bind_ip);
        close(srv);
        return EXIT_FAILURE;
    }

    if (bind(srv, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
        perror("bind");
        close(srv);
        return EXIT_FAILURE;
    }
    if (listen(srv, 4) != 0) {
        perror("listen");
        close(srv);
        return EXIT_FAILURE;
    }
    fcntl(srv, F_SETFL, O_NONBLOCK);

    fprintf(stdout, "[telemetry_gw pid=%d] listening on %s:%d (mode=%s) -> %s (QNX 8.0 io-sock)\n",
            (int)getpid(), bind_ip, port, g_read_only ? "read_only" : "allowlisted_op", AEGIS_DEV_OPERATOR);
    fflush(stdout);

    int op_fd = -1;
    int client_fd = -1;
    char rx_buf[1024];
    size_t rx_len = 0;
    gw_tx_state_t tx;
    gw_tx_reset(&tx);

    while (g_running) {
        if (op_fd < 0) {
            op_fd = open(AEGIS_DEV_OPERATOR, O_RDWR);
        }

        struct pollfd pfds[2];
        int nfds = 1;
        pfds[0].fd = srv;
        pfds[0].events = POLLIN;
        if (client_fd >= 0) {
            pfds[1].fd = client_fd;
            pfds[1].events = POLLIN | ((tx.len > tx.sent) ? POLLOUT : 0);
            nfds = 2;
        }

        int pr = poll(pfds, (nfds_t)nfds, 33);
        if (pr > 0) {
            if (pfds[0].revents & POLLIN) {
                int c = accept(srv, NULL, NULL);
                if (c >= 0) {
                    if (client_fd >= 0) close(client_fd);
                    client_fd = c;
                    fcntl(client_fd, F_SETFL, O_NONBLOCK);
                    rx_len = 0;
                    gw_tx_reset(&tx);
                }
            }
            if (client_fd >= 0 && nfds == 2 && (pfds[1].revents & (POLLIN | POLLHUP | POLLERR))) {
                ssize_t r = recv(client_fd, rx_buf + rx_len, sizeof(rx_buf) - 1 - rx_len, 0);
                if (r <= 0) {
                    if (r == 0 || (errno != EAGAIN && errno != EWOULDBLOCK)) {
                        close(client_fd);
                        client_fd = -1;
                        rx_len = 0;
                        gw_tx_reset(&tx);
                    }
                } else {
                    rx_len += (size_t)r;
                    rx_buf[rx_len] = '\0';
                    char *nl = NULL;
                    while ((nl = strchr(rx_buf, '\n')) != NULL) {
                        *nl = '\0';
                        if (!g_read_only && gw_cmd_allowed(rx_buf)) {
                            if (strstr(rx_buf, "\"drop_telemetry\"") != NULL) {
                                g_drop_until_ns = monotonic_ns() + 1800000000LL;
                            } else if (op_fd >= 0) {
                                aegis_cmd_req_t cmd;
                                memset(&cmd, 0, sizeof(cmd));
                                snprintf(cmd.json_line, sizeof(cmd.json_line), "%.*s",
                                         (int)(sizeof(cmd.json_line) - 1), rx_buf);
                                if (devctl(op_fd, DCMD_AEGIS_CMD, &cmd, sizeof(cmd), NULL) != EOK) {
                                    close(op_fd);
                                    op_fd = -1;
                                }
                            }
                        }
                        size_t rem = rx_len - (size_t)(nl - rx_buf + 1);
                        memmove(rx_buf, nl + 1, rem);
                        rx_len = rem;
                        rx_buf[rx_len] = '\0';
                    }
                    if (rx_len >= sizeof(rx_buf) - 1) {
                        rx_len = 0;
                    }
                }
            }
            if (client_fd >= 0 && nfds == 2 && (pfds[1].revents & POLLOUT) && tx.len > tx.sent) {
                gw_tx_flush(&client_fd, &tx, &rx_len);
            }
        }

        if (client_fd >= 0 && op_fd >= 0) {
            if (tx.len > tx.sent) {
                gw_tx_flush(&client_fd, &tx, &rx_len);
            } else {
                aegis_full_snapshot_t snap;
                memset(&snap, 0, sizeof(snap));
                if (devctl(op_fd, DCMD_AEGIS_SNAPSHOT, &snap, sizeof(snap), NULL) == EOK) {
                    queue_snapshot_json(&client_fd, &tx, &rx_len, &snap);
                } else {
                    close(op_fd);
                    op_fd = -1;
                }
            }
        }
    }

    if (client_fd >= 0) close(client_fd);
    if (op_fd >= 0) close(op_fd);
    close(srv);
    return 0;
}
#else
int main(void) {
    printf("telemetry_gw targets QNX 8.0 io-sock.\n");
    return 0;
}
#endif
