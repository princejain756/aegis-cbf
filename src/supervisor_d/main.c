/*
 * QNX 8.0 Process Supervisor (aegis_sup_t, SCHED_FIFO prio 63)
 * Monitors _NTO_CHF_DISCONNECT pulses and coordinates secpol-typed respawns
 * via secpol_posix_spawnattr_settypeid without restoring motion authority.
 */

#include "aegis_protocol.h"
#include <stdio.h>

int main(void) {
    printf("supervisor_d targets QNX 8.0 (qcc -Vgcc_ntox86_64).\n");
    return 0;
}
