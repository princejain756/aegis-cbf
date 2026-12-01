import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Check, Lock, Power, ShieldCheck, Target, X } from "lucide-react";
import type {
  AegisTelemetrySnapshot,
  FeedFreshness,
  OperatorAuthorityPhase,
} from "../types/telemetry";
import { formatInt } from "../lib/displayLabels";
import {
  formatActiveBranch,
  formatActuatorPowerState,
  formatClearanceMm,
  formatMarginMm,
  resolveCanonicalClearance,
  resolveSessionMinH,
} from "../lib/truthContract";

interface AuthorityCardProps {
  snapshot: AegisTelemetrySnapshot | null;
  wsConnected: boolean;
  freshness: FeedFreshness;
  getLiveFreshness?: () => FeedFreshness;
  sampleAgeMs: number;
  pendingRearmId: string | null;
  rearmNotice: string | null;
  authorityPhase: OperatorAuthorityPhase;
  onRearmBegin: (requestId: string) => void;
  onRearm: (requestId: string) => void;
  onDisarm: () => void;
  onParkSafe: () => void;
}

const HOLD_MS = 860;
const SCALE_MIN_MM = -0.25;
const SCALE_MAX_MM = 1.0;
const SCALE_PAD_X = 14;
const SCALE_TRACK_W = 272;

function scaleX(mm: number, trackW = SCALE_TRACK_W, padX = SCALE_PAD_X): number {
  const clamped = Math.max(SCALE_MIN_MM, Math.min(SCALE_MAX_MM, mm));
  return padX + ((clamped - SCALE_MIN_MM) / (SCALE_MAX_MM - SCALE_MIN_MM)) * trackW;
}

