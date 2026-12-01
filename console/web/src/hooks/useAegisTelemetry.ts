import { useCallback, useEffect, useRef, useState } from "react";
import type {
  AegisTelemetrySnapshot,
  BarrierSample,
  FeedFreshness,
  OperatorAuthorityPhase,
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
  const [authorityPhase, setAuthorityPhase] = useState<OperatorAuthorityPhase>("HELD_CONFIRMED");
  const lastPacketAtRef = useRef<number>(0);
  const lastBootRef = useRef<string>("");
  const retiredBootSessionsRef = useRef<Set<string>>(new Set());
  const lastTicksRef = useRef<number>(-1);
  const lastEventSeqRef = useRef<number>(-1);
  const lastElapsedRef = useRef<number>(-1);
  const wsConnectedRef = useRef<boolean>(false);
  const hasSnapshotRef = useRef<boolean>(false);
  const rearmTimerRef = useRef<number | null>(null);
  const authorityPhaseRef = useRef<OperatorAuthorityPhase>("HELD_CONFIRMED");
  const pendingRearmIdRef = useRef<string | null>(null);
  const rearmBaselineRef = useRef<{ bootSession: string; epoch: number; rejections: number } | null>(null);
  const disarmBaselineRef = useRef<{
    bootSession: string;
    minEpoch: number;
    allowSameEpochHeldConfirm: boolean;
  } | null>(null);
  const lastSnapshotRef = useRef<AegisTelemetrySnapshot | null>(null);
  const wsRef = useRef<WebSocket | null>(null);

  const setAuthorityPhaseSync = useCallback((next: OperatorAuthorityPhase) => {
    authorityPhaseRef.current = next;
    setAuthorityPhase(next);
  }, []);

  const clearPendingRearm = useCallback((notice: string | null) => {
    if (rearmTimerRef.current !== null) {
      window.clearTimeout(rearmTimerRef.current);
      rearmTimerRef.current = null;
    }
    pendingRearmIdRef.current = null;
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
          if (
            parsed &&
            typeof parsed === "object" &&
            typeof (parsed as { gateway_error?: unknown }).gateway_error === "string"
          ) {
            const errObj = parsed as { gateway_error: string; cmd?: unknown };
            const errCmd = typeof errObj.cmd === "string" ? errObj.cmd : null;
            if (rearmTimerRef.current !== null) {
              window.clearTimeout(rearmTimerRef.current);
              rearmTimerRef.current = null;
            }
            pendingRearmIdRef.current = null;
            rearmBaselineRef.current = null;
            setPendingRearmId(null);
            if (
              errCmd === "disarm" ||
              errCmd === "rearm" ||
              authorityPhaseRef.current === "REARM_PENDING" ||
              authorityPhaseRef.current === "DISARM_PENDING" ||
              authorityPhaseRef.current === "ACTIVE_CONFIRMED"
            ) {
              const curBoot = lastBootRef.current || "";
              const curEpoch = lastSnapshotRef.current?.authority_epoch ?? 0;
              disarmBaselineRef.current = {
                bootSession: curBoot,
                minEpoch: Math.max(disarmBaselineRef.current?.minEpoch ?? 0, curEpoch),
                allowSameEpochHeldConfirm: false,
              };
              setAuthorityPhaseSync("AUTHORITY_UNCONFIRMED");
              setRearmNotice(
                `Gateway rejected ${errCmd ?? "command"} (${errObj.gateway_error}). Authority state unconfirmed.`
              );
            } else {
              setRearmNotice(`Gateway rejected command (${errObj.gateway_error}).`);
            }
            return;
          }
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

          const prevBoot = lastBootRef.current;
          const isNewBoot = Boolean(prevBoot && prevBoot !== data.boot_session);
          if (isNewBoot) {
            retiredBootSessionsRef.current.add(prevBoot);
            setTrail([]);
            setHistory([]);
          }
          lastBootRef.current = data.boot_session;
          lastTicksRef.current = data.total_control_ticks;
          lastEventSeqRef.current = data.event_seq;
          lastElapsedRef.current = data.elapsed_ms;
          hasSnapshotRef.current = true;
          lastSnapshotRef.current = data;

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

          const isHeldConfirmed =
            data.motion_mode === "MOTION_INHIBITED" &&
            data.applied_laser_mw === 0 &&
            data.actuator_output_confirmed === true;
          const isActiveTelemetry =
            data.motion_mode === "MOTION_ALLOWED" || data.motion_mode === "MOTION_LIMITED";

          if (isNewBoot) {
            if (rearmTimerRef.current !== null) {
              window.clearTimeout(rearmTimerRef.current);
              rearmTimerRef.current = null;
            }
            pendingRearmIdRef.current = null;
            rearmBaselineRef.current = null;
            disarmBaselineRef.current = null;
            setPendingRearmId(null);
            if (isHeldConfirmed) {
              setRearmNotice(null);
              setAuthorityPhaseSync("HELD_CONFIRMED");
            } else if (isActiveTelemetry) {
              setRearmNotice(null);
              setAuthorityPhaseSync("ACTIVE_CONFIRMED");
            } else {
              disarmBaselineRef.current = {
                bootSession: data.boot_session,
                minEpoch: data.authority_epoch,
                allowSameEpochHeldConfirm: true,
              };
              setRearmNotice("Target rebooted without confirmed output hold");
              setAuthorityPhaseSync("AUTHORITY_UNCONFIRMED");
            }
          } else {
            const phase = authorityPhaseRef.current;
            if (phase === "REARM_PENDING") {
              const pendingId = pendingRearmIdRef.current;
              const base = rearmBaselineRef.current;
              const matchedReceipt = Boolean(pendingId && data.receipt?.request_id === pendingId);
              const rejectedDelta = Boolean(base && (data.rearm_rejections_count ?? 0) > base.rejections);
              const epochAdvanced = Boolean(base && data.authority_epoch > base.epoch);

              if (matchedReceipt || epochAdvanced) {
                if (rearmTimerRef.current !== null) {
                  window.clearTimeout(rearmTimerRef.current);
                  rearmTimerRef.current = null;
                }
                pendingRearmIdRef.current = null;
                rearmBaselineRef.current = null;
                setPendingRearmId(null);
                if (isActiveTelemetry) {
                  setRearmNotice(null);
                  setAuthorityPhaseSync("ACTIVE_CONFIRMED");
                } else if (isHeldConfirmed) {
                  setRearmNotice(data.rearm_block_reason || (matchedReceipt ? "Re-arm did not activate authority" : null));
                  setAuthorityPhaseSync("HELD_CONFIRMED");
                } else {
                  disarmBaselineRef.current = {
                    bootSession: data.boot_session,
                    minEpoch: data.authority_epoch,
                    allowSameEpochHeldConfirm: true,
                  };
                  setRearmNotice("Re-arm acknowledged without confirmed active or held output");
                  setAuthorityPhaseSync("AUTHORITY_UNCONFIRMED");
                }
              } else if (rejectedDelta) {
                if (rearmTimerRef.current !== null) {
                  window.clearTimeout(rearmTimerRef.current);
                  rearmTimerRef.current = null;
                }
                pendingRearmIdRef.current = null;
                rearmBaselineRef.current = null;
                setPendingRearmId(null);
                setRearmNotice(data.rearm_block_reason || "Re-arm rejected by arbiter");
                if (isHeldConfirmed) {
                  setAuthorityPhaseSync("HELD_CONFIRMED");
                } else {
                  disarmBaselineRef.current = {
                    bootSession: data.boot_session,
                    minEpoch: data.authority_epoch,
                    allowSameEpochHeldConfirm: true,
                  };
                  setAuthorityPhaseSync("AUTHORITY_UNCONFIRMED");
                }
              }
            } else if (phase === "DISARM_PENDING") {
              const base = disarmBaselineRef.current;
              const epochFresh = !base || base.bootSession !== data.boot_session || data.authority_epoch > base.minEpoch;
              if (isHeldConfirmed && epochFresh) {
                disarmBaselineRef.current = null;
                setRearmNotice(null);
                setAuthorityPhaseSync("HELD_CONFIRMED");
              }
            } else if (phase === "AUTHORITY_UNCONFIRMED") {
              const base = disarmBaselineRef.current;
              const epochFresh = Boolean(
                base && (base.bootSession !== data.boot_session || data.authority_epoch > base.minEpoch)
              );
              if (isHeldConfirmed && (epochFresh || Boolean(base?.allowSameEpochHeldConfirm))) {
                disarmBaselineRef.current = null;
                setRearmNotice(null);
                setAuthorityPhaseSync("HELD_CONFIRMED");
              } else if (isActiveTelemetry && epochFresh) {
                disarmBaselineRef.current = null;
                setRearmNotice(null);
                setAuthorityPhaseSync("ACTIVE_CONFIRMED");
              }
            } else if (phase === "HELD_CONFIRMED") {
              if (isActiveTelemetry) {
                setRearmNotice(null);
                setAuthorityPhaseSync("ACTIVE_CONFIRMED");
              } else if (!isHeldConfirmed) {
                disarmBaselineRef.current = {
                  bootSession: data.boot_session,
                  minEpoch: data.authority_epoch,
                  allowSameEpochHeldConfirm: true,
                };
                setAuthorityPhaseSync("AUTHORITY_UNCONFIRMED");
              }
            } else if (phase === "ACTIVE_CONFIRMED") {
              if (isHeldConfirmed) {
                setRearmNotice(null);
                setAuthorityPhaseSync("HELD_CONFIRMED");
              } else if (data.motion_mode === "MOTION_INHIBITED") {
                disarmBaselineRef.current = {
                  bootSession: data.boot_session,
                  minEpoch: data.authority_epoch,
                  allowSameEpochHeldConfirm: true,
                };
                setRearmNotice("Arbiter inhibited without confirmed actuator hold");
                setAuthorityPhaseSync("AUTHORITY_UNCONFIRMED");
              }
            }
          }
        } catch {
          /* ignore malformed line */
        }
      };

      ws.onclose = () => {
        if (!alive) return;
        wsConnectedRef.current = false;
        setWsConnected(false);
        const phase = authorityPhaseRef.current;
        if (phase === "DISARM_PENDING") {
          if (rearmTimerRef.current !== null) {
            window.clearTimeout(rearmTimerRef.current);
            rearmTimerRef.current = null;
          }
          pendingRearmIdRef.current = null;
          rearmBaselineRef.current = null;
          setPendingRearmId(null);
          setRearmNotice("WebSocket closed while disarm pending; retry stays armed.");
        } else if (phase === "REARM_PENDING" || phase === "ACTIVE_CONFIRMED" || phase === "AUTHORITY_UNCONFIRMED") {
          if (rearmTimerRef.current !== null) {
            window.clearTimeout(rearmTimerRef.current);
            rearmTimerRef.current = null;
          }
          pendingRearmIdRef.current = null;
          rearmBaselineRef.current = null;
          setPendingRearmId(null);
          const curBoot = lastBootRef.current || "";
          const curEpoch = lastSnapshotRef.current?.authority_epoch ?? 0;
          disarmBaselineRef.current = {
            bootSession: curBoot,
            minEpoch: Math.max(disarmBaselineRef.current?.minEpoch ?? 0, curEpoch),
            allowSameEpochHeldConfirm: false,
          };
          setAuthorityPhaseSync("AUTHORITY_UNCONFIRMED");
          setRearmNotice("WebSocket disconnected; authority state unconfirmed. Disarm stays active.");
        }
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
          clearPendingRearm(null);
          pendingRearmIdRef.current = payload.request_id;
          rearmBaselineRef.current = lastSnapshotRef.current
            ? {
                bootSession: lastSnapshotRef.current.boot_session,
                epoch: lastSnapshotRef.current.authority_epoch,
                rejections: lastSnapshotRef.current.rearm_rejections_count ?? 0,
              }
            : null;
          setPendingRearmId(payload.request_id);
          setAuthorityPhaseSync("REARM_PENDING");
          rearmTimerRef.current = window.setTimeout(() => {
            rearmTimerRef.current = null;
            pendingRearmIdRef.current = null;
            rearmBaselineRef.current = null;
            setPendingRearmId(null);
            const curBoot = lastBootRef.current || "";
            const curEpoch = lastSnapshotRef.current?.authority_epoch ?? 0;
            disarmBaselineRef.current = {
              bootSession: curBoot,
              minEpoch: Math.max(disarmBaselineRef.current?.minEpoch ?? 0, curEpoch),
              allowSameEpochHeldConfirm: false,
            };
            setRearmNotice("Re-arm receipt timed out (authority state unconfirmed)");
            setAuthorityPhaseSync("AUTHORITY_UNCONFIRMED");
          }, REARM_TIMEOUT_MS);
        } else if (payload.cmd === "disarm") {
          clearPendingRearm(null);
          rearmBaselineRef.current = null;
          const curBoot = lastBootRef.current || "";
          const curEpoch = lastSnapshotRef.current?.authority_epoch ?? 0;
          disarmBaselineRef.current = {
            bootSession: curBoot,
            minEpoch: curEpoch,
            allowSameEpochHeldConfirm: false,
          };
          setAuthorityPhaseSync("DISARM_PENDING");
        } else if (payload.cmd === "reset_demo") {
          clearPendingRearm(null);
          rearmBaselineRef.current = null;
        }
        ws.send(JSON.stringify(payload));
        return true;
      }
      if (payload.cmd === "disarm" || payload.cmd === "rearm") {
        clearPendingRearm("WebSocket closed before command dispatch (authority state unconfirmed)");
        rearmBaselineRef.current = null;
        const curBoot = lastBootRef.current || "";
        const curEpoch = lastSnapshotRef.current?.authority_epoch ?? 0;
        disarmBaselineRef.current = {
          bootSession: curBoot,
          minEpoch: Math.max(disarmBaselineRef.current?.minEpoch ?? 0, curEpoch),
          allowSameEpochHeldConfirm: false,
        };
        setAuthorityPhaseSync("AUTHORITY_UNCONFIRMED");
      }
      return false;
    },
    [clearPendingRearm, setAuthorityPhaseSync]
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
    authorityPhase,
    sendCommand,
    exportTraceJson,
  };
}
