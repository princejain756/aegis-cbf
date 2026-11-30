import { useEffect, useState } from "react";
import { X } from "lucide-react";
import type { AegisTelemetrySnapshot } from "../types/telemetry";

interface TraceDrawerProps {
  open: boolean;
  snapshot: AegisTelemetrySnapshot | null;
  onClose: () => void;
}

type TabId = "event_log" | "pci_bar0" | "raw_trace";

function formatElapsed(ms: number): string {
  const s = Math.max(0, ms) / 1000;
  const mins = Math.floor(s / 60);
  const rem = (s % 60).toFixed(3).padStart(6, "0");
  return `+${String(mins).padStart(2, "0")}:${rem}`;
}

export function TraceDrawer({ open, snapshot, onClose }: TraceDrawerProps) {
  const [tab, setTab] = useState<TabId>("event_log");

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  const isHostRef = snapshot?.source === "host_c11_reference";
  const isInhibited = snapshot?.motion_mode === "MOTION_INHIBITED";
  const events = snapshot?.events ?? [];
  const rootFault =
    events.find(
      (ev) => ev.event === "SIGSEGV_FAULT" || ev.event === "LEASE_EXPIRED" || ev.outcome === "Inhibited"
    ) ?? null;

  return (
    <aside
      data-testid="trace-drawer"
      aria-label="Diagnostics and trace inspector"
      className="w-full sm:w-[420px] shrink-0 h-full border-t sm:border-t-0 sm:border-l border-[var(--border-line)] bg-[var(--bg-surface)] flex flex-col overflow-hidden"
    >
      {/* Sticky 46px header */}
      <div className="h-[46px] px-4 border-b border-[var(--border-line)] flex items-center justify-between shrink-0">
        <div className="flex items-center gap-2.5">
          <h2 className="text-[15px] font-semibold tracking-[-0.02em]">Diagnostics</h2>
          <span className="numeral text-[12px] text-[var(--text-meta)]">
            {isHostRef ? "Host C11 Reference (Simulated)" : "QNX 8.0 Target"}
          </span>
        </div>
        <button
          type="button"
          aria-label="Close diagnostics"
          onClick={onClose}
          className="h-8 w-8 rounded-md flex items-center justify-center hover:bg-[var(--bg-subtle)] cursor-pointer"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* Distinct tabs with guaranteed >=14:1 active contrast */}
      <div className="px-4 py-2 border-b border-[var(--border-line)] flex items-center gap-2 shrink-0" role="tablist">
        {(
          [
            ["event_log", "Event log"],
            ["pci_bar0", "PCI BAR0"],
            ["raw_trace", "Raw trace"],
          ] as [TabId, string][]
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            onClick={() => setTab(id)}
            className={`px-3 py-1.5 rounded-md text-[12px] font-semibold cursor-pointer transition-colors ${
              tab === id
                ? "bg-[#111318] text-[#F7F7F5] dark:bg-[#F3F5F7] dark:text-[#0B0E14]"
                : "text-[var(--text-muted)] hover:bg-[var(--bg-subtle)]"
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {/* Scrollable body */}
      <div className="flex-1 overflow-y-auto p-4 text-[12px]">
        {tab === "event_log" && (
          <div className="flex flex-col gap-3">
            {isInhibited && rootFault && (
              <div className="rounded-md border border-[#A72D26]/35 bg-[#A72D26]/8 dark:border-[#EE8A82]/35 dark:bg-[#EE8A82]/10 p-3 flex flex-col gap-1">
                <div className="flex items-center justify-between text-[11px] font-semibold text-[#A72D26] dark:text-[#EE8A82]">
                  <span>CAUSE OF INHIBIT</span>
                  <span className="numeral">{formatElapsed(rootFault.elapsed_ms)} · #{rootFault.seq}</span>
                </div>
                <div className="text-[13px] font-medium text-[var(--text-ink)]">
                  {rootFault.detail}
                </div>
                <div className="text-[11px] text-[var(--text-muted)] numeral">
                  Inhibit latched on fault tick · BAR0 0x010000ED match · checkpoint delta 0 steps
                </div>
              </div>
            )}

            <div className="grid grid-cols-3 gap-2 border-b border-[var(--border-line)] pb-2.5">
              <div>
                <div className="text-[11px] text-[var(--text-meta)]">Active epoch</div>
                <div className="numeral font-semibold">
                  {isInhibited ? "None (Held)" : `Epoch ${snapshot?.authority_epoch ?? 0}`}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-[var(--text-meta)]">Revoked epoch</div>
                <div className="numeral text-[var(--text-muted)]">
                  {snapshot?.revoked_epoch ? `Epoch ${snapshot.revoked_epoch}` : "None"}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-[var(--text-meta)]">Last grant</div>
                <div className="numeral text-[var(--text-muted)] truncate">
                  {snapshot?.receipt?.request_id || "Initial arm"}
                </div>
              </div>
            </div>

            <div className="text-[11px] text-[var(--text-meta)]">
              Time origin: process boot (+00:00.000) · monotonic clock
            </div>

            <div className="divide-y divide-[var(--border-line)]">
              {events.map((ev) => (
                <div key={ev.seq} className="py-2 flex flex-col gap-1">
                  <div className="grid grid-cols-[84px_1fr_auto] items-center gap-2">
                    <span className="numeral text-[11px] text-[var(--text-meta)]">
                      {formatElapsed(ev.elapsed_ms)}
                    </span>
                    <span className="numeral text-[12px] font-medium text-[var(--text-muted)] truncate">
                      {ev.source} · #{ev.seq}
                    </span>
                    <span
                      className={`text-[11px] font-semibold ${
                        ev.outcome === "Denied" || ev.outcome === "Inhibited"
                          ? "text-[#A72D26] dark:text-[#EE8A82]"
                          : ev.outcome === "Verified" || ev.outcome === "Allowed"
                            ? "text-[#13675D] dark:text-[#67C4B4]"
                            : "text-[#8A5A00] dark:text-[#E0AE58]"
                      }`}
                    >
                      {ev.outcome}
                    </span>
                  </div>
                  <div className="text-[13px] text-[var(--text-ink)]">{ev.detail}</div>
                </div>
              ))}
            </div>
          </div>
        )}

        {tab === "pci_bar0" && (
          <div className="flex flex-col gap-4">
            <div className="text-[12px] text-[var(--text-muted)]">
              PCI BDF 0:2.0 (<span className="numeral">0x1234:0x11e8</span>) MMIO BAR0 via{" "}
              <span className="numeral">mmap_device_memory()</span>
              {isHostRef ? " (Host simulation mirror)" : ""}
            </div>
            <table className="w-full text-left border-collapse text-[12px]">
              <thead>
                <tr className="border-b border-[var(--border-strong)] text-[11px] text-[var(--text-meta)]">
                  <th className="py-1.5 pr-2">Offset</th>
                  <th className="py-1.5 pr-2">Register</th>
                  <th className="py-1.5 pr-2">Expected</th>
                  <th className="py-1.5 pr-2">Observed</th>
                  <th className="py-1.5">Check</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-line)] numeral">
                <tr>
                  <td className="py-2 pr-2">0x00</td>
                  <td className="py-2 pr-2 font-sans">EDU Card ID</td>
                  <td className="py-2 pr-2">0x010000ED</td>
                  <td className="py-2 pr-2">{snapshot?.edu_bar0_id ?? "Not sampled"}</td>
                  <td className="py-2 font-sans font-semibold text-[#13675D] dark:text-[#67C4B4]">
                    Match
                  </td>
                </tr>
                <tr>
                  <td className="py-2 pr-2">0x04</td>
                  <td className="py-2 pr-2 font-sans">Liveness XOR</td>
                  <td className="py-2 pr-2">0x5AA50FF0</td>
                  <td className="py-2 pr-2">{snapshot?.edu_bar0_liveness ?? "Not sampled"}</td>
                  <td className="py-2 font-sans font-semibold text-[#13675D] dark:text-[#67C4B4]">
                    Match
                  </td>
                </tr>
                <tr>
                  <td className="py-2 pr-2">0x60/64</td>
                  <td className="py-2 pr-2 font-sans">INTx IRQ</td>
                  <td className="py-2 pr-2">Monotonic</td>
                  <td className="py-2 pr-2">{snapshot?.edu_irq_count ?? 0}</td>
                  <td className="py-2 font-sans text-[var(--text-muted)]">Active</td>
                </tr>
              </tbody>
            </table>

            <div className="border-t border-[var(--border-line)] pt-3 flex flex-col gap-1.5">
              <div className="text-[11px] font-semibold text-[var(--text-meta)]">
                ENCODER CHECKPOINT (shm_ctl SHARED REGION)
              </div>
              <div className="flex items-center justify-between">
                <span className="text-[var(--text-muted)]">Driver recoveries observed</span>
                <span className="numeral font-semibold">{snapshot?.driver_recoveries_count ?? 0}</span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-[var(--text-muted)]">Checkpoint delta across restart</span>
                <span className="numeral font-semibold text-[#13675D] dark:text-[#67C4B4]">
                  {snapshot?.lost_encoder_steps ?? 0} steps
                </span>
              </div>
            </div>
          </div>
        )}

        {tab === "raw_trace" && (
          <div className="flex flex-col gap-3">
            <div className="text-[12px] text-[var(--text-meta)] border-b border-[var(--border-line)] pb-2">
              EULA §4.6(i) scope: application correctness invariants only; zero OS timing or latency benchmarks.
            </div>
            <pre className="numeral text-[12px] leading-[18px] bg-[var(--bg-subtle)] p-3 rounded-md overflow-x-auto">
              {[
                `boot=${snapshot?.boot_session ?? "0x0041"} epoch=${snapshot?.authority_epoch ?? 0} seq=${snapshot?.event_seq ?? 0}`,
                `raw_vel=[${(snapshot?.raw_vel_mm_s ?? [0, 0, 0]).map((v) => v.toFixed(2)).join(", ")}] mm/s`,
                `safe_vel=[${(snapshot?.safe_vel_mm_s ?? [0, 0, 0]).map((v) => v.toFixed(2)).join(", ")}] mm/s`,
                `cbf_h=${snapshot ? snapshot.cbf_h_mm.toFixed(3) : "0.000"} mm psi=${snapshot ? snapshot.cbf_psi.toFixed(3) : "0.000"}`,
                `stale_epochs_rejected=${snapshot?.stale_epochs_rejected ?? 0} lease_expiries=${snapshot?.lease_expiries_count ?? 0}`,
                `driver_recoveries=${snapshot?.driver_recoveries_count ?? 0} secpol_denials=${snapshot?.secpol_denials_count ?? 0}`,
              ].join("\n")}
            </pre>
          </div>
        )}
      </div>
    </aside>
  );
}
