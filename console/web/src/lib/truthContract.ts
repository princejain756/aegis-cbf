import type {
  AegisTelemetrySnapshot,
  FeedFreshness,
  OperatorAuthorityPhase,
} from "../types/telemetry";

export const FRESHNESS_FRESH_MS = 250;
export const FRESHNESS_DELAYED_MS = 1000;
export const SOURCE_CLOCK_UNCERTAINTY_MS = 60;
export const SOURCE_CLOCK_MAX_DRIFT_PPM = 1000;
export const SOURCE_CLOCK_MAX_DRIFT_BUDGET_MS = 30;
export const SYNC_CHALLENGE_RETRY_MS = 350;
export const SYNC_REFRESH_INTERVAL_MS = 15000;
export const SYNC_CHALLENGE_MAX_LIFETIME_MS = 30000;
export const REARM_TIMEOUT_MS = 3000;
export const EXPECTED_BAR0_ID = "0x010000ED";
export const EXPECTED_BAR0_LIVENESS = "0x5AA50FF0";

export type TargetSourceKind = "qnx_target" | "host_reference" | "unverified";

export interface SourceDescriptor {
  kind: TargetSourceKind;
  headerBadge: string;
  drawerLabel: string;
  isLiveQnx: boolean;
}

export interface RegisterVerification {
  observed: string;
  expected: string;
  status: "Match" | "Mismatch" | "Not sampled";
  ok: boolean;
}

export interface PendingSyncChallenge {
  nonce: string;
  sentAtRxMs: number;
}

export interface VerifiedSyncChallenge {
  nonce: string;
  sentAtRxMs: number;
  ackRxMs: number;
  targetElapsedMs: number;
  rttMs: number;
}

export interface SourceFreshnessState {
  bootSession: string;
  streamKey?: string;
  anchorOffsetMs: number | null;
  anchorRxMs: number;
  lastRxMs: number;
  lastElapsedMs: number;
  sampleCount: number;
  sourceLagMs: number;
  sourceSynced: boolean;
  challengeVerified: boolean;
  challengeStartRxMs: number | null;
  verifiedChallenge: VerifiedSyncChallenge | null;
}

export function isSyncChallengeExpired(
  state: SourceFreshnessState | null,
  nowMs: number
): boolean {
  if (!state || !state.challengeVerified || !state.verifiedChallenge) {
    return true;
  }
  return nowMs - state.verifiedChallenge.sentAtRxMs > SYNC_CHALLENGE_MAX_LIFETIME_MS;
}

export function expireChallengeFreshness(
  prev: SourceFreshnessState | null,
  nowMs: number
): SourceFreshnessState | null {
  if (!prev || !isSyncChallengeExpired(prev, nowMs)) return prev;
  const expiredAt = prev.verifiedChallenge
    ? prev.verifiedChallenge.sentAtRxMs + SYNC_CHALLENGE_MAX_LIFETIME_MS
    : (prev.challengeStartRxMs ?? nowMs);
  return {
    ...prev,
    sourceSynced: false,
    challengeVerified: false,
    challengeStartRxMs: expiredAt,
    verifiedChallenge: null,
  };
}

export function resetConnectionFreshness(
  prev: SourceFreshnessState | null,
  startRxMs: number
): SourceFreshnessState | null {
  if (!prev) return null;
  return {
    ...prev,
    sourceSynced: false,
    challengeVerified: false,
    challengeStartRxMs: startRxMs,
    verifiedChallenge: null,
  };
}

export function buildTelemetryStreamKey(
  bootSession: string,
  arbiterIncarnation?: string,
  arbiterPid?: number
): string {
  const suffix =
    arbiterIncarnation ||
    (Number.isInteger(arbiterPid) ? `pid-${arbiterPid}` : "0");
  return `${bootSession}:${suffix}`;
}

export function updateSourceFreshness(
  prev: SourceFreshnessState | null,
  bootSession: string,
  elapsedMs: number,
  rxMs: number,
  syncAck?: { nonce: string; elapsed_ms: number } | null,
  pendingChallenge?: PendingSyncChallenge | null,
  streamKey?: string
): SourceFreshnessState {
  const effectiveStreamKey = streamKey ?? bootSession;
  const isSameStream = Boolean(
    prev && (prev.streamKey ?? prev.bootSession) === effectiveStreamKey
  );
  const offsetMs = rxMs - elapsedMs;

  let anchorOffsetMs = isSameStream && prev ? prev.anchorOffsetMs : null;
  let anchorRxMs = isSameStream && prev ? prev.anchorRxMs : rxMs;
  let challengeVerified = isSameStream && prev ? prev.challengeVerified : false;
  let challengeStartRxMs = isSameStream && prev
    ? prev.challengeStartRxMs
    : (pendingChallenge?.sentAtRxMs ?? rxMs);
  let verifiedChallenge = isSameStream && prev ? prev.verifiedChallenge : null;

  if (
    challengeVerified &&
    verifiedChallenge &&
    rxMs - verifiedChallenge.sentAtRxMs > SYNC_CHALLENGE_MAX_LIFETIME_MS
  ) {
    challengeVerified = false;
    challengeStartRxMs =
      pendingChallenge?.sentAtRxMs ??
      (verifiedChallenge.sentAtRxMs + SYNC_CHALLENGE_MAX_LIFETIME_MS);
    verifiedChallenge = null;
  }

  if (
    pendingChallenge &&
    syncAck &&
    syncAck.nonce === pendingChallenge.nonce &&
    (!verifiedChallenge || verifiedChallenge.nonce !== pendingChallenge.nonce)
  ) {
    const rttMs = rxMs - pendingChallenge.sentAtRxMs;
    const ackAgeOnTargetMs = elapsedMs - syncAck.elapsed_ms;
    if (
      Number.isFinite(rttMs) &&
      rttMs >= 0 &&
      rttMs <= FRESHNESS_FRESH_MS &&
      Number.isFinite(ackAgeOnTargetMs) &&
      ackAgeOnTargetMs >= 0 &&
      ackAgeOnTargetMs <= FRESHNESS_FRESH_MS
    ) {
      if (anchorOffsetMs === null || offsetMs <= anchorOffsetMs) {
        anchorOffsetMs = offsetMs;
      } else {
        const driftAllowanceSinceAnchor = Math.min(
          SOURCE_CLOCK_MAX_DRIFT_BUDGET_MS,
          (Math.max(0, rxMs - anchorRxMs) * SOURCE_CLOCK_MAX_DRIFT_PPM) / 1_000_000
        );
        anchorOffsetMs = Math.min(offsetMs, anchorOffsetMs + driftAllowanceSinceAnchor);
      }
      anchorRxMs = rxMs;
      challengeVerified = true;
      challengeStartRxMs = null;
      verifiedChallenge = {
        nonce: pendingChallenge.nonce,
        sentAtRxMs: pendingChallenge.sentAtRxMs,
        ackRxMs: rxMs,
        targetElapsedMs: syncAck.elapsed_ms,
        rttMs: Math.round(rttMs),
      };
    }
  }

  let rawLagMs = 0;
  if (challengeVerified) {
    if (anchorOffsetMs === null || offsetMs <= anchorOffsetMs) {
      anchorOffsetMs = offsetMs;
      anchorRxMs = rxMs;
      rawLagMs = 0;
    } else {
      rawLagMs = offsetMs - anchorOffsetMs;
    }
  } else if (anchorOffsetMs !== null) {
    rawLagMs = Math.max(0, offsetMs - anchorOffsetMs);
  }

  const anchorAgeMs = Math.max(0, rxMs - anchorRxMs);
  const driftBudgetMs = Math.min(
    SOURCE_CLOCK_MAX_DRIFT_BUDGET_MS,
    (anchorAgeMs * SOURCE_CLOCK_MAX_DRIFT_PPM) / 1_000_000
  );
  const sourceLagMs =
    anchorOffsetMs === null
      ? 0
      : Math.max(0, Math.round(rawLagMs - (SOURCE_CLOCK_UNCERTAINTY_MS + driftBudgetMs)));

  const sourceSynced = challengeVerified && sourceLagMs <= FRESHNESS_FRESH_MS;

  return {
    bootSession,
    streamKey: effectiveStreamKey,
    anchorOffsetMs,
    anchorRxMs,
    lastRxMs: rxMs,
    lastElapsedMs: elapsedMs,
    sampleCount: isSameStream && prev ? prev.sampleCount + 1 : 1,
    sourceLagMs,
    sourceSynced,
    challengeVerified,
    challengeStartRxMs,
    verifiedChallenge,
  };
}

