#ifndef __QNX__
#define _POSIX_C_SOURCE 200809L
#endif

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

typedef enum {
    GW_CMD_REJECT = 0,
    GW_CMD_FORWARD_ARBITER = 1,
    GW_CMD_DROP_TELEMETRY = 2
} gw_cmd_action_t;

static gw_cmd_action_t gw_classify_cmd(const char *line, bool read_only, aegis_parsed_cmd_t *parsed_out) {
    aegis_parsed_cmd_t parsed;
    if (!aegis_parse_operator_cmd_json(line, read_only, &parsed)) {
        return GW_CMD_REJECT;
    }
    if (parsed_out) {
        *parsed_out = parsed;
    }
    if (parsed.kind == AEGIS_CMD_DROP_TELEMETRY) {
        return GW_CMD_DROP_TELEMETRY;
    }
    return GW_CMD_FORWARD_ARBITER;
}

static bool gw_set_nonblocking(int fd) {
    if (fd < 0) return false;
    int flags = fcntl(fd, F_GETFL, 0);
    if (flags < 0) return false;
    return fcntl(fd, F_SETFL, flags | O_NONBLOCK) == 0;
}

static void gw_set_cloexec(int fd) {
    if (fd < 0) return;
    int flags = fcntl(fd, F_GETFD, 0);
    if (flags >= 0) {
        (void)fcntl(fd, F_SETFD, flags | FD_CLOEXEC);
    } else {
        (void)fcntl(fd, F_SETFD, FD_CLOEXEC);
    }
}

