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
#include <pci/cap_msi.h>
#include <pci/pci.h>
#include <pci/pci_id.h>
#include <secpol/secpol.h>
#include <sys/dispatch.h>
#include <sys/iofunc.h>
#include <sys/mman.h>
#include <sys/neutrino.h>
#include <sys/resmgr.h>
#include <sys/slog2.h>

typedef struct {
    pci_devhdl_t      pci_hdl;
    pci_bdf_t         pci_bdf;
    volatile uint8_t *bar0;
    size_t            bar0_size;
    uint32_t          edu_id;
    uint32_t          edu_liveness;
    uint64_t          boot_session;
    aegis_ckpt_t     *ckpt;
    aegis_ckpt_slot_t shadow;
    uint32_t          active_slot;
    uint8_t           ckpt_crc_valid;
    pci_irq_t         irq_vector;
    int               irq_id;
    int               irq_attached;
    int               self_coid;
    int               irq_pulse_code;
    int               lease_pulse_code;
    int64_t           active_lease_deadline_ns;
    int32_t           last_arbiter_pid;
    unsigned          arb_type_derived;
    unsigned          arb_type_plain;
    secpol_file_t    *sec_hdl;
    slog2_buffer_t    slog;
} drv_state_t;

static drv_state_t g_drv = {0};

static int64_t monotonic_ns(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000000000LL + (int64_t)ts.tv_nsec;
}

static void drv_slog_init(void) {
    slog2_buffer_set_config_t cfg;
    memset(&cfg, 0, sizeof(cfg));
    cfg.num_buffers = 1;
    cfg.buffer_set_name = "aegis_drv_pci";
    cfg.verbosity_level = SLOG2_INFO;
    cfg.buffer_config[0].buffer_name = "stage_hw";
    cfg.buffer_config[0].num_pages = 1;
    if (slog2_register(&cfg, &g_drv.slog, 0) != 0) {
        g_drv.slog = NULL;
    }
}

static void drv_log_info(const char *msg) {
    if (g_drv.slog != NULL) {
        slog2f(g_drv.slog, 0, SLOG2_INFO, "%s", msg);
    }
    fprintf(stdout, "[drv_pci_stage pid=%d] %s\n", (int)getpid(), msg);
    fflush(stdout);
}

static uint32_t edu_rd32(uint32_t reg) {
    if (g_drv.bar0 == NULL) return 0u;
    return *(volatile const uint32_t *)(g_drv.bar0 + reg);
}

static void edu_wr32(uint32_t reg, uint32_t val) {
    if (g_drv.bar0 == NULL) return;
    *(volatile uint32_t *)(g_drv.bar0 + reg) = val;
}

static void drv_commit_shadow(void) {
    if (g_drv.ckpt == NULL) return;
    g_drv.shadow.generation += 1u;
    aegis_ckpt_commit(g_drv.ckpt, g_drv.active_slot, &g_drv.shadow);
    g_drv.active_slot = (g_drv.active_slot == 0u) ? 1u : 0u;
}