export function computeEffectiveSampleAgeMs(
  state: SourceFreshnessState | null,
  nowMs: number
): number {
  if (!state) return 9999;
  const receiveAgeMs = Math.max(0, nowMs - state.lastRxMs);

  let projectedAnchorAgeMs = 0;
  if (state.anchorOffsetMs !== null) {
    const anchorAgeMs = Math.max(0, nowMs - state.anchorRxMs);
    const driftBudgetMs = Math.min(
      SOURCE_CLOCK_MAX_DRIFT_BUDGET_MS,
      (anchorAgeMs * SOURCE_CLOCK_MAX_DRIFT_PPM) / 1_000_000
    );
    const rawProjectedLagMs = Math.max(
      0,
      (nowMs - state.anchorOffsetMs) - state.lastElapsedMs
    );
    projectedAnchorAgeMs = Math.max(
      0,
      rawProjectedLagMs - (SOURCE_CLOCK_UNCERTAINTY_MS + driftBudgetMs)
    );
  }

  if (isSyncChallengeExpired(state, nowMs) || !state.verifiedChallenge) {
    const waitMs = state.verifiedChallenge
      ? Math.max(0, nowMs - (state.verifiedChallenge.sentAtRxMs + SYNC_CHALLENGE_MAX_LIFETIME_MS))
      : (state.challengeStartRxMs !== null ? Math.max(0, nowMs - state.challengeStartRxMs) : 0);
    return Math.round(
      Math.max(receiveAgeMs, state.sourceLagMs, projectedAnchorAgeMs, FRESHNESS_FRESH_MS + 1, waitMs)
    );
  }

  const challengeElapsedWallMs = Math.max(0, nowMs - state.verifiedChallenge.sentAtRxMs);
  const challengeDriftMs = Math.min(
    SOURCE_CLOCK_MAX_DRIFT_BUDGET_MS,
    (challengeElapsedWallMs * SOURCE_CLOCK_MAX_DRIFT_PPM) / 1_000_000
  );
  const targetAdvanceMs = Math.max(0, state.lastElapsedMs - state.verifiedChallenge.targetElapsedMs);
  const challengeUpperAgeMs = Math.max(
    0,
    challengeElapsedWallMs - targetAdvanceMs - challengeDriftMs
  );

  return Math.round(
    Math.max(receiveAgeMs, state.sourceLagMs, projectedAnchorAgeMs, challengeUpperAgeMs)
  );
}

export function classifyFreshness(
  wsConnected: boolean,
  hasSnapshot: boolean,
  sampleAgeMs: number
): FeedFreshness {
  if (!wsConnected || !hasSnapshot || !Number.isFinite(sampleAgeMs)) {
    return "unavailable";
  }
  if (sampleAgeMs <= FRESHNESS_FRESH_MS) return "fresh";
  if (sampleAgeMs < FRESHNESS_DELAYED_MS) return "delayed";
  return "unavailable";
}

export function classifySource(
  snapshot: Pick<AegisTelemetrySnapshot, "source"> | null | undefined
): SourceDescriptor {
  const src = typeof snapshot?.source === "string" ? snapshot.source.trim().toLowerCase() : "";
  if (src === "qnx_8_0_qemu_target" || src === "qnx_8_0_target") {
    return {
      kind: "qnx_target",
      headerBadge: "QNX 8.0 QEMU Target (Non-Clinical)",
      drawerLabel: "QNX 8.0 Reported",
      isLiveQnx: true,
    };
  }
  if (src === "host_c11_reference") {
    return {
      kind: "host_reference",
      headerBadge: "Host C11 Reference (Non-Clinical)",
      drawerLabel: "Host C11 Sim",
      isLiveQnx: false,
    };
  }
  return {
    kind: "unverified",
    headerBadge: src ? `Target (${src}) (Non-Clinical)` : "Target Disconnected (Non-Clinical)",
    drawerLabel: src ? `Target (${src})` : "No telemetry stream",
    isLiveQnx: false,
  };
}

function normalizeHex(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || /^not sampled$/i.test(trimmed)) return null;
  const match = /^(?:0x|0X)?([0-9a-fA-F]{1,8})$/.exec(trimmed);
  if (!match) return null;
  const parsed = Number.parseInt(match[1], 16);
  if (!Number.isFinite(parsed)) return null;
  return `0x${(parsed >>> 0).toString(16).toUpperCase().padStart(8, "0")}`;
}

export function verifyBar0Id(observedRaw: string | null | undefined): RegisterVerification {
  const normalized = normalizeHex(observedRaw);
  if (!normalized) {
    return {
      observed: "Not sampled",
      expected: EXPECTED_BAR0_ID,
      status: "Not sampled",
      ok: false,
    };
  }
  const ok = normalized === EXPECTED_BAR0_ID;
  return {
    observed: normalized,
    expected: EXPECTED_BAR0_ID,
    status: ok ? "Match" : "Mismatch",
    ok,
  };
}

