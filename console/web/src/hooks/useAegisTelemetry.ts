import { useCallback, useEffect, useRef, useState } from "react";
import type {
  AegisTelemetrySnapshot,
  BarrierSample,
  FeedFreshness,
  OperatorAuthorityPhase,
} from "../types/telemetry";
import {
  buildTelemetryStreamKey,
  classifyFreshness,
  classifySource,
  computeEffectiveSampleAgeMs,
  evaluateDisarmConfirmation,
  expireChallengeFreshness,
  FRESHNESS_FRESH_MS,
  isAuthorityArmed,
  isConfirmedActiveAuthority,
  isConfirmedHeldAuthority,
  isSyncChallengeExpired,
  isValidTelemetryPacket,
  type PendingSyncChallenge,
  REARM_TIMEOUT_MS,
  resetConnectionFreshness,
  shouldAcceptBootSession,
  SOURCE_CLOCK_UNCERTAINTY_MS,
  type SourceFreshnessState,
  SYNC_CHALLENGE_RETRY_MS,
  SYNC_REFRESH_INTERVAL_MS,
  updateSourceFreshness,
} from "../lib/truthContract";

const WS_URL = import.meta.env.VITE_AEGIS_WS_URL || "ws://127.0.0.1:8081";
const MAX_HISTORY_SAMPLES = 300; // 10s @ 30Hz

