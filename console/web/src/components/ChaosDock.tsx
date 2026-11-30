import { useState } from "react";
import { Activity, Crosshair, MoreHorizontal, PauseOctagon, Play, ShieldBan, Zap } from "lucide-react";
import type { AegisTelemetrySnapshot, FeedFreshness } from "../types/telemetry";

interface ChaosDockProps {
  snapshot: AegisTelemetrySnapshot | null;
  freshness: FeedFreshness;
  drawerOpen: boolean;
  onToggleDrawer: () => void;
  onCommand: (cmd: Record<string, unknown>) => void;
}

export function ChaosDock({
  snapshot,
  freshness,
  drawerOpen,
  onToggleDrawer,
  onCommand,
}: ChaosDockProps) {
  const [moreOpen, setMoreOpen] = useState(false);
  const offline = freshness === "unavailable" || !snapshot;

  return (
    <div
      data-testid="chaos-dock"
      className="relative flex flex-wrap sm:flex-nowrap items-center justify-center gap-2"
    >
      <div className="flex items-center gap-1.5">
        <span className="hidden xl:inline text-[11px] font-medium text-[var(--text-meta)] pr-0.5">
          Planner
        </span>
        <button
          type="button"
          disabled={offline}
          onClick={() => onCommand({ cmd: "set_target", x: 0.0, y: 1.5, z: 0.0 })}
          className="h-[36px] px-3 rounded-md text-[13px] font-medium flex items-center gap-1.5 bg-[var(--bg-subtle)] hover:bg-[var(--border-line)] disabled:opacity-45 cursor-pointer whitespace-nowrap"
        >
          <Crosshair className="w-3.5 h-3.5 text-[#0E6E86] dark:text-[#79BCC8]" />
          Drag AI intent
        </button>
      </div>

      <div className="w-px h-5 bg-[var(--border-line)] mx-0.5" />

      <div className="flex items-center gap-1.5" role="group" aria-label="Fault injection">
        <span className="hidden xl:inline text-[11px] font-medium text-[var(--text-meta)] pr-0.5">
          Fault injection
        </span>

        {snapshot?.planner_frozen ? (
          <button
            type="button"
            disabled={offline}
            onClick={() => onCommand({ cmd: "resume_planner" })}
            className="h-[36px] w-[144px] px-3 rounded-md text-[13px] font-medium flex items-center justify-center gap-1.5 bg-[#9A6300]/14 dark:bg-[#E0AE58]/18 text-[#8A5A00] dark:text-[#E0AE58] border border-[#8A5A00]/35 cursor-pointer whitespace-nowrap"
          >
            <Play className="w-3.5 h-3.5" />
            Resume planner
          </button>
        ) : (
          <button
            type="button"
            disabled={offline}
            onClick={() => onCommand({ cmd: "freeze_planner" })}
            className="h-[36px] w-[144px] px-3 rounded-md text-[13px] font-medium flex items-center justify-center gap-1.5 bg-[var(--bg-subtle)] hover:bg-[var(--border-line)] disabled:opacity-45 cursor-pointer whitespace-nowrap"
          >
            <PauseOctagon className="w-3.5 h-3.5 text-[#8A5A00] dark:text-[#E0AE58]" />
            Freeze planner
          </button>
        )}

        <button
          type="button"
          disabled={offline || !snapshot?.driver_online}
          onClick={() => onCommand({ cmd: "crash_driver" })}
          className="h-[36px] px-3 rounded-md text-[13px] font-medium flex items-center gap-1.5 bg-[var(--bg-subtle)] hover:bg-[var(--border-line)] disabled:opacity-45 cursor-pointer whitespace-nowrap"
        >
          <Zap className="w-3.5 h-3.5 text-[#A72D26] dark:text-[#EE8A82]" />
          Crash driver
        </button>

        <button
          type="button"
          disabled={offline}
          onClick={() => onCommand({ cmd: "run_secpol_exploit" })}
          className="h-[36px] px-3 rounded-md text-[13px] font-medium flex items-center gap-1.5 bg-[var(--bg-subtle)] hover:bg-[var(--border-line)] disabled:opacity-45 cursor-pointer whitespace-nowrap"
        >
          <ShieldBan className="w-3.5 h-3.5 text-[#A72D26] dark:text-[#EE8A82]" />
          Test access policy
        </button>

        <div className="relative">
          <button
            type="button"
            aria-label="More demo controls"
            aria-expanded={moreOpen}
            onClick={() => setMoreOpen((v) => !v)}
            className="h-[36px] w-[36px] rounded-md flex items-center justify-center bg-[var(--bg-subtle)] hover:bg-[var(--border-line)] cursor-pointer"
          >
            <MoreHorizontal className="w-4 h-4" />
          </button>
          {moreOpen && (
            <div className="app-card absolute bottom-[44px] right-0 w-48 rounded-lg p-1.5 flex flex-col gap-1 z-40">
              <button
                type="button"
                disabled={offline}
                onClick={() => {
                  onCommand({ cmd: "drop_telemetry" });
                  setMoreOpen(false);
                }}
                className="text-left px-2.5 py-2 rounded text-[13px] hover:bg-[var(--bg-subtle)] cursor-pointer"
              >
                Drop telemetry (1.8s)
              </button>
              <button
                type="button"
                disabled={offline}
                onClick={() => {
                  onCommand({ cmd: "set_target", x: -9.5, y: 7.6, z: 1.8 });
                  setMoreOpen(false);
                }}
                className="text-left px-2.5 py-2 rounded text-[13px] hover:bg-[var(--bg-subtle)] cursor-pointer"
              >
                Return tip to safe park
              </button>
              <button
                type="button"
                disabled={offline}
                onClick={() => {
                  onCommand({ cmd: "reset_demo" });
                  setMoreOpen(false);
                }}
                className="text-left px-2.5 py-2 rounded text-[13px] hover:bg-[var(--bg-subtle)] cursor-pointer"
              >
                Reset QNX session
              </button>
            </div>
          )}
        </div>
      </div>

      <div className="w-px h-5 bg-[var(--border-line)] mx-0.5" />
      <button
        type="button"
        data-testid="inspect-trace-btn"
        aria-expanded={drawerOpen}
        onClick={onToggleDrawer}
        className={`h-[36px] w-[132px] px-3 rounded-md text-[13px] font-semibold flex items-center justify-center gap-1.5 border cursor-pointer whitespace-nowrap transition-colors ${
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