export function verifyBar0Liveness(observedRaw: string | null | undefined): RegisterVerification {
  const normalized = normalizeHex(observedRaw);
  if (!normalized) {
    return {
      observed: "Not sampled",
      expected: EXPECTED_BAR0_LIVENESS,
      status: "Not sampled",
      ok: false,
    };
  }
  const ok = normalized === EXPECTED_BAR0_LIVENESS;
  return {
    observed: normalized,
    expected: EXPECTED_BAR0_LIVENESS,
    status: ok ? "Match" : "Mismatch",
    ok,
  };
}

export function resolveSessionMinH(
  snapshot: Pick<AegisTelemetrySnapshot, "min_cbf_h_mm" | "cbf_h_mm"> | null | undefined
): number {
  if (!snapshot) return Number.NaN;
  const minH = Number(snapshot.min_cbf_h_mm);
  if (Number.isFinite(minH) && minH < 50) return minH;
  const curH = Number(snapshot.cbf_h_mm);
  return Number.isFinite(curH) ? curH : Number.NaN;
}

export function formatCheckpointStatus(
  snapshot: Pick<AegisTelemetrySnapshot, "lost_encoder_steps" | "ckpt_generation" | "ckpt_crc_valid"> | null | undefined
): string {
  if (!snapshot) return "Checkpoint not sampled";
  const delta = Number.isFinite(snapshot.lost_encoder_steps)
    ? Math.trunc(snapshot.lost_encoder_steps)
    : 0;
  const gen = Number.isFinite(snapshot.ckpt_generation)
    ? Math.trunc(snapshot.ckpt_generation)
    : 0;
  const crcText = snapshot.ckpt_crc_valid ? "CRC OK" : "CRC FAIL";
  return `${delta} lost · #${gen} · ${crcText}`;
}

export function formatActiveBranch(
  snapshot: Pick<
    AegisTelemetrySnapshot,
    "active_branch" | "tip_clearance_mm" | "shaft_clearance_mm"
  > | null | undefined
): { label: string; badge: string } {
  if (!snapshot) return { label: "Not sampled", badge: "" };
  const shaftCloser =
    Number.isFinite(snapshot.shaft_clearance_mm) &&
    Number.isFinite(snapshot.tip_clearance_mm) &&
    snapshot.shaft_clearance_mm + 0.005 < snapshot.tip_clearance_mm;
  const branchText = snapshot.active_branch === 1 ? "Ext." : "Trunk";
  if (shaftCloser) {
    return {
      label: `Shaft · ${branchText}`,
      badge: snapshot.active_branch === 1 ? " · ext shaft" : " · shaft",
    };
  }
  return {
    label: snapshot.active_branch === 1 ? "Ext. carotid" : "Main trunk",
    badge: snapshot.active_branch === 1 ? " · ext" : "",
  };
}

export function formatActuatorPowerState(
  snapshot:
    | Pick<
        AegisTelemetrySnapshot,
        "applied_laser_mw" | "laser_latched_off" | "actuator_output_confirmed"
      >
    | null
    | undefined,
  freshness: FeedFreshness = "fresh"
): { badge: string; detail: string; status: "inhibited" | "unconfirmed" | "active" } {
  if (!snapshot) {
    return { badge: "Not sampled", detail: "Not sampled", status: "unconfirmed" };
  }
  if (freshness !== "fresh") {
    return {
      badge: "Output Unconfirmed",
      detail: "Telemetry stale · Output unconfirmed",
      status: "unconfirmed",
    };
  }
  if (snapshot.actuator_output_confirmed !== true) {
    const mw = Number.isFinite(snapshot.applied_laser_mw) ? Math.round(snapshot.applied_laser_mw) : 0;
    return {
      badge: "Output Unconfirmed",
      detail: mw > 0 ? `Last ${mw} mW · Output unconfirmed` : "Inhibit requested · Output unconfirmed",
      status: "unconfirmed",
    };
  }
  if (snapshot.laser_latched_off) {
    return { badge: "0 mW Latched", detail: "0 mW · Driver inhibited", status: "inhibited" };
  }
  const mw = Number.isFinite(snapshot.applied_laser_mw) ? Math.round(snapshot.applied_laser_mw) : 0;
  return { badge: `${mw} mW`, detail: `${mw} mW · Driver active`, status: "active" };
}

const VALID_MOTION_MODES = new Set([
  "MOTION_ALLOWED",
  "MOTION_LIMITED",
  "MOTION_INHIBITED",
]);

