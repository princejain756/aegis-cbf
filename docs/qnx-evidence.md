# QNX 8.0 Native Evidence Map (For Judges)

| QNX 8.0 Capability | Source / Policy Location | Runtime Proof |
| :--- | :--- | :--- |
| Native `MsgSend`/`MsgReceive`/`MsgReply` + `TimerTimeout` | `src/safety_arbiter/main.c`, `src/drv_pci_stage/main.c` | Monotonic frame exchange over `/dev/aegis/intent` and `/dev/aegis/stage_hw` |
| Security-Policy Resource Manager Attachment | `src/drv_pci_stage/main.c` (`secpol_resmgr_attach`) | Attaches `/dev/aegis/stage_hw` strictly to `aegis_drv_t` |
| Compiled Kernel Type Enforcement (`secpol`) | `qnx/policy/aegis.secpol`, `src/ai_planner/main.c` | `aegis_ai_t` receives `EACCES`/`EPERM` on direct actuator open or `mmap_device_memory()` |
| Stock QEMU PCI MMIO + Hardware IRQ | `src/drv_pci_stage/main.c` (`mmap_device_memory`, `InterruptAttachEvent`) | Attaches QEMU `-device edu,msi=off` (`0x1234:0x11e8`), verifies BAR0 `0x010000ED` and liveness invert |
| Hitless Crash Recovery (`_PULSE_CODE_DISCONNECT` + `shm_ctl`) | `src/supervisor_d/main.c`, `src/drv_pci_stage/main.c` | `SIGSEGV` on `drv_pci_stage` respawns cleanly with `0` lost encoder steps while `authority_epoch` stays in `HOLD` |
| User-Space Network Bridge (`io-sock`) | `src/telemetry_gw/main.c` | Streams read-only NDJSON invariants over TCP `:8080` |