export function useAegisTelemetry() {
  const [snapshot, setSnapshot] = useState<AegisTelemetrySnapshot | null>(null);
  const [trail, setTrail] = useState<[number, number, number][]>([]);
  const [history, setHistory] = useState<BarrierSample[]>([]);
  const [sampleAgeMs, setSampleAgeMs] = useState<number>(9999);
  const [wsConnected, setWsConnected] = useState<boolean>(false);
  const [challengeVerified, setChallengeVerified] = useState<boolean>(false);
  const [pendingRearmId, setPendingRearmId] = useState<string | null>(null);
  const [rearmNotice, setRearmNotice] = useState<string | null>(null);
  const [authorityPhase, setAuthorityPhase] = useState<OperatorAuthorityPhase>("HELD_CONFIRMED");
  const lastPacketAtRef = useRef<number>(0);
  const lastBootRef = useRef<string>("");
  const lastStreamKeyRef = useRef<string>("");
  const retiredBootSessionsRef = useRef<Set<string>>(new Set());
  const retiredStreamKeysRef = useRef<Set<string>>(new Set());
  const lastBootMaxEpochRef = useRef<number>(-1);
  const lastTicksRef = useRef<number>(-1);
  const lastEventSeqRef = useRef<number>(-1);
  const lastElapsedRef = useRef<number>(-1);
  const obsLossDisarmSentRef = useRef<boolean>(false);
  const wsConnectedRef = useRef<boolean>(false);
  const hasSnapshotRef = useRef<boolean>(false);
  const rearmTimerRef = useRef<number | null>(null);
  const authorityPhaseRef = useRef<OperatorAuthorityPhase>("HELD_CONFIRMED");
  const pendingRearmIdRef = useRef<string | null>(null);
  const pendingRearmBeginFenceRef = useRef<{
    requestId: string;
    bootSession: string;
    epoch: number;
    incarnation: string;
  } | null>(null);
  const rearmBaselineRef = useRef<{ bootSession: string; epoch: number; rejections: number } | null>(null);
  const disarmBaselineRef = useRef<{
    bootSession: string;
    minEpoch: number;
    allowSameEpochHeldConfirm: boolean;
    requestId?: string;
    arbiterIncarnation?: string;
  } | null>(null);
  const lastSnapshotRef = useRef<AegisTelemetrySnapshot | null>(null);
  const sourceFreshnessRef = useRef<SourceFreshnessState | null>(null);
  const bootFreshnessMapRef = useRef<Map<string, SourceFreshnessState>>(new Map());
  const pendingChallengeRef = useRef<PendingSyncChallenge | null>(null);
  const syncSeqRef = useRef<number>(0);
  const lastOpHeartbeatSentAtRef = useRef<number>(0);
  const readOnlyGatewayRef = useRef<boolean>(false);
  const initialSyncPendingRef = useRef<boolean>(false);
  const wsRef = useRef<WebSocket | null>(null);

  const issueSyncChallenge = useCallback((ws: WebSocket | null, nowMs: number) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    syncSeqRef.current += 1;
    let randHex = "";
    const cryptoObj = typeof window !== "undefined" ? window.crypto : undefined;
    if (cryptoObj && typeof cryptoObj.getRandomValues === "function") {
      const buf = new Uint32Array(2);
      cryptoObj.getRandomValues(buf);
      randHex = `${buf[0].toString(36)}${buf[1].toString(36)}`;
    } else {
      randHex = Math.random().toString(36).slice(2, 10) || "0";
    }
    const nonce = `sc-${syncSeqRef.current}-${randHex}`.slice(0, 32);
    pendingChallengeRef.current = { nonce, sentAtRxMs: nowMs };
    try {
      ws.send(JSON.stringify({ cmd: "sync_clock", nonce }));
    } catch {
      pendingChallengeRef.current = null;
    }
  }, []);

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
    pendingRearmBeginFenceRef.current = null;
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
          const openMs = performance.now();
          wsConnectedRef.current = true;
          readOnlyGatewayRef.current = false;
          setWsConnected(true);
          if (sourceFreshnessRef.current) {
            sourceFreshnessRef.current = {
              ...sourceFreshnessRef.current,
              challengeStartRxMs: openMs,
            };
          }
          issueSyncChallenge(ws, openMs);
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
            if (errCmd === "sync_clock") {
              pendingChallengeRef.current = null;
              return;
            }
            if (
              errCmd === "operator_heartbeat" &&
              (errObj.gateway_error === "gateway_readonly" || errObj.gateway_error === "readonly_mode")
            ) {
              readOnlyGatewayRef.current = true;
              return;
            }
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
              errCmd === "rearm_begin" ||
              authorityPhaseRef.current === "REARM_PENDING" ||
              authorityPhaseRef.current === "DISARM_PENDING" ||
              authorityPhaseRef.current === "ACTIVE_CONFIRMED"
            ) {
              const curBoot = lastBootRef.current || "";
              const curEpoch = lastSnapshotRef.current?.authority_epoch ?? 0;
              const prevBase = disarmBaselineRef.current;
              const sameBootBase = Boolean(prevBase && prevBase.bootSession === curBoot);
              disarmBaselineRef.current = {
                bootSession: curBoot,
                minEpoch: sameBootBase ? Math.max(prevBase!.minEpoch, curEpoch) : curEpoch,
                allowSameEpochHeldConfirm: false,
                requestId: sameBootBase ? prevBase?.requestId : undefined,
                arbiterIncarnation: sameBootBase
                  ? (prevBase?.arbiterIncarnation ?? lastSnapshotRef.current?.arbiter_incarnation)
                  : lastSnapshotRef.current?.arbiter_incarnation,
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
          if (!isValidTelemetryPacket(parsed)) {
            if (
              parsed &&
              typeof parsed === "object" &&
              (parsed as { schema?: unknown }).schema === 2 &&
              authorityPhaseRef.current !== "DISARM_PENDING"
            ) {
              if (rearmTimerRef.current !== null) {
                window.clearTimeout(rearmTimerRef.current);
                rearmTimerRef.current = null;
              }
              pendingRearmIdRef.current = null;
              rearmBaselineRef.current = null;
              initialSyncPendingRef.current = false;
              setPendingRearmId(null);
              const curBoot = lastBootRef.current || "";
              const curEpoch = lastSnapshotRef.current?.authority_epoch ?? 0;
              const prevBase = disarmBaselineRef.current;
              const sameBootBase = Boolean(prevBase && prevBase.bootSession === curBoot);
              disarmBaselineRef.current = {
                bootSession: curBoot,
                minEpoch: sameBootBase ? Math.max(prevBase!.minEpoch, curEpoch) : curEpoch,
                allowSameEpochHeldConfirm: false,
                requestId: sameBootBase ? prevBase?.requestId : undefined,
                arbiterIncarnation: sameBootBase
                  ? (prevBase?.arbiterIncarnation ?? lastSnapshotRef.current?.arbiter_incarnation)
                  : lastSnapshotRef.current?.arbiter_incarnation,
              };
              setRearmNotice(
                "Contradictory telemetry packet rejected; authority state unconfirmed."
              );
              setAuthorityPhaseSync("AUTHORITY_UNCONFIRMED");
            }
            return;
          }
          const data = parsed;
          const streamKey = buildTelemetryStreamKey(
            data.boot_session,
            data.arbiter_incarnation,
            data.arbiter_pid
          );
          if (
            !shouldAcceptBootSession(
              lastBootRef.current || null,
              retiredBootSessionsRef.current,
              data.boot_session
            ) ||
            retiredStreamKeysRef.current.has(streamKey)
          ) {
            return;
          }
          if (lastBootRef.current === data.boot_session) {
            if (
              lastBootMaxEpochRef.current >= 0 &&
              data.authority_epoch < lastBootMaxEpochRef.current
            ) {
              return;
            }
            if (lastStreamKeyRef.current === streamKey) {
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
          }
          const nowMs = performance.now();
          lastPacketAtRef.current = nowMs;

          const prevBoot = lastBootRef.current;
          const isNewBoot = Boolean(prevBoot && prevBoot !== data.boot_session);
          const prevStreamKey = lastStreamKeyRef.current;
          const isArbiterRestart = Boolean(
            !isNewBoot && prevStreamKey && prevStreamKey !== streamKey
          );
          const isStreamReset = isNewBoot || isArbiterRestart;

          if (isNewBoot) {
            retiredBootSessionsRef.current.add(prevBoot);
            retiredStreamKeysRef.current.clear();
            lastBootMaxEpochRef.current = -1;
            bootFreshnessMapRef.current.clear();
            setTrail([]);
            setHistory([]);
          } else if (isArbiterRestart) {
            retiredStreamKeysRef.current.add(prevStreamKey);
            bootFreshnessMapRef.current.delete(prevStreamKey);
          }
          if (isStreamReset) {
            sourceFreshnessRef.current = null;
            pendingChallengeRef.current = null;
            setChallengeVerified(false);
            issueSyncChallenge(ws, nowMs);
          }
          const prevFreshness =
            (sourceFreshnessRef.current?.streamKey ?? sourceFreshnessRef.current?.bootSession) ===
            streamKey
              ? sourceFreshnessRef.current
              : (bootFreshnessMapRef.current.get(streamKey) ?? null);
          if (
            (!prevFreshness || isSyncChallengeExpired(prevFreshness, nowMs)) &&
            !pendingChallengeRef.current
          ) {
            issueSyncChallenge(ws, nowMs);
          }
          const nextFreshness = updateSourceFreshness(
            isStreamReset ? null : prevFreshness,
            data.boot_session,
            data.elapsed_ms,
            nowMs,
            data.sync ?? null,
            pendingChallengeRef.current,
            streamKey
          );
          if (
            pendingChallengeRef.current &&
            nextFreshness.verifiedChallenge?.nonce === pendingChallengeRef.current.nonce
          ) {
            pendingChallengeRef.current = null;
          }
          sourceFreshnessRef.current = nextFreshness;
          bootFreshnessMapRef.current.set(streamKey, nextFreshness);
          const challengeIsValidNow =
            nextFreshness.challengeVerified && !isSyncChallengeExpired(nextFreshness, nowMs);
          setChallengeVerified(challengeIsValidNow);
          const effectiveAgeMs = computeEffectiveSampleAgeMs(nextFreshness, nowMs);
          setSampleAgeMs(effectiveAgeMs);
          const packetFreshness = classifyFreshness(true, true, effectiveAgeMs);
          if (packetFreshness === "fresh" && challengeIsValidNow) {
            obsLossDisarmSentRef.current = false;
          }
          lastBootRef.current = data.boot_session;
          lastStreamKeyRef.current = streamKey;
          lastBootMaxEpochRef.current = Math.max(
            lastBootMaxEpochRef.current,
            data.authority_epoch
          );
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

          const isHeldConfirmed = isConfirmedHeldAuthority(data);
          const isActiveConfirmed = isConfirmedActiveAuthority(data);

          if (packetFreshness !== "fresh") {
            if (isStreamReset) {
              if (rearmTimerRef.current !== null) {
                window.clearTimeout(rearmTimerRef.current);
                rearmTimerRef.current = null;
              }
              pendingRearmIdRef.current = null;
              rearmBaselineRef.current = null;
              setPendingRearmId(null);
              initialSyncPendingRef.current =
                !nextFreshness.challengeVerified && isActiveConfirmed;
              disarmBaselineRef.current = {
                bootSession: data.boot_session,
                minEpoch: data.authority_epoch,
                allowSameEpochHeldConfirm: true,
              };
              setRearmNotice(
                nextFreshness.challengeVerified
                  ? (isNewBoot
                      ? "Target rebooted with delayed telemetry; authority unconfirmed"
                      : "Arbiter restarted with delayed telemetry; authority unconfirmed")
                  : (isNewBoot
                      ? "Awaiting target clock challenge after reboot; authority unconfirmed"
                      : "Arbiter restarted; awaiting target clock challenge (authority unconfirmed)")
              );
              setAuthorityPhaseSync("AUTHORITY_UNCONFIRMED");
            } else if (
              authorityPhaseRef.current === "ACTIVE_CONFIRMED" ||
              authorityPhaseRef.current === "REARM_PENDING"
            ) {
              if (authorityPhaseRef.current === "REARM_PENDING") {
                if (rearmTimerRef.current !== null) {
                  window.clearTimeout(rearmTimerRef.current);
                  rearmTimerRef.current = null;
                }
                pendingRearmIdRef.current = null;
                rearmBaselineRef.current = null;
                setPendingRearmId(null);
              }
              initialSyncPendingRef.current = false;
              const prevBase = disarmBaselineRef.current;
              const sameBootBase = Boolean(prevBase && prevBase.bootSession === data.boot_session);
              const obsDisarmId = `disarm-obs-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
              disarmBaselineRef.current = {
                bootSession: data.boot_session,
                minEpoch: data.authority_epoch,
                allowSameEpochHeldConfirm: true,
                requestId: sameBootBase ? prevBase?.requestId : undefined,
                arbiterIncarnation: data.arbiter_incarnation,
              };
              if (!readOnlyGatewayRef.current && !obsLossDisarmSentRef.current && ws.readyState === WebSocket.OPEN) {
                obsLossDisarmSentRef.current = true;
                try {
                  ws.send(JSON.stringify({ cmd: "disarm", request_id: obsDisarmId }));
                } catch {
                  /* ignore transient send error */
                }
              }
              setRearmNotice("Telemetry source lag exceeded 250 ms; authority state unconfirmed.");
              setAuthorityPhaseSync("AUTHORITY_UNCONFIRMED");
            } else if (
              authorityPhaseRef.current === "HELD_CONFIRMED" &&
              (!isHeldConfirmed || !nextFreshness.challengeVerified)
            ) {
              initialSyncPendingRef.current =
                !nextFreshness.challengeVerified && isActiveConfirmed;
              disarmBaselineRef.current = {
                bootSession: data.boot_session,
                minEpoch: data.authority_epoch,
                allowSameEpochHeldConfirm: true,
              };
              setRearmNotice(
                nextFreshness.challengeVerified
                  ? "Delayed telemetry stream detected; authority state unconfirmed."
                  : "Awaiting target clock challenge; authority state unconfirmed."
              );
              setAuthorityPhaseSync("AUTHORITY_UNCONFIRMED");
            } else if (
              authorityPhaseRef.current === "AUTHORITY_UNCONFIRMED" &&
              isActiveConfirmed &&
              !nextFreshness.challengeVerified &&
              (disarmBaselineRef.current?.allowSameEpochHeldConfirm ?? true)
            ) {
              initialSyncPendingRef.current = true;
            }
          } else {
            const canPromoteInitialSync = initialSyncPendingRef.current;
            initialSyncPendingRef.current = false;

            if (isStreamReset) {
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
              } else if (isActiveConfirmed) {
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
                  if (isActiveConfirmed) {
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
                  disarmBaselineRef.current = {
                    bootSession: data.boot_session,
                    minEpoch: data.authority_epoch,
                    allowSameEpochHeldConfirm: false,
                  };
                  setRearmNotice(
                    "Uncorrelated re-arm rejection observed; authority state unconfirmed. Disarm stays active."
                  );
                  setAuthorityPhaseSync("AUTHORITY_UNCONFIRMED");
                }
              } else if (phase === "DISARM_PENDING") {
                const base = disarmBaselineRef.current;
                const evalRes = evaluateDisarmConfirmation(data, base);
                if (evalRes.confirmed) {
                  disarmBaselineRef.current = null;
                  setRearmNotice(
                    evalRes.kind === "boundary_restart"
                      ? "Target restarted into confirmed hold (prior disarm superseded)"
                      : null
                  );
                  setAuthorityPhaseSync("HELD_CONFIRMED");
                } else if (evalRes.kind === "independent_hold") {
                  setRearmNotice(
                    "Independent fault hold observed; awaiting causal disarm ack."
                  );
                }
              } else if (phase === "AUTHORITY_UNCONFIRMED") {
                const base = disarmBaselineRef.current;
                if (base?.requestId) {
                  const evalRes = evaluateDisarmConfirmation(data, base);
                  if (evalRes.confirmed) {
                    disarmBaselineRef.current = null;
                    setRearmNotice(
                      evalRes.kind === "boundary_restart"
                        ? "Target restarted into confirmed hold (prior disarm superseded)"
                        : null
                    );
                    setAuthorityPhaseSync("HELD_CONFIRMED");
                  } else if (evalRes.kind === "independent_hold") {
                    setRearmNotice(
                      "Independent fault hold observed; awaiting causal disarm ack."
                    );
                  }
                } else {
                  const epochFresh = Boolean(
                    base && (base.bootSession !== data.boot_session || data.authority_epoch > base.minEpoch)
                  );
                  if (isHeldConfirmed && (epochFresh || Boolean(base?.allowSameEpochHeldConfirm))) {
                    disarmBaselineRef.current = null;
                    setRearmNotice(null);
                    setAuthorityPhaseSync("HELD_CONFIRMED");
                  } else if (isActiveConfirmed && (epochFresh || canPromoteInitialSync)) {
                    disarmBaselineRef.current = null;
                    setRearmNotice(null);
                    setAuthorityPhaseSync("ACTIVE_CONFIRMED");
                  }
                }
              } else if (phase === "HELD_CONFIRMED") {
                if (isActiveConfirmed) {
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
                } else if (!isActiveConfirmed) {
                  disarmBaselineRef.current = {
                    bootSession: data.boot_session,
                    minEpoch: data.authority_epoch,
                    allowSameEpochHeldConfirm: true,
                  };
                  setRearmNotice(
                    data.motion_mode === "MOTION_INHIBITED"
                      ? isAuthorityArmed(data)
                        ? "Armed CBF infeasible hold without confirmed actuator latch"
                        : "Arbiter inhibited without confirmed actuator hold"
                      : "Active motion reported without confirmed actuator authority"
                  );
                  setAuthorityPhaseSync("AUTHORITY_UNCONFIRMED");
                }
              }
            }
          }
        } catch {
          /* ignore malformed line */
        }
      };

      ws.onclose = () => {
        if (!alive) return;
        const closedMs = performance.now();
        wsConnectedRef.current = false;
        const preserved = resetConnectionFreshness(sourceFreshnessRef.current, closedMs);
        sourceFreshnessRef.current = preserved;
        if (preserved) {
          bootFreshnessMapRef.current.set(
            preserved.streamKey ?? preserved.bootSession,
            preserved
          );
        }
        pendingChallengeRef.current = null;
        initialSyncPendingRef.current = false;
        setChallengeVerified(false);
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
          const prevBase = disarmBaselineRef.current;
          const sameBootBase = Boolean(prevBase && prevBase.bootSession === curBoot);
          disarmBaselineRef.current = {
            bootSession: curBoot,
            minEpoch: sameBootBase ? Math.max(prevBase!.minEpoch, curEpoch) : curEpoch,
            allowSameEpochHeldConfirm: false,
            requestId: sameBootBase ? prevBase?.requestId : undefined,
            arbiterIncarnation: sameBootBase
              ? (prevBase?.arbiterIncarnation ?? lastSnapshotRef.current?.arbiter_incarnation)
              : lastSnapshotRef.current?.arbiter_incarnation,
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
      const nowMs = performance.now();
      let sf = sourceFreshnessRef.current;
      if (sf && sf.challengeVerified && isSyncChallengeExpired(sf, nowMs)) {
        sf = expireChallengeFreshness(sf, nowMs);
        sourceFreshnessRef.current = sf;
        if (sf) {
          bootFreshnessMapRef.current.set(sf.streamKey ?? sf.bootSession, sf);
        }
        setChallengeVerified(false);
      }

      const ws = wsRef.current;
      const effectiveAgeMs =
        lastPacketAtRef.current === 0 || !sf
          ? 9999
          : computeEffectiveSampleAgeMs(sf, nowMs);
      setSampleAgeMs(effectiveAgeMs);
      const challengeExpired = isSyncChallengeExpired(sf, nowMs);
      const observationFresh =
        lastPacketAtRef.current > 0 &&
        Boolean(sf) &&
        !challengeExpired &&
        effectiveAgeMs <= FRESHNESS_FRESH_MS;

      if (!observationFresh && lastPacketAtRef.current > 0 && sf) {
        const phaseAtLoss = authorityPhaseRef.current;
        if (
          phaseAtLoss === "ACTIVE_CONFIRMED" ||
          phaseAtLoss === "REARM_PENDING" ||
          (phaseAtLoss === "HELD_CONFIRMED" && challengeExpired)
        ) {
          const hadArmedAuthority =
            phaseAtLoss === "ACTIVE_CONFIRMED" ||
            phaseAtLoss === "REARM_PENDING" ||
            Boolean(
              lastSnapshotRef.current &&
                (lastSnapshotRef.current.motion_mode !== "MOTION_INHIBITED" ||
                  isAuthorityArmed(lastSnapshotRef.current))
            );
          if (phaseAtLoss === "REARM_PENDING") {
            if (rearmTimerRef.current !== null) {
              window.clearTimeout(rearmTimerRef.current);
              rearmTimerRef.current = null;
            }
            pendingRearmIdRef.current = null;
            rearmBaselineRef.current = null;
            setPendingRearmId(null);
          }
          initialSyncPendingRef.current = false;
          const curBoot = lastBootRef.current || "";
          const curEpoch = lastSnapshotRef.current?.authority_epoch ?? 0;
          const prevBase = disarmBaselineRef.current;
          const sameBootBase = Boolean(prevBase && prevBase.bootSession === curBoot);
          const obsLossId = `disarm-stale-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
          disarmBaselineRef.current = {
            bootSession: curBoot,
            minEpoch: curEpoch,
            allowSameEpochHeldConfirm: true,
            requestId: sameBootBase ? prevBase?.requestId : undefined,
            arbiterIncarnation: lastSnapshotRef.current?.arbiter_incarnation,
          };
          setRearmNotice(
            challengeExpired
              ? "Target clock challenge expired; authority state unconfirmed."
              : "Telemetry source freshness expired; authority state unconfirmed."
          );
          setAuthorityPhaseSync("AUTHORITY_UNCONFIRMED");
          if (
            hadArmedAuthority &&
            !readOnlyGatewayRef.current &&
            wsConnectedRef.current &&
            ws &&
            ws.readyState === WebSocket.OPEN &&
            !obsLossDisarmSentRef.current
          ) {
            obsLossDisarmSentRef.current = true;
            try {
              ws.send(JSON.stringify({ cmd: "disarm", request_id: obsLossId }));
            } catch {
              /* ignore transient send error */
            }
          }
        }
      }

      if (wsConnectedRef.current && ws && ws.readyState === WebSocket.OPEN) {
        const pending = pendingChallengeRef.current;
        if (!sf || challengeExpired) {
          if (!pending || nowMs - pending.sentAtRxMs >= SYNC_CHALLENGE_RETRY_MS) {
            issueSyncChallenge(ws, nowMs);
          }
        } else if (
          sf.verifiedChallenge &&
          nowMs - sf.verifiedChallenge.sentAtRxMs >= SYNC_REFRESH_INTERVAL_MS &&
          (!pending || nowMs - pending.sentAtRxMs >= SYNC_CHALLENGE_RETRY_MS)
        ) {
          issueSyncChallenge(ws, nowMs);
        }
        const phaseNow = authorityPhaseRef.current;
        const armedLive =
          observationFresh &&
          (phaseNow === "ACTIVE_CONFIRMED" || phaseNow === "REARM_PENDING");
        if (!readOnlyGatewayRef.current && armedLive && nowMs - lastOpHeartbeatSentAtRef.current >= 400) {
          lastOpHeartbeatSentAtRef.current = nowMs;
          try {
            ws.send(JSON.stringify({ cmd: "operator_heartbeat" }));
          } catch {
            /* ignore transient send error */
          }
        }
      }
    }, 100);

    return () => {
      alive = false;
      window.clearInterval(ageTimer);
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      if (rearmTimerRef.current !== null) window.clearTimeout(rearmTimerRef.current);
      wsRef.current?.close();
    };
  }, [clearPendingRearm, issueSyncChallenge, setAuthorityPhaseSync]);

  const sendCommand = useCallback(
    (payload: Record<string, unknown>) => {
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        const wirePayload: Record<string, unknown> = { ...payload };
        const snapNow = lastSnapshotRef.current;
        const stampFence = (
          bootSession: string | undefined,
          epoch: number | undefined,
          incarnation: string | undefined
        ) => {
          if (
            wirePayload.expected_boot_session === undefined &&
            typeof bootSession === "string" &&
            /^0x[0-9A-Fa-f]{1,16}$/.test(bootSession) &&
            BigInt(bootSession) !== 0n
          ) {
            wirePayload.expected_boot_session = bootSession;
          }
          if (
            wirePayload.expected_epoch === undefined &&
            typeof epoch === "number" &&
            Number.isSafeInteger(epoch) &&
            epoch >= 0
          ) {
            wirePayload.expected_epoch = epoch;
          }
          if (
            wirePayload.expected_incarnation === undefined &&
            typeof incarnation === "string" &&
            /^0x[0-9A-Fa-f]{1,16}$/.test(incarnation) &&
            BigInt(incarnation) !== 0n
          ) {
            wirePayload.expected_incarnation = incarnation;
          }
        };

        if (payload.cmd === "rearm_begin" && typeof payload.request_id === "string") {
          if (!snapNow) {
            pendingRearmBeginFenceRef.current = null;
            return false;
          }
          stampFence(snapNow.boot_session, snapNow.authority_epoch, snapNow.arbiter_incarnation);
          if (
            typeof wirePayload.expected_boot_session !== "string" ||
            typeof wirePayload.expected_epoch !== "number" ||
            typeof wirePayload.expected_incarnation !== "string"
          ) {
            pendingRearmBeginFenceRef.current = null;
            return false;
          }
          pendingRearmBeginFenceRef.current = {
            requestId: payload.request_id,
            bootSession: wirePayload.expected_boot_session,
            epoch: wirePayload.expected_epoch,
            incarnation: wirePayload.expected_incarnation,
          };
        } else if (payload.cmd === "rearm" && typeof payload.request_id === "string") {
          const beginFence =
            pendingRearmBeginFenceRef.current?.requestId === payload.request_id
              ? pendingRearmBeginFenceRef.current
              : null;
          if (beginFence) {
            stampFence(beginFence.bootSession, beginFence.epoch, beginFence.incarnation);
          } else if (snapNow) {
            stampFence(snapNow.boot_session, snapNow.authority_epoch, snapNow.arbiter_incarnation);
          }
          if (
            typeof wirePayload.expected_boot_session !== "string" ||
            typeof wirePayload.expected_epoch !== "number" ||
            typeof wirePayload.expected_incarnation !== "string"
          ) {
            pendingRearmBeginFenceRef.current = null;
            return false;
          }
          clearPendingRearm(null);
          pendingRearmIdRef.current = payload.request_id;
          rearmBaselineRef.current = snapNow
            ? {
                bootSession: snapNow.boot_session,
                epoch: snapNow.authority_epoch,
                rejections: snapNow.rearm_rejections_count ?? 0,
              }
            : null;
          setPendingRearmId(payload.request_id);
          setAuthorityPhaseSync("REARM_PENDING");
          rearmTimerRef.current = window.setTimeout(() => {
            rearmTimerRef.current = null;
            pendingRearmIdRef.current = null;
            pendingRearmBeginFenceRef.current = null;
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
        } else if (payload.cmd === "set_target" || payload.cmd === "set_planner_mode") {
          if (!snapNow) {
            return false;
          }
          stampFence(snapNow.boot_session, snapNow.authority_epoch, snapNow.arbiter_incarnation);
          if (
            typeof wirePayload.expected_boot_session !== "string" ||
            typeof wirePayload.expected_epoch !== "number" ||
            typeof wirePayload.expected_incarnation !== "string"
          ) {
            return false;
          }
        } else if (payload.cmd === "disarm") {
          clearPendingRearm(null);
          rearmBaselineRef.current = null;
          const disarmReqId =
            typeof wirePayload.request_id === "string" && wirePayload.request_id.length > 0
              ? wirePayload.request_id
              : `disarm-ui-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
          wirePayload.request_id = disarmReqId;
          const curBoot = lastBootRef.current || "";
          const curEpoch = lastSnapshotRef.current?.authority_epoch ?? 0;
          disarmBaselineRef.current = {
            bootSession: curBoot,
            minEpoch: curEpoch,
            allowSameEpochHeldConfirm: false,
            requestId: disarmReqId,
            arbiterIncarnation: lastSnapshotRef.current?.arbiter_incarnation,
          };
          setAuthorityPhaseSync("DISARM_PENDING");
        } else if (payload.cmd === "reset_demo") {
          clearPendingRearm(null);
          rearmBaselineRef.current = null;
        }
        ws.send(JSON.stringify(wirePayload));
        return true;
      }
      if (payload.cmd === "disarm" || payload.cmd === "rearm") {
        clearPendingRearm("WebSocket closed before command dispatch (authority state unconfirmed)");
        rearmBaselineRef.current = null;
        const curBoot = lastBootRef.current || "";
        const curEpoch = lastSnapshotRef.current?.authority_epoch ?? 0;
        const prevBase = disarmBaselineRef.current;
        const sameBootBase = Boolean(prevBase && prevBase.bootSession === curBoot);
        disarmBaselineRef.current = {
          bootSession: curBoot,
          minEpoch: sameBootBase ? Math.max(prevBase!.minEpoch, curEpoch) : curEpoch,
          allowSameEpochHeldConfirm: false,
          requestId: sameBootBase ? prevBase?.requestId : undefined,
          arbiterIncarnation: sameBootBase
            ? (prevBase?.arbiterIncarnation ?? lastSnapshotRef.current?.arbiter_incarnation)
            : lastSnapshotRef.current?.arbiter_incarnation,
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
      freshness_basis: "bounded_rtt_challenge_and_anchored_source_clock",
      challenge_verified: sourceFreshnessRef.current?.challengeVerified ?? false,
      challenge_rtt_ms: sourceFreshnessRef.current?.verifiedChallenge?.rttMs ?? null,
      source_synced: sourceFreshnessRef.current?.sourceSynced ?? false,
      source_lag_ms: sourceFreshnessRef.current?.sourceLagMs ?? null,
      clock_uncertainty_ms: SOURCE_CLOCK_UNCERTAINTY_MS,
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
    const age =
      lastPacketAtRef.current === 0 || !sourceFreshnessRef.current
        ? 9999
        : computeEffectiveSampleAgeMs(sourceFreshnessRef.current, performance.now());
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
    challengeVerified,
    pendingRearmId,
    rearmNotice,
    authorityPhase,
    sendCommand,
    exportTraceJson,
  };
}