static void drv_init_shm_checkpoint(void) {
    int fd = shm_open(AEGIS_SHM_STAGE_STATE, O_RDWR | O_CREAT | O_CLOEXEC, 0600);
    if (fd < 0) {
        perror("shm_open /aegis_stage_shm");
        exit(EXIT_FAILURE);
    }
    (void)fcntl(fd, F_SETFD, FD_CLOEXEC);
    if (ftruncate(fd, (off_t)sizeof(aegis_ckpt_t)) != 0) {
        perror("ftruncate /aegis_stage_shm");
        close(fd);
        exit(EXIT_FAILURE);
    }
    void *ptr = mmap(NULL, sizeof(aegis_ckpt_t), PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    close(fd);
    if (ptr == MAP_FAILED) {
        perror("mmap /aegis_stage_shm");
        exit(EXIT_FAILURE);
    }
    g_drv.ckpt = (aegis_ckpt_t *)ptr;

    int32_t me = (int32_t)getpid();
    aegis_ckpt_slot_t recovered;
    uint32_t rec_idx = 0u;
    if (aegis_ckpt_recover(g_drv.ckpt, g_drv.boot_session, &recovered, &rec_idx)) {
        g_drv.shadow = recovered;
        g_drv.active_slot = rec_idx;
        g_drv.ckpt_crc_valid = 1u;
        g_drv.shadow.prev_driver_pid = g_drv.shadow.last_driver_pid;
        g_drv.shadow.last_driver_pid = me;
        g_drv.shadow.driver_recoveries += 1u;
        g_drv.shadow.applied_laser_mw = 0u;
        g_drv.shadow.actuator_inhibited = 1u;
        g_drv.active_lease_deadline_ns = 0;
        drv_commit_shadow();
        char msg[180];
        snprintf(msg, sizeof(msg),
                 "Recovered CRC32 /aegis_stage_shm slot=%u gen=%llu prev_pid=%d new_pid=%d steps=%llu lost=%llu",
                 g_drv.active_slot,
                 (unsigned long long)g_drv.shadow.generation,
                 g_drv.shadow.prev_driver_pid, me,
                 (unsigned long long)g_drv.shadow.encoder_steps,
                 (unsigned long long)g_drv.shadow.lost_encoder_steps);
        drv_log_info(msg);
    } else {
        memset(g_drv.ckpt, 0, sizeof(*g_drv.ckpt));
        memset(&g_drv.shadow, 0, sizeof(g_drv.shadow));
        g_drv.shadow.boot_session = g_drv.boot_session;
        g_drv.shadow.generation = 0u;
        g_drv.shadow.tip_pos_mm[0] = AEGIS_INIT_TIP_X_MM;
        g_drv.shadow.tip_pos_mm[1] = AEGIS_INIT_TIP_Y_MM;
        g_drv.shadow.tip_pos_mm[2] = AEGIS_INIT_TIP_Z_MM;
        g_drv.shadow.last_driver_pid = me;
        g_drv.shadow.prev_driver_pid = me;
        g_drv.shadow.applied_laser_mw = 0u;
        g_drv.shadow.actuator_inhibited = 1u;
        g_drv.active_lease_deadline_ns = 0;
        g_drv.active_slot = 1u; /* first commit lands in slot 0 with generation = 1 */
        g_drv.ckpt_crc_valid = 1u;
        drv_commit_shadow();
        drv_log_info("Initialized double-buffered CRC32 /aegis_stage_shm checkpoint");
    }
}

static bool drv_probe_edu_pci(void) {
    if (ThreadCtl(_NTO_TCTL_IO_LEVEL, (void *)(uintptr_t)_NTO_IO_LEVEL_1) == -1) {
        if (ThreadCtl(_NTO_TCTL_IO, 0) == -1) {
            perror("ThreadCtl IO");
        }
    }

    pci_bdf_t bdf = pci_device_find(0u, AEGIS_EDU_VENDOR_ID, AEGIS_EDU_DEVICE_ID, PCI_CCODE_ANY);
    if (bdf == PCI_BDF_NONE) {
        drv_log_info("FATAL: QEMU PCI edu device 0x1234:0x11e8 not found on bus");
        return false;
    }
    g_drv.pci_bdf = bdf;

    pci_err_t err = PCI_ERR_OK;
    g_drv.pci_hdl = pci_device_attach(bdf, pci_attachFlags_MULTI_OWNER, &err);
    if (g_drv.pci_hdl == NULL) {
        g_drv.pci_hdl = pci_device_attach(bdf, pci_attachFlags_e_SHARED, &err);
    }
    if (g_drv.pci_hdl == NULL) {
        char msg[128];
        snprintf(msg, sizeof(msg), "FATAL: pci_device_attach failed err=%d", (int)err);
        drv_log_info(msg);
        return false;
    }

    /* Enable PCI Memory Space (bit 1) + Bus Master (bit 2) and clear INTx disable (bit 10) */
    uint16_t pci_cmd = 0u;
    if (pci_device_cfg_rd16(bdf, 0x04u, &pci_cmd) == PCI_ERR_OK) {
        uint16_t desired = (uint16_t)((pci_cmd | 0x0006u) & (uint16_t)(~0x0400u));
        if (desired != pci_cmd) {
            pci_device_cfg_wr16(g_drv.pci_hdl, 0x04u, desired, NULL);
        }
    }

    /* Enable PCI MSI capability if exposed by QEMU edu so pci-server assigns a vector */
    int_t msi_idx = pci_device_find_capid(bdf, CAPID_MSI);
    if (msi_idx >= 0) {
        pci_cap_t msi_cap = NULL;
        if (pci_device_read_cap(bdf, &msi_cap, (uint_t)msi_idx) == PCI_ERR_OK && msi_cap != NULL) {
            pci_err_t merr = pci_device_cfg_cap_enable(g_drv.pci_hdl, pci_reqType_e_MANDATORY, msi_cap);
            char mmsg[128];
            snprintf(mmsg, sizeof(mmsg), "PCI CAPID_MSI enable -> err=%d", (int)merr);
            drv_log_info(mmsg);
        }
    }

    pci_ba_t ba[7];
    int_t nba = 7;
    memset(ba, 0, sizeof(ba));
    err = pci_device_read_ba(g_drv.pci_hdl, &nba, ba, pci_reqType_e_UNSPECIFIED);
    if (err != PCI_ERR_OK) {
        char msg[128];
        snprintf(msg, sizeof(msg), "FATAL: pci_device_read_ba failed err=%d nba=%d", (int)err, (int)nba);
        drv_log_info(msg);
        return false;
    }

    for (int_t i = 0; i < nba; i++) {
        if (ba[i].type == pci_asType_e_MEM && ba[i].size > 0u) {
            void *va = mmap_device_memory(
                NULL,
                (size_t)ba[i].size,
                PROT_READ | PROT_WRITE | PROT_NOCACHE,
                0,
                ba[i].addr
            );
            if (va == MAP_FAILED) {
                perror("mmap_device_memory edu BAR0");
                return false;
            }
            g_drv.bar0 = (volatile uint8_t *)va;
            g_drv.bar0_size = (size_t)ba[i].size;
            break;
        }
    }
    if (g_drv.bar0 == NULL) {
        drv_log_info("FATAL: No memory BAR found on PCI edu device");
        return false;
    }

    g_drv.edu_id = edu_rd32(AEGIS_EDU_REG_ID);
    if (g_drv.edu_id != AEGIS_EDU_EXPECTED_ID) {
        char msg[128];
        snprintf(msg, sizeof(msg), "FATAL: Unexpected BAR0 card ID 0x%08X (expected 0x%08X)",
                 g_drv.edu_id, AEGIS_EDU_EXPECTED_ID);
        drv_log_info(msg);
        return false;
    }

    edu_wr32(AEGIS_EDU_REG_LIVENESS, 0xA55AF00Fu);
    g_drv.edu_liveness = edu_rd32(AEGIS_EDU_REG_LIVENESS);

    /* Ack any leftover latched IRQ status cleanly */
    uint32_t leftover = edu_rd32(AEGIS_EDU_REG_IRQ_STATUS);
    if (leftover != 0u) {
        edu_wr32(AEGIS_EDU_REG_IRQ_ACK, leftover);
    }

    int_t nirq = 1;
    pci_irq_t irq = -1;
    pci_err_t ierr = pci_device_read_irq(g_drv.pci_hdl, &nirq, &irq);
    if (ierr == PCI_ERR_OK && nirq > 0 && irq >= 0) {
        g_drv.irq_vector = irq;
    } else {
        g_drv.irq_vector = -1;
        char imsg[128];
        snprintf(imsg, sizeof(imsg), "pci_device_read_irq -> err=%d nirq=%d irq=%d", (int)ierr, (int)nirq, (int)irq);
        drv_log_info(imsg);
    }

    g_drv.shadow.edu_bar0_id = g_drv.edu_id;
    g_drv.shadow.edu_bar0_liveness = g_drv.edu_liveness;
    g_drv.shadow.edu_irq_vector = (int32_t)g_drv.irq_vector;
    drv_commit_shadow();

    char msg[180];
    snprintf(msg, sizeof(msg),
             "PCI edu 0x1234:0x11e8 BAR0 ID=0x%08X Liveness=0x%08X irq_vector=%d",
             g_drv.edu_id, g_drv.edu_liveness, (int)g_drv.irq_vector);
    drv_log_info(msg);
    return true;
}

static int on_edu_irq_pulse(message_context_t *ctp, int code, unsigned flags, void *handle) {
    (void)ctp;
    (void)code;
    (void)flags;
    (void)handle;
    if (g_drv.bar0 != NULL) {
        uint32_t irq_st = edu_rd32(AEGIS_EDU_REG_IRQ_STATUS);
        if (irq_st != 0u) {
            edu_wr32(AEGIS_EDU_REG_IRQ_ACK, irq_st);
        }
        g_drv.shadow.edu_irq_handled += 1u;
        drv_commit_shadow();
    }
    if (g_drv.irq_id >= 0 && g_drv.irq_vector >= 0) {
        InterruptUnmask(g_drv.irq_vector, g_drv.irq_id);
    }
    return 0;
}

static void drv_attach_edu_irq(dispatch_t *dpp) {
    g_drv.irq_id = -1;
    g_drv.irq_attached = 0;
    if (g_drv.irq_vector < 0) {
        return;
    }
    g_drv.irq_pulse_code = pulse_attach(dpp, MSG_FLAG_ALLOC_PULSE, 0, on_edu_irq_pulse, NULL);
    if (g_drv.self_coid < 0) {
        g_drv.self_coid = message_connect(dpp, MSG_FLAG_SIDE_CHANNEL);
    }
    if (g_drv.irq_pulse_code < 0 || g_drv.self_coid < 0) {
        drv_log_info("Failed to setup QNX IRQ pulse side channel");
        return;
    }
    struct sigevent sev;
    SIGEV_PULSE_INIT(&sev, g_drv.self_coid, 72, g_drv.irq_pulse_code, 0);
    g_drv.irq_id = InterruptAttachEvent(g_drv.irq_vector, &sev, _NTO_INTR_FLAGS_TRK_MSK);
    if (g_drv.irq_id >= 0) {
        g_drv.irq_attached = 1;
        g_drv.shadow.edu_irq_attached = 1;
        /* Fire initial hardware IRQ through real QNX kernel InterruptAttachEvent path */
        g_drv.shadow.edu_irq_raised += 1u;
        drv_commit_shadow();
        edu_wr32(AEGIS_EDU_REG_IRQ_RAISE, 1u);
        char msg[160];
        snprintf(msg, sizeof(msg), "InterruptAttachEvent(irq=%d, iid=%d) armed + initial EDU IRQ raised",
                 (int)g_drv.irq_vector, g_drv.irq_id);
        drv_log_info(msg);
    } else {
        char msg[160];
        snprintf(msg, sizeof(msg), "InterruptAttachEvent(irq=%d) failed: %s",
                 (int)g_drv.irq_vector, strerror(errno));
        drv_log_info(msg);
    }
}

static bool caller_is_authorized_arbiter(resmgr_context_t *ctp, pid_t *pid_out) {
    if (!ctp) return false;
    if (pid_out) *pid_out = ctp->info.pid;
    uint32_t tid = (uint32_t)ctp->info.type_id;
    if (tid == SECPOL_INVALID_TYPE) return false;
    if (g_drv.arb_type_derived != SECPOL_INVALID_TYPE && tid == g_drv.arb_type_derived) return true;
    if (g_drv.arb_type_plain != SECPOL_INVALID_TYPE && tid == g_drv.arb_type_plain) return true;
    const char *tname = secpol_get_type_name(g_drv.sec_hdl, tid);
    if (tname != NULL &&
        (strcmp(tname, "aegis_sup_t__aegis_arb_t") == 0 ||
         strcmp(tname, "aegis_arb_t") == 0)) {
        return true;
    }
    return false;
}

static int io_open_stage(resmgr_context_t *ctp, io_open_t *msg, RESMGR_HANDLE_T *handle, void *extra) {
    if (!caller_is_authorized_arbiter(ctp, NULL)) {
        return EPERM;
    }
    return iofunc_open_default(ctp, msg, handle, extra);
}

static void drv_enforce_autonomous_lease(int64_t now) {
    if (!g_drv.shadow.actuator_inhibited &&
        g_drv.active_lease_deadline_ns > 0 &&
        now >= g_drv.active_lease_deadline_ns) {
        g_drv.shadow.applied_laser_mw = 0u;
        g_drv.shadow.actuator_inhibited = 1u;
        g_drv.active_lease_deadline_ns = 0;
        drv_commit_shadow();
        drv_log_info("AUTONOMOUS_LEASE_INHIBIT: driver lease expired -> 0 mW latch");
    }
}

static int on_drv_lease_pulse(message_context_t *ctp, int code, unsigned flags, void *handle) {
    (void)ctp;
    (void)code;
    (void)flags;
    (void)handle;
    drv_enforce_autonomous_lease(monotonic_ns());
    return 0;
}

static void drv_start_lease_watchdog(dispatch_t *dpp) {
    g_drv.lease_pulse_code = pulse_attach(dpp, MSG_FLAG_ALLOC_PULSE, 0, on_drv_lease_pulse, NULL);
    if (g_drv.self_coid < 0) {
        g_drv.self_coid = message_connect(dpp, MSG_FLAG_SIDE_CHANNEL);
    }
    if (g_drv.lease_pulse_code < 0 || g_drv.self_coid < 0) {
        drv_log_info("FATAL: failed to initialize driver lease watchdog pulse");
        exit(EXIT_FAILURE);
    }
    struct sigevent sev;
    SIGEV_PULSE_INIT(&sev, g_drv.self_coid, 72, g_drv.lease_pulse_code, 0);
    timer_t tid;
    if (timer_create(CLOCK_MONOTONIC, &sev, &tid) != 0) {
        perror("drv_pci_stage timer_create");
        exit(EXIT_FAILURE);
    }
    struct itimerspec its;
    its.it_value.tv_sec = 0;
    its.it_value.tv_nsec = 100000000L;
    its.it_interval.tv_sec = 0;
    its.it_interval.tv_nsec = 100000000L;
    if (timer_settime(tid, 0, &its, NULL) != 0) {
        perror("drv_pci_stage timer_settime");
        exit(EXIT_FAILURE);
    }
}

static void fill_hw_reply(aegis_hw_reply_t *rep, int32_t ok, int32_t err_code) {
    drv_enforce_autonomous_lease(monotonic_ns());
    memset(rep, 0, sizeof(*rep));
    rep->ok = ok;
    rep->err_code = err_code;
    rep->driver_pid = (int32_t)getpid();
    rep->edu_bar0_id = g_drv.shadow.edu_bar0_id;
    rep->edu_bar0_liveness = g_drv.shadow.edu_bar0_liveness;
    rep->edu_irq_raised = g_drv.shadow.edu_irq_raised;
    rep->edu_irq_handled = g_drv.shadow.edu_irq_handled;
    rep->edu_irq_vector = g_drv.shadow.edu_irq_vector;
    rep->edu_irq_attached = g_drv.shadow.edu_irq_attached;
    rep->ckpt_generation = g_drv.shadow.generation;
    rep->ckpt_crc_valid = g_drv.ckpt_crc_valid;
    rep->prev_arbiter_pid = g_drv.last_arbiter_pid;
    rep->last_ack_epoch = g_drv.shadow.last_epoch;
    rep->last_ack_sequence = g_drv.shadow.last_sequence;
    rep->encoder_steps = g_drv.shadow.encoder_steps;
    rep->lost_encoder_steps = g_drv.shadow.lost_encoder_steps;
    rep->tip_pos_mm[0] = g_drv.shadow.tip_pos_mm[0];
    rep->tip_pos_mm[1] = g_drv.shadow.tip_pos_mm[1];
    rep->tip_pos_mm[2] = g_drv.shadow.tip_pos_mm[2];
    rep->applied_laser_mw = g_drv.shadow.applied_laser_mw;
    rep->actuator_inhibited = g_drv.shadow.actuator_inhibited;
}

static int io_devctl_stage(resmgr_context_t *ctp, io_devctl_t *msg, RESMGR_OCB_T *ocb) {
    int status = iofunc_devctl_default(ctp, msg, ocb);
    if (status != _RESMGR_DEFAULT) {
        return status;
    }

    if (!caller_is_authorized_arbiter(ctp, NULL)) {
        return EPERM;
    }

    int dcmd = msg->i.dcmd;
    aegis_hw_devctl_t *payload = (aegis_hw_devctl_t *)_DEVCTL_DATA(msg->i);

    if (dcmd == (int)DCMD_AEGIS_HW_ACTUATE) {
        if ((size_t)msg->i.nbytes < sizeof(aegis_hw_actuate_req_t)) {
            return EINVAL;
        }
        aegis_hw_actuate_req_t req = payload->req;
        int64_t now = monotonic_ns();
        int32_t err = 0;
        int32_t ok = 0;

        if (req.frame.magic != AEGIS_PROTO_MAGIC || req.frame.version != AEGIS_PROTO_VERSION) {
            err = EINVAL;
        } else if (req.frame.boot_session != g_drv.boot_session) {
            err = EPERM;
        } else if (req.frame.valid_until_ns <= now) {
            err = ETIMEDOUT;
        } else if (req.frame.valid_until_ns > now + AEGIS_MAX_LEASE_NS) {
            err = EINVAL;
        } else if (req.frame.authority_epoch < g_drv.shadow.last_epoch) {
            err = EPERM;
        } else if (req.frame.authority_epoch == g_drv.shadow.last_epoch &&
                   req.frame.sequence <= g_drv.shadow.last_sequence) {
            err = EINVAL;
        } else if (req.frame.laser_req_mw > AEGIS_MAX_LASER_MW) {
            err = EINVAL;
        } else if (!aegis_validate_actuation_bounds(req.frame.vel_mm_s, req.dt_sec)) {
            err = EINVAL;
        } else {
            g_drv.shadow.last_epoch = req.frame.authority_epoch;
            g_drv.shadow.last_sequence = req.frame.sequence;
            aegis_vec3_t next_p = aegis_clamp_workspace_pos((aegis_vec3_t){
                g_drv.shadow.tip_pos_mm[0] + req.frame.vel_mm_s[0] * req.dt_sec,
                g_drv.shadow.tip_pos_mm[1] + req.frame.vel_mm_s[1] * req.dt_sec,
                g_drv.shadow.tip_pos_mm[2] + req.frame.vel_mm_s[2] * req.dt_sec
            });
            g_drv.shadow.tip_pos_mm[0] = next_p.x;
            g_drv.shadow.tip_pos_mm[1] = next_p.y;
            g_drv.shadow.tip_pos_mm[2] = next_p.z;
            g_drv.shadow.encoder_steps += 1u;
            g_drv.shadow.applied_laser_mw = req.frame.laser_req_mw;
            g_drv.shadow.actuator_inhibited = (req.frame.laser_req_mw == 0u) ? 1u : 0u;
            g_drv.active_lease_deadline_ns = (g_drv.shadow.actuator_inhibited == 0u)
                ? req.frame.valid_until_ns
                : 0;

            if (g_drv.bar0 != NULL) {
                edu_wr32(AEGIS_EDU_REG_LIVENESS, 0xA55AF00Fu);
                g_drv.shadow.edu_bar0_liveness = edu_rd32(AEGIS_EDU_REG_LIVENESS);
                if (g_drv.irq_attached && (g_drv.shadow.encoder_steps % 5u) == 0u) {
                    g_drv.shadow.edu_irq_raised += 1u;
                    edu_wr32(AEGIS_EDU_REG_IRQ_RAISE, 1u);
                }
            }
            drv_commit_shadow();
            ok = 1;
        }
        if (ok == 0) {
            g_drv.shadow.applied_laser_mw = 0u;
            g_drv.shadow.actuator_inhibited = 1u;
            g_drv.active_lease_deadline_ns = 0;
            drv_commit_shadow();
        }
        fill_hw_reply(&payload->reply, ok, err);
        msg->o.ret_val = ok ? EOK : err;
        msg->o.nbytes = (int32_t)sizeof(aegis_hw_devctl_t);
        return _RESMGR_PTR(ctp, &msg->o, sizeof(msg->o) + sizeof(aegis_hw_devctl_t));
    }

    if (dcmd == (int)DCMD_AEGIS_HW_STATUS) {
        fill_hw_reply(&payload->reply, 1, 0);
        g_drv.last_arbiter_pid = (int32_t)ctp->info.pid;
        msg->o.ret_val = EOK;
        msg->o.nbytes = (int32_t)sizeof(aegis_hw_devctl_t);
        return _RESMGR_PTR(ctp, &msg->o, sizeof(msg->o) + sizeof(aegis_hw_devctl_t));
    }

    if (dcmd == (int)DCMD_AEGIS_HW_INHIBIT) {
        if ((size_t)msg->i.nbytes >= sizeof(aegis_hw_actuate_req_t)) {
            aegis_hw_actuate_req_t req = payload->req;
            if (req.frame.magic == AEGIS_PROTO_MAGIC &&
                req.frame.version == AEGIS_PROTO_VERSION &&
                req.frame.boot_session == g_drv.boot_session &&
                req.frame.authority_epoch > g_drv.shadow.last_epoch) {
                g_drv.shadow.last_epoch = req.frame.authority_epoch;
                g_drv.shadow.last_sequence = 0u;
            }
        }
        g_drv.last_arbiter_pid = (int32_t)ctp->info.pid;
        g_drv.shadow.applied_laser_mw = 0u;
        g_drv.shadow.actuator_inhibited = 1u;
        g_drv.active_lease_deadline_ns = 0;
        drv_commit_shadow();
        fill_hw_reply(&payload->reply, 1, 0);
        msg->o.ret_val = EOK;
        msg->o.nbytes = (int32_t)sizeof(aegis_hw_devctl_t);
        return _RESMGR_PTR(ctp, &msg->o, sizeof(msg->o) + sizeof(aegis_hw_devctl_t));
    }

    if (dcmd == (int)DCMD_AEGIS_HW_RESET) {
        if ((size_t)msg->i.nbytes >= sizeof(aegis_hw_actuate_req_t)) {
            aegis_hw_actuate_req_t req = payload->req;
            if (req.frame.magic == AEGIS_PROTO_MAGIC &&
                req.frame.version == AEGIS_PROTO_VERSION &&
                req.frame.boot_session == g_drv.boot_session &&
                req.frame.authority_epoch > g_drv.shadow.last_epoch) {
                g_drv.shadow.last_epoch = req.frame.authority_epoch;
            }
        }
        g_drv.last_arbiter_pid = (int32_t)ctp->info.pid;
        g_drv.shadow.tip_pos_mm[0] = AEGIS_INIT_TIP_X_MM;
        g_drv.shadow.tip_pos_mm[1] = AEGIS_INIT_TIP_Y_MM;
        g_drv.shadow.tip_pos_mm[2] = AEGIS_INIT_TIP_Z_MM;
        g_drv.shadow.encoder_steps = 0u;
        g_drv.shadow.lost_encoder_steps = 0u;
        g_drv.shadow.last_sequence = 0u;
        g_drv.shadow.applied_laser_mw = 0u;
        g_drv.shadow.actuator_inhibited = 1u;
        g_drv.active_lease_deadline_ns = 0;
        drv_commit_shadow();
        fill_hw_reply(&payload->reply, 1, 0);
        msg->o.ret_val = EOK;
        msg->o.nbytes = (int32_t)sizeof(aegis_hw_devctl_t);
        return _RESMGR_PTR(ctp, &msg->o, sizeof(msg->o) + sizeof(aegis_hw_devctl_t));
    }

    return ENOSYS;
}

int main(int argc, char **argv) {
    g_drv.boot_session = 0x0001000000000001ULL;
    g_drv.self_coid = -1;
    g_drv.irq_id = -1;
    g_drv.irq_pulse_code = -1;
    g_drv.lease_pulse_code = -1;
    for (int i = 1; i + 1 < argc; i++) {
        if (strcmp(argv[i], "--boot-session") == 0) {
            g_drv.boot_session = strtoull(argv[i + 1], NULL, 0);
        }
    }

    struct sched_param sp;
    memset(&sp, 0, sizeof(sp));
    sp.sched_priority = 72;
    if (sched_setscheduler(0, SCHED_FIFO, &sp) != 0) {
        perror("drv_pci_stage sched_setscheduler(SCHED_FIFO, 72)");
        return EXIT_FAILURE;
    }

    drv_slog_init();
    drv_log_info("SCHED_FIFO prio=72 applied (privileged RT band: driver 72 > arbiter 68 > unprivileged 1..63)");
    g_drv.sec_hdl = secpol_open(NULL, 0u);
    g_drv.arb_type_derived = secpol_get_type_id(g_drv.sec_hdl, "aegis_sup_t__aegis_arb_t");
    g_drv.arb_type_plain = secpol_get_type_id(g_drv.sec_hdl, "aegis_arb_t");
    {
        char tmsg[160];
        snprintf(tmsg, sizeof(tmsg), "secpol resolver: arb_derived=0x%X arb_plain=0x%X",
                 g_drv.arb_type_derived, g_drv.arb_type_plain);
        drv_log_info(tmsg);
    }

    drv_init_shm_checkpoint();
    if (!drv_probe_edu_pci()) {
        drv_log_info("FATAL: failing closed before attaching /dev/aegis/stage_hw");
        return EXIT_FAILURE;
    }

    int chid = ChannelCreate(_NTO_CHF_DISCONNECT | _NTO_CHF_COID_DISCONNECT | _NTO_CHF_FIXED_PRIORITY | _NTO_CHF_UNBLOCK);
    if (chid == -1) {
        perror("ChannelCreate");
        return EXIT_FAILURE;
    }
    dispatch_t *dpp = dispatch_create_channel(chid, 0);
    if (dpp == NULL) {
        perror("dispatch_create_channel");
        return EXIT_FAILURE;
    }

    drv_attach_edu_irq(dpp);
    drv_start_lease_watchdog(dpp);

    resmgr_attr_t rattr;
    memset(&rattr, 0, sizeof(rattr));
    rattr.nparts_max = 1;
    rattr.msg_max_size = 2048;

    resmgr_connect_funcs_t cfuncs;
    resmgr_io_funcs_t ifuncs;
    iofunc_attr_t attr;
    iofunc_func_init(_RESMGR_CONNECT_NFUNCS, &cfuncs, _RESMGR_IO_NFUNCS, &ifuncs);
    cfuncs.open = io_open_stage;
    ifuncs.devctl = io_devctl_stage;
    iofunc_attr_init(&attr, S_IFNAM | 0600, 0, 0);

    int id = secpol_resmgr_attach(NULL, dpp, &rattr, AEGIS_DEV_STAGE_HW,
                                  _FTYPE_ANY, 0, &cfuncs, &ifuncs, &attr, NULL);
    if (id == -1) {
        perror("secpol_resmgr_attach /dev/aegis/stage_hw");
        return EXIT_FAILURE;
    }

    drv_log_info("Attached /dev/aegis/stage_hw under secpol (arbiter type enforced)");
    dispatch_context_t *ctp = dispatch_context_alloc(dpp);
    while (1) {
        if ((ctp = dispatch_block(ctp)) == NULL) break;
        dispatch_handler(ctp);
    }
    return EXIT_SUCCESS;
}
#else
static int64_t monotonic_ns(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000000000LL + (int64_t)ts.tv_nsec;
}
int main(void) {
    printf("drv_pci_stage targets QNX 8.0 (compile with qcc -Vgcc_ntox86_64). Host invariant check only.\n");
    return (int)(monotonic_ns() > 0 ? 0 : 1);
}
#endif
