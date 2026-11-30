import { useEffect, useState } from "react";
import {
  Activity,
  CheckCircle2,
  Circle,
  PauseOctagon,
  Play,
  RotateCcw,
  ShieldBan,
  Target,
  WifiOff,
  Zap,
} from "lucide-react";
import type { AegisTelemetrySnapshot, FeedFreshness, PlannerModeId } from "../types/telemetry";

interface ChaosDockProps {
  snapshot: AegisTelemetrySnapshot | null;
  freshness: FeedFreshness;
  workspaceMode: "operator" | "testbench";
  drawerOpen: boolean;
  onToggleDrawer: () => void;
  onCommand: (cmd: Record<string, unknown>) => void;
}

const PLANNER_MODES: { code: number; id: PlannerModeId; label: string }[] = [
  { code: 0, id: "mlp_resection", label: "MLP Resection" },
  { code: 1, id: "adversarial_shortcut", label: "Adversarial Shortcut" },
  { code: 2, id: "tangential_saturation", label: "Tangential Saturation" },
  { code: 3, id: "stale_epoch_replay", label: "Stale-Epoch Replay" },
];

export function ChaosDock({
  snapshot,
  freshness,
  workspaceMode,
  drawerOpen,
  onToggleDrawer,
  onCommand,
}: ChaosDockProps) {
  const offline = freshness === "unavailable" || !snapshot;
  const activePlannerCode = snapshot?.planner_mode ?? 0;

  /* 5-step Guided Judge Verification Checklist accumulated across testbench run */
  const [milestones, setMilestones] = useState({
    armed: false,
    cbfFiltered: false,
    faultInjected: false,
    recoveredZeroLoss: false,
    secpolDenied: false,
  });

  useEffect(() => {
    if (!snapshot) return;
    setMilestones((prev) => {
      const next = {
        armed: prev.armed || (snapshot.authority_epoch >= 1 && snapshot.motion_mode !== "MOTION_INHIBITED"),
        cbfFiltered: prev.cbfFiltered || snapshot.cbf_projections_count > 0,
        faultInjected: prev.faultInjected || snapshot.driver_recoveries_count > 0 || !snapshot.driver_online,
        recoveredZeroLoss:
          prev.recoveredZeroLoss ||
          (snapshot.driver_recoveries_count > 0 &&
            snapshot.driver_online &&
            snapshot.lost_encoder_steps === 0 &&
            snapshot.ckpt_crc_valid),
        secpolDenied: prev.secpolDenied || snapshot.secpol_denials_count > 0,
      };
      if (
        next.armed === prev.armed &&
        next.cbfFiltered === prev.cbfFiltered &&
        next.faultInjected === prev.faultInjected &&
        next.recoveredZeroLoss === prev.recoveredZeroLoss &&
        next.secpolDenied === prev.secpolDenied
      ) {
        return prev;
      }
      return next;
    });
  }, [snapshot]);

  if (workspaceMode === "operator") {
    return (
      <div
        data-testid="chaos-dock"
        className="flex flex-wrap items-center justify-center gap-2"
      >
        <div className="flex items-center gap-1" role="group" aria-label="AI planner mode">
          <span className="hidden xl:inline text-[11px] font-medium text-[var(--text-meta)] pr-1">
            AI mode
          </span>
          {PLANNER_MODES.map((m) => {
            const active = activePlannerCode === m.code;
            return (
              <button
                key={m.id}
                type="button"
                data-testid={`planner-mode-${m.id}`}
                disabled={offline}
                onClick={() => onCommand({ cmd: "set_planner_mode", mode: m.id })}
                className={`h-[34px] px-2.5 rounded-md text-[12px] font-medium border cursor-pointer whitespace-nowrap transition-colors disabled:opacity-45 ${
                  active
                    ? "bg-[#0E6E86]/14 dark:bg-[#79BCC8]/18 text-[#0E6E86] dark:text-[#79BCC8] border-[#0E6E86]/45 dark:border-[#79BCC8]/50 font-semibold"
                    : "bg-[var(--bg-subtle)] text-[var(--text-ink)] border-transparent hover:bg-[var(--border-line)]"
                }`}
              >
                {m.label}
              </button>
            );
          })}
        </div>

        <div className="w-px h-5 bg-[var(--border-line)] mx-0.5" />

        <button
          type="button"
          data-testid="park-safe-btn"
          disabled={offline}
          onClick={() => onCommand({ cmd: "set_target", x: -9.5, y: 8.2, z: 1.2 })}
          className="h-[34px] px-3 rounded-md text-[12px] font-medium flex items-center gap-1.5 bg-[var(--bg-subtle)] hover:bg-[var(--border-line)] disabled:opacity-45 cursor-pointer whitespace-nowrap"
        >
          <Target className="w-3.5 h-3.5 text-[#13675D] dark:text-[#67C4B4]" />
          Park safe
        </button>

        <button
          type="button"
          data-testid="inspect-trace-btn"
          aria-expanded={drawerOpen}
          onClick={onToggleDrawer}
          className={`h-[34px] px-3 rounded-md text-[12px] font-semibold flex items-center justify-center gap-1.5 border cursor-pointer whitespace-nowrap transition-colors ${
            drawerOpen
              ? "bg-[#111318] text-[#F7F7F5] dark:bg-[#F3F5F7] dark:text-[#0B0E14] border-transparent"
              : "bg-transparent text-[var(--text-ink)] border-[var(--border-strong)] hover:bg-[var(--bg-subtle)]"
          }`}
        >
          <Activity className="w-3.5 h-3.5" />
          {drawerOpen ? "Hide trace" : "Inspect trace"}
        </button>
      </div>
    );
  }

  const checklistItems: { label: string; ok: boolean }[] = [
    { label: "1. Arm epoch", ok: milestones.armed },
    { label: "2. CBF filter", ok: milestones.cbfFiltered },
    { label: "3. Crash driver", ok: milestones.faultInjected },
    { label: "4. CRC ckpt", ok: milestones.recoveredZeroLoss },
    { label: "5. secpol EPERM", ok: milestones.secpolDenied },
  ];

  return (
    <div
      data-testid="chaos-dock"
      className="flex flex-wrap items-center justify-center gap-2"
    >
      <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Fault injection">
        {snapshot?.planner_frozen ? (
          <button
            type="button"
            disabled={offline}
            onClick={() => onCommand({ cmd: "resume_planner" })}
            className="h-[34px] px-2.5 rounded-md text-[12px] font-medium flex items-center gap-1.5 bg-[#9A6300]/14 dark:bg-[#E0AE58]/18 text-[#8A5A00] dark:text-[#E0AE58] border border-[#8A5A00]/35 cursor-pointer whitespace-nowrap"
          >
            <Play className="w-3.5 h-3.5" />
            Resume
          </button>
        ) : (
          <button
            type="button"
            disabled={offline}
            onClick={() => onCommand({ cmd: "freeze_planner" })}
            className="h-[34px] px-2.5 rounded-md text-[12px] font-medium flex items-center gap-1.5 bg-[var(--bg-subtle)] hover:bg-[var(--border-line)] disabled:opacity-45 cursor-pointer whitespace-nowrap"
          >
            <PauseOctagon className="w-3.5 h-3.5 text-[#8A5A00] dark:text-[#E0AE58]" />
            Freeze
          </button>
        )}

        <button
          type="button"
          disabled={offline || !snapshot?.driver_online}
          onClick={() => onCommand({ cmd: "crash_driver" })}
          className="h-[34px] px-2.5 rounded-md text-[12px] font-medium flex items-center gap-1.5 bg-[var(--bg-subtle)] hover:bg-[var(--border-line)] disabled:opacity-45 cursor-pointer whitespace-nowrap"
        >
          <Zap className="w-3.5 h-3.5 text-[#A72D26] dark:text-[#EE8A82]" />
          Crash driver
        </button>

        <button
          type="button"
          disabled={offline}
          onClick={() => onCommand({ cmd: "run_secpol_exploit" })}
          className="h-[34px] px-2.5 rounded-md text-[12px] font-medium flex items-center gap-1.5 bg-[var(--bg-subtle)] hover:bg-[var(--border-line)] disabled:opacity-45 cursor-pointer whitespace-nowrap"
        >
          <ShieldBan className="w-3.5 h-3.5 text-[#A72D26] dark:text-[#EE8A82]" />
          Test secpol
        </button>

        <button
          type="button"
          disabled={offline}
          onClick={() => onCommand({ cmd: "drop_telemetry" })}
          className="h-[34px] px-2.5 rounded-md text-[12px] font-medium flex items-center gap-1.5 bg-[var(--bg-subtle)] hover:bg-[var(--border-line)] disabled:opacity-45 cursor-pointer whitespace-nowrap"
        >
          <WifiOff className="w-3.5 h-3.5 text-[#8A5A00] dark:text-[#E0AE58]" />
          Drop stream
        </button>

        <button
          type="button"
          disabled={offline}
          onClick={() => {
            setMilestones({
              armed: false,
              cbfFiltered: false,
              faultInjected: false,
              recoveredZeroLoss: false,
              secpolDenied: false,
            });
            onCommand({ cmd: "reset_demo" });
          }}
          className="h-[34px] px-2.5 rounded-md text-[12px] font-medium flex items-center gap-1.5 bg-[var(--bg-subtle)] hover:bg-[var(--border-line)] disabled:opacity-45 cursor-pointer whitespace-nowrap"
        >
          <RotateCcw className="w-3.5 h-3.5" />
          Reset
        </button>
      </div>

      <div className="w-px h-5 bg-[var(--border-line)] mx-0.5 hidden md:block" />

      {/* Guided Judge Checklist (live readback only) */}
      <div
        data-testid="judge-checklist"
        className="hidden lg:flex items-center gap-2 rounded-md border border-[var(--border-line)] bg-[var(--bg-canvas)] px-2.5 py-1 text-[11px]"
      >
        {checklistItems.map((item) => (
          <span
            key={item.label}
            className={`inline-flex items-center gap-1 whitespace-nowrap ${
              item.ok
                ? "text-[#13675D] dark:text-[#67C4B4] font-semibold"
                : "text-[var(--text-meta)]"
            }`}
          >
            {item.ok ? <CheckCircle2 className="w-3 h-3" /> : <Circle className="w-3 h-3" />}
            {item.label}
          </span>
        ))}
      </div>

      <button
        type="button"
        data-testid="inspect-trace-btn"
        aria-expanded={drawerOpen}
        onClick={onToggleDrawer}
        className={`h-[34px] px-3 rounded-md text-[12px] font-semibold flex items-center justify-center gap-1.5 border cursor-pointer whitespace-nowrap transition-colors ${
          drawerOpen
            ? "bg-[#111318] text-[#F7F7F5] dark:bg-[#F3F5F7] dark:text-[#0B0E14] border-transparent"
            : "bg-transparent text-[var(--text-ink)] border-[var(--border-strong)] hover:bg-[var(--bg-subtle)]"
        }`}
      >
        <Activity className="w-3.5 h-3.5" />
        {drawerOpen ? "Hide trace" : "Inspect trace"}
      </button>
    </div>
  );
}
