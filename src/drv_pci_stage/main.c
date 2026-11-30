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
#include "authority_fsm.h"

#ifdef __QNX__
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
    aegis_ckpt_t     *ckpt;
    slog2_buffer_t    slog;
} drv_state_t;

static drv_state_t g_drv = {0};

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

static void drv_init_shm_checkpoint(void) {
    int fd = shm_open(AEGIS_SHM_STAGE_STATE, O_RDWR | O_CREAT, 0660);
    if (fd < 0) {
        perror("shm_open /aegis_stage_shm");
        exit(EXIT_FAILURE);
    }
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
    if (g_drv.ckpt->magic == AEGIS_CKPT_MAGIC && g_drv.ckpt->version == AEGIS_PROTO_VERSION) {
        g_drv.ckpt->prev_driver_pid = g_drv.ckpt->last_driver_pid;
        g_drv.ckpt->last_driver_pid = me;
        g_drv.ckpt->driver_recoveries += 1u;
        char msg[160];
        snprintf(msg, sizeof(msg),
                 "Recovered /aegis_stage_shm prev_pid=%d new_pid=%d steps=%llu lost_steps=%llu",
                 g_drv.ckpt->prev_driver_pid, me,
                 (unsigned long long)g_drv.ckpt->encoder_steps,
                 (unsigned long long)g_drv.ckpt->lost_encoder_steps);
        drv_log_info(msg);
    } else {
        memset(g_drv.ckpt, 0, sizeof(*g_drv.ckpt));
        g_drv.ckpt->magic = AEGIS_CKPT_MAGIC;
        g_drv.ckpt->version = AEGIS_PROTO_VERSION;
        g_drv.ckpt->boot_session = 0x0041u;
        g_drv.ckpt->tip_pos_mm[0] = -7.0;
        g_drv.ckpt->tip_pos_mm[1] = 5.2;
        g_drv.ckpt->tip_pos_mm[2] = 0.8;
        g_drv.ckpt->last_driver_pid = me;
        g_drv.ckpt->prev_driver_pid = me;
        drv_log_info("Initialized /aegis_stage_shm checkpoint");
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
        drv_log_info("QEMU PCI edu device 0x1234:0x11e8 not found on bus");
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
        snprintf(msg, sizeof(msg), "pci_device_attach failed err=%d", (int)err);
        drv_log_info(msg);
        return false;
    }

    pci_ba_t ba[7];
    int_t nba = 7;
    memset(ba, 0, sizeof(ba));
    err = pci_device_read_ba(g_drv.pci_hdl, &nba, ba, pci_reqType_e_UNSPECIFIED);
    if (err != PCI_ERR_OK) {
        char msg[128];
        snprintf(msg, sizeof(msg), "pci_device_read_ba failed err=%d nba=%d", (int)err, (int)nba);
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
        drv_log_info("No memory BAR found on PCI edu device");
        return false;
    }

    g_drv.edu_id = edu_rd32(AEGIS_EDU_REG_ID);
    edu_wr32(AEGIS_EDU_REG_LIVENESS, 0xA55AF00Fu);
    g_drv.edu_liveness = edu_rd32(AEGIS_EDU_REG_LIVENESS);

    edu_wr32(AEGIS_EDU_REG_IRQ_RAISE, 1u);
    uint32_t irq_st = edu_rd32(AEGIS_EDU_REG_IRQ_STATUS);
    if (irq_st != 0u) {
        edu_wr32(AEGIS_EDU_REG_IRQ_ACK, irq_st);
    }

    g_drv.ckpt->edu_bar0_id = g_drv.edu_id;
    g_drv.ckpt->edu_bar0_liveness = g_drv.edu_liveness;
    g_drv.ckpt->edu_irq_count += 1u;

    char msg[160];
    snprintf(msg, sizeof(msg),
             "PCI edu 0x1234:0x11e8 BAR0 ID=0x%08X Liveness=0x%08X IRQ=%llu",
             g_drv.edu_id, g_drv.edu_liveness,
             (unsigned long long)g_drv.ckpt->edu_irq_count);
    drv_log_info(msg);
    return (g_drv.edu_id == AEGIS_EDU_EXPECTED_ID);
}

static void fill_hw_reply(aegis_hw_reply_t *rep, int32_t ok, int32_t err_code) {
    memset(rep, 0, sizeof(*rep));
    rep->ok = ok;
    rep->err_code = err_code;
    rep->driver_pid = (int32_t)getpid();
    rep->edu_bar0_id = g_drv.ckpt->edu_bar0_id;
    rep->edu_bar0_liveness = g_drv.ckpt->edu_bar0_liveness;
    rep->edu_irq_count = g_drv.ckpt->edu_irq_count;
    rep->encoder_steps = g_drv.ckpt->encoder_steps;
    rep->lost_encoder_steps = g_drv.ckpt->lost_encoder_steps;
    rep->tip_pos_mm[0] = g_drv.ckpt->tip_pos_mm[0];
    rep->tip_pos_mm[1] = g_drv.ckpt->tip_pos_mm[1];
    rep->tip_pos_mm[2] = g_drv.ckpt->tip_pos_mm[2];
}

static double clamp_axis(double v, double lo, double hi) {
    if (v < lo) return lo;
    if (v > hi) return hi;
    return v;
}