function isFiniteNum(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function isNonNegInt(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}

export function isAuthorityArmed(
  snapshot:
    | (Pick<AegisTelemetrySnapshot, "authority_epoch" | "revoked_epoch"> &
        Partial<Pick<AegisTelemetrySnapshot, "authority_label">>)
    | null
    | undefined
): boolean {
  if (!snapshot) return false;
  return (
    snapshot.authority_label === "Armed" &&
    snapshot.authority_epoch > 0 &&
    snapshot.revoked_epoch < snapshot.authority_epoch
  );
}

export function isConfirmedActiveAuthority(
  snapshot:
    | (Pick<
        AegisTelemetrySnapshot,
        | "motion_mode"
        | "driver_online"
        | "actuator_output_confirmed"
        | "infeasible_hold"
        | "authority_epoch"
        | "revoked_epoch"
      > &
        Partial<Pick<AegisTelemetrySnapshot, "authority_label" | "laser_latched_off" | "applied_laser_mw">>)
    | null
    | undefined
): boolean {
  if (!snapshot) return false;
  if (snapshot.authority_label !== undefined && snapshot.authority_label !== "Armed") {
    return false;
  }
  if (
    snapshot.driver_online !== true ||
    snapshot.actuator_output_confirmed !== true ||
    snapshot.authority_epoch <= 0 ||
    snapshot.revoked_epoch >= snapshot.authority_epoch
  ) {
    return false;
  }
  if (
    (snapshot.motion_mode === "MOTION_ALLOWED" ||
      snapshot.motion_mode === "MOTION_LIMITED") &&
    snapshot.infeasible_hold !== true
  ) {
    return true;
  }
  return Boolean(
    snapshot.authority_label === "Armed" &&
      snapshot.motion_mode === "MOTION_INHIBITED" &&
      snapshot.infeasible_hold === true &&
      snapshot.laser_latched_off === true &&
      snapshot.applied_laser_mw === 0
  );
}

export function isConfirmedHeldAuthority(
  snapshot:
    | (Pick<
        AegisTelemetrySnapshot,
        | "motion_mode"
        | "driver_online"
        | "applied_laser_mw"
        | "laser_latched_off"
        | "actuator_output_confirmed"
      > &
        Partial<Pick<AegisTelemetrySnapshot, "authority_label" | "infeasible_hold">>)
    | null
    | undefined
): boolean {
  if (!snapshot) return false;
  return (
    snapshot.motion_mode === "MOTION_INHIBITED" &&
    snapshot.authority_label !== "Armed" &&
    snapshot.infeasible_hold !== true &&
    snapshot.driver_online === true &&
    snapshot.applied_laser_mw === 0 &&
    snapshot.laser_latched_off === true &&
    snapshot.actuator_output_confirmed === true
  );
}

export interface DisarmConfirmationBaseline {
  bootSession: string;
  minEpoch: number;
  allowSameEpochHeldConfirm: boolean;
  requestId?: string;
  arbiterIncarnation?: string;
  operatorId?: string;
}

export interface DisarmConfirmationEvaluation {
  confirmed: boolean;
  kind: "causal_ack" | "boundary_restart" | "independent_hold" | "pending";
}

export function evaluateDisarmConfirmation(
  snapshot: AegisTelemetrySnapshot | null | undefined,
  baseline: DisarmConfirmationBaseline | null | undefined
): DisarmConfirmationEvaluation {
  if (!snapshot || !isConfirmedHeldAuthority(snapshot)) {
    return { confirmed: false, kind: "pending" };
  }
  if (!baseline) {
    return { confirmed: true, kind: "causal_ack" };
  }
  const bootChanged = Boolean(baseline.bootSession && snapshot.boot_session !== baseline.bootSession);
  const incChanged = Boolean(
    baseline.arbiterIncarnation &&
      snapshot.arbiter_incarnation &&
      snapshot.arbiter_incarnation !== baseline.arbiterIncarnation &&
      snapshot.authority_epoch > baseline.minEpoch
  );
  if (bootChanged || incChanged) {
    return { confirmed: true, kind: "boundary_restart" };
  }
  const epochAdvanced = snapshot.authority_epoch > baseline.minEpoch;
  if (!baseline.requestId) {
    if (epochAdvanced || baseline.allowSameEpochHeldConfirm) {
      return { confirmed: true, kind: "causal_ack" };
    }
    return { confirmed: false, kind: "pending" };
  }
  const da = snapshot.disarm_ack;
  const ackMatches = Boolean(
    da &&
      da.request_id === baseline.requestId &&
      Number.isSafeInteger(da.epoch) &&
      da.epoch > baseline.minEpoch &&
      da.epoch <= snapshot.authority_epoch &&
      (!baseline.bootSession ||
        !da.boot_session ||
        da.boot_session === baseline.bootSession) &&
      (!baseline.arbiterIncarnation ||
        !da.arbiter_incarnation ||
        da.arbiter_incarnation === baseline.arbiterIncarnation) &&
      (!baseline.operatorId || da.operator_id === baseline.operatorId)
  );
  if (ackMatches && epochAdvanced) {
    return { confirmed: true, kind: "causal_ack" };
  }
  if (epochAdvanced) {
    return { confirmed: false, kind: "independent_hold" };
  }
  return { confirmed: false, kind: "pending" };
}

function isVec3(v: unknown): v is [number, number, number] {
  return Array.isArray(v) && v.length === 3 && v.every(isFiniteNum);
}

export function isValidEventRow(raw: unknown): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const ev = raw as Record<string, unknown>;
  return (
    isNonNegInt(ev.seq) &&
    isNonNegInt(ev.elapsed_ms) &&
    typeof ev.source === "string" &&
    typeof ev.event === "string" &&
    typeof ev.outcome === "string" &&
    typeof ev.detail === "string"
  );
}

export interface CanonicalClearance {
  rawDMm: number;
  rawHMm: number;
  rawTipMm: number;
  rawShaftMm: number;
  isBreach: boolean;
  dMm: number;
  hMm: number;
  tipMm: number;
  shaftMm: number;
}

export function resolveCanonicalClearance(
  snapshot:
    | Pick<AegisTelemetrySnapshot, "signed_dist_mm" | "tip_clearance_mm" | "shaft_clearance_mm">
    | null
    | undefined
): CanonicalClearance {
  if (!snapshot) {
    return {
      rawDMm: Number.NaN,
      rawHMm: Number.NaN,
      rawTipMm: Number.NaN,
      rawShaftMm: Number.NaN,
      isBreach: false,
      dMm: Number.NaN,
      hMm: Number.NaN,
      tipMm: Number.NaN,
      shaftMm: Number.NaN,
    };
  }
  const rawTipMm = Number.isFinite(snapshot.tip_clearance_mm)
    ? snapshot.tip_clearance_mm
    : Number.NaN;
  const rawShaftMm = Number.isFinite(snapshot.shaft_clearance_mm)
    ? snapshot.shaft_clearance_mm
    : Number.NaN;
  const rawDMm = Number.isFinite(snapshot.signed_dist_mm)
    ? snapshot.signed_dist_mm
    : Number.NaN;
  const rawHMm = Number.isFinite(rawDMm) ? rawDMm - 2.0 : Number.NaN;
  const isBreach = Number.isFinite(rawHMm) && rawHMm < 0;
  return {
    rawDMm,
    rawHMm,
    rawTipMm,
    rawShaftMm,
    isBreach,
    dMm: rawDMm,
    hMm: rawHMm,
    tipMm: rawTipMm,
    shaftMm: rawShaftMm,
  };
}

export function formatMarginMm(h: number | null | undefined): string {
  if (h === null || h === undefined) return "Not sampled";
  const n = Number(h);
  if (!Number.isFinite(n)) return "Not sampled";
  if (n === 0) return "+0.00 mm";
  const absVal = Math.abs(n);
  const formatted = absVal < 0.05 ? absVal.toFixed(3) : absVal.toFixed(2);
  if (Number(formatted) === 0) {
    return n < 0 ? "<0.000 mm" : ">0.000 mm";
  }
  return `${n < 0 ? "-" : "+"}${formatted} mm`;
}

export function formatClearanceMm(d: number | null | undefined): string {
  if (d === null || d === undefined) return "Not sampled";
  const n = Number(d);
  if (!Number.isFinite(n)) return "Not sampled";
  const formatted = Math.abs(n - 2.0) < 0.05 ? n.toFixed(3) : n.toFixed(2);
  if (Number(formatted) === 2.0 && n !== 2.0) {
    return n < 2.0 ? "<2.000 mm" : ">2.000 mm";
  }
  return `${formatted} mm`;
}

export function formatViewportWitnessLabel(
  signedDistMm: number | null | undefined,
  shaftCloser: boolean
): string {
  const witnessPrefix = shaftCloser ? "Shaft d" : "Tip d";
  return `${witnessPrefix}(x): ${formatClearanceMm(signedDistMm)}`;
}

