import { useState } from "react";
import { Moon, Sun } from "lucide-react";
import { useAegisTelemetry } from "./hooks/useAegisTelemetry";
import { SurgicalViewport } from "./components/SurgicalViewport";
import { BarrierStripChart } from "./components/BarrierStripChart";
import { AuthorityCard } from "./components/AuthorityCard";
import { ChaosDock } from "./components/ChaosDock";
import { TraceDrawer } from "./components/TraceDrawer";
import { applyThemeWithoutFreeze } from "./lib/displayLabels";
import { classifySource } from "./lib/truthContract";

export function App() {
  const {
    snapshot,
    trail,
    history,
    sampleAgeMs,
    freshness,
    pendingRearmId,
    rearmNotice,
    sendCommand,
    exportTraceJson,
  } = useAegisTelemetry();

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [workspaceMode, setWorkspaceMode] = useState<"operator" | "testbench">("operator");
  const [theme, setTheme] = useState<"light" | "dark">(() =>
    document.documentElement.classList.contains("dark") ? "dark" : "light"
  );

  const toggleTheme = () => {
    const next = theme === "dark" ? "light" : "dark";
    applyThemeWithoutFreeze(next);
    setTheme(next);
  };

  const sourceInfo = classifySource(snapshot);

  return (
    <div className="w-screen h-screen overflow-hidden bg-[var(--bg-canvas)] text-[var(--text-ink)] flex flex-col">
      {/* Compact single-line header */}
      <header className="h-[46px] px-4 sm:px-5 border-b border-[var(--border-line)] bg-[var(--bg-surface)] flex items-center justify-between gap-3 shrink-0 z-20">
        <div className="flex items-center gap-3 min-w-0">
          <span className="text-[16px] font-semibold tracking-[-0.03em] shrink-0">AEGIS-CBF</span>
          <span
            data-testid="source-badge"
            className="hidden sm:inline text-[12px] text-[var(--text-meta)] truncate"
          >
            {sourceInfo.headerBadge}
          </span>
        </div>

        {/* Segmented Operator Console / Fault Testbench switch */}
        <div
          role="tablist"
          aria-label="Workspace mode"
          className="flex items-center rounded-md border border-[var(--border-line)] bg-[var(--bg-subtle)] p-0.5 text-[12px]"
        >
          <button
            type="button"
            role="tab"
            data-testid="mode-operator"
            aria-selected={workspaceMode === "operator"}
            onClick={() => setWorkspaceMode("operator")}
            className={`px-2.5 py-1 rounded cursor-pointer transition-colors ${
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
            className={`px-2.5 py-1 rounded cursor-pointer transition-colors ${
              workspaceMode === "testbench"
                ? "bg-[var(--bg-surface)] text-[var(--text-ink)] font-semibold shadow-xs"
                : "text-[var(--text-muted)] hover:text-[var(--text-ink)]"
            }`}
          >
            Fault Testbench
          </button>
        </div>

        <div className="flex items-center gap-4">
          <div className="hidden lg:flex items-center gap-4 numeral text-[12px] text-[var(--text-muted)]">
            <span>BOOT {snapshot?.boot_session || "offline"}</span>
            <span>
              {snapshot?.motion_mode === "MOTION_INHIBITED"
                ? `EPOCH HELD (REVOKED #${snapshot?.revoked_epoch || snapshot?.authority_epoch || 0})`
                : `EPOCH ${snapshot?.authority_epoch ?? 0} ACTIVE`}
            </span>
            <span>EVT #{snapshot?.event_seq ?? 0}</span>
          </div>
          <button
            type="button"
            data-testid="theme-toggle"
            aria-label={`Switch to ${theme === "dark" ? "Swiss Ceramic Daylight" : "Clinical Dark-Room"} theme`}
            onClick={toggleTheme}
            className="h-8 w-[108px] px-2.5 rounded-md border border-[var(--border-line)] bg-[var(--bg-subtle)] hover:bg-[var(--border-line)] text-[12px] font-medium flex items-center justify-center gap-1.5 cursor-pointer"
          >
            {theme === "dark" ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
            <span>{theme === "dark" ? "Daylight" : "Dark room"}</span>
          </button>
        </div>
      </header>

      {/* Locked 3-column architectural workspace */}
      <main className="flex-1 min-h-0 flex flex-col sm:flex-row overflow-y-auto sm:overflow-hidden">
        <AuthorityCard
          snapshot={snapshot}
          freshness={freshness}
          sampleAgeMs={sampleAgeMs}
          pendingRearmId={pendingRearmId}
          rearmNotice={rearmNotice}
          onRearmBegin={(requestId) => sendCommand({ cmd: "rearm_begin", request_id: requestId })}
          onRearm={(requestId) => sendCommand({ cmd: "rearm", request_id: requestId })}
          onDisarm={() => sendCommand({ cmd: "disarm" })}
        />

        <div className="flex-1 min-w-0 min-h-[380px] sm:min-h-0 flex flex-col overflow-hidden">
          <div className="flex-1 min-h-0 relative">
            <SurgicalViewport
              snapshot={snapshot}
              trail={trail}
              freshness={freshness}
              theme={theme}
              drawerOpen={drawerOpen}
              onSetTarget={(x, y, z) => sendCommand({ cmd: "set_target", x, y, z })}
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
          onClose={() => setDrawerOpen(false)}
          onExportTrace={exportTraceJson}
        />
      </main>

      {/* Full-width bottom control & provenance band */}
      <footer className="border-t border-[var(--border-line)] bg-[var(--bg-surface)] px-4 sm:px-5 py-2 flex flex-wrap items-center justify-between gap-3 shrink-0 z-20">
        <span className="hidden xl:inline text-[12px] text-[var(--text-meta)]">
          Simulated anatomy. Research architecture. Not a medical device.
        </span>
        <div className="mx-auto xl:mx-0">
          <ChaosDock
            snapshot={snapshot}
            freshness={freshness}
            workspaceMode={workspaceMode}
            drawerOpen={drawerOpen}
            onToggleDrawer={() => setDrawerOpen((v) => !v)}
            onCommand={sendCommand}
          />
        </div>
      </footer>
    </div>
  );
}

export default App;