static int io_devctl_stage(resmgr_context_t *ctp, io_devctl_t *msg, RESMGR_OCB_T *ocb) {
    int status = iofunc_devctl_default(ctp, msg, ocb);
    if (status != _RESMGR_DEFAULT) {
        return status;
    }

    aegis_hw_devctl_t *payload = (aegis_hw_devctl_t *)_DEVCTL_DATA(msg->i);
    int dcmd = msg->i.dcmd;

    if (dcmd == (int)DCMD_AEGIS_HW_ACTUATE) {
        aegis_hw_actuate_req_t req = payload->req;
        int32_t err = 0;
        int32_t ok = 0;
        if (req.frame.magic != AEGIS_PROTO_MAGIC || req.frame.version != AEGIS_PROTO_VERSION) {
            err = EINVAL;
        } else if (!isfinite(req.dt_sec) || req.dt_sec <= 0.0 || req.dt_sec > 0.25 ||
                   !isfinite(req.frame.vel_mm_s[0]) ||
                   !isfinite(req.frame.vel_mm_s[1]) ||
                   !isfinite(req.frame.vel_mm_s[2])) {
            err = EINVAL;
        } else {
            g_drv.ckpt->tip_pos_mm[0] = clamp_axis(g_drv.ckpt->tip_pos_mm[0] + req.frame.vel_mm_s[0] * req.dt_sec, -18.0, 18.0);
            g_drv.ckpt->tip_pos_mm[1] = clamp_axis(g_drv.ckpt->tip_pos_mm[1] + req.frame.vel_mm_s[1] * req.dt_sec, -12.0, 15.0);
            g_drv.ckpt->tip_pos_mm[2] = clamp_axis(g_drv.ckpt->tip_pos_mm[2] + req.frame.vel_mm_s[2] * req.dt_sec, -12.0, 12.0);
            g_drv.ckpt->encoder_steps += 1u;

            if (g_drv.bar0 != NULL) {
                edu_wr32(AEGIS_EDU_REG_LIVENESS, 0xA55AF00Fu);
                g_drv.ckpt->edu_bar0_liveness = edu_rd32(AEGIS_EDU_REG_LIVENESS);
                if ((g_drv.ckpt->encoder_steps % 10u) == 0u) {
                    edu_wr32(AEGIS_EDU_REG_IRQ_RAISE, 1u);
                    uint32_t irq_st = edu_rd32(AEGIS_EDU_REG_IRQ_STATUS);
                    if (irq_st != 0u) {
                        edu_wr32(AEGIS_EDU_REG_IRQ_ACK, irq_st);
                    }
                    g_drv.ckpt->edu_irq_count += 1u;
                }
            }
            ok = 1;
        }
        fill_hw_reply(&payload->reply, ok, err);
        msg->o.ret_val = ok ? EOK : err;
        msg->o.nbytes = (int32_t)sizeof(aegis_hw_devctl_t);
        return _RESMGR_PTR(ctp, &msg->o, sizeof(msg->o) + sizeof(aegis_hw_devctl_t));
    }

    if (dcmd == (int)DCMD_AEGIS_HW_STATUS) {
        fill_hw_reply(&payload->reply, 1, 0);
        msg->o.ret_val = EOK;
        msg->o.nbytes = (int32_t)sizeof(aegis_hw_devctl_t);
        return _RESMGR_PTR(ctp, &msg->o, sizeof(msg->o) + sizeof(aegis_hw_devctl_t));
    }

    if (dcmd == (int)DCMD_AEGIS_HW_RESET) {
        g_drv.ckpt->tip_pos_mm[0] = -7.0;
        g_drv.ckpt->tip_pos_mm[1] = 5.2;
        g_drv.ckpt->tip_pos_mm[2] = 0.8;
        g_drv.ckpt->encoder_steps = 0u;
        g_drv.ckpt->lost_encoder_steps = 0u;
        fill_hw_reply(&payload->reply, 1, 0);
        msg->o.ret_val = EOK;
        msg->o.nbytes = (int32_t)sizeof(aegis_hw_devctl_t);
        return _RESMGR_PTR(ctp, &msg->o, sizeof(msg->o) + sizeof(aegis_hw_devctl_t));
    }

    return ENOSYS;
}

int main(void) {
    drv_slog_init();
    drv_init_shm_checkpoint();
    drv_probe_edu_pci();

    dispatch_t *dpp = dispatch_create();
    if (dpp == NULL) {
        perror("dispatch_create");
        return EXIT_FAILURE;
    }

    resmgr_attr_t rattr;
    memset(&rattr, 0, sizeof(rattr));
    rattr.nparts_max = 1;
    rattr.msg_max_size = 2048;

    resmgr_connect_funcs_t cfuncs;
    resmgr_io_funcs_t ifuncs;
    iofunc_attr_t attr;
    iofunc_func_init(_RESMGR_CONNECT_NFUNCS, &cfuncs, _RESMGR_IO_NFUNCS, &ifuncs);
    ifuncs.devctl = io_devctl_stage;
    iofunc_attr_init(&attr, S_IFNAM | 0600, 0, 0);

    int id = secpol_resmgr_attach(NULL, dpp, &rattr, AEGIS_DEV_STAGE_HW,
                                  _FTYPE_ANY, 0, &cfuncs, &ifuncs, &attr, NULL);
    if (id == -1) {
        perror("secpol_resmgr_attach /dev/aegis/stage_hw");
        return EXIT_FAILURE;
    }

    drv_log_info("Attached /dev/aegis/stage_hw under secpol");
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