export function isTelemetryGap(
  prev: { rx_ms?: number; elapsed_ms: number },
  curr: { rx_ms?: number; elapsed_ms: number },
  gapBreakMs = 250
): boolean {
  const rxDelta =
    curr.rx_ms !== undefined && prev.rx_ms !== undefined
      ? curr.rx_ms - prev.rx_ms
      : curr.elapsed_ms - prev.elapsed_ms;
  const elapsedDelta = curr.elapsed_ms - prev.elapsed_ms;
  return rxDelta > gapBreakMs || elapsedDelta > gapBreakMs || elapsedDelta < 0;
}

export function isValidTelemetryPacket(raw: unknown): raw is AegisTelemetrySnapshot {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  if ("error" in obj || "gateway_error" in obj) return false;
  if (obj.schema !== 2) return false;
  if (typeof obj.boot_session !== "string" || obj.boot_session.length === 0) return false;
  if (
    obj.arbiter_incarnation !== undefined &&
    (typeof obj.arbiter_incarnation !== "string" ||
      !/^0x[0-9A-Fa-f]{1,16}$/.test(obj.arbiter_incarnation))
  ) {
    return false;
  }
  if (typeof obj.motion_mode !== "string" || !VALID_MOTION_MODES.has(obj.motion_mode)) return false;
  if (
    !isVec3(obj.tip_pos_mm) ||
    !isVec3(obj.wall_witness_mm) ||
    !isVec3(obj.intent_target_mm) ||
    !isVec3(obj.raw_vel_mm_s) ||
    !isVec3(obj.safe_vel_mm_s)
  ) {
    return false;
  }
  if (
    !isNonNegInt(obj.elapsed_ms) ||
    !isFiniteNum(obj.signed_dist_mm) ||
    !isFiniteNum(obj.tip_clearance_mm) ||
    !isFiniteNum(obj.shaft_clearance_mm) ||
    !isFiniteNum(obj.cbf_h_mm) ||
    !isFiniteNum(obj.min_cbf_h_mm) ||
    !isFiniteNum(obj.cbf_psi) ||
    !isFiniteNum(obj.carotid_radius_mm) ||
    obj.carotid_radius_mm <= 0 ||
    !isNonNegInt(obj.applied_laser_mw) ||
    !isNonNegInt(obj.authority_epoch) ||
    !isNonNegInt(obj.revoked_epoch) ||
    !isNonNegInt(obj.event_seq) ||
    !isNonNegInt(obj.total_control_ticks) ||
    !isNonNegInt(obj.lease_remaining_ms) ||
    !isNonNegInt(obj.boundary_breaches_count) ||
    !isNonNegInt(obj.cbf_projections_count) ||
    !isNonNegInt(obj.driver_recoveries_count) ||
    !isNonNegInt(obj.secpol_denials_count) ||
    !isNonNegInt(obj.rearm_rejections_count) ||
    !isNonNegInt(obj.lost_encoder_steps) ||
    !isNonNegInt(obj.last_planner_seq) ||
    !isNonNegInt(obj.last_actuated_seq) ||
    !isNonNegInt(obj.ckpt_generation)
  ) {
    return false;
  }
  if ((obj.revoked_epoch as number) > (obj.authority_epoch as number)) {
    return false;
  }
  if (
    typeof obj.driver_online !== "boolean" ||
    typeof obj.actuator_output_confirmed !== "boolean" ||
    typeof obj.laser_latched_off !== "boolean" ||
    typeof obj.rearm_eligible !== "boolean" ||
    typeof obj.cbf_active !== "boolean" ||
    typeof obj.infeasible_hold !== "boolean" ||
    typeof obj.planner_frozen !== "boolean" ||
    typeof obj.ckpt_crc_valid !== "boolean" ||
    typeof obj.edu_irq_attached !== "boolean"
  ) {
    return false;
  }
  if (
    obj.laser_latched_off === true &&
    obj.actuator_output_confirmed === true &&
    (obj.applied_laser_mw as number) > 0
  ) {
    return false;
  }
  if (obj.driver_online === false && obj.actuator_output_confirmed === true) {
    return false;
  }
  if (
    obj.motion_mode === "MOTION_INHIBITED" &&
    obj.actuator_output_confirmed === true &&
    (obj.applied_laser_mw as number) > 0
  ) {
    return false;
  }
  if (obj.motion_mode !== "MOTION_INHIBITED") {
    if (obj.driver_online !== true) return false;
    if ((obj.authority_epoch as number) === 0) return false;
    if ((obj.revoked_epoch as number) >= (obj.authority_epoch as number)) return false;
    if (obj.infeasible_hold === true) return false;
  }
  if (obj.active_branch !== undefined && obj.active_branch !== 0 && obj.active_branch !== 1) {
    return false;
  }
  if (
    obj.planner_mode !== undefined &&
    (!isNonNegInt(obj.planner_mode) || obj.planner_mode > 3)
  ) {
    return false;
  }
  if (
    (obj.arbiter_role_denials_count !== undefined && !isNonNegInt(obj.arbiter_role_denials_count)) ||
    (obj.stale_epochs_rejected !== undefined && !isNonNegInt(obj.stale_epochs_rejected)) ||
    (obj.lease_expiries_count !== undefined && !isNonNegInt(obj.lease_expiries_count)) ||
    (obj.planner_pid !== undefined && !isNonNegInt(obj.planner_pid)) ||
    (obj.arbiter_pid !== undefined && !isNonNegInt(obj.arbiter_pid)) ||
    (obj.driver_pid !== undefined && !isNonNegInt(obj.driver_pid)) ||
    (obj.prev_driver_pid !== undefined && !isNonNegInt(obj.prev_driver_pid)) ||
    (obj.edu_irq_count !== undefined && !isNonNegInt(obj.edu_irq_count)) ||
    (obj.edu_irq_raised_count !== undefined && !isNonNegInt(obj.edu_irq_raised_count)) ||
    (obj.edu_irq_handled_count !== undefined && !isNonNegInt(obj.edu_irq_handled_count)) ||
    (obj.last_actuated_frame_epoch !== undefined && !isNonNegInt(obj.last_actuated_frame_epoch)) ||
    (obj.invalid_mode_rejections !== undefined && !isNonNegInt(obj.invalid_mode_rejections)) ||
    (obj.arbiter_restarts_count !== undefined && !isNonNegInt(obj.arbiter_restarts_count)) ||
    (obj.session_witness_persisted !== undefined && typeof obj.session_witness_persisted !== "boolean")
  ) {
    return false;
  }
  if (Math.abs((obj.signed_dist_mm as number) - 2.0 - (obj.cbf_h_mm as number)) > 0.015) {
    return false;
  }
  if (!Array.isArray(obj.events) || !obj.events.every(isValidEventRow)) return false;
  if (!obj.receipt || typeof obj.receipt !== "object" || Array.isArray(obj.receipt)) return false;
  const r = obj.receipt as Record<string, unknown>;
  if (
    typeof r.request_id !== "string" ||
    !isNonNegInt(r.prev_epoch) ||
    !isNonNegInt(r.new_epoch) ||
    !isNonNegInt(r.elapsed_ms)
  ) {
    return false;
  }
  if ((r.elapsed_ms as number) > (obj.elapsed_ms as number)) {
    return false;
  }
  if ((r.new_epoch as number) > (obj.authority_epoch as number)) {
    return false;
  }
  if ((r.new_epoch as number) > 0 && (r.prev_epoch as number) >= (r.new_epoch as number)) {
    return false;
  }
  if ((r.new_epoch as number) === 0 && ((r.prev_epoch as number) !== 0 || r.request_id.length > 0)) {
    return false;
  }
  if (obj.sync !== undefined) {
    if (!obj.sync || typeof obj.sync !== "object" || Array.isArray(obj.sync)) {
      return false;
    }
    const sy = obj.sync as Record<string, unknown>;
    if (
      typeof sy.nonce !== "string" ||
      sy.nonce.length > 32 ||
      (sy.nonce.length > 0 && !/^[A-Za-z0-9_-]{1,32}$/.test(sy.nonce)) ||
      !isNonNegInt(sy.elapsed_ms) ||
      (sy.elapsed_ms as number) > (obj.elapsed_ms as number)
    ) {
      return false;
    }
    if (sy.nonce.length === 0 && (sy.elapsed_ms as number) !== 0) {
      return false;
    }
  }
  if (obj.disarm_ack !== undefined) {
    if (!obj.disarm_ack || typeof obj.disarm_ack !== "object" || Array.isArray(obj.disarm_ack)) {
      return false;
    }
    const da = obj.disarm_ack as Record<string, unknown>;
    if (
      typeof da.request_id !== "string" ||
      !isNonNegInt(da.epoch) ||
      !isNonNegInt(da.elapsed_ms) ||
      typeof da.operator_id !== "string"
    ) {
      return false;
    }
    if ((da.elapsed_ms as number) > (obj.elapsed_ms as number)) {
      return false;
    }
    if ((da.epoch as number) > (obj.authority_epoch as number)) {
      return false;
    }
    if (da.boot_session !== undefined) {
      if (typeof da.boot_session !== "string") return false;
      if (da.request_id.length > 0 && da.boot_session !== "0x0" && da.boot_session !== obj.boot_session) {
        return false;
      }
    }
    if (da.arbiter_incarnation !== undefined) {
      if (typeof da.arbiter_incarnation !== "string") return false;
      if (
        da.request_id.length > 0 &&
        da.arbiter_incarnation !== "0x0" &&
        typeof obj.arbiter_incarnation === "string" &&
        da.arbiter_incarnation !== obj.arbiter_incarnation
      ) {
        return false;
      }
    }
  }
  return true;
}

