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
  shouldAcceptBootSession,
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
  const retiredBootSessionsRef = useRef<Set<string>>(new Set());
  const lastTicksRef = useRef<number>(-1);
  const lastEventSeqRef = useRef<number>(-1);
  const lastElapsedRef = useRef<number>(-1);
  const wsConnectedRef = useRef<boolean>(false);
  const hasSnapshotRef = useRef<boolean>(false);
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
        if (alive) {
          wsConnectedRef.current = true;
          setWsConnected(true);
        }
      };

      ws.onmessage = (ev) => {
        if (!alive) return;
        try {
          const parsed: unknown = JSON.parse(String(ev.data));
          if (!isValidTelemetryPacket(parsed)) return;
          const data = parsed;
          if (
            !shouldAcceptBootSession(
              lastBootRef.current || null,
              retiredBootSessionsRef.current,
              data.boot_session
            )
          ) {
            return;
          }
          if (lastBootRef.current === data.boot_session) {
            if (
              data.total_control_ticks < lastTicksRef.current ||
              data.event_seq < lastEventSeqRef.current ||
              data.elapsed_ms < lastElapsedRef.current
            ) {
              return;
            }
            if (
              data.total_control_ticks === lastTicksRef.current &&
              data.event_seq === lastEventSeqRef.current &&
              data.elapsed_ms === lastElapsedRef.current
            ) {
              return;
            }
          }
          const nowMs = performance.now();
          lastPacketAtRef.current = nowMs;
          setSampleAgeMs(0);

          if (lastBootRef.current && lastBootRef.current !== data.boot_session) {
            retiredBootSessionsRef.current.add(lastBootRef.current);
            setTrail([]);
            setHistory([]);
          }
          lastBootRef.current = data.boot_session;
          lastTicksRef.current = data.total_control_ticks;
          lastEventSeqRef.current = data.event_seq;
          lastElapsedRef.current = data.elapsed_ms;
          hasSnapshotRef.current = true;

          setSnapshot(data);

          const sample: BarrierSample = {
            elapsed_ms: data.elapsed_ms,
            rx_ms: nowMs,
            authority_epoch: data.authority_epoch,
            motion_mode: data.motion_mode,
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
          setHistory((prev) =>
            [...prev, sample].filter((s) => (s.rx_ms ?? nowMs) >= nowMs - 10000).slice(-MAX_HISTORY_SAMPLES)
          );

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
        wsConnectedRef.current = false;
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
      source_reported_qnx: sourceInfo.isLiveQnx,
      freshness_basis: "client_receive_clock",
      provenance_note:
        "Target-reported schema field over local QEMU/loopback bridge; not cryptographically attested",
      exported_at: new Date().toISOString(),
      freshness: classifyFreshness(wsConnected, Boolean(snapshot), sampleAgeMs),
      sample_age_ms: snapshot ? sampleAgeMs : null,
      snapshot: snapshot ?? null,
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

  const getLiveFreshness = useCallback((): FeedFreshness => {
    const age = lastPacketAtRef.current === 0
      ? 9999
      : Math.round(performance.now() - lastPacketAtRef.current);
    return classifyFreshness(wsConnectedRef.current, hasSnapshotRef.current, age);
  }, []);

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
    getLiveFreshness,
    wsConnected,
    pendingRearmId,
    rearmNotice,
    sendCommand,
    exportTraceJson,
  };
}
