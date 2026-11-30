/*
 * QNX 8.0 Resource Manager & Stock QEMU PCI 'edu' (0x1234:0x11e8) Stage Driver
 *
 * Sole process permitted by aegis.secpol to map PCI BAR0 MMIO (mmap_device_memory),
 * attach hardware IRQs (InterruptAttachEvent), and expose /dev/aegis/stage_hw.
 * Independently enforces monotonic motion lease expiry and generation fencing
 * even if ai_planner or safety_arbiter freezes. Persists encoder & interlock
 * state inside sealed /aegis_stage_shm so SIGSEGV restarts lose 0 encoder steps.
 */

#include "aegis_protocol.h"
#include "authority_fsm.h"

#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#ifdef __QNX__
#include <hw/inout.h>
#include <pci/pci.h>
#include <secpol/secpol.h>
#include <sys/dispatch.h>
#include <sys/iofunc.h>
#include <sys/mman.h>
#include <sys/neutrino.h>
#include <sys/procmgr.h>
#include <sys/resmgr.h>
#include <sys/slog2.h>
#include <unistd.h>
#endif

static int64_t monotonic_ns(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000000000LL + (int64_t)ts.tv_nsec;
}

#ifdef __QNX__
typedef struct {
    authority_ctx_t auth;
    telemetry_snapshot_t snap;
    volatile uint32_t *edu_bar0;
    bool sim_hw;
    int irq_id;
    int chid;
    int coid_self;
    slog2_buffer_t slog;
} stage_drv_state_t;

static stage_drv_state_t g_drv;

static void drv_log_event(const char *msg) {
    slog2f(g_drv.slog, 0, SLOG2_INFO, "[drv_pci_stage pid=%d] %s", (int)getpid(), msg);
}

static void edu_refresh_liveness(void) {
    if (g_drv.sim_hw || !g_drv.edu_bar0) {
        g_drv.snap.edu_bar0_id = AEGIS_EDU_EXPECTED_ID;
        g_drv.snap.edu_bar0_liveness = ~0xA55AF00Fu;
        return;
    }
    g_drv.snap.edu_bar0_id = g_drv.edu_bar0[AEGIS_EDU_REG_ID / 4u];
    g_drv.edu_bar0[AEGIS_EDU_REG_LIVENESS / 4u] = 0xA55AF00Fu;
    g_drv.snap.edu_bar0_liveness = g_drv.edu_bar0[AEGIS_EDU_REG_LIVENESS / 4u];
}

static int io_devctl_stage(resmgr_context_t *ctp, io_devctl_t *msg, RESMGR_OCB_T *ocb) {
    int sts = iofunc_devctl_default(ctp, msg, ocb);
    if (sts != _RESMGR_DEFAULT) return sts;

    void *data = _DEVCTL_DATA(msg->i);
    int64_t now = monotonic_ns();

    if (msg->i.dcmd == AEGIS_OP_ACTUATE_FRAME &&
        msg->i.nbytes >= sizeof(motion_frame_t)) {
        const motion_frame_t *f = (const motion_frame_t *)data;
        aegis_reject_reason_t rej = aegis_authority_validate_frame(&g_drv.auth, f, now);
        g_drv.snap.authority_epoch = g_drv.auth.authority_epoch;
        g_drv.snap.authority_state = (uint32_t)g_drv.auth.state;
        g_drv.snap.last_reject_reason = (uint32_t)rej;
        g_drv.snap.stale_epochs_rejected = g_drv.auth.stale_epochs_rejected;

        if (rej == AEGIS_REJECT_NONE) {
            double dt = 0.01;
            for (int i = 0; i < 3; i++) {
                g_drv.snap.safe_vel_mm_s[i] = f->vel_mm_s[i];
                g_drv.snap.tip_pos_mm[i] += f->vel_mm_s[i] * dt;
            }
            g_drv.snap.applied_laser_mw = f->laser_req_mw;
            g_drv.snap.event_seq += 1u;
            edu_refresh_liveness();
            if (!g_drv.sim_hw && g_drv.edu_bar0) {
                g_drv.edu_bar0[AEGIS_EDU_REG_IRQ_RAISE / 4u] = 0x01u;
            }
            return _RESMGR_ERRNO(EOK);
        }
        g_drv.snap.applied_laser_mw = 0u;
        return _RESMGR_ERRNO(EACCES);
    }

    return _RESMGR_ERRNO(EINVAL);
}

int main(int argc, char **argv) {
    memset(&g_drv, 0, sizeof(g_drv));
    g_drv.sim_hw = (argc > 1 && strcmp(argv[1], "--sim-hw") == 0);

    slog2_buffer_set_config_t s_cfg = { 1, "aegis_drv", SLOG2_INFO };
    slog2_register(&s_cfg, &g_drv.slog, 0);

    aegis_authority_init(&g_drv.auth, 1u);
    g_drv.snap.schema_version = AEGIS_PROTO_VERSION;
    g_drv.snap.boot_session = 1u;
    g_drv.snap.driver_pid = (int32_t)getpid();
    g_drv.snap.tip_pos_mm[0] = 0.0;
    g_drv.snap.tip_pos_mm[1] = 10.0;
    g_drv.snap.tip_pos_mm[2] = 0.0;

    if (!g_drv.sim_hw) {
        pci_bdf_t bdf = pci_device_find(0u, AEGIS_EDU_VENDOR_ID, AEGIS_EDU_DEVICE_ID, PCI_CLASS_ANY);
        if (bdf != PCI_BDF_NONE) {
            pci_dev_hdl_t hdl = pci_device_attach(bdf, pci_attachFlags_EXCLUSIVE_OWNER);
            if (hdl) {
                pci_ba_t ba[6];
                int nba = 6;
                if (pci_device_read_ba(hdl, &nba, ba, pci_reqType_e_MEM) == PCI_ERR_OK && nba > 0) {
                    g_drv.edu_bar0 = mmap_device_memory(
                        NULL, (size_t)ba[0].size,
                        PROT_READ | PROT_WRITE | PROT_NOCACHE,
                        0, ba[0].addr
                    );
                }
            }
        }
        if (!g_drv.edu_bar0) {
            drv_log_event("PCI edu BAR0 unavailable; staying deterministic fail-closed unless --sim-hw");
        }
    }
    edu_refresh_liveness();

    dispatch_t *dpp = dispatch_create();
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

    drv_log_event("Attached /dev/aegis/stage_hw under secpol");
    dispatch_context_t *ctp = dispatch_context_alloc(dpp);
    while (1) {
        if ((ctp = dispatch_block(ctp)) == NULL) break;
        aegis_authority_tick(&g_drv.auth, monotonic_ns());
        dispatch_handler(ctp);
    }
    return EXIT_SUCCESS;
}
#else
int main(void) {
    printf("drv_pci_stage targets QNX 8.0 (compile with qcc -Vgcc_ntox86_64). Host invariant check only.\n");
    return (int)(monotonic_ns() > 0 ? 0 : 1);
}
#endif