export function shouldAcceptBootSession(
  currentSession: string | null,
  retiredSessions: ReadonlySet<string>,
  incomingSession: string
): boolean {
  if (!incomingSession || typeof incomingSession !== "string") return false;
  if (incomingSession === currentSession) return true;
  return !retiredSessions.has(incomingSession);
}

export function formatViewportStatus(
  snapshot:
    | (Pick<
        AegisTelemetrySnapshot,
        "driver_online" | "motion_mode" | "actuator_output_confirmed" | "authority_epoch" | "revoked_epoch"
      > &
        Partial<Pick<AegisTelemetrySnapshot, "authority_label" | "infeasible_hold">>)
    | null
    | undefined,
  freshness: FeedFreshness,
  authorityPhase?: OperatorAuthorityPhase
): string {
  if (!snapshot) return "Not sampled";
  if (freshness === "unavailable") return "State unconfirmed";
  if (freshness === "delayed") return "Telemetry delayed";
  if (authorityPhase === "AUTHORITY_UNCONFIRMED") return "Authority unconfirmed";
  if (authorityPhase === "REARM_PENDING") return "Re-arm pending";
  if (authorityPhase === "DISARM_PENDING") return "Disarm pending";
  if (!snapshot.driver_online) return "Driver offline";
  if (snapshot.motion_mode === "MOTION_INHIBITED") {
    return isAuthorityArmed(snapshot) ? "Armed · CBF hold (0 mW)" : "Hold active";
  }
  if (snapshot.actuator_output_confirmed !== true) return "Output unconfirmed";
  return "Live 30 Hz";
}

export function formatHeaderEpoch(
  snapshot:
    | (Pick<AegisTelemetrySnapshot, "motion_mode" | "revoked_epoch" | "authority_epoch"> &
        Partial<Pick<AegisTelemetrySnapshot, "authority_label" | "infeasible_hold">>)
    | null
    | undefined,
  freshness: FeedFreshness,
  authorityPhase?: OperatorAuthorityPhase
): string {
  if (!snapshot) return "EPOCH NOT SAMPLED";
  if (freshness !== "fresh") return "EPOCH UNCONFIRMED";
  const authEpoch = snapshot.authority_epoch ?? 0;
  if (authorityPhase === "AUTHORITY_UNCONFIRMED") {
    return `E${authEpoch} UNCONFIRMED`;
  }
  if (authorityPhase === "REARM_PENDING") {
    return `E${authEpoch} RE-ARM PENDING`;
  }
  if (authorityPhase === "DISARM_PENDING") {
    return `E${authEpoch} DISARM PENDING`;
  }
  if (snapshot.motion_mode === "MOTION_INHIBITED") {
    if (isAuthorityArmed(snapshot)) {
      return `EPOCH ${authEpoch} ARMED (CBF HOLD)`;
    }
    return snapshot.revoked_epoch > 0
      ? `E${authEpoch} HELD · E${snapshot.revoked_epoch} REVOKED`
      : `E${authEpoch} HELD`;
  }
  return `EPOCH ${authEpoch} ACTIVE`;
}

export interface AuthorityPresentation {
  isUnresolved: boolean;
  isStaleAuthority: boolean;
  showDisarm: boolean;
  disarmLabel: string;
  headerEpochText: string;
  headerBadgeTone: "muted" | "amber" | "fault" | "verified";
  motionHeadline: string;
  stageMotionLabel: "Unconfirmed" | "Inhibited" | "Limited" | "Allowed";
  ackText: string;
  ackSubline: string;
  ackTone: "muted" | "amber" | "fault" | "verified";
  cmdLabel: string;
  cmdLatchedOff: boolean;
  readinessLabel: string;
  tone: "fault" | "amber" | "verified";
  canRearm: boolean;
  canParkSafe: boolean;
  parkLabel: "Park safe" | "Park locked" | "Park held";
  viewportStatusText: string;
  canDragTarget: boolean;
  viewportTargetLabel: string;
  viewportMotionHeld: boolean;
  drawerActiveEpochText: string;
  drawerEpochChainHeading: string;
  drawerCauseHeading: string;
}

