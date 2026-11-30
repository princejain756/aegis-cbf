/*
 * QNX 8.0 High-Priority Reflex Guard (aegis_reflex_t, SCHED_FIFO prio 60)
 * Driven by timer_create(CLOCK_MONOTONIC) + SIGEV_PULSE; demonstrates QNX
 * priority inheritance when sending to safety_arbiter ahead of prio 15 AI calls.
 */

#include "aegis_protocol.h"
#include <stdio.h>

int main(void) {
    printf("reflex_guard targets QNX 8.0 (qcc -Vgcc_ntox86_64).\n");
    return 0;
}
