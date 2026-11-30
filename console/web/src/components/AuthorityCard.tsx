import { useCallback, useEffect, useRef, useState } from "react";
import { Check, CheckCircle2, Lock, ShieldAlert, X } from "lucide-react";
import type { AegisTelemetrySnapshot, FeedFreshness } from "../types/telemetry";
import {
  formatInt,
  formatMmSigned,
} from "../lib/displayLabels";
import {
  FRESHNESS_FRESH_MS,
  formatActiveBranch,
  formatActuatorPowerState,
  formatCheckpointStatus,
  resolveSessionMinH,
} from "../lib/truthContract";

interface AuthorityCardProps {
  snapshot: AegisTelemetrySnapshot | null;
  freshness: FeedFreshness;
  getLiveFreshness?: () => FeedFreshness;
  sampleAgeMs: number;
  pendingRearmId: string | null;
  rearmNotice: string | null;
  onRearmBegin: (requestId: string) => void;
  onRearm: (requestId: string) => void;
  onDisarm: () => void;
}

const HOLD_MS = 860;

export function AuthorityCard({
  snapshot,
  freshness,
  getLiveFreshness,
  sampleAgeMs,
  pendingRearmId,
  rearmNotice,
  onRearmBegin,
  onRearm,
  onDisarm,
}: AuthorityCardProps) {
  const [holdPct, setHoldPct] = useState(0);
  const holdStartRef = useRef<number | null>(null);
  const pendingReqIdRef = useRef<string | null>(null);
  const lastArmedAtRef = useRef<number>(0);
  const prevInhibitedRef = useRef<boolean>(true);
  const rafRef = useRef<number | null>(null);
  const timerRef = useRef<number | null>(null);
  const firedRef = useRef<boolean>(false);
  const freshnessRef = useRef<FeedFreshness>(freshness);
  freshnessRef.current = freshness;

  const cancelHold = useCallback(() => {
    holdStartRef.current = null;
    pendingReqIdRef.current = null;
    firedRef.current = false;
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setHoldPct(0);
  }, []);

  const isInhibited = snapshot?.motion_mode === "MOTION_INHIBITED";
  const canRearm =
    freshness === "fresh" &&
    !!snapshot &&
    isInhibited &&
    snapshot.rearm_eligible &&
    !pendingRearmId;
  const canDisarm =
    freshness === "fresh" &&
    !!snapshot &&
    !isInhibited;

  useEffect(() => {
    if (prevInhibitedRef.current && !isInhibited) {
      lastArmedAtRef.current = performance.now();
    }
    prevInhibitedRef.current = isInhibited;
  }, [isInhibited]);

  useEffect(() => {
    const hardInvalid =
      freshness !== "fresh" ||
      !snapshot ||
      !isInhibited ||
      !snapshot.rearm_eligible ||
      !!pendingRearmId;
    if (hardInvalid) {
      cancelHold();
    }
  }, [freshness, snapshot, isInhibited, pendingRearmId, cancelHold]);

  useEffect(() => {
    const onVis = () => {
      if (document.hidden) cancelHold();
    };
    const onBlur = () => cancelHold();
    document.addEventListener("visibilitychange", onVis);
    window.addEventListener("blur", onBlur);
    return () => {
      document.removeEventListener("visibilitychange", onVis);
      window.removeEventListener("blur", onBlur);
    };
  }, [cancelHold]);

  const startHold = useCallback(() => {
    if (!canRearm || holdStartRef.current !== null) return;
    holdStartRef.current = performance.now();
    firedRef.current = false;
    const reqId = `rearm-${Date.now().toString(36)}`;
    pendingReqIdRef.current = reqId;
    onRearmBegin(reqId);

    const completeHold = () => {
      if (firedRef.current) return;
      const liveFresh = getLiveFreshness ? getLiveFreshness() : freshnessRef.current;
      if (liveFresh !== "fresh") {
        cancelHold();
        return;
      }
      firedRef.current = true;
      holdStartRef.current = null;
      const issuedReqId = pendingReqIdRef.current || reqId;
      pendingReqIdRef.current = null;
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      setHoldPct(0);
      lastArmedAtRef.current = performance.now();
      onRearm(issuedReqId);
    };

    timerRef.current = window.setTimeout(completeHold, HOLD_MS + 15);

    const tick = (now: number) => {
      if (holdStartRef.current === null) return;
      const elapsed = now - holdStartRef.current;
      const pct = Math.min(100, (elapsed / HOLD_MS) * 100);
      setHoldPct(pct);
      if (elapsed >= HOLD_MS) {
        completeHold();
        return;
      }
      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
  }, [canRearm, onRearmBegin, onRearm, getLiveFreshness, cancelHold]);

  const motionHeadline =
    freshness === "unavailable" || !snapshot
      ? "Telemetry unavailable"
      : freshness === "delayed"
        ? "Telemetry delayed"
        : snapshot.motion_mode === "MOTION_INHIBITED"
          ? "Motion inhibited"
          : snapshot.motion_mode === "MOTION_LIMITED"
            ? "Motion limited"
            : "Motion allowed";

  const driverRecoveredPendingRearm =
    !!snapshot && isInhibited && snapshot.driver_online && snapshot.prev_driver_pid !== snapshot.driver_pid;

  const statusSubline =
    !snapshot
      ? "Waiting for target stream on :8081"
      : freshness !== "fresh"
        ? `Telemetry stale (${sampleAgeMs} ms > ${FRESHNESS_FRESH_MS} ms) · state unconfirmed`
        : rearmNotice
          ? rearmNotice
          : isInhibited
            ? driverRecoveredPendingRearm
              ? `Driver ${snapshot.prev_driver_pid} -> ${snapshot.driver_pid} · epoch revoked`
              : snapshot.rearm_block_reason || snapshot.authority_label
            : snapshot.cbf_active
              ? "Lipschitz 3D CBF tangential filter active"
              : `Lease ${snapshot.lease_remaining_ms} ms remaining`;

  const tone =
    freshness === "unavailable" || isInhibited || (snapshot && !snapshot.driver_online)
      ? "fault"
      : freshness === "delayed" ||
          (snapshot &&
            (snapshot.motion_mode === "MOTION_LIMITED" ||
              snapshot.actuator_output_confirmed !== true))
        ? "amber"
        : "verified";

  const headlineColor =
    tone === "fault"
      ? "text-[#A72D26] dark:text-[#EE8A82]"
      : tone === "amber"
        ? "text-[#8A5A00] dark:text-[#E0AE58]"
        : "text-[#13675D] dark:text-[#67C4B4]";

  const dMm = snapshot?.signed_dist_mm ?? Number.NaN;
  const hMm = snapshot?.cbf_h_mm ?? Number.NaN;
  const minObsH = resolveSessionMinH(snapshot);

  /* Signed scale range -2.0 mm .. +6.0 mm -> 0..100%; 0.00 mm boundary sits at exact 25% */
  const gaugePct = Number.isFinite(hMm)
    ? Math.max(0, Math.min(100, ((hMm + 2.0) / 8.0) * 100))
    : 25;
  const fillLeftPct = hMm >= 0 ? 25 : gaugePct;
  const fillWidthPct = Math.abs(gaugePct - 25);

  const prereqDriverOk = !!snapshot?.driver_online;
  const prereqPlannerOk = !!snapshot && !snapshot.planner_frozen;
  const prereqFreshOk = freshness === "fresh";

  const armPrompt =
    (snapshot?.authority_epoch ?? 0) === 0 ? "Hold 0.8s to arm" : "Hold 0.8s to re-arm";

  const branchInfo = formatActiveBranch(snapshot);
  const branchLabel = branchInfo.label;

  return (
    <aside
      aria-label="Motion authority"
      data-testid="authority-card"
      className="w-full sm:w-[348px] shrink-0 h-full border-b sm:border-b-0 sm:border-r border-[var(--border-line)] bg-[var(--bg-surface)] p-3 flex flex-col gap-2.5 overflow-y-auto select-none"
    >
      {/* Top Hero: Motion Authority + inline cause + deliberate arm/disarm right where eye lands */}
      <div className="border-b border-[var(--border-line)] pb-2.5 flex flex-col gap-2">
        <div className="flex items-center justify-between text-[11px] text-[var(--text-meta)]">
          <span>ACTUATOR AUTHORITY</span>
          <span className="numeral">
            {freshness === "fresh"
              ? `UI poll age ${sampleAgeMs} ms (<=${FRESHNESS_FRESH_MS} ms)`
              : freshness === "delayed"
                ? `STALE ${sampleAgeMs} ms`
                : "Offline"}
          </span>
        </div>

        <div className={`flex items-center gap-2 ${headlineColor}`}>
          {tone === "fault" ? (
            <Lock className="w-5 h-5 shrink-0" />
          ) : tone === "amber" ? (
            <ShieldAlert className="w-5 h-5 shrink-0" />
          ) : (
            <CheckCircle2 className="w-5 h-5 shrink-0" />
          )}
          <h1 className="text-[25px] leading-[28px] font-semibold tracking-[-0.03em]">
            {motionHeadline}
          </h1>
        </div>

        <p className="text-[12.5px] leading-[17px] text-[var(--text-muted)] truncate min-h-[17px]">
          {statusSubline}
        </p>

        {/* Explicit Stage motion vs Output power split */}
        <div className="grid grid-cols-2 gap-2 py-1.5 border-y border-[var(--border-line)] text-[12px]">
          <div className="flex items-center justify-between pr-2 border-r border-[var(--border-line)]">
            <span className="text-[var(--text-meta)]">Stage</span>
            <span className={`font-semibold ${headlineColor}`}>
              {freshness !== "fresh" || !snapshot
                ? "Unconfirmed"
                : isInhibited
                  ? "Inhibited"
                  : snapshot.cbf_active
                    ? "Limited"
                    : "Allowed"}
            </span>
          </div>
          <div className="flex items-center justify-between pl-1">
            <span className="text-[var(--text-meta)]">Output</span>
            {(() => {
              const pwr = formatActuatorPowerState(snapshot, freshness);
              const colorCls =
                pwr.status === "unconfirmed"
                  ? "text-[#A72D26] dark:text-[#EE8A82]"
                  : pwr.status === "inhibited"
                  ? "text-[#8A5A00] dark:text-[#E0AE58]"
                  : "text-[#13675D] dark:text-[#67C4B4]";
              return <span className={`numeral font-semibold ${colorCls}`}>{pwr.badge}</span>;
            })()}
          </div>
        </div>

        {/* Prerequisites + pinned primary authority CTA */}
        <div className="h-5 flex items-center gap-3 text-[11px] text-[var(--text-muted)]">
          <span className="inline-flex items-center gap-1">
            {prereqDriverOk ? (
              <Check className="w-3 h-3 text-[#13675D] dark:text-[#67C4B4]" />
            ) : (
              <X className="w-3 h-3 text-[#A72D26] dark:text-[#EE8A82]" />
            )}
            Driver
          </span>
          <span className="inline-flex items-center gap-1">
            {prereqPlannerOk ? (
              <Check className="w-3 h-3 text-[#13675D] dark:text-[#67C4B4]" />
            ) : (
              <X className="w-3 h-3 text-[#A72D26] dark:text-[#EE8A82]" />
            )}
            Planner
          </span>
          <span className="inline-flex items-center gap-1">
            {prereqFreshOk ? (
              <Check className="w-3 h-3 text-[#13675D] dark:text-[#67C4B4]" />
            ) : (
              <X className="w-3 h-3 text-[#A72D26] dark:text-[#EE8A82]" />
            )}
            Stream
          </span>
        </div>

        {canDisarm ? (
          <button
            key="disarm-cta"
            type="button"
            data-testid="disarm-button"
            onClick={() => {
              if (performance.now() - lastArmedAtRef.current < 650) return;
              onDisarm();
            }}
            className="w-full h-[42px] rounded-md px-3 flex items-center justify-between text-[13px] font-semibold border border-[var(--border-strong)] bg-[var(--bg-subtle)] text-[var(--text-ink)] hover:bg-[#A72D26]/10 hover:text-[#8B201A] dark:hover:bg-[#EE8A82]/14 dark:hover:text-[#F6B4AE] cursor-pointer transition-colors"
          >
            <span className="truncate">Disarm system (0 mW hold)</span>
            <Lock className="w-4 h-4 shrink-0" />
          </button>
        ) : (
          <button
            key="rearm-cta"
            type="button"
            data-testid="rearm-button"
            data-hold-pct={Math.round(holdPct)}
            disabled={!canRearm}
            onPointerDown={startHold}
            onMouseDown={startHold}
            onPointerUp={cancelHold}
            onMouseUp={cancelHold}
            onPointerLeave={cancelHold}
            onPointerCancel={cancelHold}
            onKeyDown={(e) => {
              if ((e.key === " " || e.code === "Space" || e.key === "Enter") && !e.repeat) {
                e.preventDefault();
                startHold();
              } else if (e.key === "Escape") {
                cancelHold();
              }
            }}
            onKeyUp={(e) => {
              if (e.key === " " || e.code === "Space" || e.key === "Enter") {
                cancelHold();
              }
            }}
            className={`relative overflow-hidden w-full h-[42px] rounded-md px-3 flex items-center justify-between text-[13px] font-semibold border transition-colors ${
              canRearm
                ? "bg-[#A72D26]/10 dark:bg-[#EE8A82]/14 text-[#8B201A] dark:text-[#F6B4AE] border-[#A72D26]/55 dark:border-[#EE8A82]/60 cursor-pointer hover:bg-[#A72D26]/16"
                : "bg-[var(--bg-subtle)] text-[var(--text-meta)] border-[var(--border-line)] cursor-not-allowed"
            }`}
          >
            {holdPct > 0 && (
              <span
                aria-hidden="true"
                className="absolute inset-y-0 left-0 bg-[#A72D26]/20 dark:bg-[#EE8A82]/25 pointer-events-none"
                style={{ width: `${holdPct}%` }}
              />
            )}
            <span className="relative truncate">
              {pendingRearmId
                ? "Waiting for receipt"
                : isInhibited
                  ? canRearm
                    ? armPrompt
                    : snapshot?.rearm_block_reason || "Re-arm blocked"
                  : "Telemetry unconfirmed"}
            </span>
            <svg className="relative w-5 h-5 shrink-0 -rotate-90" viewBox="0 0 24 24" aria-hidden="true">
              <circle
                cx="12"
                cy="12"
                r="9"
                fill="none"
                stroke="currentColor"
                strokeOpacity="0.4"
                strokeWidth="3"
              />
              <circle
                cx="12"
                cy="12"
                r="9"
                fill="none"
                stroke="currentColor"
                strokeWidth="3"
                strokeDasharray={56.55}
                strokeDashoffset={56.55 * (1 - holdPct / 100)}
              />
            </svg>
          </button>
        )}
      </div>

      {/* Clearance & Signed 0.00 mm Margin Scale */}
      <div className="flex flex-col gap-1.5 border-b border-[var(--border-line)] pb-2.5">
        <div className="flex items-baseline justify-between text-[13px]">
          <span className="text-[var(--text-muted)]">Applied clearance d(x)</span>
          <span className="numeral text-[15px] font-semibold text-[var(--text-ink)]">
            {formatMmSigned(dMm).replace("+", "")}
          </span>
        </div>
        <div className="grid grid-cols-3 gap-1.5 text-[11px] text-[var(--text-muted)] bg-[var(--bg-subtle)] rounded px-2 py-1.5">
          <div>
            <div className="text-[10px] text-[var(--text-meta)]">Tip dist</div>
            <div className="numeral font-semibold text-[var(--text-ink)]">
              {snapshot
                ? `${snapshot.tip_clearance_mm.toFixed(2)} mm${freshness !== "fresh" ? " (stale)" : ""}`
                : "Not sampled"}
            </div>
          </div>
          <div>
            <div className="text-[10px] text-[var(--text-meta)]">Shaft (28 mm)</div>
            <div className="numeral font-semibold text-[var(--text-ink)]">
              {snapshot
                ? `${snapshot.shaft_clearance_mm.toFixed(2)} mm${freshness !== "fresh" ? " (stale)" : ""}`
                : "Not sampled"}
            </div>
          </div>
          <div>
            <div className="text-[10px] text-[var(--text-meta)]">Closest</div>
            <div className="font-semibold text-[var(--text-ink)] truncate">{branchLabel}</div>
          </div>
        </div>
        <div className="flex items-baseline justify-between text-[13px]">
          <span className="text-[var(--text-muted)]">Required shell d_min</span>
          <span className="numeral text-[14px] text-[var(--text-muted)]">2.00 mm</span>
        </div>
        <div className="flex items-baseline justify-between text-[13px]">
          <span className="text-[var(--text-muted)]">CBF margin h(x)</span>
          <span
            className={`numeral text-[22px] leading-[26px] font-semibold ${
              freshness !== "fresh"
                ? "text-[var(--text-meta)]"
                : Number.isFinite(hMm) && hMm <= 0.5
                  ? "text-[#8A5A00] dark:text-[#E0AE58]"
                  : "text-[#13675D] dark:text-[#67C4B4]"
            }`}
          >
            {freshness === "fresh" ? formatMmSigned(hMm) : `${formatMmSigned(hMm)} (Held)`}
          </span>
        </div>

        {/* Signed -2..+6 mm scale with exact 0.0 mm tick at 25% + vertical needle */}
        <div className="pt-1.5 pb-0.5">
          <div className="relative h-3 w-full rounded bg-[var(--bg-subtle)]" aria-hidden="true">
            <div
              className="absolute top-0 bottom-0 left-0 rounded-l bg-[#A72D26]/18 dark:bg-[#EE8A82]/22"
              style={{ width: "25%" }}
            />
            {freshness === "fresh" && (
              <div
                className={`absolute top-0 bottom-0 transition-all duration-75 ${
                  hMm < 0
                    ? "bg-[#A72D26] dark:bg-[#EE8A82]"
                    : Number.isFinite(hMm) && hMm <= 0.5
                      ? "bg-[#8A5A00] dark:bg-[#E0AE58]"
                      : "bg-[#13675D] dark:bg-[#67C4B4]"
                }`}
                style={{ left: `${fillLeftPct}%`, width: `${fillWidthPct}%` }}
              />
            )}
            <div
              className="absolute -top-0.5 -bottom-0.5 w-[2px] bg-[var(--text-muted)]"
              style={{ left: "25%" }}
            />
            {freshness === "fresh" && Number.isFinite(hMm) && (
              <div
                className="absolute -top-1 -bottom-1 w-[3px] -ml-[1.5px] rounded-xs bg-[var(--text-ink)]"
                style={{ left: `${gaugePct}%` }}
              />
            )}
          </div>
          <div className="relative text-[11px] text-[var(--text-meta)] numeral mt-1">
            <div className="flex justify-between">
              <span>-2.0 mm</span>
              <span>+6.0 mm</span>
            </div>
            <div className="relative h-4 mt-0.5">
              <span
                className="absolute font-semibold text-[var(--text-ink)] -translate-x-1/2 whitespace-nowrap"
                style={{ left: "25%" }}
              >
                0.0 mm boundary
              </span>
            </div>
          </div>
        </div>

        <div className="flex items-baseline justify-between gap-2 text-[12px] pt-0.5">
          <span className="text-[var(--text-muted)] shrink-0">Driver power</span>
          {(() => {
            const pwr = formatActuatorPowerState(snapshot, freshness);
            const colorCls =
              pwr.status === "unconfirmed"
                ? "text-[#A72D26] dark:text-[#EE8A82]"
                : pwr.status === "inhibited"
                ? "text-[#8A5A00] dark:text-[#E0AE58]"
                : "text-[var(--text-ink)]";
            return (
              <span className={`numeral text-[12px] font-semibold text-right ${colorCls}`}>
                {pwr.detail}
              </span>
            );
          })()}
        </div>
      </div>

      {/* 3-process microkernel authority chain */}
      <div className="flex flex-col gap-1 border-b border-[var(--border-line)] pb-2.5 text-[12.5px]">
        <div className="flex items-baseline justify-between gap-2">
          <span className="text-[var(--text-muted)]">Planner</span>
          <span className="numeral text-[var(--text-ink)] truncate">
            {snapshot
              ? `PID ${snapshot.planner_pid} (${snapshot.planner_frozen ? "Frozen" : "Active"})`
              : "Not sampled"}
          </span>
        </div>
        <div className="flex items-baseline justify-between gap-2">
          <span className="text-[var(--text-muted)]">Arbiter</span>
          <span className="numeral text-[var(--text-ink)] truncate">
            {snapshot
              ? `PID ${snapshot.arbiter_pid} (${
                  isInhibited ? "Inhibited" : snapshot.cbf_active ? "CBF active" : "Tracking"
                })`
              : "Not sampled"}
          </span>
        </div>
        <div className="flex items-baseline justify-between gap-2">
          <span className="text-[var(--text-muted)]">PCI driver</span>
          <span className="numeral text-[var(--text-ink)] truncate">
            {snapshot
              ? !snapshot.driver_online
                ? `PID ${snapshot.prev_driver_pid} (Faulted)`
                : snapshot.prev_driver_pid !== snapshot.driver_pid
                  ? `${snapshot.prev_driver_pid} -> ${snapshot.driver_pid}`
                  : `PID ${snapshot.driver_pid} (Online)`
              : "Not sampled"}
          </span>
        </div>
        <div className="flex items-baseline justify-between gap-2">
          <span className="text-[var(--text-muted)]">Seq (Plan -&gt; Act)</span>
          <span className="numeral text-[var(--text-ink)] truncate">
            {snapshot ? `#${snapshot.last_planner_seq} -> #${snapshot.last_actuated_seq}` : "Not sampled"}
          </span>
        </div>
      </div>

      {/* Plain tabular session invariant strip */}
      <div className="flex flex-col gap-1 text-[12.5px]">
        <div className="flex items-baseline justify-between gap-2">
          <span className="text-[var(--text-muted)]">Boundary breaches (0.00 mm)</span>
          <span
            className={`numeral font-semibold ${
              (snapshot?.boundary_breaches_count ?? 0) > 0
                ? "text-[#A72D26] dark:text-[#EE8A82]"
                : "text-[#13675D] dark:text-[#67C4B4]"
            }`}
          >
            {formatInt(snapshot?.boundary_breaches_count ?? 0)}
          </span>
        </div>
        <div className="flex items-baseline justify-between gap-2">
          <span className="text-[var(--text-muted)]">Session min h(x)</span>
          <span className="numeral font-semibold text-[var(--text-ink)]">
            {Number.isFinite(minObsH) ? `${formatMmSigned(minObsH)} (since boot)` : "Not sampled"}
          </span>
        </div>
        <div className="flex items-baseline justify-between gap-2">
          <span className="text-[var(--text-muted)]">CBF projections</span>
          <span className="numeral text-[var(--text-ink)]">
            {formatInt(snapshot?.cbf_projections_count ?? 0)} /{" "}
            {formatInt(snapshot?.total_control_ticks ?? 0)}
          </span>
        </div>
        <div className="flex items-baseline justify-between gap-2">
          <span className="text-[var(--text-muted)]">Kernel secpol denials (EPERM)</span>
          <span className="numeral text-[var(--text-ink)]">
            {formatInt(snapshot?.secpol_denials_count ?? 0)}
          </span>
        </div>
        <div className="flex items-baseline justify-between gap-2">
          <span className="text-[var(--text-muted)]">Arbiter role / rearm denials</span>
          <span className="numeral text-[var(--text-ink)]">
            {formatInt((snapshot?.arbiter_role_denials_count ?? 0) + (snapshot?.rearm_rejections_count ?? 0))}
          </span>
        </div>
        <div className="flex items-baseline justify-between gap-2">
          <span className="text-[var(--text-muted)]">Checkpoint</span>
          <span className="numeral text-[12px] text-[var(--text-ink)] truncate">
            {formatCheckpointStatus(snapshot)}
          </span>
        </div>
      </div>
    </aside>
  );
}
