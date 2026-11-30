import {
  PauseOctagon,
  Play,
  RotateCcw,
  ShieldBan,
  WifiOff,
  Zap,
} from "lucide-react";
import type { AegisTelemetrySnapshot, FeedFreshness, PlannerModeId } from "../types/telemetry";

interface ChaosDockProps {
  snapshot: AegisTelemetrySnapshot | null;
  freshness: FeedFreshness;
  workspaceMode: "operator" | "testbench";
  onCommand: (cmd: Record<string, unknown>) => void;
}

const TEST_POLICIES: { code: number; id: PlannerModeId; label: string }[] = [
  { code: 1, id: "adversarial_shortcut", label: "Adversarial" },
  { code: 2, id: "tangential_saturation", label: "Tangential" },
  { code: 3, id: "stale_epoch_replay", label: "Stale-Epoch" },
];

export function ChaosDock({
  snapshot,
  freshness,
  workspaceMode,
  onCommand,
}: ChaosDockProps) {
  const offline = freshness === "unavailable" || !snapshot;
  const activePlannerCode = snapshot?.planner_mode ?? 0;

  if (workspaceMode === "operator") {
    if (!snapshot || activePlannerCode === 0) return null;
    return (
      <div
        data-testid="chaos-dock"
        role="region"
        aria-label="Active test policy banner"
        className="border-b border-[#8A4F00]/35 dark:border-[#E0AE58]/35 bg-[#8A4F00]/10 dark:bg-[#E0AE58]/12 px-3 py-1 flex items-center justify-between gap-2 shrink-0"
      >
        <div className="flex items-center gap-2 text-[11.5px] font-medium text-[#7A4800] dark:text-[#E0AE58] min-w-0">
          <span className="h-2 w-2 rounded-full bg-[#B45309] dark:bg-[#F5B942] shrink-0" />
          <span className="truncate">
            Test policy active: <strong className="font-semibold">{snapshot.planner_mode_label}</strong>
          </span>
        </div>
        <button
          type="button"
          data-testid="planner-mode-mlp_resection"
          disabled={offline}
          onClick={() => onCommand({ cmd: "set_planner_mode", mode: "mlp_resection" })}
          className="h-[26px] px-2.5 rounded border border-[#8A4F00]/40 dark:border-[#E0AE58]/45 bg-[var(--bg-surface)] hover:bg-[var(--bg-subtle)] text-[11px] font-semibold text-[var(--text-ink)] cursor-pointer whitespace-nowrap transition-colors disabled:opacity-45 shrink-0"
        >
          Switch to Nominal MLP
        </button>
      </div>
    );
  }

  return (
    <div
      data-testid="chaos-dock"
      className="border-b border-[#8A4F00]/30 dark:border-[#E0AE58]/30 bg-[#8A4F00]/7 dark:bg-[#E0AE58]/8 px-3 py-1.5 flex flex-wrap items-center justify-between gap-2 shrink-0"
      role="group"
      aria-label="Fault and adversarial testbench"
    >
      <div className="flex flex-wrap items-center gap-1">
        <span className="text-[11px] font-semibold uppercase tracking-[0.05em] text-[#7A4800] dark:text-[#F5B942] pr-1.5 whitespace-nowrap">
          Scenario
        </span>
        <button
          type="button"
          data-testid="planner-mode-mlp_resection"
          disabled={offline}
          onClick={() => onCommand({ cmd: "set_planner_mode", mode: "mlp_resection" })}
          className={`h-[28px] px-2 rounded text-[11px] font-medium border cursor-pointer whitespace-nowrap transition-colors disabled:opacity-45 ${
            activePlannerCode === 0
              ? "bg-[#0E6E86]/14 dark:bg-[#79BCC8]/18 text-[#0E6E86] dark:text-[#79BCC8] border-[#0E6E86]/45 dark:border-[#79BCC8]/50 font-semibold"
              : "bg-[var(--bg-surface)] text-[var(--text-ink)] border-[var(--border-line)] hover:bg-[var(--bg-subtle)]"
          }`}
        >
          Nominal MLP
        </button>
        {TEST_POLICIES.map((m) => {
          const active = activePlannerCode === m.code;
          return (
            <button
              key={m.id}
              type="button"
              data-testid={`planner-mode-${m.id}`}
              disabled={offline}
              onClick={() => onCommand({ cmd: "set_planner_mode", mode: m.id })}
              className={`h-[28px] px-2 rounded text-[11px] font-medium border cursor-pointer whitespace-nowrap transition-colors disabled:opacity-45 ${
                active
                  ? "bg-[#8A4F00]/16 dark:bg-[#E0AE58]/20 text-[#7A4800] dark:text-[#E0AE58] border-[#8A4F00]/45 dark:border-[#E0AE58]/50 font-semibold"
                  : "bg-[var(--bg-surface)] text-[var(--text-ink)] border-[var(--border-line)] hover:bg-[var(--bg-subtle)]"
              }`}
            >
              {m.label}
            </button>
          );
        })}
      </div>

      <div className="hidden xl:block w-px h-5 bg-[var(--border-strong)]" aria-hidden="true" />

      <div className="flex flex-wrap items-center gap-1">
        <span className="text-[11px] font-semibold uppercase tracking-[0.05em] text-[#991B1B] dark:text-[#FCA5A5] pr-1.5 whitespace-nowrap">
          Fault injection
        </span>
        {snapshot?.planner_frozen ? (
          <button
            type="button"
            disabled={offline}
            onClick={() => onCommand({ cmd: "resume_planner" })}
            className="h-[28px] px-2 rounded text-[11px] font-medium flex items-center gap-1 bg-[#9A6300]/14 dark:bg-[#E0AE58]/18 text-[#7A4800] dark:text-[#E0AE58] border border-[#8A5A00]/35 cursor-pointer whitespace-nowrap"
          >
            <Play className="w-3 h-3" />
            Resume AI
          </button>
        ) : (
          <button
            type="button"
            disabled={offline}
            onClick={() => onCommand({ cmd: "freeze_planner" })}
            className="h-[28px] px-2 rounded text-[11px] font-medium flex items-center gap-1 bg-[var(--bg-surface)] border border-[var(--border-line)] hover:bg-[var(--bg-subtle)] disabled:opacity-45 cursor-pointer whitespace-nowrap"
          >
            <PauseOctagon className="w-3 h-3 text-[#7A4800] dark:text-[#E0AE58]" />
            Freeze AI
          </button>
        )}

        <button
          type="button"
          disabled={offline || !snapshot?.driver_online}
          onClick={() => onCommand({ cmd: "crash_driver" })}
          className="h-[28px] px-2 rounded text-[11px] font-medium flex items-center gap-1 bg-[var(--bg-surface)] text-[var(--text-ink)] border border-[var(--border-strong)] hover:border-[#991B1B]/60 hover:bg-[var(--bg-subtle)] disabled:opacity-45 cursor-pointer whitespace-nowrap"
        >
          <Zap className="w-3 h-3 text-[#991B1B] dark:text-[#EE8A82] shrink-0" />
          Crash driver
        </button>

        <button
          type="button"
          disabled={offline}
          onClick={() => onCommand({ cmd: "run_secpol_exploit" })}
          className="h-[28px] px-2 rounded text-[11px] font-medium flex items-center gap-1 bg-[var(--bg-surface)] border border-[var(--border-line)] hover:bg-[var(--bg-subtle)] disabled:opacity-45 cursor-pointer whitespace-nowrap"
        >
          <ShieldBan className="w-3 h-3 text-[#991B1B] dark:text-[#EE8A82]" />
          Test secpol
        </button>

        <button
          type="button"
          disabled={offline}
          onClick={() => onCommand({ cmd: "drop_telemetry" })}
          className="h-[28px] px-2 rounded text-[11px] font-medium flex items-center gap-1 bg-[var(--bg-surface)] border border-[var(--border-line)] hover:bg-[var(--bg-subtle)] disabled:opacity-45 cursor-pointer whitespace-nowrap"
        >
          <WifiOff className="w-3 h-3 text-[#7A4800] dark:text-[#E0AE58]" />
          Drop stream
        </button>

        <div className="hidden sm:block w-px h-5 bg-[var(--border-strong)] mx-1" aria-hidden="true" />

        <button
          type="button"
          disabled={offline}
          onClick={() => onCommand({ cmd: "reset_demo" })}
          className="h-[28px] px-2 rounded text-[11px] font-medium flex items-center gap-1 bg-[var(--bg-surface)] border border-[var(--border-line)] hover:bg-[var(--bg-subtle)] disabled:opacity-45 cursor-pointer whitespace-nowrap"
        >
          <RotateCcw className="w-3 h-3" />
          Reset session
        </button>
      </div>
    </div>
  );
}