export function resolveAuthorityPresentation(params: {
  snapshot: AegisTelemetrySnapshot | null;
  freshness: FeedFreshness;
  authorityPhase: OperatorAuthorityPhase;
}): AuthorityPresentation {
  const { snapshot, freshness } = params;
  const authorityPhase: OperatorAuthorityPhase =
    params.authorityPhase === "ACTIVE_CONFIRMED" &&
    snapshot &&
    !isConfirmedActiveAuthority(snapshot)
      ? "AUTHORITY_UNCONFIRMED"
      : params.authorityPhase === "HELD_CONFIRMED" &&
          snapshot &&
          !isConfirmedHeldAuthority(snapshot)
        ? "AUTHORITY_UNCONFIRMED"
        : params.authorityPhase;
  const isUnresolved =
    authorityPhase === "REARM_PENDING" ||
    authorityPhase === "DISARM_PENDING" ||
    authorityPhase === "AUTHORITY_UNCONFIRMED";
  const isStaleAuthority = Boolean(snapshot) && freshness !== "fresh";
  const armed = isAuthorityArmed(snapshot);
  const armedInhibited = Boolean(armed && snapshot?.motion_mode === "MOTION_INHIBITED");
  const headerEpochText = formatHeaderEpoch(snapshot, freshness, authorityPhase);

  const headerBadgeTone: AuthorityPresentation["headerBadgeTone"] =
    freshness !== "fresh" || !snapshot
      ? "muted"
      : isUnresolved || armedInhibited
        ? "amber"
        : authorityPhase === "HELD_CONFIRMED" || snapshot.motion_mode === "MOTION_INHIBITED"
          ? "fault"
          : "verified";

  const motionHeadline =
    freshness === "unavailable" || !snapshot
      ? "Telemetry offline"
      : freshness === "delayed"
        ? "Telemetry stale"
        : authorityPhase === "AUTHORITY_UNCONFIRMED"
          ? "Authority unconfirmed"
          : authorityPhase === "REARM_PENDING"
            ? "Re-arm pending"
            : authorityPhase === "DISARM_PENDING"
              ? "Disarm pending"
              : armedInhibited
                ? "Armed: CBF hold"
                : snapshot.motion_mode === "MOTION_INHIBITED"
                  ? "Motion inhibited"
                  : snapshot.motion_mode === "MOTION_LIMITED"
                    ? "Motion limited"
                    : "Motion allowed";

  const stageMotionLabel: AuthorityPresentation["stageMotionLabel"] =
    freshness !== "fresh" || !snapshot || isUnresolved
      ? "Unconfirmed"
      : snapshot.motion_mode === "MOTION_INHIBITED"
        ? "Inhibited"
        : snapshot.motion_mode === "MOTION_LIMITED"
          ? "Limited"
          : "Allowed";

  const authEpoch = snapshot?.authority_epoch ?? 0;
  const lastModeWord =
    snapshot?.motion_mode === "MOTION_INHIBITED" && !isAuthorityArmed(snapshot) ? "held" : "active";

  const ackText = !snapshot
    ? "Not sampled"
    : freshness !== "fresh"
      ? "Unconfirmed"
      : authorityPhase === "AUTHORITY_UNCONFIRMED"
        ? "Unconfirmed"
        : authorityPhase === "REARM_PENDING"
          ? "Re-arm pending"
          : authorityPhase === "DISARM_PENDING"
            ? "Disarm pending"
            : armed || snapshot.motion_mode !== "MOTION_INHIBITED"
              ? `Epoch ${authEpoch}`
              : `E${authEpoch} held`;

  const ackSubline = !snapshot
    ? "Awaiting feed"
    : freshness !== "fresh"
      ? "Feed stale"
      : authorityPhase === "AUTHORITY_UNCONFIRMED"
        ? `Last: E${authEpoch} ${lastModeWord}`
        : authorityPhase === "REARM_PENDING"
          ? `Last: E${authEpoch} held`
          : authorityPhase === "DISARM_PENDING"
            ? `Last: E${authEpoch} ${lastModeWord}`
            : armedInhibited
              ? "CBF infeasible hold (0 mW)"
              : snapshot.motion_mode === "MOTION_INHIBITED"
                ? snapshot.revoked_epoch > 0
                  ? `E${snapshot.revoked_epoch} revoked`
                  : "Ready to arm"
                : snapshot.receipt?.request_id
                  ? "Grant active"
                  : "Arbiter live";

  const ackTone: AuthorityPresentation["ackTone"] =
    !snapshot || freshness !== "fresh"
      ? "muted"
      : isUnresolved || armedInhibited
        ? "amber"
        : snapshot.motion_mode === "MOTION_INHIBITED"
          ? "fault"
          : "verified";

  const cmdLatchedOff =
    !snapshot ||
    freshness !== "fresh" ||
    isUnresolved ||
    snapshot.laser_latched_off ||
    snapshot.motion_mode === "MOTION_INHIBITED";
  const cmdLabel = !snapshot
    ? "Not sampled"
    : freshness !== "fresh" || isUnresolved
      ? "Unconfirmed"
      : cmdLatchedOff
        ? "Off latched"
        : `${Math.round(snapshot.applied_laser_mw)} mW active`;

  const canRearm =
    freshness === "fresh" &&
    !!snapshot &&
    !armed &&
    snapshot.infeasible_hold !== true &&
    snapshot.motion_mode === "MOTION_INHIBITED" &&
    snapshot.rearm_eligible &&
    authorityPhase === "HELD_CONFIRMED";

  const showDisarm = !snapshot
    ? isUnresolved
    : armed || snapshot.motion_mode !== "MOTION_INHIBITED" || isUnresolved || freshness !== "fresh";

  const disarmLabel =
    authorityPhase === "DISARM_PENDING"
      ? "Disarm pending (retry)"
      : authorityPhase === "AUTHORITY_UNCONFIRMED"
        ? "Disarm (state unconfirmed)"
        : authorityPhase === "REARM_PENDING"
          ? "Disarm / Cancel re-arm"
          : freshness !== "fresh" && snapshot
            ? "Disarm (telemetry stale)"
            : "Disarm stage & laser";

  const canParkSafe =
    freshness === "fresh" &&
    !!snapshot &&
    authorityPhase === "ACTIVE_CONFIRMED" &&
    snapshot.motion_mode !== "MOTION_INHIBITED";

  const parkLabel: AuthorityPresentation["parkLabel"] = canParkSafe
    ? "Park safe"
    : isUnresolved || isStaleAuthority
      ? "Park locked"
      : armedInhibited
        ? "Park locked"
        : "Park held";

  const readinessLabel =
    authorityPhase === "AUTHORITY_UNCONFIRMED"
      ? "Awaiting confirmation"
      : authorityPhase === "REARM_PENDING"
        ? "Re-arm pending"
        : authorityPhase === "DISARM_PENDING"
          ? "Disarm pending"
          : freshness !== "fresh" && snapshot
            ? snapshot.motion_mode === "MOTION_INHIBITED" && !armed
              ? "Last hold stale"
              : "Telemetry stale"
            : armedInhibited
              ? "Armed (CBF hold)"
              : authorityPhase === "HELD_CONFIRMED" && snapshot
                ? canRearm
                  ? "Ready to re-arm"
                  : "Re-arm blocked"
                : "Subsystem health";

  const tone: AuthorityPresentation["tone"] =
    freshness === "unavailable" ||
    !snapshot ||
    authorityPhase === "HELD_CONFIRMED" ||
    !snapshot.driver_online
      ? "fault"
      : freshness === "delayed" ||
          isUnresolved ||
          armedInhibited ||
          snapshot.motion_mode === "MOTION_LIMITED" ||
          snapshot.actuator_output_confirmed !== true
        ? "amber"
        : "verified";

  const viewportStatusText = formatViewportStatus(snapshot, freshness, authorityPhase);
  const canDragTarget =
    freshness === "fresh" &&
    !!snapshot &&
    authorityPhase === "ACTIVE_CONFIRMED" &&
    (snapshot.motion_mode !== "MOTION_INHIBITED" || armedInhibited) &&
    !snapshot.planner_frozen;
  const viewportTargetLabel = !snapshot
    ? "Target (not sampled)"
    : freshness !== "fresh"
      ? "Target (telemetry stale)"
      : authorityPhase === "AUTHORITY_UNCONFIRMED"
        ? "Target (unconfirmed)"
        : authorityPhase === "REARM_PENDING" || authorityPhase === "DISARM_PENDING"
          ? "Target (pending)"
          : armedInhibited
            ? "AI target (CBF hold)"
            : snapshot.motion_mode === "MOTION_INHIBITED" || snapshot.planner_frozen
              ? "Planner target (held)"
              : "AI target (drag)";
  const viewportMotionHeld =
    !snapshot ||
    freshness !== "fresh" ||
    isUnresolved ||
    snapshot.motion_mode === "MOTION_INHIBITED";

  const drawerActiveEpochText = !snapshot
    ? "Not sampled"
    : freshness !== "fresh"
      ? `Unconfirmed (last: E${authEpoch} ${lastModeWord})`
      : authorityPhase === "AUTHORITY_UNCONFIRMED"
        ? `Unconfirmed (last: E${authEpoch} ${lastModeWord})`
        : authorityPhase === "REARM_PENDING"
          ? `Re-arm pending (last: E${authEpoch} held)`
          : authorityPhase === "DISARM_PENDING"
            ? `Disarm pending (last: E${authEpoch} ${lastModeWord})`
            : armed || snapshot.motion_mode !== "MOTION_INHIBITED"
              ? armedInhibited
                ? `Epoch ${authEpoch} (CBF hold)`
                : `Epoch ${authEpoch}`
              : "None (Held)";
  const drawerEpochChainHeading =
    freshness !== "fresh" || isUnresolved ? "Last observed epoch chain" : "Epoch chain";
  const drawerCauseHeading =
    freshness === "fresh" && !isUnresolved && snapshot?.motion_mode === "MOTION_INHIBITED"
      ? armedInhibited
        ? "CAUSE OF CBF HOLD"
        : "CAUSE OF INHIBIT"
      : "LAST OBSERVED CAUSE";

  return {
    isUnresolved,
    isStaleAuthority,
    showDisarm,
    disarmLabel,
    headerEpochText,
    headerBadgeTone,
    motionHeadline,
    stageMotionLabel,
    ackText,
    ackSubline,
    ackTone,
    cmdLabel,
    cmdLatchedOff,
    readinessLabel,
    tone,
    canRearm,
    canParkSafe,
    parkLabel,
    viewportStatusText,
    canDragTarget,
    viewportTargetLabel,
    viewportMotionHeld,
    drawerActiveEpochText,
    drawerEpochChainHeading,
    drawerCauseHeading,
  };
}

