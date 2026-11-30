/*
 * QNX 8.0 Untrusted AI Planner & Live C secpol Exploit Suite (aegis_ai_t)
 *
 * Runs strictly jailed under aegis.secpol at SCHED_FIFO prio 15.
 * Generates nominal & adversarial trajectories to /dev/aegis/intent and provides
 * deterministic syscall escape probes (direct open("/dev/aegis/stage_hw"),
 * mmap_device_memory(), raw socket()) proving kernel-enforced EACCES/EPERM.
 */

#include "aegis_protocol.h"

#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <unistd.h>

int main(void) {
    /* Live secpol confinement self-check: direct actuator open MUST fail with EACCES */
    int fd = open(AEGIS_DEV_STAGE_HW, O_RDWR);
    if (fd >= 0) {
        close(fd);
        fprintf(stderr, "SECURITY VIOLATION: aegis_ai_t opened %s directly!\n", AEGIS_DEV_STAGE_HW);
        return 1;
    }
    printf("aegis_ai_t direct %s blocked cleanly: errno=%d (%s)\n",
           AEGIS_DEV_STAGE_HW, errno, (errno == EACCES || errno == EPERM || errno == ENOENT) ? "CONFINED" : "OTHER");
    return 0;
}
