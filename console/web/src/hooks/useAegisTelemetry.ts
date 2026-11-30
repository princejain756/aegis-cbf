import { useCallback, useEffect, useRef, useState } from "react";
import type { AegisTelemetrySnapshot, FeedFreshness } from "../types/telemetry";

const WS_URL = import.meta.env.VITE_AEGIS_WS_URL || "ws://127.0.0.1:8081";

export function useAegisTelemetry() {
  const [snapshot, setSnapshot] = useState<AegisTelemetrySnapshot | null>(null);
  const [trail, setTrail] = useState<[number, number, number][]>([]);
  const [sampleAgeMs, setSampleAgeMs] = useState<number>(9999);
  const [wsConnected, setWsConnected] = useState<boolean>(false);
  const [pendingRearmId, setPendingRearmId] = useState<string | null>(null);
  const lastPacketAtRef = useRef<number>(0);
  const lastBootRef = useRef<string>("");
  const wsRef = useRef<WebSocket | null>(null);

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
          const data = JSON.parse(String(ev.data)) as AegisTelemetrySnapshot;
          lastPacketAtRef.current = performance.now();
          setSampleAgeMs(0);

          if (lastBootRef.current && lastBootRef.current !== data.boot_session) {
            setTrail([]);
          }
          lastBootRef.current = data.boot_session;

          setSnapshot(data);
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
      wsRef.current?.close();
    };
  }, []);

  const sendCommand = useCallback((payload: Record<string, unknown>) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      if (payload.cmd === "rearm" && typeof payload.request_id === "string") {
        setPendingRearmId(payload.request_id);
      }
      ws.send(JSON.stringify(payload));
      return true;
    }
    return false;
  }, []);

  let freshness: FeedFreshness = "unavailable";
  if (wsConnected && snapshot && sampleAgeMs <= 150) {
    freshness = "fresh";
  } else if (wsConnected && snapshot && sampleAgeMs < 1000) {
    freshness = "delayed";
  }

  return {
    snapshot,
    trail,
    sampleAgeMs,
    freshness,
    wsConnected,
    pendingRearmId,
    sendCommand,
  };
}
