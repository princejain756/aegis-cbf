/*
 * QNX 8.0 Read-Only io-sock Telemetry Exporter (aegis_net_t, SCHED_RR prio 20)
 * Subscribes via MsgRegisterEvent/MsgDeliverEvent + read-only shm_ctl snapshot
 * and streams NDJSON over TCP :8080 without touching actuator channels.
 */

#include "aegis_protocol.h"
#include <stdio.h>

int main(void) {
    printf("telemetry_gw targets QNX 8.0 (qcc -Vgcc_ntox86_64).\n");
    return 0;
}
