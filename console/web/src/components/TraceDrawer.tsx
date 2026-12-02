import { useEffect, useState } from "react";
import { CheckCircle2, Circle, Download, X } from "lucide-react";
import type {
  AegisTelemetrySnapshot,
  FeedFreshness,
  OperatorAuthorityPhase,
} from "../types/telemetry";
import {
  classifySource,
  formatCheckpointStatus,
  isAuthorityArmed,
  resolveAuthorityPresentation,
  type ScopedVerificationMilestones,
  verifyBar0Id,
  verifyBar0Liveness,
} from "../lib/truthContract";

export type VerificationMilestones = ScopedVerificationMilestones;

interface TraceDrawerProps {
  open: boolean;
  snapshot: AegisTelemetrySnapshot | null;
  freshness?: FeedFreshness;
  authorityPhase?: OperatorAuthorityPhase;
  milestones?: VerificationMilestones;
  onClose: () => void;
  onExportTrace: () => void;
}

type TabId = "event_log" | "pci_bar0" | "raw_trace";

function formatElapsed(ms: number): string {
  const s = Math.max(0, ms) / 1000;
  const mins = Math.floor(s / 60);
  const rem = (s % 60).toFixed(3).padStart(6, "0");
  return `+${String(mins).padStart(2, "0")}:${rem}`;
}

function statusClass(status: "Match" | "Mismatch" | "Not sampled"): string {
  if (status === "Match") return "text-[#13675D] dark:text-[#67C4B4]";
  if (status === "Mismatch") return "text-[#A72D26] dark:text-[#EE8A82]";
  return "text-[var(--text-meta)]";
}