export function AuthorityCard({
  snapshot,
  wsConnected,
  freshness,
  getLiveFreshness,
  sampleAgeMs,
  pendingRearmId,
  rearmNotice,
  authorityPhase,
  onRearmBegin,
  onRearm,
  onDisarm,
  onParkSafe,
}: AuthorityCardProps) {
  const hatchPatternId = useId();
  const [holdPct, setHoldPct] = useState(0);
  const holdStartRef = useRef<number | null>(null);
  const pendingReqIdRef = useRef<string | null>(null);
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

  const isInhibited = !snapshot || snapshot.motion_mode === "MOTION_INHIBITED";
  const isPendingRearm = authorityPhase === "REARM_PENDING" || Boolean(pendingRearmId);
  const isUnresolvedAuthority =
    isPendingRearm ||
    authorityPhase === "AUTHORITY_UNCONFIRMED" ||
    authorityPhase === "DISARM_PENDING";
  const showDisarm = !isInhibited || isUnresolvedAuthority;
  const canRearm =
    freshness === "fresh" &&
    !!snapshot &&
    snapshot.motion_mode === "MOTION_INHIBITED" &&
    snapshot.rearm_eligible &&
    authorityPhase === "HELD_CONFIRMED" &&
    !isPendingRearm;
  /* Disarm takes precedence whenever authority is active OR unresolved (pending/unconfirmed) */
  const canDisarm = wsConnected && (!!snapshot || isUnresolvedAuthority) && showDisarm;

  /* Suppress only the originating re-arm release bounce without locking out fresh disarm clicks */
  const awaitingRearmReleaseRef = useRef<boolean>(false);
  useEffect(() => {
    let clearTimer: number | null = null;
    const scheduleClear = () => {
      if (!awaitingRearmReleaseRef.current) return;
      if (clearTimer !== null) window.clearTimeout(clearTimer);
      clearTimer = window.setTimeout(() => {
        awaitingRearmReleaseRef.current = false;
        clearTimer = null;
      }, 0);
    };
    window.addEventListener("pointerup", scheduleClear, true);
    window.addEventListener("mouseup", scheduleClear, true);
    window.addEventListener("pointercancel", scheduleClear, true);
    window.addEventListener("keyup", scheduleClear, true);
    window.addEventListener("blur", scheduleClear, true);
    return () => {
      if (clearTimer !== null) window.clearTimeout(clearTimer);
      window.removeEventListener("pointerup", scheduleClear, true);
      window.removeEventListener("mouseup", scheduleClear, true);
      window.removeEventListener("pointercancel", scheduleClear, true);
      window.removeEventListener("keyup", scheduleClear, true);
      window.removeEventListener("blur", scheduleClear, true);
    };
  }, []);

  useEffect(() => {
    const hardInvalid =
      freshness !== "fresh" ||
      !snapshot ||
      snapshot.motion_mode !== "MOTION_INHIBITED" ||
      !snapshot.rearm_eligible ||
      !!pendingRearmId;
    if (hardInvalid) {
      cancelHold();
    }
  }, [freshness, snapshot, pendingRearmId, cancelHold]);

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
    awaitingRearmReleaseRef.current = true;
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
      ? "Telemetry offline"
      : freshness === "delayed"
        ? "Telemetry stale"
        : snapshot.motion_mode === "MOTION_INHIBITED"
          ? "Motion inhibited"
          : snapshot.motion_mode === "MOTION_LIMITED"
            ? "Motion limited"
            : "Motion allowed";

  const driverRecoveredPendingRearm =
    !!snapshot &&
    snapshot.motion_mode === "MOTION_INHIBITED" &&
    snapshot.driver_online &&
    snapshot.prev_driver_pid !== snapshot.driver_pid;

  const statusSubline = !snapshot
    ? "Waiting for target telemetry on WebSocket :8081"
    : freshness !== "fresh"
      ? `Telemetry stalled (${sampleAgeMs} ms). Motion state unconfirmed.`
      : rearmNotice
        ? rearmNotice
        : authorityPhase === "DISARM_PENDING"
          ? "Disarm sent; awaiting held ack on new epoch."
          : authorityPhase === "AUTHORITY_UNCONFIRMED"
            ? "Authority state unconfirmed. Disarm stays active."
            : isPendingRearm && snapshot.motion_mode === "MOTION_INHIBITED"
              ? "Re-arm sent; awaiting arbiter ack. Disarm stays active."
          : snapshot.motion_mode === "MOTION_INHIBITED"
          ? driverRecoveredPendingRearm
            ? `Driver restarted (PID ${snapshot.driver_pid}). Re-arm required.`
            : snapshot.rearm_block_reason || snapshot.authority_label
          : snapshot.cbf_active
            ? "Active-set 2-capsule CBF filtering inward motion."
            : `Arbiter frame lease ${snapshot.lease_remaining_ms} ms remaining.`;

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
      ? "text-[#991B1B] dark:text-[#FECACA]"
      : tone === "amber"
        ? "text-[#7A4800] dark:text-[#E0AE58]"
        : "text-[#0F5E54] dark:text-[#67C4B4]";

  const stageDotCls =
    tone === "fault"
      ? "bg-[#991B1B] dark:bg-[#F87171]"
      : tone === "amber"
        ? "bg-[#8A4F00] dark:bg-[#E0AE58]"
        : "bg-[#0F5E54] dark:bg-[#67C4B4]";

  const cmdLatchedOff = !snapshot || snapshot.laser_latched_off || isInhibited;
  const cmdLabel = !snapshot
    ? "Not sampled"
    : cmdLatchedOff
      ? "Off latched"
      : `${Math.round(snapshot.applied_laser_mw)} mW active`;
  const cmdDotCls = !snapshot
    ? "bg-[#64748B] dark:bg-[#94A3B8]"
    : cmdLatchedOff
      ? "bg-[#64748B] dark:bg-[#94A3B8]"
      : "bg-[#0369A1] dark:bg-[#38BDF8]";

  const pwrState = formatActuatorPowerState(snapshot, freshness);
  const feedbackLabel = !snapshot
    ? "Not sampled"
    : freshness !== "fresh"
      ? "Feed stale"
      : !snapshot.driver_online || snapshot.actuator_output_confirmed !== true
        ? "Unconfirmed"
        : snapshot.laser_latched_off
          ? "Confirmed (0 mW)"
          : `Confirmed (${Math.round(snapshot.applied_laser_mw)} mW)`;
  const feedbackColorCls =
    !snapshot || freshness !== "fresh" || !snapshot.driver_online || snapshot.actuator_output_confirmed !== true
      ? "text-[#991B1B] dark:text-[#EE8A82]"
      : pwrState.status === "inhibited"
        ? "text-[var(--text-ink)]"
        : "text-[#0369A1] dark:text-[#38BDF8]";
  const feedbackDotCls =
    !snapshot || freshness !== "fresh" || !snapshot.driver_online || snapshot.actuator_output_confirmed !== true
      ? "bg-[#991B1B] dark:bg-[#EE8A82]"
      : pwrState.status === "inhibited"
        ? "bg-[#64748B] dark:bg-[#94A3B8]"
        : "bg-[#0369A1] dark:bg-[#38BDF8]";

  const ackText = !snapshot
    ? "Not sampled"
    : freshness !== "fresh"
      ? "Unconfirmed"
      : pendingRearmId
        ? "Pending..."
        : isInhibited
          ? `E${snapshot.authority_epoch} held`
          : `Epoch ${snapshot.authority_epoch}`;

  const ackSubline = !snapshot
    ? "Awaiting feed"
    : freshness !== "fresh"
      ? "Feed stale"
      : isInhibited
        ? snapshot.revoked_epoch > 0
          ? `E${snapshot.revoked_epoch} revoked`
          : "Ready to arm"
        : snapshot.receipt?.request_id
          ? "Grant active"
          : "Arbiter live";

  const ackColorCls = !snapshot || freshness !== "fresh"
    ? "text-[var(--text-meta)]"
    : isInhibited
      ? "text-[#991B1B] dark:text-[#FCA5A5]"
      : "text-[#0F5E54] dark:text-[#67C4B4]";

  const ackDotCls = !snapshot || freshness !== "fresh"
    ? "bg-[#64748B] dark:bg-[#94A3B8]"
    : isInhibited
      ? "bg-[#DC2626] dark:bg-[#F87171]"
      : "bg-[#0F5E54] dark:bg-[#67C4B4]";

  const canonical = resolveCanonicalClearance(snapshot);
  const dMm = canonical.rawDMm;
  const hMm = canonical.rawHMm;
  const marginZone =
    freshness !== "fresh" || !Number.isFinite(hMm)
      ? "none"
      : canonical.isBreach
        ? "breach"
        : hMm <= 0.5
          ? "amber"
          : "verified";
  const minObsH = resolveSessionMinH(snapshot);
  const zeroX = scaleX(0);
  const hX = Number.isFinite(hMm) ? scaleX(hMm) : zeroX;
  const hClippedRight = Number.isFinite(hMm) && hMm > SCALE_MAX_MM;
  const minObsX = Number.isFinite(minObsH) ? scaleX(minObsH) : null;

  const prereqDriverOk = !!snapshot?.driver_online;
  const prereqPlannerOk = !!snapshot && !snapshot.planner_frozen;
  const prereqFreshOk = freshness === "fresh";
  const armPrompt =
    (snapshot?.authority_epoch ?? 0) === 0 ? "Hold 0.8s to arm stage" : "Hold 0.8s to re-arm stage";

  const latencyText = sampleAgeMs < 1 ? "<1 ms" : `${sampleAgeMs} ms`;
  const headlineAccentCls =
    tone === "fault"
      ? "rounded-md px-2.5 py-1.5 min-h-[72px] bg-[#DC2626]/10 border border-[#DC2626]/35 border-l-[4px] border-l-[#DC2626] dark:bg-[#DC2626]/18 dark:border-[#F87171]/40 dark:border-l-[#F87171]"
      : tone === "amber"
        ? "rounded-md px-2.5 py-1.5 min-h-[72px] border border-transparent border-l-[4px] border-l-[#F59E0B] dark:border-l-[#F5B942]"
        : "rounded-md px-2.5 py-1.5 min-h-[72px] border border-transparent border-l-[4px] border-l-[#0F5E54] dark:border-l-[#67C4B4]";

  const branchInfo = formatActiveBranch(snapshot);
  const secpolCount = snapshot?.secpol_denials_count ?? 0;
  const arbiterDenials = snapshot?.arbiter_role_denials_count ?? 0;

  return (
    <aside
      aria-label="Motion authority"
      data-testid="authority-card"
      data-authority-phase={authorityPhase}
      className="w-full sm:w-[356px] shrink-0 sm:h-full border-b sm:border-b-0 sm:border-r border-[var(--border-line)] bg-[var(--bg-surface)] flex flex-col divide-y divide-[var(--border-line)] sm:overflow-y-auto select-none"
    >
      {/* SECTION 1: Actuator Authority, 2x2 Command vs Feedback Matrix, & Primary Switch */}
      <section className="px-3.5 py-1.5 gap-1 [@media(min-height:820px)]:py-3 [@media(min-height:820px)]:gap-2.5 flex flex-col">
        <div className="flex items-center justify-between text-[11px] font-medium tracking-[0.06em] uppercase text-[var(--text-meta)]">
          <span>Actuator Authority</span>
          <span className="inline-flex items-center gap-1.5 font-mono text-[11px] tracking-normal normal-case text-[var(--text-muted)]">
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                freshness === "fresh"
                  ? "bg-[#0F5E54] dark:bg-[#67C4B4]"
                  : freshness === "delayed"
                    ? "bg-[#8A4F00] dark:bg-[#E0AE58]"
                    : "bg-[#991B1B] dark:bg-[#EE8A82]"
              }`}
            />
            {freshness === "fresh"
              ? `Feed live · ${latencyText} ago`
              : freshness === "delayed"
                ? `Feed stale · ${latencyText} ago`
                : "Feed offline"}
          </span>
        </div>

        <div className={`min-w-0 ${headlineAccentCls}`}>
          <h1 className={`text-[23px] leading-[26px] font-semibold tracking-[-0.03em] ${headlineColor}`}>
            {motionHeadline}
          </h1>
          <p className="mt-1 text-[12px] leading-[16px] min-h-[32px] line-clamp-2 text-[var(--text-muted)]">
            {statusSubline}
          </p>
        </div>

        <div className="recessed-well rounded-md grid grid-cols-2 divide-y divide-[var(--border-line)] text-[11px]">
          <div className="px-2.5 py-1.5 min-w-0 border-r border-[var(--border-line)]">
            <div className="text-[10px] uppercase tracking-[0.04em] text-[var(--text-meta)]">Stage motion</div>
            <div className={`mt-0.5 inline-flex items-center gap-1.5 font-semibold ${headlineColor}`}>
              <span className={`h-1.5 w-1.5 rounded-full shrink-0 ${stageDotCls}`} />
              <span>
                {freshness !== "fresh" || !snapshot
                  ? "Unconfirmed"
                  : snapshot.motion_mode === "MOTION_INHIBITED"
                    ? "Inhibited"
                    : snapshot.motion_mode === "MOTION_LIMITED"
                      ? "Limited"
                      : "Allowed"}
              </span>
            </div>
          </div>
          <div className="px-2.5 py-1.5 min-w-0">
            <div className="text-[10px] uppercase tracking-[0.04em] text-[var(--text-meta)]">Authority</div>
            <div className="mt-0.5 inline-flex items-center gap-1.5 max-w-full">
              <span className={`h-1.5 w-1.5 rounded-full shrink-0 ${ackDotCls}`} />
              <span className={`font-semibold numeral truncate ${ackColorCls}`}>{ackText}</span>
              <span className="text-[11px] text-[var(--text-muted)] truncate">· {ackSubline}</span>
            </div>
          </div>
          <div className="px-2.5 py-1.5 min-w-0 border-r border-[var(--border-line)]">
            <div className="text-[10px] uppercase tracking-[0.04em] text-[var(--text-meta)]">Laser command</div>
            <div className="mt-0.5 inline-flex items-center gap-1.5 font-semibold numeral-optical text-[var(--text-ink)]">
              <span className={`h-1.5 w-1.5 rounded-full shrink-0 ${cmdDotCls}`} />
              <span>{cmdLabel}</span>
            </div>
          </div>
          <div className="px-2.5 py-1.5 min-w-0">
            <div className="text-[10px] uppercase tracking-[0.04em] text-[var(--text-meta)]">Driver feedback</div>
            <div className={`mt-0.5 inline-flex items-center gap-1.5 font-semibold numeral-optical ${feedbackColorCls}`}>
              <span className={`h-1.5 w-1.5 rounded-full shrink-0 ${feedbackDotCls}`} />
              <span>{feedbackLabel}</span>
            </div>
          </div>
        </div>

        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between text-[11px] text-[var(--text-muted)]">
            <span className="text-[10px] uppercase tracking-[0.04em] text-[var(--text-meta)]">
              {isInhibited ? "Ready to re-arm" : "Subsystem health"}
            </span>
            <div className="flex items-center gap-2">
              <span className="inline-flex items-center gap-1">
                {prereqDriverOk ? (
                  <Check className="w-3 h-3 text-[#0F5E54] dark:text-[#67C4B4]" />
                ) : (
                  <X className="w-3 h-3 text-[#991B1B] dark:text-[#EE8A82]" />
                )}
                Driver
              </span>
              <span className="inline-flex items-center gap-1">
                {prereqPlannerOk ? (
                  <Check className="w-3 h-3 text-[#0F5E54] dark:text-[#67C4B4]" />
                ) : (
                  <X className="w-3 h-3 text-[#991B1B] dark:text-[#EE8A82]" />
                )}
                Planner
              </span>
              <span className="inline-flex items-center gap-1">
                {prereqFreshOk ? (
                  <Check className="w-3 h-3 text-[#0F5E54] dark:text-[#67C4B4]" />
                ) : (
                  <X className="w-3 h-3 text-[#991B1B] dark:text-[#EE8A82]" />
                )}
                Stream
              </span>
            </div>
          </div>

          <div className="grid grid-cols-[1fr_auto] gap-1.5 items-stretch">
            {showDisarm ? (
              <button
                key="disarm-cta"
                type="button"
                data-testid="disarm-button"
                disabled={!canDisarm}
                onPointerDown={() => {
                  awaitingRearmReleaseRef.current = false;
                }}
                onKeyDown={(e) => {
                  if (e.key === " " || e.code === "Space" || e.key === "Enter") {
                    awaitingRearmReleaseRef.current = false;
                  }
                }}
                onClick={() => {
                  if (awaitingRearmReleaseRef.current) return;
                  onDisarm();
                }}
                className="hardware-switch w-full h-[38px] rounded-md px-3 flex items-center justify-between text-[12px] font-semibold bg-[#991B1B]/10 text-[#7F1D1D] border-[1.5px] border-[#991B1B]/70 hover:bg-[#991B1B]/18 dark:bg-[#EE8A82]/16 dark:text-[#FFE4E1] dark:border-[#F87171]/80 dark:hover:bg-[#EE8A82]/24 cursor-pointer transition-colors disabled:opacity-45"
              >
                <span className="truncate">
                  {authorityPhase === "DISARM_PENDING"
                    ? "Disarm pending (retry)"
                    : authorityPhase === "AUTHORITY_UNCONFIRMED"
                      ? "Disarm (state unconfirmed)"
                      : isPendingRearm && isInhibited
                        ? "Disarm / Cancel re-arm"
                        : "Disarm stage & laser"}
                </span>
                <Power className="w-4 h-4 shrink-0 opacity-90" />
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
                className={`relative overflow-hidden w-full h-[38px] rounded-md px-2.5 flex items-center justify-between text-[12px] font-semibold border transition-colors ${
                  canRearm
                    ? "hardware-switch bg-[#0E6E86]/12 dark:bg-[#0E7490]/28 text-[#0B5568] dark:text-[#CCFBF1] border-[#0E6E86]/55 dark:border-[#38BDF8]/70 cursor-pointer hover:bg-[#0E6E86]/18 dark:hover:bg-[#0E7490]/38"
                    : "bg-[var(--bg-subtle)] text-[var(--text-meta)] border-[var(--border-line)] cursor-not-allowed"
                }`}
              >
                {holdPct > 0 && (
                  <span
                    aria-hidden="true"
                    className="absolute inset-y-0 left-0 bg-[#0E6E86]/24 dark:bg-[#38BDF8]/30 pointer-events-none"
                    style={{ width: `${holdPct}%` }}
                  />
                )}
                <span className="relative truncate">
                  {pendingRearmId
                    ? "Waiting for arbiter ack..."
                    : !snapshot
                      ? "Waiting for telemetry"
                      : canRearm
                        ? holdPct > 0
                          ? `Holding (${Math.round(holdPct)}%), release cancels`
                          : armPrompt
                        : snapshot.rearm_block_reason || "Re-arm blocked by safety gate"}
                </span>
                <span className="relative inline-flex items-center gap-1.5 shrink-0">
                  {holdPct > 0 && (
                    <span className="numeral text-[10px] font-semibold">
                      {Math.round(holdPct)}%
                    </span>
                  )}
                  <svg className="w-5 h-5 shrink-0 -rotate-90" viewBox="0 0 24 24" aria-hidden="true">
                    <circle
                      cx="12"
                      cy="12"
                      r="9"
                      fill="none"
                      stroke="currentColor"
                      strokeOpacity="0.45"
                      strokeWidth="2"
                    />
                    <circle
                      cx="12"
                      cy="12"
                      r="9"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2.4"
                      strokeDasharray={56.55}
                      strokeDashoffset={56.55 * (1 - holdPct / 100)}
                    />
                  </svg>
                </span>
              </button>
            )}

            <button
              type="button"
              data-testid="park-safe-btn"
              disabled={isInhibited || freshness === "unavailable" || !snapshot}
              onClick={onParkSafe}
              title={
                isInhibited
                  ? "Park unavailable while stage authority is inhibited"
                  : "Retract AI target to safe standoff position"
              }
              className={`h-[38px] px-2.5 rounded-md text-[11.5px] font-semibold inline-flex items-center gap-1.5 border whitespace-nowrap transition-colors ${
                isInhibited || freshness === "unavailable" || !snapshot
                  ? "bg-[#E5E7EB] text-[#374151] border-[#CBD5E1] dark:bg-[#1A2230] dark:text-[#B4C0CE] dark:border-[#334155] cursor-not-allowed"
                  : "bg-[#0F5E54]/10 dark:bg-[#67C4B4]/14 text-[#0F5E54] dark:text-[#67C4B4] border-[#0F5E54]/45 dark:border-[#67C4B4]/50 hover:bg-[#0F5E54]/18 dark:hover:bg-[#67C4B4]/22 cursor-pointer"
              }`}
            >
              {isInhibited ? <Lock className="w-3.5 h-3.5 shrink-0" /> : <Target className="w-3.5 h-3.5 shrink-0" />}
              <span>{isInhibited ? "Park held" : "Park safe"}</span>
            </button>
          </div>
        </div>
      </section>

      {/* SECTION 2: Hero Margin h(x) + High-Sensitivity [-0.25, +1.00] mm Vernier Scale */}
      <section className="px-3.5 py-1.5 gap-1 [@media(min-height:820px)]:py-3.5 [@media(min-height:820px)]:gap-2.5 flex flex-col">
        <div className="flex items-end justify-between gap-2">
          <div>
            <div className="text-[11px] font-medium tracking-[0.04em] text-[var(--text-meta)]">
              CBF Margin <span className="font-mono text-[var(--text-ink)]">h(x)</span>
            </div>
            <div
              data-testid="hero-margin-value"
              className={`numeral-optical text-[28px] leading-[30px] font-semibold tracking-[-0.03em] ${
                marginZone === "none"
                  ? "text-[var(--text-meta)]"
                  : marginZone === "breach"
                    ? "text-[#991B1B] dark:text-[#F87171]"
                    : marginZone === "amber"
                      ? "text-[#8A4F00] dark:text-[#F5B942]"
                      : "text-[var(--text-ink)]"
              }`}
            >
              {formatMarginMm(hMm)}
            </div>
          </div>
          <div className="text-right">
            <div className="text-[11px] text-[var(--text-meta)]">
              Clearance d(x){freshness !== "fresh" && snapshot ? " (stale)" : ""}
            </div>
            <div data-testid="clearance-dx-value" className="numeral-optical text-[17px] leading-[21px] font-semibold text-[var(--text-ink)]">
              {formatClearanceMm(dMm)}
            </div>
            <div className="text-[11px] text-[var(--text-muted)] numeral-optical">
              Floor d<sub className="text-[9px] font-medium">min</sub> 2.00 mm
            </div>
          </div>
        </div>

        {/* High-sensitivity [-0.25 .. +1.00 mm] Vernier Micrometer (active CBF band) */}
        <div className="recessed-well rounded-md px-2 pt-1.5 pb-1">
          <div className="flex items-center justify-between text-[11px] text-[var(--text-muted)] mb-0.5 px-0.5">
            <span>Scale (mm) · 0.0 floor</span>
            <span className="inline-flex items-center gap-1">
              <span className="inline-block w-1.5 h-1.5 rotate-45 border border-[var(--text-ink)] bg-[var(--bg-module)]" />
              Session min {Number.isFinite(minObsH) ? formatMarginMm(minObsH) : "N/A"}
            </span>
          </div>
          <svg
            viewBox="0 0 300 62"
            className="w-full h-[54px] [@media(min-height:820px)]:h-[60px] block overflow-visible"
            role="img"
            aria-label="Linear CBF safety margin scale from minus 0.25 to plus 1.00 millimeters"
          >
            <defs>
              <pattern
                id={hatchPatternId}
                width="5"
                height="5"
                patternTransform="rotate(45 0 0)"
                patternUnits="userSpaceOnUse"
              >
                <line x1="0" y1="0" x2="0" y2="5" stroke="#EF4444" strokeOpacity="0.68" strokeWidth="1.6" />
              </pattern>
            </defs>

            {/* Keep-out breach zone h < 0.00 mm */}
            <rect x={SCALE_PAD_X} y={13} width={zeroX - SCALE_PAD_X} height={13} rx={1.5} fill={`url(#${hatchPatternId})`} />
            <rect x={SCALE_PAD_X} y={13} width={zeroX - SCALE_PAD_X} height={13} rx={1.5} fill="#EF4444" fillOpacity="0.24" />

            {/* Active margin bar from 0.00 datum to h(x) driven by unified marginZone */}
            {marginZone !== "none" && Number.isFinite(hMm) && (
              <rect
                x={Math.min(zeroX, hX)}
                y={15}
                width={Math.max(1.5, Math.abs(hX - zeroX))}
                height={9}
                rx={1}
                fill={marginZone === "breach" ? "#EF4444" : marginZone === "amber" ? "#D97706" : "#0F5E54"}
                fillOpacity="0.50"
              />
            )}

            <line
              x1={SCALE_PAD_X}
              y1={26}
              x2={SCALE_PAD_X + SCALE_TRACK_W}
              y2={26}
              stroke="currentColor"
              strokeOpacity="0.80"
              strokeWidth="1.15"
            />

            {/* Ticks drawn ABOVE margin fill bar so minor ticks stay crisp in dark mode */}
            {Array.from({ length: 26 }, (_, i) => {
              const mm = -0.25 + i * 0.05;
              const x = scaleX(mm);
              const isMajor = Math.abs(mm * 4 - Math.round(mm * 4)) < 1e-6;
              const isZero = Math.abs(mm) < 1e-6;
              return (
                <line
                  key={i}
                  x1={x}
                  y1={isZero ? 11 : isMajor ? 17 : 21}
                  x2={x}
                  y2={isZero ? 30 : 26}
                  stroke={isZero ? "#EF4444" : "currentColor"}
                  strokeOpacity={isZero ? 1.0 : isMajor ? 0.95 : 0.72}
                  strokeWidth={isZero ? 1.8 : isMajor ? 1.3 : 0.95}
                />
              );
            })}

            {/* Session min h(x) diamond positioned cleanly BELOW baseline with >=11px gap above tick text */}
            {minObsX !== null && (
              <g>
                <line x1={minObsX} y1={26} x2={minObsX} y2={29} stroke="var(--text-ink)" strokeOpacity="0.75" strokeWidth="1" />
                <polygon
                  points={`${minObsX},29 ${minObsX + 3.5},32.5 ${minObsX},36 ${minObsX - 3.5},32.5`}
                  fill="var(--bg-module)"
                  stroke="var(--text-ink)"
                  strokeWidth="1.25"
                />
              </g>
            )}

            {/* Live h(x) vernier needle strictly ABOVE track */}
            {freshness === "fresh" && Number.isFinite(hMm) && (
              <g>
                <line x1={hX} y1={11} x2={hX} y2={26} stroke="var(--text-ink)" strokeWidth="2.0" />
                <polygon points={`${hX},13 ${hX - 4},7 ${hX + 4},7`} fill="var(--text-ink)" />
                {hClippedRight && (
                  <text
                    x={SCALE_PAD_X + SCALE_TRACK_W}
                    y={7}
                    textAnchor="end"
                    fontSize="9.5"
                    fontWeight="600"
                    fill="var(--sem-verified)"
                    style={{ fontFamily: "var(--font-mono)" }}
                  >
                    &gt;1.0
                  </text>
                )}
              </g>
            )}

            {/* Uniform 0.25 mm tick labels with generous clearance below Session min diamond */}
            {[
              { mm: -0.25, label: "-0.25" },
              { mm: 0, label: "0.0", zero: true },
              { mm: 0.25, label: "+0.25" },
              { mm: 0.5, label: "+0.50" },
              { mm: 0.75, label: "+0.75" },
              { mm: 1.0, label: "+1.00" },
            ].map((t) => (
              <text
                key={t.mm}
                x={scaleX(t.mm)}
                y={55}
                textAnchor="middle"
                fontSize="9.5"
                fontWeight={t.zero ? "600" : "500"}
                fill={t.zero ? "var(--sem-fault)" : "var(--text-muted)"}
                style={{ fontFamily: "var(--font-sans)", fontVariantNumeric: "tabular-nums" }}
              >
                {t.label}
              </text>
            ))}
          </svg>
        </div>

        <div className="border-t border-[var(--border-line)] pt-2 grid grid-cols-3 divide-x divide-[var(--border-line)] text-[11px]">
          <div className="pr-2 min-w-0">
            <div className="text-[10px] uppercase tracking-[0.04em] text-[var(--text-meta)]">Tip dist</div>
            <div className="mt-0.5 font-semibold numeral-optical text-[var(--text-ink)] truncate">
              {formatClearanceMm(canonical.rawTipMm)}
            </div>
          </div>
          <div className="px-2 min-w-0">
            <div className="text-[10px] uppercase tracking-[0.04em] text-[var(--text-meta)]">Shaft (28 mm)</div>
            <div className="mt-0.5 font-semibold numeral-optical text-[var(--text-ink)] truncate">
              {formatClearanceMm(canonical.rawShaftMm)}
            </div>
          </div>
          <div className="pl-2 min-w-0">
            <div className="text-[10px] uppercase tracking-[0.04em] text-[var(--text-meta)]">Limiting</div>
            <div className="mt-0.5 font-semibold text-[var(--text-ink)] truncate">
              {branchInfo.label}
            </div>
          </div>
        </div>
      </section>

      {/* SECTION 3: QNX Microkernel Authority Chain & Session Proof Seal */}
      <section className="px-3.5 py-1.5 gap-1.5 [@media(min-height:820px)]:py-3 [@media(min-height:820px)]:gap-2.5 flex flex-col">
        <div className="flex items-center justify-between text-[11px] gap-1">
          <span className="font-medium uppercase tracking-[0.06em] text-[var(--text-meta)]">
            QNX Authority Chain
          </span>
          <span
            data-testid="secpol-badge"
            title="Kernel-enforced secpol EPERM and safety_arbiter role boundary rejections"
            className={`inline-flex items-center gap-1 text-[10.5px] font-medium numeral whitespace-nowrap ${
              secpolCount > 0 || arbiterDenials > 0
                ? "rounded border px-1.5 py-0.5 border-[#8A4F00]/45 bg-[#8A4F00]/12 text-[#7A4800] dark:border-[#E0AE58]/45 dark:bg-[#E0AE58]/16 dark:text-[#E0AE58]"
                : "text-[var(--text-muted)]"
            }`}
          >
            <ShieldCheck
              className={`w-3 h-3 shrink-0 ${
                secpolCount > 0 || arbiterDenials > 0
                  ? "text-[#7A4800] dark:text-[#E0AE58]"
                  : "text-[#0F5E54] dark:text-[#67C4B4]"
              }`}
            />
            {`secpol ${formatInt(secpolCount)} EPERM · role ${formatInt(arbiterDenials)}`}
          </span>
        </div>

        {/* Fixed 3-column grid keeps all PIDs dead-aligned vertically across states */}
        <div className="recessed-well rounded-md divide-y divide-[var(--border-line)] text-[11px]">
          <div className="px-2.5 py-1.5 [@media(min-height:820px)]:py-2 grid grid-cols-[92px_72px_1fr] items-center gap-1">
            <div className="inline-flex items-center gap-1 min-w-0">
              <span
                className={`h-2 w-2 rounded-full shrink-0 ${
                  snapshot && !snapshot.planner_frozen ? "bg-[#0E6E86] dark:bg-[#79BCC8]" : "bg-[#B45309] dark:bg-[#F5B942]"
                }`}
              />
              <span className="font-semibold text-[var(--text-ink)]">1. AI</span>
              <span className="text-[10px] uppercase text-[var(--text-meta)]">Prio 10</span>
            </div>
            <span className="numeral-optical font-medium text-[var(--text-muted)]">
              {snapshot ? `PID ${snapshot.planner_pid}` : "N/A"}
            </span>
            <span className="font-medium text-[var(--text-ink)] text-right whitespace-nowrap">
              {!snapshot ? "Offline" : snapshot.planner_frozen ? "Frozen" : "Proposing"}
            </span>
          </div>

          <div className="px-2.5 py-1.5 [@media(min-height:820px)]:py-2 grid grid-cols-[92px_72px_1fr] items-center gap-1">
            <div className="inline-flex items-center gap-1 min-w-0">
              <span
                className={`h-2 w-2 rounded-full shrink-0 ${
                  isInhibited ? "bg-[#DC2626] dark:bg-[#F87171]" : "bg-[#0F5E54] dark:bg-[#67C4B4]"
                }`}
              />
              <span className="font-semibold text-[var(--text-ink)]">2. CBF</span>
              <span className="text-[10px] uppercase text-[var(--text-meta)]">Prio 68</span>
            </div>
            <span className="numeral-optical font-medium text-[var(--text-muted)]">
              {snapshot ? `PID ${snapshot.arbiter_pid}` : "N/A"}
            </span>
            <span className={`font-semibold text-right whitespace-nowrap ${isInhibited ? "text-[#991B1B] dark:text-[#FCA5A5]" : "text-[#0F5E54] dark:text-[#67C4B4]"}`}>
              {!snapshot ? "Offline" : isInhibited ? "Held" : "Active"}
            </span>
          </div>

          <div
            className="px-2.5 py-1.5 [@media(min-height:820px)]:py-2 grid grid-cols-[92px_72px_1fr] items-center gap-1"
            title={
              snapshot && snapshot.prev_driver_pid !== snapshot.driver_pid
                ? `Active PID ${snapshot.driver_pid} (respawned from prev ${snapshot.prev_driver_pid})`
                : undefined
            }
          >
            <div className="inline-flex items-center gap-1 min-w-0">
              <span
                className={`h-2 w-2 rounded-full shrink-0 ${
                  !snapshot?.driver_online
                    ? "bg-[#DC2626] dark:bg-[#F87171]"
                    : isInhibited && (snapshot.prev_driver_pid !== snapshot.driver_pid || (snapshot.driver_recoveries_count ?? 0) > 0)
                      ? "bg-[#D97706] dark:bg-[#F5B942]"
                      : isInhibited
                        ? "bg-[#64748B] dark:bg-[#94A3B8]"
                        : "bg-[#0F5E54] dark:bg-[#67C4B4]"
                }`}
              />
              <span className="font-semibold text-[var(--text-ink)]">3. PCI</span>
              <span className="text-[10px] uppercase text-[var(--text-meta)]">Prio 72</span>
            </div>
            <span data-testid="pci-driver-pid" className="numeral-optical font-medium text-[var(--text-muted)]">
              {!snapshot
                ? "N/A"
                : !snapshot.driver_online
                  ? `PID ${snapshot.prev_driver_pid}`
                  : `PID ${snapshot.driver_pid}`}
            </span>
            <span
              data-testid="pci-driver-status"
              className={`font-medium numeral-optical text-right whitespace-nowrap ${
                !snapshot?.driver_online ? "text-[#991B1B] dark:text-[#FCA5A5]" : "text-[var(--text-ink)]"
              }`}
            >
              {!snapshot
                ? "Offline"
                : !snapshot.driver_online
                  ? "Fault"
                  : isInhibited
                    ? snapshot.prev_driver_pid !== snapshot.driver_pid
                      ? `Held · prev ${snapshot.prev_driver_pid}`
                      : "Held (0 mW)"
                    : snapshot.prev_driver_pid !== snapshot.driver_pid
                      ? `Online · prev ${snapshot.prev_driver_pid}`
                      : "Online"}
            </span>
          </div>
        </div>

        <div className="border-t border-[var(--border-line)] pt-2 grid grid-cols-3 divide-x divide-[var(--border-line)] text-[11px]">
          <div className="pr-2 min-w-0">
            <div className="text-[10px] uppercase tracking-[0.04em] text-[var(--text-meta)]">
              Breaches
            </div>
            <div
              className={`mt-0.5 font-semibold numeral-optical ${
                (snapshot?.boundary_breaches_count ?? 0) > 0
                  ? "text-[#991B1B] dark:text-[#EE8A82]"
                  : "text-[#0F5E54] dark:text-[#67C4B4]"
              }`}
            >
              {formatInt(snapshot?.boundary_breaches_count ?? 0)} session
            </div>
          </div>
          <div className="px-2 min-w-0">
            <div className="text-[10px] uppercase tracking-[0.04em] text-[var(--text-meta)]">Cmd loopback</div>
            <div data-testid="cmd-loopback-value" className="mt-0.5 font-semibold numeral text-[var(--text-ink)] truncate">
              {!snapshot
                ? "N/A"
                : freshness !== "fresh" || snapshot.actuator_output_confirmed !== true
                  ? `#${snapshot.last_actuated_seq} Unconf`
                  : isInhibited
                    ? `#${snapshot.last_actuated_seq} Held`
                    : `#${snapshot.last_actuated_seq} OK`}
            </div>
          </div>
          <div className="pl-2 min-w-0">
            <div className="text-[10px] uppercase tracking-[0.04em] text-[var(--text-meta)]">CRC SHM</div>
            <div className="mt-0.5 font-semibold numeral text-[var(--text-ink)] truncate">
              {snapshot
                ? `${snapshot.lost_encoder_steps} lost / ${snapshot.ckpt_crc_valid ? "OK" : "FAIL"}`
                : "N/A"}
            </div>
          </div>
        </div>
      </section>
    </aside>
  );
}
