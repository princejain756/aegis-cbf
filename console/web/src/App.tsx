import { useEffect, useState } from "react";
import { Activity, Moon, Sun } from "lucide-react";
import { useAegisTelemetry } from "./hooks/useAegisTelemetry";
import { SurgicalViewport } from "./components/SurgicalViewport";
import { BarrierStripChart } from "./components/BarrierStripChart";
import { AuthorityCard } from "./components/AuthorityCard";
import { ChaosDock } from "./components/ChaosDock";
import { TraceDrawer, type VerificationMilestones } from "./components/TraceDrawer";
import { applyThemeWithoutFreeze } from "./lib/displayLabels";
import { classifySource, resolveAuthorityPresentation } from "./lib/truthContract";

const EMPTY_MILESTONES: VerificationMilestones = {
  armed: false,
  cbfFiltered: false,
  faultInjected: false,
  recoveredZeroLoss: false,
  secpolDenied: false,
};

export function App() {
  const {
    snapshot,
    trail,
    history,
    sampleAgeMs,
    freshness,
    getLiveFreshness,
    wsConnected,
    pendingRearmId,
    rearmNotice,
    authorityPhase,
    sendCommand,
    exportTraceJson,
  } = useAegisTelemetry();

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [workspaceMode, setWorkspaceMode] = useState<"operator" | "testbench">("operator");
  const [milestones, setMilestones] = useState<VerificationMilestones>(EMPTY_MILESTONES);
  const [theme, setTheme] = useState<"light" | "dark">(() =>
    document.documentElement.classList.contains("dark") ? "dark" : "light"
  );

  useEffect(() => {
    if (!snapshot) return;
    setMilestones((prev) => {
      const next: VerificationMilestones = {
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

  const toggleTheme = () => {
    const next = theme === "dark" ? "light" : "dark";
    applyThemeWithoutFreeze(next);
    setTheme(next);
  };

  const handleCommand = (cmd: Record<string, unknown>) => {
    if (cmd.cmd === "reset_demo") {
      setMilestones(EMPTY_MILESTONES);
    }
    sendCommand(cmd);
  };

  const sourceInfo = classifySource(snapshot);
  const headerPresentation = resolveAuthorityPresentation({
    snapshot,
    freshness,
    authorityPhase,
  });

  return (
    <div className="w-screen h-screen overflow-hidden bg-[var(--bg-canvas)] text-[var(--text-ink)] flex flex-col">
      {/* Pinned 3-column header keeps Operator Console | Fault Testbench pixel-locked center */}
      <header className="h-[44px] px-4 border-b border-[var(--border-line)] bg-[var(--bg-surface)] grid grid-cols-[1fr_auto_1fr] items-center gap-3 shrink-0 z-20">
        <div className="flex items-center gap-2.5 min-w-0">
          <span className="text-[15px] font-semibold tracking-[-0.03em] shrink-0">AEGIS-CBF</span>
          <span
            data-testid="source-badge"
            className="hidden sm:inline text-[11.5px] text-[var(--text-meta)] truncate"
          >
            {sourceInfo.headerBadge}
          </span>
        </div>

        <div
          role="tablist"
          aria-label="Workspace mode"
          className="justify-self-center flex items-center rounded-md border border-[var(--border-line)] bg-[var(--bg-subtle)] p-0.5 text-[12px]"
        >
          <button
            type="button"
            role="tab"
            data-testid="mode-operator"
            aria-selected={workspaceMode === "operator"}
            onClick={() => setWorkspaceMode("operator")}
            className={`px-2.5 py-1 rounded cursor-pointer whitespace-nowrap transition-colors ${
              workspaceMode === "operator"
                ? "bg-[var(--bg-surface)] text-[var(--text-ink)] font-semibold shadow-xs"
                : "text-[var(--text-muted)] hover:text-[var(--text-ink)]"
            }`}
          >
            Operator Console
          </button>
          <button
            type="button"
            role="tab"
            data-testid="mode-testbench"
            aria-selected={workspaceMode === "testbench"}
            onClick={() => setWorkspaceMode("testbench")}
            className={`px-2.5 py-1 rounded cursor-pointer whitespace-nowrap transition-colors ${
              workspaceMode === "testbench"
                ? "bg-[var(--bg-surface)] text-[var(--text-ink)] font-semibold shadow-xs"
                : "text-[var(--text-muted)] hover:text-[var(--text-ink)]"
            }`}
          >
            Fault Testbench
          </button>
        </div>

        <div className="justify-self-end flex items-center gap-2.5 shrink-0">
          <span
            data-testid="header-epoch-badge"
            className={`hidden lg:inline-flex items-center rounded border px-2 py-0.5 numeral text-[12px] font-medium whitespace-nowrap ${
              headerPresentation.headerBadgeTone === "muted"
                ? "border-[var(--border-line)] bg-[var(--bg-subtle)] text-[var(--text-muted)]"
                : headerPresentation.headerBadgeTone === "amber"
                  ? "border-[#D97706]/55 bg-[#F59E0B]/14 text-[#92400E] dark:border-[#F5B942]/60 dark:bg-[#F59E0B]/20 dark:text-[#FCD34D] font-semibold"
                  : headerPresentation.headerBadgeTone === "fault"
                    ? "border-[#DC2626]/65 bg-[#DC2626]/12 text-[#991B1B] dark:border-[#F87171]/65 dark:bg-[#DC2626]/20 dark:text-[#FCA5A5] font-semibold"
                    : "border-[#0F5E54]/40 bg-[#0F5E54]/10 text-[#0F5E54] dark:border-[#67C4B4]/45 dark:bg-[#67C4B4]/12 dark:text-[#67C4B4]"
            }`}
          >
            {headerPresentation.headerEpochText}
          </span>
          <button
            type="button"
            data-testid="theme-toggle"
            aria-label={`Switch to ${theme === "dark" ? "Swiss Ceramic Daylight" : "Clinical Dark-Room"} theme`}
            onClick={toggleTheme}
            className="h-8 w-[108px] px-2.5 rounded-md border border-[var(--border-line)] bg-[var(--bg-subtle)] hover:bg-[var(--border-line)] text-[12px] font-medium text-[var(--text-ink)] inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
          >
            {theme === "dark" ? <Sun className="w-3.5 h-3.5 shrink-0" /> : <Moon className="w-3.5 h-3.5 shrink-0" />}
            <span>{theme === "dark" ? "Daylight" : "Dark room"}</span>
          </button>
        </div>
      </header>

      {/* Locked 3-column architectural workspace */}
      <main className="flex-1 min-h-0 flex flex-col sm:flex-row overflow-y-auto sm:overflow-hidden">
        <AuthorityCard
          snapshot={snapshot}
          wsConnected={wsConnected}
          freshness={freshness}
          getLiveFreshness={getLiveFreshness}
          sampleAgeMs={sampleAgeMs}
          pendingRearmId={pendingRearmId}
          rearmNotice={rearmNotice}
          authorityPhase={authorityPhase}
          onRearmBegin={(requestId) => handleCommand({ cmd: "rearm_begin", request_id: requestId })}
          onRearm={(requestId) => handleCommand({ cmd: "rearm", request_id: requestId })}
          onDisarm={() => handleCommand({ cmd: "disarm" })}
          onParkSafe={() => handleCommand({ cmd: "set_target", x: -9.5, y: 8.2, z: 1.2 })}
        />

        <div className="flex-1 min-w-0 min-h-[380px] sm:min-h-0 flex flex-col overflow-hidden">
          <ChaosDock
            snapshot={snapshot}
            freshness={freshness}
            workspaceMode={workspaceMode}
            onCommand={handleCommand}
          />
          <div className="flex-1 min-h-0 relative">
            <SurgicalViewport
              snapshot={snapshot}
              trail={trail}
              freshness={freshness}
              authorityPhase={authorityPhase}
              theme={theme}
              drawerOpen={drawerOpen}
              onSetTarget={(x, y, z) => handleCommand({ cmd: "set_target", x, y, z })}
            />
          </div>
          <BarrierStripChart
            history={history}
            latest={history.length > 0 ? history[history.length - 1] : null}
            freshness={freshness}
          />
        </div>

        <TraceDrawer
          open={drawerOpen}
          snapshot={snapshot}
          freshness={freshness}
          authorityPhase={authorityPhase}
          milestones={milestones}
          onClose={() => setDrawerOpen(false)}
          onExportTrace={exportTraceJson}
        />
      </main>

      {/* Pinned 40px desktop footer keeps research disclaimer, passive planner readout, and Diagnostics */}
      <footer className="border-t border-[var(--border-line)] bg-[var(--bg-surface)] px-4 py-1.5 sm:py-0 sm:h-[40px] flex flex-wrap items-center justify-between sm:grid sm:grid-cols-[332px_1fr_auto] gap-3 shrink-0 z-20">
        <div className="hidden sm:flex items-center min-w-0 pr-3">
          <span className="hidden xl:inline text-[11.5px] text-[var(--text-muted)] whitespace-nowrap truncate">
            Research ref. Not a medical device.
          </span>
        </div>

        <div className="sm:justify-self-start min-w-0 flex items-center gap-2 text-[11.5px] text-[var(--text-muted)]">
          <span className="truncate">
            Planner:{" "}
            <strong className="font-medium text-[var(--text-ink)]">
              {snapshot?.planner_mode_label ?? "Nominal MLP"}
              {snapshot?.motion_mode === "MOTION_INHIBITED" ? " (held)" : ""}
            </strong>
          </span>
          <span className="hidden md:inline text-[var(--text-meta)]">· Simulated anatomy</span>
        </div>

        <div className="sm:justify-self-end flex items-center gap-2">
          <button
            type="button"
            data-testid="inspect-trace-btn"
            aria-expanded={drawerOpen}
            onClick={() => setDrawerOpen((v) => !v)}
            className={`h-[28px] w-[116px] px-3 rounded-md text-[12px] font-semibold flex items-center justify-center gap-1.5 border cursor-pointer whitespace-nowrap transition-colors ${
              drawerOpen
                ? "bg-[var(--bg-subtle)] text-[var(--text-ink)] border-[var(--text-ink)] ring-1 ring-[var(--text-ink)]/30"
                : "bg-transparent text-[var(--text-ink)] border-[var(--border-strong)] hover:bg-[var(--bg-subtle)]"
            }`}
          >
            <Activity className="w-3.5 h-3.5 shrink-0" />
            Diagnostics
          </button>
        </div>
      </footer>
    </div>
  );
}

export default App;