export interface ScopedVerificationMilestones {
  bootSession: string | null;
  armed: boolean;
  cbfFiltered: boolean;
  faultInjected: boolean;
  recoveredZeroLoss: boolean;
  secpolDenied: boolean;
}

export const EMPTY_VERIFICATION_MILESTONES: ScopedVerificationMilestones = {
  bootSession: null,
  armed: false,
  cbfFiltered: false,
  faultInjected: false,
  recoveredZeroLoss: false,
  secpolDenied: false,
};

export function accumulateVerificationMilestones(
  prev: ScopedVerificationMilestones,
  snapshot: AegisTelemetrySnapshot | null,
  freshness: FeedFreshness,
  challengeVerified: boolean
): ScopedVerificationMilestones {
  if (!snapshot) return prev;

  const isSameBoot = prev.bootSession === snapshot.boot_session;
  const base: ScopedVerificationMilestones = isSameBoot
    ? prev
    : {
        ...EMPTY_VERIFICATION_MILESTONES,
        bootSession: snapshot.boot_session,
      };

  // Unverified, delayed, or offline telemetry can reset boot scope but never credits milestones.
  if (freshness !== "fresh" || !challengeVerified) {
    return isSameBoot ? prev : base;
  }

  const next: ScopedVerificationMilestones = {
    bootSession: snapshot.boot_session,
    armed: base.armed || (snapshot.authority_epoch >= 1 && snapshot.motion_mode !== "MOTION_INHIBITED"),
    cbfFiltered: base.cbfFiltered || snapshot.cbf_projections_count > 0,
    faultInjected: base.faultInjected || snapshot.driver_recoveries_count > 0 || !snapshot.driver_online,
    recoveredZeroLoss:
      base.recoveredZeroLoss ||
      (snapshot.driver_recoveries_count > 0 &&
        snapshot.driver_online &&
        snapshot.lost_encoder_steps === 0 &&
        snapshot.ckpt_crc_valid),
    secpolDenied: base.secpolDenied || snapshot.secpol_denials_count > 0,
  };

  if (
    next.bootSession === prev.bootSession &&
    next.armed === prev.armed &&
    next.cbfFiltered === prev.cbfFiltered &&
    next.faultInjected === prev.faultInjected &&
    next.recoveredZeroLoss === prev.recoveredZeroLoss &&
    next.secpolDenied === prev.secpolDenied
  ) {
    return prev;
  }
  return next;
}
