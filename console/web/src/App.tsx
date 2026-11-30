import { useState } from "react";
import { Moon, Sun } from "lucide-react";
import { useAegisTelemetry } from "./hooks/useAegisTelemetry";
import { SurgicalViewport } from "./components/SurgicalViewport";
import { AuthorityCard } from "./components/AuthorityCard";
import { ChaosDock } from "./components/ChaosDock";
import { TraceDrawer } from "./components/TraceDrawer";
import { applyThemeWithoutFreeze } from "./lib/displayLabels";

export function App() {
  const {
    snapshot,
    trail,
    sampleAgeMs,
    freshness,
    pendingRearmId,
    sendCommand,
  } = useAegisTelemetry();

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [theme, setTheme] = useState<"light" | "dark">(() =>
    document.documentElement.classList.contains("dark") ? "dark" : "light"
  );

  const toggleTheme = () => {
    const next = theme === "dark" ? "light" : "dark";
    applyThemeWithoutFreeze(next);
    setTheme(next);
  };

  const isHostRef = !snapshot || snapshot.source === "host_c11_reference";

  return (
    <div className="w-screen h-screen overflow-hidden bg-[var(--bg-canvas)] text-[var(--text-ink)] flex flex-col">
      {/* Compact single-line header */}
      <header className="h-[44px] px-5 border-b border-[var(--border-line)] bg-[var(--bg-surface)] flex items-center justify-between gap-4 shrink-0 z-20">
        <div className="flex items-center gap-3 min-w-0">
          <span className="text-[16px] font-semibold tracking-[-0.03em]">AEGIS-CBF</span>
          <span className="hidden sm:inline text-[12px] text-[var(--text-meta)] truncate">
            {isHostRef
              ? "Host C11 Reference · Non-Clinical"
              : "QNX 8.0 QEMU Target · Non-Clinical"}
          </span>
        </div>

        <div className="flex items-center gap-4">
          <div className="hidden md:flex items-center gap-4 numeral text-[12px] text-[var(--text-muted)]">
            <span>BOOT {snapshot?.boot_session ?? "0x0041"}</span>
            <span>
              {snapshot?.motion_mode === "MOTION_INHIBITED"
                ? `EPOCH HELD (REVOKED #${snapshot?.revoked_epoch || snapshot?.authority_epoch || 1})`
                : `EPOCH ${snapshot?.authority_epoch ?? 0} ACTIVE`}
            </span>
            <span>EVT #{snapshot?.event_seq ?? 0}</span>
          </div>
          <button
            type="button"
            data-testid="theme-toggle"
            aria-label={`Switch to ${theme === "dark" ? "Swiss Ceramic Daylight" : "Clinical Dark-Room"} theme`}
            onClick={toggleTheme}
            className="h-8 w-[112px] px-2.5 rounded-md border border-[var(--border-line)] bg-[var(--bg-subtle)] hover:bg-[var(--border-line)] text-[12px] font-medium flex items-center justify-center gap-1.5 cursor-pointer"
          >
            {theme === "dark" ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
            <span>{theme === "dark" ? "Daylight" : "Dark room"}</span>
          </button>
        </div>
      </header>

      {/* Locked 3-column architectural workspace (zero overlapping cards over 3D anatomy) */}
      <main className="flex-1 min-h-0 flex flex-col sm:flex-row overflow-y-auto sm:overflow-hidden">
        <AuthorityCard
          snapshot={snapshot}
          freshness={freshness}
          sampleAgeMs={sampleAgeMs}
          pendingRearmId={pendingRearmId}
          onRearm={(requestId) => sendCommand({ cmd: "rearm", request_id: requestId })}
        />

        <div className="flex-1 min-w-0 min-h-[340px] sm:min-h-0">
          <SurgicalViewport
            snapshot={snapshot}
            trail={trail}
            freshness={freshness}
            theme={theme}
            drawerOpen={drawerOpen}
            onSetTarget={(x, y, z) => sendCommand({ cmd: "set_target", x, y, z })}
          />
        </div>

        <TraceDrawer
          open={drawerOpen}
          snapshot={snapshot}
          onClose={() => setDrawerOpen(false)}
        />
      </main>

      {/* Full-width bottom control & provenance band (locked coordinates across drawer states) */}
      <footer className="border-t border-[var(--border-line)] bg-[var(--bg-surface)] px-5 py-2 flex flex-wrap items-center justify-between gap-3 shrink-0 z-20">
        <span className="hidden lg:inline text-[12px] text-[var(--text-meta)]">
          Simulated anatomy. Research architecture. Not a medical device.
        </span>
        <div className="mx-auto lg:mx-0">
          <ChaosDock
            snapshot={snapshot}
            freshness={freshness}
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
