CC_HOST ?= cc
CFLAGS_HOST ?= -std=c11 -O2 -Wall -Wextra -Werror -pedantic -Iinclude
LDFLAGS_HOST ?= -lm

QCC ?= qcc -Vgcc_ntox86_64
CFLAGS_QNX ?= -std=c11 -D_QNX_SOURCE -O2 -Wall -Wextra -Werror -Iinclude
LDFLAGS_QNX ?= -lm -lslog2 -lsecpol -lpci
SECPOLCOMPILE ?= secpolcompile

COMMON_SRCS = src/common/cbf_math.c src/common/authority_fsm.c

.PHONY: all build host-test host-eval host-daemon qnx secpol clean

all: host-test

build:
	mkdir -p build/host build/qnx

host-test: build
	$(CC_HOST) $(CFLAGS_HOST) $(COMMON_SRCS) tests/unit/test_invariants.c -o build/host/test_invariants $(LDFLAGS_HOST)
	./build/host/test_invariants

host-eval: build
	$(CC_HOST) $(CFLAGS_HOST) src/common/cbf_math.c tests/unit/eval_policy.c -o build/host/eval_policy $(LDFLAGS_HOST)
	./build/host/eval_policy

host-daemon: build
	$(CC_HOST) $(CFLAGS_HOST) $(COMMON_SRCS) src/host_harness/aegis_target_host.c -o build/host/aegis_target_host $(LDFLAGS_HOST)
	$(CC_HOST) $(CFLAGS_HOST) src/telemetry_gw/main.c -o build/host/telemetry_gw_host

secpol: build
	$(SECPOLCOMPILE) -m -o build/qnx/aegis.secpol.bin qnx/policy/aegis.secpol

qnx: build
	$(QCC) $(CFLAGS_QNX) $(COMMON_SRCS) src/drv_pci_stage/main.c -o build/qnx/drv_pci_stage $(LDFLAGS_QNX)
	$(QCC) $(CFLAGS_QNX) $(COMMON_SRCS) src/safety_arbiter/main.c -o build/qnx/safety_arbiter -lm -lslog2 -lsecpol
	$(QCC) $(CFLAGS_QNX) $(COMMON_SRCS) src/ai_planner/main.c -o build/qnx/ai_planner -lm -lslog2 -lsecpol
	$(QCC) $(CFLAGS_QNX) src/common/authority_fsm.c src/supervisor_d/main.c -o build/qnx/supervisor_d -lm -lslog2 -lsecpol
	$(QCC) $(CFLAGS_QNX) src/telemetry_gw/main.c -o build/qnx/telemetry_gw -lslog2 -lsocket -lsecpol

clean:
	rm -rf build
