import { useCallback, useEffect, useRef, useState } from "react";
import type {
  AegisTelemetrySnapshot,
  BarrierSample,
  FeedFreshness,
} from "../types/telemetry";
import {
  classifyFreshness,
  classifySource,
  isValidTelemetryPacket,
  REARM_TIMEOUT_MS,
} from "../lib/truthContract";

const WS_URL = import.meta.env.VITE_AEGIS_WS_URL || "ws://127.0.0.1:8081";
const MAX_HISTORY_SAMPLES = 300; // 10s @ 30Hz

export function useAegisTelemetry() {
  const [snapshot, setSnapshot] = useState<AegisTelemetrySnapshot | null>(null);
  const [trail, setTrail] = useState<[number, number, number][]>([]);
  const [history, setHistory] = useState<BarrierSample[]>([]);
  const [sampleAgeMs, setSampleAgeMs] = useState<number>(9999);
  const [wsConnected, setWsConnected] = useState<boolean>(false);
  const [pendingRearmId, setPendingRearmId] = useState<string | null>(null);
  const [rearmNotice, setRearmNotice] = useState<string | null>(null);
  const lastPacketAtRef = useRef<number>(0);
  const lastBootRef = useRef<string>("");
  const rearmTimerRef = useRef<number | null>(null);
  const wsRef = useRef<WebSocket | null>(null);

  const clearPendingRearm = useCallback((notice: string | null) => {
    if (rearmTimerRef.current !== null) {
      window.clearTimeout(rearmTimerRef.current);
      rearmTimerRef.current = null;
    }
    setPendingRearmId(null);
    setRearmNotice(notice);
  }, []);

  useEffect(() => {
    let alive = true;
    let reconnectTimer: number | null = null;

    function connect() {
      if (!alive) return;
      const ws = new WebSocket(WS_URL);
      wsRef.current = ws;

      ws.onopen = () => {
        if (alive) setWsConnected(true);
      };

      ws.onmessage = (ev) => {
        if (!alive) return;
        try {
          const parsed: unknown = JSON.parse(String(ev.data));
          if (!isValidTelemetryPacket(parsed)) return;
          const data = parsed;
          lastPacketAtRef.current = performance.now();
          setSampleAgeMs(0);

          if (lastBootRef.current && lastBootRef.current !== data.boot_session) {
            setTrail([]);
            setHistory([]);
          }
          lastBootRef.current = data.boot_session;

          setSnapshot(data);

          const sample: BarrierSample = {
            elapsed_ms: data.elapsed_ms,
            signed_dist_mm: data.signed_dist_mm,
            cbf_h_mm: data.cbf_h_mm,
            carotid_radius_mm: data.carotid_radius_mm,
            tip_clearance_mm: data.tip_clearance_mm ?? data.signed_dist_mm,
            shaft_clearance_mm: data.shaft_clearance_mm ?? data.signed_dist_mm,
            applied_laser_mw: data.applied_laser_mw,
            actuator_output_confirmed: data.actuator_output_confirmed === true,
            cbf_active: Boolean(data.cbf_active),
            infeasible_hold: Boolean(data.infeasible_hold),
          };
          setHistory((prev) => [...prev.slice(-(MAX_HISTORY_SAMPLES - 1)), sample]);

          if (data.driver_online) {
            setTrail((prev) => {
              const last = prev[prev.length - 1];
              const next = data.tip_pos_mm;
              if (
                last &&
                Math.hypot(last[0] - next[0], last[1] - next[1], last[2] - next[2]) < 0.08
              ) {
                return prev;
              }
              return [...prev.slice(-79), next];
            });
          }

          setPendingRearmId((curr) => {
            if (curr && data.receipt?.request_id === curr) {
              if (rearmTimerRef.current !== null) {
                window.clearTimeout(rearmTimerRef.current);
                rearmTimerRef.current = null;
              }
              setRearmNotice(null);
              return null;
            }
            return curr;
          });
        } catch {
          /* ignore malformed line */
        }
      };

      ws.onclose = () => {
        if (!alive) return;
        setWsConnected(false);
        reconnectTimer = window.setTimeout(connect, 600);
      };

      ws.onerror = () => {
        ws.close();
      };
    }

    connect();

    const ageTimer = window.setInterval(() => {
      if (lastPacketAtRef.current === 0) {
        setSampleAgeMs(9999);
      } else {
        setSampleAgeMs(Math.round(performance.now() - lastPacketAtRef.current));
      }
    }, 100);

    return () => {
      alive = false;
      window.clearInterval(ageTimer);
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      if (rearmTimerRef.current !== null) window.clearTimeout(rearmTimerRef.current);
      wsRef.current?.close();
    };
  }, []);

  const sendCommand = useCallback(
    (payload: Record<string, unknown>) => {
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        if (payload.cmd === "rearm" && typeof payload.request_id === "string") {
          setRearmNotice(null);
          setPendingRearmId(payload.request_id);
          if (rearmTimerRef.current !== null) {
            window.clearTimeout(rearmTimerRef.current);
          }
          rearmTimerRef.current = window.setTimeout(() => {
            clearPendingRearm("Re-arm receipt timed out (authority state unconfirmed)");
          }, REARM_TIMEOUT_MS);
        } else if (payload.cmd === "disarm" || payload.cmd === "reset_demo") {
          clearPendingRearm(null);
        }
        ws.send(JSON.stringify(payload));
        return true;
      }
      return false;
    },
    [clearPendingRearm]
  );

  const exportTraceJson = useCallback(() => {
    const sourceInfo = classifySource(snapshot);
    const payload = {
      schema_version: 2,
      truth_contract: "aegis-cbf-v2",
      source_verified: sourceInfo.isLiveQnx,
      exported_at: new Date().toISOString(),
      freshness: classifyFreshness(wsConnected, Boolean(snapshot), sampleAgeMs),
      sample_age_ms: sampleAgeMs,
      snapshot,
      barrier_history_10s: history,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const epoch = snapshot?.authority_epoch ?? 0;
    const seq = snapshot?.event_seq ?? 0;
    a.href = url;
    a.download = `aegis-cbf-audit-epoch${epoch}-seq${seq}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }, [history, sampleAgeMs, snapshot, wsConnected]);

  const freshness: FeedFreshness = classifyFreshness(
    wsConnected,
    Boolean(snapshot),
    sampleAgeMs
  );

  return {
    snapshot,
    trail,
    history,
    sampleAgeMs,
    freshness,
    wsConnected,
    pendingRearmId,
    rearmNotice,
    sendCommand,
    exportTraceJson,
  };
}