typedef struct {
    char   buf[8192];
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

typedef void (*gw_cmd_cb_t)(const char *line, void *ctx);

static void gw_handle_poll_events(
    int srv,
    const struct pollfd *pfds,
    int nfds,
    int *client_fd,
    char *rx_buf,
    size_t rx_cap,
    size_t *rx_len,
    gw_tx_state_t *tx,
    gw_cmd_cb_t on_cmd,
    void *ctx,
    uint64_t *conn_gen,
    uint32_t *out_link_reason
) {
    const int polled_client_fd = (nfds == 2) ? pfds[1].fd : -1;
    const short polled_client_revents = (nfds == 2) ? pfds[1].revents : 0;
    bool disconnected = false;
    if (out_link_reason) *out_link_reason = 0u;

    if (*client_fd >= 0 && *client_fd == polled_client_fd &&
        (polled_client_revents & (POLLIN | POLLHUP | POLLERR | POLLNVAL))) {
        if (polled_client_revents & POLLNVAL) {
            close(*client_fd);
            *client_fd = -1;
            *rx_len = 0u;
            gw_tx_reset(tx);
            disconnected = true;
        } else {
            ssize_t r = recv(*client_fd, rx_buf + *rx_len, rx_cap - 1u - *rx_len, 0);
            if (r <= 0) {
                if (r == 0 || (errno != EAGAIN && errno != EWOULDBLOCK)) {
                    close(*client_fd);
                    *client_fd = -1;
                    *rx_len = 0u;
                    gw_tx_reset(tx);
                    disconnected = true;
                }
            } else {
                *rx_len += (size_t)r;
                rx_buf[*rx_len] = '\0';
                char *nl = NULL;
                while ((nl = strchr(rx_buf, '\n')) != NULL) {
                    *nl = '\0';
                    if (on_cmd) {
                        on_cmd(rx_buf, ctx);
                    }
                    size_t rem = *rx_len - (size_t)(nl - rx_buf + 1);
                    memmove(rx_buf, nl + 1, rem);
                    *rx_len = rem;
                    rx_buf[*rx_len] = '\0';
                }
                if (*rx_len >= rx_cap - 1u) {
                    /* Fail closed on unterminated oversized command line instead of silently dropping prefix. */
                    close(*client_fd);
                    *client_fd = -1;
                    *rx_len = 0u;
                    gw_tx_reset(tx);
                    disconnected = true;
                }
            }
        }
    }

    if (*client_fd >= 0 && *client_fd == polled_client_fd &&
        (polled_client_revents & POLLOUT) && tx->len > tx->sent) {
        gw_tx_flush(client_fd, tx, rx_len);
        if (*client_fd < 0) {
            disconnected = true;
        }
    }

    if (pfds[0].revents & POLLIN) {
        int c = accept(srv, NULL, NULL);
        if (c >= 0) {
            gw_set_cloexec(c);
            if (!gw_set_nonblocking(c)) {
                close(c);
            } else {
                bool replaced = (*client_fd >= 0);
                if (replaced) close(*client_fd);
                *client_fd = c;
                *rx_len = 0u;
                gw_tx_reset(tx);
                if (conn_gen) *conn_gen += 1u;
                if (out_link_reason && (replaced || disconnected)) {
                    *out_link_reason = AEGIS_OP_LINK_REASON_REPLACED;
                }
                return;
            }
        }
    }

    if (disconnected) {
        if (conn_gen) *conn_gen += 1u;
        if (out_link_reason) *out_link_reason = AEGIS_OP_LINK_REASON_DISCONNECT;
    }
}

#ifdef __QNX__
#include <secpol/secpol.h>
#include <sys/neutrino.h>
#include <sys/slog2.h>

static int gw_open_operator_bounded(bool read_only) {
    uint64_t tmo_ns = 50000000ULL;
    TimerTimeout(CLOCK_MONOTONIC, _NTO_TIMEOUT_SEND | _NTO_TIMEOUT_REPLY, NULL, &tmo_ns, NULL);
    int fd = open(AEGIS_DEV_OPERATOR, (read_only ? O_RDONLY : O_RDWR) | O_CLOEXEC);
    gw_set_cloexec(fd);
    return fd;
}

static int gw_arb_devctl_bounded(int fd, int dcmd, void *buf, size_t len) {
    uint64_t tmo_ns = 50000000ULL;
    TimerTimeout(CLOCK_MONOTONIC, _NTO_TIMEOUT_SEND | _NTO_TIMEOUT_REPLY, NULL, &tmo_ns, NULL);
    return devctl(fd, dcmd, buf, len, NULL);
}

static void gw_close_bounded(int fd) {
    if (fd < 0) return;
    uint64_t tmo_ns = 50000000ULL;
    TimerTimeout(CLOCK_MONOTONIC, _NTO_TIMEOUT_SEND | _NTO_TIMEOUT_REPLY, NULL, &tmo_ns, NULL);
    if (close(fd) != 0) {
        ConnectDetach(fd);
    }
}

typedef struct {
    int      *op_fd;
    uint64_t *conn_gen;
} qnx_gw_ctx_t;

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

static void qnx_on_cmd(const char *line, void *ctx) {
    qnx_gw_ctx_t *qctx = (qnx_gw_ctx_t *)ctx;
    int *op_fd = qctx->op_fd;
    aegis_parsed_cmd_t parsed;
    gw_cmd_action_t action = gw_classify_cmd(line, g_read_only, &parsed);
    if ((action == GW_CMD_FORWARD_ARBITER || action == GW_CMD_DROP_TELEMETRY) && *op_fd >= 0) {
        aegis_cmd_req_t cmd;
        memset(&cmd, 0, sizeof(cmd));
        cmd.magic = AEGIS_PROTO_MAGIC;
        cmd.version = AEGIS_PROTO_VERSION;
        cmd.op_conn_gen = *(qctx->conn_gen);
        cmd.parsed = parsed;
        snprintf(cmd.json_line, sizeof(cmd.json_line), "%.*s",
                 (int)(sizeof(cmd.json_line) - 1), line);
        int rc = gw_arb_devctl_bounded(*op_fd, DCMD_AEGIS_CMD, &cmd, sizeof(cmd));
        if (rc == EOK && action == GW_CMD_DROP_TELEMETRY) {
            g_drop_until_ns = monotonic_ns() + 1800000000LL;
        } else if (rc != EOK && rc != ETIMEDOUT && rc != EACCES && rc != EPERM && rc != EINVAL) {
            gw_close_bounded(*op_fd);
            *op_fd = -1;
        }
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
        "\"arbiter_incarnation\":\"0x%016llX\","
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
        "\"arbiter_restarts_count\":%llu,"
        "\"session_witness_persisted\":%s,"
        "\"sync\":{\"nonce\":\"%s\",\"elapsed_ms\":%lld},"
        "\"disarm_ack\":{\"request_id\":\"%s\",\"epoch\":%llu,\"elapsed_ms\":%lld,\"operator_id\":\"%s\",\"boot_session\":\"0x%llX\",\"arbiter_incarnation\":\"0x%llX\"},"
        "\"receipt\":{\"request_id\":\"%s\",\"prev_epoch\":%llu,\"new_epoch\":%llu,\"elapsed_ms\":%lld},"
        "\"events\":%s}\n",
        s->base.schema_version,
        (unsigned long long)s->base.boot_session,
        (unsigned long long)s->base.arbiter_incarnation,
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
        (unsigned long long)s->arbiter_restarts_count,
        s->session_witness_persisted ? "true" : "false",
        s->sync_nonce,
        (long long)s->sync_elapsed_ms,
        s->disarm_ack_request_id,
        (unsigned long long)s->disarm_ack_epoch,
        (long long)s->disarm_ack_elapsed_ms,
        s->disarm_ack_operator_id,
        (unsigned long long)s->disarm_ack_boot_session,
        (unsigned long long)s->disarm_ack_incarnation,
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
    gw_set_cloexec(srv);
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
    if (!gw_set_nonblocking(srv)) {
        perror("fcntl(srv, O_NONBLOCK)");
        close(srv);
        return EXIT_FAILURE;
    }

    fprintf(stdout, "[telemetry_gw pid=%d] listening on %s:%d (mode=%s) -> %s (QNX 8.0 io-sock)\n",
            (int)getpid(), bind_ip, port, g_read_only ? "read_only" : "allowlisted_op", AEGIS_DEV_OPERATOR);
    fflush(stdout);

    int op_fd = -1;
    int client_fd = -1;
    char rx_buf[1024];
    size_t rx_len = 0;
    gw_tx_state_t tx;
    gw_tx_reset(&tx);
    uint64_t gw_base = (((uint64_t)(monotonic_ns() / 1000LL) & 0x00000FFFFFFFFFFFULL) ^
                        ((uint64_t)(uint32_t)getpid() << 24));
    if (gw_base == 0u) gw_base = 1u;
    uint64_t conn_gen = (gw_base << 20) | 1u;
    qnx_gw_ctx_t qnx_ctx = { &op_fd, &conn_gen };

    while (g_running) {
        if (op_fd < 0) {
            op_fd = gw_open_operator_bounded(g_read_only);
        }

        int had_client = (client_fd >= 0);
        uint32_t link_reason = 0u;
        uint64_t prev_gen = conn_gen;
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
            gw_handle_poll_events(
                srv, pfds, nfds, &client_fd, rx_buf, sizeof(rx_buf), &rx_len, &tx,
                qnx_on_cmd, &qnx_ctx, &conn_gen, &link_reason
            );
        }

        if (client_fd >= 0 && op_fd >= 0) {
            if (tx.len > tx.sent) {
                gw_tx_flush(&client_fd, &tx, &rx_len);
                if (client_fd < 0 && link_reason == 0u) {
                    conn_gen += 1u;
                    link_reason = AEGIS_OP_LINK_REASON_DISCONNECT;
                }
            } else {
                aegis_full_snapshot_t snap;
                memset(&snap, 0, sizeof(snap));
                int rc = gw_arb_devctl_bounded(op_fd, DCMD_AEGIS_SNAPSHOT, &snap, sizeof(snap));
                if (rc == EOK) {
                    queue_snapshot_json(&client_fd, &tx, &rx_len, &snap);
                } else if (rc != ETIMEDOUT) {
                    gw_close_bounded(op_fd);
                    op_fd = -1;
                }
            }
        }

        if ((link_reason != 0u || (had_client && client_fd < 0)) && !g_read_only && op_fd >= 0) {
            aegis_op_link_event_t ev;
            memset(&ev, 0, sizeof(ev));
            ev.prev_conn_gen = prev_gen;
            ev.new_conn_gen = conn_gen;
            ev.reason_code = (link_reason != 0u) ? link_reason : AEGIS_OP_LINK_REASON_DISCONNECT;
            int lrc = gw_arb_devctl_bounded(op_fd, DCMD_AEGIS_OP_LINK_LOST, &ev, sizeof(ev));
            if (lrc != EOK && lrc != ETIMEDOUT) {
                gw_close_bounded(op_fd);
                op_fd = -1;
            }
        }
    }

    if (client_fd >= 0) close(client_fd);
    if (op_fd >= 0) gw_close_bounded(op_fd);
    close(srv);
    return 0;
}
#else
static bool connect_loopback_peer(uint16_t port, int *out_fd) {
    int peer = socket(AF_INET, SOCK_STREAM, 0);
    if (peer < 0) return false;
    int rcv = 4096;
    setsockopt(peer, SOL_SOCKET, SO_RCVBUF, &rcv, sizeof(rcv));
    struct sockaddr_in dst;
    memset(&dst, 0, sizeof(dst));
    dst.sin_family = AF_INET;
    dst.sin_port = htons(port);
    inet_pton(AF_INET, "127.0.0.1", &dst.sin_addr);
    if (connect(peer, (struct sockaddr *)&dst, sizeof(dst)) != 0) {
        close(peer);
        return false;
    }
    *out_fd = peer;
    return true;
}

static bool recv_exact_timeout(int fd, void *buf, size_t want) {
    char *dst = (char *)buf;
    size_t got = 0u;
    for (int iter = 0; iter < 50 && got < want; iter++) {
        struct pollfd p = { .fd = fd, .events = POLLIN, .revents = 0 };
        int pr = poll(&p, 1, 50);
        if (pr <= 0) continue;
        ssize_t r = recv(fd, dst + got, want - got, 0);
        if (r > 0) {
            got += (size_t)r;
        } else if (r == 0) {
            break;
        } else if (errno != EINTR && errno != EAGAIN && errno != EWOULDBLOCK) {
            break;
        }
    }
    return got == want;
}

typedef struct {
    char last_cmd[256];
    int  count;
} host_cmd_cap_t;

static void host_on_cmd(const char *line, void *ctx) {
    host_cmd_cap_t *cap = (host_cmd_cap_t *)ctx;
    aegis_parsed_cmd_t parsed;
    if (gw_classify_cmd(line, false, &parsed) != GW_CMD_REJECT) {
        snprintf(cap->last_cmd, sizeof(cap->last_cmd), "%s", line);
        cap->count += 1;
    }
}

static int run_poll_lifecycle_selftest(void) {
    if (gw_set_nonblocking(-1)) {
        fprintf(stderr, "[FAIL] gw_set_nonblocking(-1) returned true\n");
        return 1;
    }

    int srv = socket(AF_INET, SOCK_STREAM, 0);
    if (srv < 0) { perror("socket"); return 1; }
    int yes = 1;
    setsockopt(srv, SOL_SOCKET, SO_REUSEADDR, &yes, sizeof(yes));

    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    inet_pton(AF_INET, "127.0.0.1", &addr.sin_addr);
    addr.sin_port = 0;
    if (bind(srv, (struct sockaddr *)&addr, sizeof(addr)) != 0 || listen(srv, 8) != 0) {
        perror("bind/listen");
        close(srv);
        return 1;
    }
    if (!gw_set_nonblocking(srv)) {
        fprintf(stderr, "[FAIL] gw_set_nonblocking(srv) failed\n");
        close(srv);
        return 1;
    }

    struct sockaddr_in bound;
    socklen_t blen = sizeof(bound);
    if (getsockname(srv, (struct sockaddr *)&bound, &blen) != 0) {
        perror("getsockname");
        close(srv);
        return 1;
    }
    uint16_t port = ntohs(bound.sin_port);

    int client_fd = -1;
    char rx_buf[1024];
    size_t rx_len = 0u;
    gw_tx_state_t tx;
    gw_tx_reset(&tx);
    host_cmd_cap_t cap;
    memset(&cap, 0, sizeof(cap));
    uint64_t conn_gen = 0u;
    uint32_t link_reason = 0u;

    int peer1 = -1;
    if (!connect_loopback_peer(port, &peer1)) { close(srv); return 1; }

    struct pollfd pfds[2];
    memset(pfds, 0, sizeof(pfds));
    pfds[0].fd = srv;
    pfds[0].events = POLLIN;
    if (poll(pfds, 1, 200) <= 0) { close(peer1); close(srv); return 1; }
    gw_handle_poll_events(srv, pfds, 1, &client_fd, rx_buf, sizeof(rx_buf), &rx_len, &tx, host_on_cmd, &cap, &conn_gen, &link_reason);
    if (client_fd < 0 || conn_gen != 1u || link_reason != 0u) {
        fprintf(stderr, "[FAIL] accept of peer1 failed (fd=%d gen=%llu reason=%u)\n",
                client_fd, (unsigned long long)conn_gen, link_reason);
        close(peer1); close(srv); return 1;
    }

    /* Case 1: Fill socket send buffer until EAGAIN (down to 1-byte writes), verify partial/deferred TX + POLLOUT completion. */
    int sndbuf = 4096;
    setsockopt(client_fd, SOL_SOCKET, SO_SNDBUF, &sndbuf, sizeof(sndbuf));
    char filler[4096];
    memset(filler, ' ', sizeof(filler));
    size_t filler_sent = 0u;
    bool hit_eagain = false;
    for (int i = 0; i < 1024; i++) {
        ssize_t w = send(client_fd, filler, sizeof(filler), 0);
        if (w > 0) {
            filler_sent += (size_t)w;
        } else if (w < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
            hit_eagain = true;
            break;
        } else if (w < 0 && errno != EINTR) {
            break;
        }
    }
    if (hit_eagain) {
        hit_eagain = false;
        for (int i = 0; i < 8192; i++) {
            ssize_t w = send(client_fd, filler, 1u, 0);
            if (w > 0) {
                filler_sent += (size_t)w;
            } else if (w < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
                hit_eagain = true;
                break;
            } else if (w < 0 && errno != EINTR) {
                break;
            }
        }
    }
    if (!hit_eagain) {
        fprintf(stderr, "[FAIL] could not trigger kernel EAGAIN on loopback socket\n");
        close(peer1); close(client_fd); close(srv); return 1;
    }

    const char *marker = "{\"schema\":2,\"marker\":\"partial_tx_ok\"}\n";
    size_t marker_len = strlen(marker);
    memcpy(tx.buf, marker, marker_len);
    tx.len = marker_len;
    tx.sent = 0u;
    tx.stalled_ticks = 0;
    gw_tx_flush(&client_fd, &tx, &rx_len);
    if (client_fd < 0 || tx.len != marker_len || tx.sent >= tx.len) {
        fprintf(stderr, "[FAIL] expected deferred partial TX on full socket (fd=%d sent=%zu/%zu)\n",
                client_fd, tx.sent, tx.len);
        close(peer1); if (client_fd >= 0) close(client_fd); close(srv); return 1;
    }

    /* Drain filler bytes from peer1 so POLLOUT completes the remaining marker payload. */
    size_t drained = 0u;
    char drain_buf[8192];
    size_t tail_got = 0u;
    char tail_buf[256];
    while (drained < filler_sent) {
        size_t need = filler_sent - drained;
        if (need > sizeof(drain_buf)) need = sizeof(drain_buf);
        ssize_t r = recv(peer1, drain_buf, need, 0);
        if (r <= 0) break;
        drained += (size_t)r;
    }
    pfds[0].fd = srv; pfds[0].events = POLLIN; pfds[0].revents = 0;
    pfds[1].fd = client_fd; pfds[1].events = POLLIN | POLLOUT; pfds[1].revents = 0;
    if (poll(pfds, 2, 300) <= 0) {
        fprintf(stderr, "[FAIL] expected POLLOUT after draining peer1\n");
        close(peer1); close(client_fd); close(srv); return 1;
    }
    gw_handle_poll_events(srv, pfds, 2, &client_fd, rx_buf, sizeof(rx_buf), &rx_len, &tx, host_on_cmd, &cap, &conn_gen, &link_reason);
    if (client_fd < 0 || tx.len != 0u || tx.sent != 0u || link_reason != 0u) {
        fprintf(stderr, "[FAIL] POLLOUT flush did not clear TX buffer cleanly (fd=%d len=%zu reason=%u)\n",
                client_fd, tx.len, link_reason);
        close(peer1); if (client_fd >= 0) close(client_fd); close(srv); return 1;
    }
    if (!recv_exact_timeout(peer1, tail_buf, marker_len - tail_got) ||
        memcmp(tail_buf, marker, marker_len) != 0) {
        fprintf(stderr, "[FAIL] peer1 did not receive intact deferred marker frame\n");
        close(peer1); close(client_fd); close(srv); return 1;
    }

    /* Case 2: Simultaneous old-client close (POLLIN/POLLHUP) + pending partial TX + new-client accept. */
    const char *stale_frame = "{\"schema\":2,\"stale\":true}\n";
    memcpy(tx.buf, stale_frame, strlen(stale_frame));
    tx.len = strlen(stale_frame);
    tx.sent = 7u;
    tx.stalled_ticks = 4;

    close(peer1);
    peer1 = -1;
    int peer2 = -1;
    if (!connect_loopback_peer(port, &peer2)) {
        close(client_fd); close(srv); return 1;
    }
    struct timespec wait_ts = { 0, 20000000L };
    nanosleep(&wait_ts, NULL);

    pfds[0].fd = srv; pfds[0].events = POLLIN; pfds[0].revents = 0;
    pfds[1].fd = client_fd; pfds[1].events = POLLIN | POLLOUT; pfds[1].revents = 0;
    if (poll(pfds, 2, 300) <= 0 || !(pfds[0].revents & POLLIN) ||
        !(pfds[1].revents & (POLLIN | POLLHUP | POLLERR | POLLOUT))) {
        fprintf(stderr, "[FAIL] expected simultaneous accept + old-client readiness (srv=0x%x cli=0x%x)\n",
                (unsigned)pfds[0].revents, (unsigned)pfds[1].revents);
        close(peer2); close(client_fd); close(srv); return 1;
    }

    gw_handle_poll_events(srv, pfds, 2, &client_fd, rx_buf, sizeof(rx_buf), &rx_len, &tx, host_on_cmd, &cap, &conn_gen, &link_reason);
    if (client_fd < 0 || tx.len != 0u || tx.sent != 0u || tx.stalled_ticks != 0 ||
        conn_gen != 2u || link_reason != AEGIS_OP_LINK_REASON_REPLACED) {
        fprintf(stderr, "[FAIL] replacement lifecycle failed (fd=%d len=%zu sent=%zu stalled=%d gen=%llu reason=%u)\n",
                client_fd, tx.len, tx.sent, tx.stalled_ticks, (unsigned long long)conn_gen, link_reason);
        close(peer2); if (client_fd >= 0) close(client_fd); close(srv); return 1;
    }

    const char *cmd2 = "{\"cmd\":\"disarm\",\"operator_id\":\"op_self_1\"}\n";
    if (send(peer2, cmd2, strlen(cmd2), 0) != (ssize_t)strlen(cmd2)) {
        fprintf(stderr, "[FAIL] failed sending command from replacement peer2\n");
        close(peer2); close(client_fd); close(srv); return 1;
    }
    nanosleep(&wait_ts, NULL);
    pfds[0].fd = srv; pfds[0].events = POLLIN; pfds[0].revents = 0;
    pfds[1].fd = client_fd; pfds[1].events = POLLIN; pfds[1].revents = 0;
    if (poll(pfds, 2, 300) <= 0) {
        fprintf(stderr, "[FAIL] replacement client failed to become readable\n");
        close(peer2); close(client_fd); close(srv); return 1;
    }
    gw_handle_poll_events(srv, pfds, 2, &client_fd, rx_buf, sizeof(rx_buf), &rx_len, &tx, host_on_cmd, &cap, &conn_gen, &link_reason);
    if (client_fd < 0 || cap.count != 1 || strcmp(cap.last_cmd, "{\"cmd\":\"disarm\",\"operator_id\":\"op_self_1\"}") != 0) {
        fprintf(stderr, "[FAIL] replacement client command handling failed (fd=%d count=%d cmd=%s)\n",
                client_fd, cap.count, cap.last_cmd);
        close(peer2); if (client_fd >= 0) close(client_fd); close(srv); return 1;
    }

    const char *fresh_frame = "{\"schema\":2,\"marker\":\"replacement_clean\"}\n";
    size_t fresh_len = strlen(fresh_frame);
    memcpy(tx.buf, fresh_frame, fresh_len);
    tx.len = fresh_len;
    tx.sent = 0u;
    gw_tx_flush(&client_fd, &tx, &rx_len);
    char fresh_got[128];
    if (tx.len != 0u || !recv_exact_timeout(peer2, fresh_got, fresh_len) ||
        memcmp(fresh_got, fresh_frame, fresh_len) != 0) {
        fprintf(stderr, "[FAIL] replacement peer2 failed receiving clean fresh frame\n");
        close(peer2); close(client_fd); close(srv); return 1;
    }

    /* Case 3: Active peer2 with pending partial TX replaced by peer3 in same poll iteration. */
    memcpy(tx.buf, stale_frame, strlen(stale_frame));
    tx.len = strlen(stale_frame);
    tx.sent = 9u;
    tx.stalled_ticks = 3;
    int peer3 = -1;
    if (!connect_loopback_peer(port, &peer3)) {
        close(peer2); close(client_fd); close(srv); return 1;
    }
    nanosleep(&wait_ts, NULL);
    int fd_before_peer3 = client_fd;
    pfds[0].fd = srv; pfds[0].events = POLLIN; pfds[0].revents = 0;
    pfds[1].fd = client_fd; pfds[1].events = POLLIN | POLLOUT; pfds[1].revents = 0;
    if (poll(pfds, 2, 300) <= 0 || !(pfds[0].revents & POLLIN)) {
        fprintf(stderr, "[FAIL] expected POLLIN on srv for peer3 replacement\n");
        close(peer3); close(peer2); close(client_fd); close(srv); return 1;
    }
    gw_handle_poll_events(srv, pfds, 2, &client_fd, rx_buf, sizeof(rx_buf), &rx_len, &tx, host_on_cmd, &cap, &conn_gen, &link_reason);
    if (client_fd < 0 || client_fd == fd_before_peer3 || tx.len != 0u || tx.sent != 0u || tx.stalled_ticks != 0 ||
        conn_gen != 3u || link_reason != AEGIS_OP_LINK_REASON_REPLACED) {
        fprintf(stderr, "[FAIL] live replacement did not isolate TX/fd/gen (old=%d new=%d len=%zu gen=%llu reason=%u)\n",
                fd_before_peer3, client_fd, tx.len, (unsigned long long)conn_gen, link_reason);
        close(peer3); close(peer2); if (client_fd >= 0) close(client_fd); close(srv); return 1;
    }
    memcpy(tx.buf, fresh_frame, fresh_len);
    tx.len = fresh_len;
    tx.sent = 0u;
    gw_tx_flush(&client_fd, &tx, &rx_len);
    if (tx.len != 0u || !recv_exact_timeout(peer3, fresh_got, fresh_len) ||
        memcmp(fresh_got, fresh_frame, fresh_len) != 0) {
        fprintf(stderr, "[FAIL] replacement peer3 received stale bytes or missed clean frame\n");
        close(peer3); close(peer2); close(client_fd); close(srv); return 1;
    }

    close(peer3);
    close(peer2);
    close(client_fd);
    close(srv);

    /* Case 4: Exact canonical JSON top-level command dispatch & read-only rejection checks. */
    aegis_parsed_cmd_t p_compact;
    aegis_parsed_cmd_t p_spaced;
    if (gw_classify_cmd("{\"cmd\":\"sync_clock\",\"nonce\":\"drop_telemetry\"}", true, &p_compact) != GW_CMD_FORWARD_ARBITER ||
        gw_classify_cmd("{ \"cmd\" : \"sync_clock\" , \"nonce\" : \"drop_telemetry\" }", true, &p_spaced) != GW_CMD_FORWARD_ARBITER ||
        memcmp(&p_compact, &p_spaced, sizeof(p_compact)) != 0 ||
        gw_classify_cmd("{\"nonce\":\"drop_telemetry\",\"cmd\":\"sync_clock\"}", true, &p_spaced) != GW_CMD_FORWARD_ARBITER ||
        memcmp(&p_compact, &p_spaced, sizeof(p_compact)) != 0 ||
        gw_classify_cmd("{\"cmd\":\"sync_clock\",\"nonce\":\"drop_telemetry\"}", false, NULL) != GW_CMD_FORWARD_ARBITER ||
        gw_classify_cmd("{\"cmd\":\"drop_telemetry\",\"operator_id\":\"op_self_1\"}", true, NULL) != GW_CMD_REJECT ||
        gw_classify_cmd("{\"cmd\":\"drop_telemetry\"}", false, NULL) != GW_CMD_REJECT ||
        gw_classify_cmd("{\"cmd\":\"drop_telemetry\",\"operator_id\":\"op_self_1\"}", false, NULL) != GW_CMD_DROP_TELEMETRY ||
        gw_classify_cmd("{\"cmd\":\"sync_clock\",\"nonce\":\"ok\",\"extra\":\"drop_telemetry\"}", true, NULL) != GW_CMD_REJECT ||
        gw_classify_cmd("{\"cmd\":\"sync_clock\",\"nonce\":\"ok\",\"cmd\":\"drop_telemetry\"}", true, NULL) != GW_CMD_REJECT ||
        gw_classify_cmd("{\"note\":\"\\\"cmd\\\":\\\"drop_telemetry\\\"\",\"cmd\":\"disarm\",\"operator_id\":\"op_self_1\"}", false, NULL) != GW_CMD_FORWARD_ARBITER ||
        gw_classify_cmd("{ \"cmd\" : \"disarm\" , \"operator_id\" : \"op_self_1\" }", false, &p_spaced) != GW_CMD_FORWARD_ARBITER ||
        p_spaced.kind != AEGIS_CMD_DISARM ||
        gw_classify_cmd("{\"cmd\":\"disarm\"}", false, NULL) != GW_CMD_REJECT ||
        gw_classify_cmd("{\"note\":\"\\\"cmd\\\":\\\"drop_telemetry\\\"\",\"cmd\":\"disarm\",\"operator_id\":\"op_self_1\"}", true, NULL) != GW_CMD_REJECT ||
        gw_classify_cmd("{\"cmd\":\"set_target\",\"x\":1.5,\"y\":-2.25,\"z\":0.5,\"expected_epoch\":3,\"expected_boot_session\":\"0x1AC4D78F6EF27\",\"expected_incarnation\":\"0x1234\",\"operator_id\":\"op_self_1\"}", false, &p_compact) != GW_CMD_FORWARD_ARBITER ||
        gw_classify_cmd("{\t\"z\" : 0.5 , \"expected_boot_session\" : \"0x1AC4D78F6EF27\" , \"expected_incarnation\" : \"0x1234\" , \"operator_id\" : \"op_self_1\" , \"cmd\" : \"set_target\" , \"x\" : 1.5 , \"y\" : -2.25 , \"expected_epoch\" : 3 }", false, &p_spaced) != GW_CMD_FORWARD_ARBITER ||
        memcmp(&p_compact, &p_spaced, sizeof(p_compact)) != 0 ||
        gw_classify_cmd("{\"cmd\":\"set_target\",\"x\":1.5,\"y\":0,\"z\":0}", false, NULL) != GW_CMD_REJECT ||
        gw_classify_cmd("{\"cmd\":\"set_target\",\"x\":1.5,\"y\":0,\"z\":0,\"expected_epoch\":3}", false, NULL) != GW_CMD_REJECT ||
        gw_classify_cmd("{\"cmd\":\"set_target\",\"x\":1.5,\"y\":0,\"z\":0,\"expected_boot_session\":\"0x1AC4D78F6EF27\"}", false, NULL) != GW_CMD_REJECT ||
        gw_classify_cmd("{\"cmd\":\"set_target\",\"x\":1.5,\"y\":0,\"z\":0,\"expected_epoch\":3,\"expected_boot_session\":\"0x1AC4D78F6EF27\",\"operator_id\":\"op_self_1\"}", false, NULL) != GW_CMD_REJECT ||
        gw_classify_cmd("{\"cmd\":\"set_target\",\"x\":1.5,\"y\":0,\"z\":0,\"expected_epoch\":3,\"expected_boot_session\":\"0x1AC4D78F6EF27\",\"expected_incarnation\":\"0x1234\"}", false, NULL) != GW_CMD_REJECT ||
        gw_classify_cmd("{\"cmd\":\"set_target\",\"x\":\"1.5\",\"y\":0,\"z\":0,\"expected_epoch\":3,\"expected_boot_session\":\"0x1AC4D78F6EF27\",\"expected_incarnation\":\"0x1234\",\"operator_id\":\"op_self_1\"}", false, NULL) != GW_CMD_REJECT ||
        gw_classify_cmd("{\"cmd\":\"set_target\",\"x\":1.5,\"y\":0,\"z\":0,\"expected_epoch\":-1,\"expected_boot_session\":\"0x1\",\"expected_incarnation\":\"0x1234\",\"operator_id\":\"op_self_1\"}", false, NULL) != GW_CMD_REJECT ||
        gw_classify_cmd("{\"cmd\":\"set_planner_mode\",\"mode\":\"mlp_resection\"}", false, NULL) != GW_CMD_REJECT ||
        gw_classify_cmd("{\"cmd\":\"set_planner_mode\",\"mode\":\"mlp_resection\",\"expected_epoch\":3,\"expected_boot_session\":\"0x1\",\"operator_id\":\"op_self_1\"}", false, NULL) != GW_CMD_REJECT ||
        gw_classify_cmd("{\"cmd\":\"set_planner_mode\",\"mode\":\"mlp_resection\",\"expected_epoch\":3,\"expected_boot_session\":\"0x1\",\"expected_incarnation\":\"0x1234\",\"operator_id\":\"op_self_1\"}", false, &p_compact) != GW_CMD_FORWARD_ARBITER ||
        gw_classify_cmd("{\"cmd\":\"set_mode\",\"mode\":\"mlp_resection\"}", false, NULL) != GW_CMD_REJECT ||
        gw_classify_cmd("{\"cmd\":\"sync_clock\",\"nonce\":\"bad nonce!\"}", true, NULL) != GW_CMD_REJECT) {
        fprintf(stderr, "[FAIL] exact JSON command dispatch check failed\n");
        return 1;
    }

    printf("[PASS] host_poll_lifecycle_selftest: partial_tx=OK simultaneous_hangup_replace=OK live_replace=OK exact_cmd_dispatch=OK\n");
    return 0;
}

int main(int argc, char **argv) {
    if (argc > 1 && strcmp(argv[1], "--selftest-poll-lifecycle") == 0) {
        return run_poll_lifecycle_selftest();
    }
    printf("telemetry_gw targets QNX 8.0 io-sock.\n");
    return 0;
}
#endif