export function TraceDrawer({
  open,
  snapshot,
  freshness = "fresh",
  authorityPhase,
  milestones,
  onClose,
  onExportTrace,
}: TraceDrawerProps) {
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

  const effectivePhase: OperatorAuthorityPhase =
    authorityPhase ??
    (snapshot?.motion_mode === "MOTION_INHIBITED" && snapshot?.authority_label !== "Armed"
      ? "HELD_CONFIRMED"
      : "ACTIVE_CONFIRMED");
  const presentation = resolveAuthorityPresentation({
    snapshot,
    freshness,
    authorityPhase: effectivePhase,
  });
  const sourceInfo = classifySource(snapshot);
  const bar0Id = verifyBar0Id(snapshot?.edu_bar0_id);
  const bar0Live = verifyBar0Liveness(snapshot?.edu_bar0_liveness);
  const isInhibited = snapshot?.motion_mode === "MOTION_INHIBITED";
  const isConfirmedInhibited = !presentation.isUnresolved && freshness === "fresh" && isInhibited;
  const isArmedCbfHold = isAuthorityArmed(snapshot) && snapshot?.motion_mode === "MOTION_INHIBITED";
  const events = snapshot?.events ?? [];
  const rootFault =
    events.find(
      (ev) => ev.event === "SIGSEGV_FAULT" || ev.event === "LEASE_EXPIRED" || ev.outcome === "Inhibited"
    ) ?? null;

  return (
    <aside
      data-testid="trace-drawer"
      aria-label="Diagnostics and trace inspector"
      className="w-full sm:w-[376px] shrink-0 h-full border-t sm:border-t-0 sm:border-l border-[var(--border-line)] bg-[var(--bg-surface)] flex flex-col overflow-hidden"
    >
      {/* Sticky 46px header */}
      <div className="h-[46px] px-4 border-b border-[var(--border-line)] flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <h2 className="text-[15px] font-semibold tracking-[-0.02em] shrink-0">Diagnostics</h2>
          <span className="numeral text-[11px] text-[var(--text-meta)] truncate">
            {sourceInfo.drawerLabel}
          </span>
        </div>
        <button
          type="button"
          aria-label="Close diagnostics"
          onClick={onClose}
          className="h-8 w-8 rounded-md flex items-center justify-center hover:bg-[var(--bg-subtle)] cursor-pointer shrink-0"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* Distinct tabs */}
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

      {/* Scrollable body with fixed bottom gradient mask */}
      <div className="relative flex-1 min-h-0 flex flex-col">
        <div className="drawer-scroll flex-1 overflow-y-scroll p-3.5 pb-4 text-[12px]">
          {tab === "event_log" && (
            <div className="flex flex-col gap-2.5">
              {(isInhibited || presentation.isUnresolved) && rootFault && (
                <div className="rounded-md border border-[#991B1B]/35 bg-[#991B1B]/8 dark:border-[#EE8A82]/35 dark:bg-[#EE8A82]/10 p-2.5 flex flex-col gap-1">
                  <div className="flex items-center justify-between text-[11px] font-semibold text-[#991B1B] dark:text-[#EE8A82]">
                    <span data-testid="drawer-cause-heading">{presentation.drawerCauseHeading}</span>
                    <span className="numeral">{formatElapsed(rootFault.elapsed_ms)} (#{rootFault.seq})</span>
                  </div>
                  <div className="text-[12.5px] font-medium text-[var(--text-ink)]">
                    {rootFault.detail}
                  </div>
                  <div className="text-[11px] text-[var(--text-muted)] numeral">
                    BAR0 ID {bar0Id.observed} ({bar0Id.status}) / {formatCheckpointStatus(snapshot)}
                  </div>
                </div>
              )}

              {snapshot && snapshot.revoked_epoch > 0 && (
                <div className="rounded border border-[var(--border-line)] bg-[var(--bg-subtle)] px-2.5 py-1.5 text-[11px] numeral flex flex-col gap-0.5">
                  <span data-testid="drawer-epoch-chain-heading" className="text-[var(--text-meta)] uppercase text-[10px]">
                    {presentation.drawerEpochChainHeading}
                  </span>
                  <span data-testid="drawer-epoch-chain" className="font-semibold text-[var(--text-ink)] whitespace-nowrap truncate">
                    {isConfirmedInhibited
                      ? isArmedCbfHold
                        ? `E${snapshot.revoked_epoch} revoked → E${snapshot.authority_epoch} armed (CBF hold)`
                        : `E${snapshot.revoked_epoch} revoked → E${snapshot.authority_epoch} held`
                      : snapshot.receipt?.prev_epoch && snapshot.receipt.prev_epoch > snapshot.revoked_epoch
                        ? `E${snapshot.revoked_epoch} revoked → E${snapshot.receipt.prev_epoch} held/revoked → E${snapshot.authority_epoch} granted`
                        : `E${snapshot.revoked_epoch} revoked → E${snapshot.authority_epoch} granted`}
                  </span>
                </div>
              )}

            <div className="grid grid-cols-[1fr_0.75fr_1.25fr] gap-2 border-b border-[var(--border-line)] pb-2">
              <div className="min-w-0">
                <div className="text-[10.5px] text-[var(--text-meta)]">Active epoch</div>
                <div data-testid="drawer-active-epoch" className="numeral text-[11.5px] font-semibold whitespace-nowrap truncate">
                  {presentation.drawerActiveEpochText}
                </div>
              </div>
              <div>
                <div className="text-[10.5px] text-[var(--text-meta)]">Fault-revoked</div>
                <div data-testid="drawer-revoked-epoch" className="numeral text-[11.5px] text-[var(--text-muted)] whitespace-nowrap">
                  {snapshot?.revoked_epoch ? `Epoch ${snapshot.revoked_epoch}` : "None"}
                </div>
              </div>
              <div className="min-w-0">
                <div className="text-[10.5px] text-[var(--text-meta)]">Last grant</div>
                <div className="numeral text-[11.5px] text-[var(--text-muted)] whitespace-nowrap truncate">
                  {snapshot?.receipt?.new_epoch
                    ? `E${snapshot.receipt.new_epoch} (${snapshot.receipt.request_id || "Initial"})`
                    : "None"}
                </div>
              </div>
            </div>

            <div className="recessed-well rounded-md px-2.5 py-2 grid grid-cols-2 gap-x-4 gap-y-2 text-[11px]">
              <div className="flex flex-col gap-0.5 border-r border-[var(--border-line)] pr-3 min-w-0">
                <span className="text-[var(--text-meta)] uppercase text-[10px]">Boot session</span>
                <span data-testid="drawer-boot-session" className="numeral font-semibold text-[var(--text-ink)] whitespace-nowrap truncate">
                  {snapshot?.boot_session || "offline"}
                </span>
              </div>
              <div className="flex flex-col gap-0.5 min-w-0">
                <span className="text-[10px] uppercase text-[var(--text-meta)]">Plan → Act seq</span>
                <span data-testid="drawer-plan-act-seq" className="numeral font-semibold text-[var(--text-ink)] whitespace-nowrap">
                  {snapshot ? `#${snapshot.last_planner_seq} → #${snapshot.last_actuated_seq}` : "N/A"}
                </span>
              </div>
              <div className="flex flex-col gap-0.5 border-r border-[var(--border-line)] pr-3 min-w-0">
                <span className="text-[var(--text-meta)] uppercase text-[10px]">CBF / Total ticks</span>
                <span className="numeral font-semibold text-[var(--text-ink)] whitespace-nowrap">
                  {snapshot ? `${snapshot.cbf_projections_count} / ${snapshot.total_control_ticks}` : "N/A"}
                </span>
              </div>
              <div className="flex flex-col gap-0.5 min-w-0">
                <span className="text-[var(--text-meta)] uppercase text-[10px]">Role / Rearm denials</span>
                <span className="numeral font-semibold text-[var(--text-ink)] whitespace-nowrap">
                  {snapshot
                    ? `${snapshot.arbiter_role_denials_count ?? 0} / ${snapshot.rearm_rejections_count ?? 0}`
                    : "N/A"}
                </span>
              </div>
            </div>

            <div className="divide-y divide-[var(--border-line)]">
              {events.map((ev) => (
                <div
                  key={ev.seq}
                  className={`py-2 flex flex-col gap-0.5 ${
                    ev.outcome === "Denied" || ev.outcome === "Inhibited"
                      ? "border-l-2 border-[#991B1B]/60 dark:border-[#EE8A82]/60 pl-2"
                      : ""
                  }`}
                >
                  <div className="grid grid-cols-[78px_1fr_auto] items-center gap-2">
                    <span className="numeral text-[11px] text-[var(--text-meta)]">
                      {formatElapsed(ev.elapsed_ms)}
                    </span>
                    <span className="numeral text-[11px] font-medium text-[var(--text-muted)] truncate">
                      {ev.source} (#{ev.seq})
                    </span>
                    <span
                      className={`text-[11px] font-semibold ${
                        ev.outcome === "Denied" || ev.outcome === "Inhibited"
                          ? "text-[#991B1B] dark:text-[#EE8A82]"
                          : ev.outcome === "Verified" || ev.outcome === "Allowed" || ev.outcome === "Active"
                            ? "text-[#0F5E54] dark:text-[#67C4B4]"
                            : "text-[#7A4800] dark:text-[#E0AE58]"
                      }`}
                    >
                      {ev.outcome}
                    </span>
                  </div>
                  <div className="text-[12.5px] leading-[17px] text-[var(--text-ink)]">{ev.detail}</div>
                </div>
              ))}
            </div>

            {milestones && (
              <div
                data-testid="judge-checklist"
                data-boot-session={milestones.bootSession ?? ""}
                data-milestone-armed={String(milestones.armed)}
                data-milestone-cbf={String(milestones.cbfFiltered)}
                data-milestone-crash={String(milestones.faultInjected)}
                data-milestone-crc={String(milestones.recoveredZeroLoss)}
                data-milestone-secpol={String(milestones.secpolDenied)}
                className="rounded border border-[var(--border-line)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[10.5px] flex flex-col gap-1"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[10px] font-medium uppercase tracking-[0.04em] text-[var(--text-meta)]">
                    Test milestones
                  </span>
                  <span className="numeral text-[10px] text-[var(--text-meta)] truncate">
                    {milestones.bootSession ? `Boot ${milestones.bootSession}` : "Unscoped"}
                  </span>
                </div>
                <div className="grid grid-cols-3 gap-x-2 gap-y-1">
                  {[
                    { label: "1. Arm", ok: milestones.armed },
                    { label: "2. CBF", ok: milestones.cbfFiltered },
                    { label: "3. Crash", ok: milestones.faultInjected },
                    { label: "4. CRC", ok: milestones.recoveredZeroLoss },
                    { label: "5. secpol", ok: milestones.secpolDenied },
                  ].map((item) => (
                    <span
                      key={item.label}
                      className={`inline-flex items-center gap-1 whitespace-nowrap ${
                        item.ok
                          ? "text-[#0F5E54] dark:text-[#67C4B4] font-semibold"
                          : "text-[var(--text-meta)]"
                      }`}
                    >
                      {item.ok ? <CheckCircle2 className="w-3 h-3" /> : <Circle className="w-3 h-3" />}
                      {item.label}
                    </span>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {tab === "pci_bar0" && (
          <div className="flex flex-col gap-4">
            {snapshot && freshness !== "fresh" && (
              <div className="rounded border border-[#8A5A00]/35 bg-[#8A5A00]/8 px-2.5 py-1.5 text-[11px] font-medium text-[#8A5A00] dark:text-[#E0AE58]">
                Stale telemetry: values below are last observed, not live.
              </div>
            )}
            <div className="text-[12px] text-[var(--text-muted)]">
              PCI BDF 0:2.0 (<span className="numeral">0x1234:0x11e8</span>) MMIO BAR0 via{" "}
              <span className="numeral">mmap_device_memory()</span>
              {sourceInfo.kind === "host_reference" ? " (Host simulation mirror)" : ""}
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
                  <td className="py-2 pr-2">{bar0Id.expected}</td>
                  <td className="py-2 pr-2">{bar0Id.observed}</td>
                  <td className={`py-2 font-sans font-semibold ${statusClass(bar0Id.status)}`}>
                    {snapshot && freshness !== "fresh" ? `${bar0Id.status} (stale)` : bar0Id.status}
                  </td>
                </tr>
                <tr>
                  <td className="py-2 pr-2">0x04</td>
                  <td className="py-2 pr-2 font-sans">Liveness XOR</td>
                  <td className="py-2 pr-2">{bar0Live.expected}</td>
                  <td className="py-2 pr-2">{bar0Live.observed}</td>
                  <td className={`py-2 font-sans font-semibold ${statusClass(bar0Live.status)}`}>
                    {snapshot && freshness !== "fresh" ? `${bar0Live.status} (stale)` : bar0Live.status}
                  </td>
                </tr>
                <tr>
                  <td className="py-2 pr-2">MSI</td>
                  <td className="py-2 pr-2 font-sans">IRQ Vector</td>
                  <td className="py-2 pr-2">Attached</td>
                  <td className="py-2 pr-2">{snapshot ? snapshot.edu_irq_vector : "Not sampled"}</td>
                  <td
                    className={`py-2 font-sans font-semibold ${
                      snapshot?.edu_irq_attached
                        ? "text-[#13675D] dark:text-[#67C4B4]"
                        : "text-[var(--text-meta)]"
                    }`}
                  >
                    {!snapshot
                      ? "Not sampled"
                      : freshness !== "fresh"
                        ? `${snapshot.edu_irq_attached ? "Attached" : "Offline"} (stale)`
                        : snapshot.edu_irq_attached
                          ? "Attached"
                          : "Offline"}
                  </td>
                </tr>
                <tr>
                  <td className="py-2 pr-2">0x60/64</td>
                  <td className="py-2 pr-2 font-sans">IRQ Raised / Handled</td>
                  <td className="py-2 pr-2">Monotonic</td>
                  <td className="py-2 pr-2">
                    {snapshot
                      ? `${snapshot.edu_irq_raised_count} / ${snapshot.edu_irq_handled_count}`
                      : "Not sampled"}
                  </td>
                  <td className="py-2 font-sans text-[var(--text-muted)]">
                    {!snapshot
                      ? "Not sampled"
                      : freshness !== "fresh"
                        ? `${snapshot.driver_online ? "Active" : "Held"} (stale)`
                        : snapshot.driver_online
                          ? "Active"
                          : "Held"}
                  </td>
                </tr>
              </tbody>
            </table>

            <div className="border-t border-[var(--border-line)] pt-3 flex flex-col gap-1.5">
              <div className="text-[11px] font-semibold text-[var(--text-meta)]">
                ENCODER CHECKPOINT (shm_ctl SHARED REGION)
              </div>
              <div className="flex items-center justify-between">
                <span className="text-[var(--text-muted)]">Driver recoveries observed</span>
                <span className="numeral font-semibold">
                  {snapshot ? snapshot.driver_recoveries_count : "Not sampled"}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-[var(--text-muted)]">CRC32 slot status</span>
                <span
                  className={`numeral font-semibold ${
                    snapshot?.ckpt_crc_valid
                      ? "text-[#13675D] dark:text-[#67C4B4]"
                      : "text-[#A72D26] dark:text-[#EE8A82]"
                  }`}
                >
                  {snapshot ? formatCheckpointStatus(snapshot) : "Not sampled"}
                </span>
              </div>
            </div>
          </div>
        )}

        {tab === "raw_trace" && (
          <div className="flex flex-col gap-3">
            <div className="text-[12px] text-[var(--text-meta)] border-b border-[var(--border-line)] pb-2">
              Evaluation scope: application correctness invariants only; zero OS timing or latency benchmarks. Target-reported fields are not cryptographically attested.
            </div>
            <pre className="numeral text-[12px] leading-[18px] bg-[var(--bg-subtle)] p-3 rounded-md overflow-x-auto">
              {snapshot
                ? [
                    `freshness=${freshness} confirmed=${snapshot.actuator_output_confirmed === true}`,
                    `source=${snapshot.source} boot=${snapshot.boot_session} epoch=${snapshot.authority_epoch} seq=${snapshot.event_seq}`,
                    `planner_mode=${snapshot.planner_mode} (${snapshot.planner_mode_label})`,
                    `planner_seq=${snapshot.last_planner_seq} actuated_seq=${snapshot.last_actuated_seq}`,
                    `raw_vel=[${snapshot.raw_vel_mm_s.map((v) => v.toFixed(2)).join(", ")}] mm/s`,
                    `safe_vel=[${snapshot.safe_vel_mm_s.map((v) => v.toFixed(2)).join(", ")}] mm/s`,
                    `tip_d=${snapshot.tip_clearance_mm.toFixed(3)} shaft_d=${snapshot.shaft_clearance_mm.toFixed(3)} branch=${snapshot.active_branch}`,
                    `cbf_h=${snapshot.cbf_h_mm.toFixed(3)} min_h=${snapshot.min_cbf_h_mm.toFixed(3)} psi=${snapshot.cbf_psi.toFixed(3)}`,
                    `irq_vector=${snapshot.edu_irq_vector} raised=${snapshot.edu_irq_raised_count} handled=${snapshot.edu_irq_handled_count}`,
                    `ckpt_gen=${snapshot.ckpt_generation} ckpt_crc=${snapshot.ckpt_crc_valid ? "valid" : "invalid"} lost_steps=${snapshot.lost_encoder_steps}`,
                    `stale_epochs_rejected=${snapshot.stale_epochs_rejected} lease_expiries=${snapshot.lease_expiries_count}`,
                    `driver_recoveries=${snapshot.driver_recoveries_count} secpol_denials=${snapshot.secpol_denials_count} errno=${snapshot.last_secpol_errno}`,
                    `role_denials=${snapshot.arbiter_role_denials_count ?? 0} rearm_rejected=${snapshot.rearm_rejections_count ?? 0}`,
                  ].join("\n")
                : "Telemetry not sampled."}
            </pre>
          </div>
        )}
      </div>
      </div>
      <div className="shrink-0 border-t border-[var(--border-line)] bg-[var(--bg-subtle)] px-3.5 py-1.5 text-[11px] text-[var(--text-muted)] flex items-center justify-between gap-2">
        <span className="truncate">
          {tab === "event_log"
            ? `${events.length} buffered events (scroll ↓ · latest #${events[0]?.seq ?? 0})`
            : `Diagnostics · ${tab}`}
        </span>
        <button
          type="button"
          data-testid="export-audit-json"
          onClick={onExportTrace}
          disabled={!snapshot}
          title="Export audit JSON"
          className="h-6 px-2 rounded flex items-center gap-1 text-[11px] font-medium border border-[var(--border-line)] bg-[var(--bg-surface)] hover:bg-[var(--bg-canvas)] disabled:opacity-40 cursor-pointer shrink-0"
        >
          <Download className="w-3 h-3" />
          Export JSON
        </button>
      </div>
    </aside>
  );
}
