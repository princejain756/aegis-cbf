import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  accumulateVerificationMilestones,
  classifyFreshness,
  classifySource,
  computeEffectiveSampleAgeMs,
  EMPTY_VERIFICATION_MILESTONES,
  expireChallengeFreshness,
  formatActiveBranch,
  formatActuatorPowerState,
  formatCheckpointStatus,
  formatClearanceMm,
  formatHeaderEpoch,
  formatMarginMm,
  formatViewportStatus,
  formatViewportWitnessLabel,
  isConfirmedActiveAuthority,
  isConfirmedHeldAuthority,
  isSyncChallengeExpired,
  isTelemetryGap,
  isValidEventRow,
  isValidTelemetryPacket,
  resolveAuthorityPresentation,
  resolveCanonicalClearance,
  resolveSessionMinH,
  resetConnectionFreshness,
  shouldAcceptBootSession,
  SOURCE_CLOCK_MAX_DRIFT_BUDGET_MS,
  SYNC_CHALLENGE_MAX_LIFETIME_MS,
  updateSourceFreshness,
  verifyBar0Id,
  verifyBar0Liveness,
} from "../src/lib/truthContract.ts";

test("classifySource never defaults missing or host source to live QNX", () => {
  const nullSrc = classifySource(null);
  assert.equal(nullSrc.kind, "unverified");
  assert.equal(nullSrc.isLiveQnx, false);

  const hostSrc = classifySource({ source: "host_c11_reference" });
  assert.equal(hostSrc.kind, "host_reference");
  assert.equal(hostSrc.isLiveQnx, false);
  assert.match(hostSrc.headerBadge, /Host C11 Reference/);

  const qnxSrc = classifySource({ source: "qnx_8_0_qemu_target" });
  assert.equal(qnxSrc.kind, "qnx_target");
  assert.equal(qnxSrc.isLiveQnx, true);
  assert.match(qnxSrc.headerBadge, /QNX 8\.0 QEMU Target/);
  assert.ok(qnxSrc.drawerLabel.length <= 18);
});

test("classifyFreshness enforces 250ms fresh and 1000ms delayed cutoffs", () => {
  assert.equal(classifyFreshness(false, true, 10), "unavailable");
  assert.equal(classifyFreshness(true, false, 10), "unavailable");
  assert.equal(classifyFreshness(true, true, 0), "fresh");
  assert.equal(classifyFreshness(true, true, 250), "fresh");
  assert.equal(classifyFreshness(true, true, 251), "delayed");
  assert.equal(classifyFreshness(true, true, 999), "delayed");
  assert.equal(classifyFreshness(true, true, 1000), "unavailable");
});

test("verifyBar0Id and verifyBar0Liveness reject mismatches and missing samples", () => {
  assert.equal(verifyBar0Id("0x010000ED").status, "Match");
  assert.equal(verifyBar0Id("0x10000ed").status, "Match");
  assert.equal(verifyBar0Id("0xDEADBEEF").status, "Mismatch");
  assert.equal(verifyBar0Id(undefined).status, "Not sampled");

  assert.equal(verifyBar0Liveness("0x5AA50FF0").status, "Match");
  assert.equal(verifyBar0Liveness("0x00000000").status, "Mismatch");
  assert.equal(verifyBar0Liveness("0x010000ED_BAD").status, "Not sampled");
  assert.equal(verifyBar0Liveness("0x123456789").status, "Not sampled");
  assert.equal(verifyBar0Liveness("Not sampled").status, "Not sampled");
});

test("resolveSessionMinH binds strictly to min_cbf_h_mm rather than min_clearance_mm", () => {
  const snap = { min_cbf_h_mm: 0.115, cbf_h_mm: 1.42, min_clearance_mm: 2.115 };
  assert.equal(resolveSessionMinH(snap), 0.115);

  const initSnap = { min_cbf_h_mm: 999, cbf_h_mm: 3.079 };
  assert.equal(resolveSessionMinH(initSnap), 3.079);
  assert.ok(Number.isNaN(resolveSessionMinH(null)));
});

test("formatCheckpointStatus surfaces lost steps, generation, and CRC validity", () => {
  assert.equal(
    formatCheckpointStatus({ lost_encoder_steps: 0, ckpt_generation: 100, ckpt_crc_valid: true }),
    "0 lost · #100 · CRC OK"
  );
  assert.equal(
    formatCheckpointStatus({ lost_encoder_steps: 3, ckpt_generation: 42, ckpt_crc_valid: false }),
    "3 lost · #42 · CRC FAIL"
  );
});

test("formatActiveBranch translates numeric C enum 0/1 and tip vs shaft clearance", () => {
  assert.deepEqual(
    formatActiveBranch({ active_branch: 0, tip_clearance_mm: 2.1, shaft_clearance_mm: 3.4 }),
    { label: "Main trunk", badge: "" }
  );
  assert.deepEqual(
    formatActiveBranch({ active_branch: 1, tip_clearance_mm: 3.1, shaft_clearance_mm: 1.9 }),
    { label: "Shaft · Ext.", badge: " · ext shaft" }
  );
  assert.deepEqual(formatActiveBranch(null), { label: "Not sampled", badge: "" });
});

test("formatActuatorPowerState enforces explicit confirmation and feed freshness", () => {
  assert.deepEqual(
    formatActuatorPowerState({
      applied_laser_mw: 0,
      laser_latched_off: true,
      actuator_output_confirmed: true,
    }),
    { badge: "0 mW Latched", detail: "0 mW · Driver inhibited", status: "inhibited" }
  );
  assert.deepEqual(
    formatActuatorPowerState({
      applied_laser_mw: 0,
      laser_latched_off: true,
      actuator_output_confirmed: undefined,
    }),
    {
      badge: "Output Unconfirmed",
      detail: "Inhibit requested · Output unconfirmed",
      status: "unconfirmed",
    }
  );
  assert.deepEqual(
    formatActuatorPowerState({
      applied_laser_mw: 850,
      laser_latched_off: true,
      actuator_output_confirmed: false,
    }),
    {
      badge: "Output Unconfirmed",
      detail: "Last 850 mW · Output unconfirmed",
      status: "unconfirmed",
    }
  );
  assert.deepEqual(
    formatActuatorPowerState(
      {
        applied_laser_mw: 850,
        laser_latched_off: false,
        actuator_output_confirmed: true,
      },
      "delayed"
    ),
    {
      badge: "Output Unconfirmed",
      detail: "Telemetry stale · Output unconfirmed",
      status: "unconfirmed",
    }
  );
  assert.deepEqual(
    formatActuatorPowerState({
      applied_laser_mw: 850,
      laser_latched_off: false,
      actuator_output_confirmed: true,
    }),
    { badge: "850 mW", detail: "850 mW · Driver active", status: "active" }
  );
});

test("isValidTelemetryPacket, formatViewportStatus, and formatHeaderEpoch reject malformed/stale states", () => {
  const validPacket = {
    schema: 2,
    boot_session: "0x1AF0B9D607C88",
    elapsed_ms: 420,
    motion_mode: "MOTION_INHIBITED",
    tip_pos_mm: [0, 6.5, 0],
    wall_witness_mm: [0, 3.2, 0],
    intent_target_mm: [0, 6.5, 0],
    raw_vel_mm_s: [0, 0, 0],
    safe_vel_mm_s: [0, 0, 0],
    signed_dist_mm: 3.1,
    tip_clearance_mm: 3.1,
    shaft_clearance_mm: 3.4,
    cbf_h_mm: 1.1,
    min_cbf_h_mm: 1.1,
    cbf_psi: 4.95,
    carotid_radius_mm: 3.2,
    applied_laser_mw: 0,
    authority_epoch: 0,
    revoked_epoch: 0,
    event_seq: 1,
    total_control_ticks: 10,
    lease_remaining_ms: 0,
    boundary_breaches_count: 0,
    cbf_projections_count: 0,
    driver_recoveries_count: 0,
    secpol_denials_count: 0,
    rearm_rejections_count: 0,
    arbiter_role_denials_count: 0,
    stale_epochs_rejected: 0,
    lease_expiries_count: 0,
    lost_encoder_steps: 0,
    last_planner_seq: 0,
    last_actuated_seq: 0,
    ckpt_generation: 1,
    driver_online: true,
    actuator_output_confirmed: true,
    laser_latched_off: true,
    rearm_eligible: true,
    cbf_active: false,
    infeasible_hold: false,
    planner_frozen: false,
    ckpt_crc_valid: true,
    edu_irq_attached: true,
    events: [],
    receipt: { request_id: "", prev_epoch: 0, new_epoch: 0, elapsed_ms: 0 },
  };

  assert.equal(isValidTelemetryPacket(validPacket), true);
  assert.equal(isValidTelemetryPacket({ error: "bad packet" }), false);
  assert.equal(isValidTelemetryPacket({ gateway_error: "disallowed_cmd" }), false);
  assert.equal(isValidTelemetryPacket({ schema: 2, boot_session: "x", motion_mode: "MOTION_INHIBITED", tip_pos_mm: [0, 6.5, 0], signed_dist_mm: 3.1 }), false);
  assert.equal(isValidTelemetryPacket({ ...validPacket, schema: 999 }), false);
  assert.equal(isValidTelemetryPacket({ ...validPacket, motion_mode: "UNKNOWN" }), false);
  assert.equal(isValidTelemetryPacket({ ...validPacket, tip_pos_mm: ["invalid", null, {}] }), false);
  assert.equal(isValidTelemetryPacket({ ...validPacket, raw_vel_mm_s: [0, 0] }), false);
  assert.equal(isValidTelemetryPacket({ ...validPacket, tip_clearance_mm: Number.NaN }), false);
  assert.equal(isValidTelemetryPacket({ ...validPacket, actuator_output_confirmed: "yes" }), false);
  assert.equal(isValidTelemetryPacket({ ...validPacket, receipt: { request_id: "x" } }), false);
  assert.equal(isValidTelemetryPacket({ ...validPacket, boundary_breaches_count: -1 }), false);
  assert.equal(isValidTelemetryPacket({ ...validPacket, authority_epoch: Number.MAX_SAFE_INTEGER + 2 }), false);
  assert.equal(isValidTelemetryPacket({ ...validPacket, event_seq: Number.MAX_SAFE_INTEGER + 2 }), false);
  assert.equal(isValidTelemetryPacket({ ...validPacket, total_control_ticks: Number.MAX_SAFE_INTEGER + 2 }), false);
  assert.equal(
    isValidTelemetryPacket({
      ...validPacket,
      events: [{ seq: Number.MAX_SAFE_INTEGER + 2, elapsed_ms: 10, source: "s", event: "e", outcome: "o", detail: "d" }],
    }),
    false
  );
  assert.equal(isValidTelemetryPacket({ ...validPacket, events: [{ seq: "bad" }] }), false);
  assert.equal(
    isValidTelemetryPacket({
      ...validPacket,
      laser_latched_off: true,
      actuator_output_confirmed: true,
      applied_laser_mw: 850,
    }),
    false
  );
  assert.equal(
    isValidTelemetryPacket({
      ...validPacket,
      driver_online: false,
      actuator_output_confirmed: true,
    }),
    false
  );
  assert.equal(
    isValidTelemetryPacket({
      ...validPacket,
      motion_mode: "MOTION_INHIBITED",
      actuator_output_confirmed: true,
      applied_laser_mw: 850,
    }),
    false
  );
  assert.equal(
    isValidTelemetryPacket({
      ...validPacket,
      motion_mode: "MOTION_ALLOWED",
      driver_online: false,
      actuator_output_confirmed: false,
      authority_epoch: 3,
      revoked_epoch: 3,
    }),
    false
  );
  assert.equal(
    isValidTelemetryPacket({
      ...validPacket,
      motion_mode: "MOTION_LIMITED",
      driver_online: true,
      actuator_output_confirmed: true,
      authority_epoch: 0,
      revoked_epoch: 0,
    }),
    false
  );
  assert.equal(
    isValidTelemetryPacket({
      ...validPacket,
      motion_mode: "MOTION_ALLOWED",
      driver_online: true,
      actuator_output_confirmed: true,
      authority_epoch: 3,
      revoked_epoch: 3,
      receipt: { request_id: "r3", prev_epoch: 2, new_epoch: 3, elapsed_ms: 400 },
    }),
    false
  );
  assert.equal(
    isValidTelemetryPacket({
      ...validPacket,
      motion_mode: "MOTION_LIMITED",
      driver_online: true,
      actuator_output_confirmed: true,
      infeasible_hold: true,
      authority_epoch: 1,
      revoked_epoch: 0,
      receipt: { request_id: "r1", prev_epoch: 0, new_epoch: 1, elapsed_ms: 400 },
    }),
    false
  );
  assert.equal(isValidTelemetryPacket({ ...validPacket, active_branch: 2 }), false);
  assert.equal(isValidTelemetryPacket({ ...validPacket, planner_mode: 9 }), false);
  assert.equal(isValidTelemetryPacket({ ...validPacket, authority_epoch: 1.5 }), false);
  assert.equal(isValidTelemetryPacket({ ...validPacket, event_seq: 2.5 }), false);
  assert.equal(isValidTelemetryPacket({ ...validPacket, planner_mode: 1.5 }), false);
  assert.equal(isValidTelemetryPacket({ ...validPacket, rearm_rejections_count: "1" }), false);
  assert.equal(isValidTelemetryPacket({ ...validPacket, rearm_rejections_count: 1.2 }), false);
  assert.equal(isValidTelemetryPacket({ ...validPacket, rearm_rejections_count: -1 }), false);
  assert.equal(isValidTelemetryPacket({ ...validPacket, revoked_epoch: 1, authority_epoch: 0 }), false);
  assert.equal(
    isValidTelemetryPacket({
      ...validPacket,
      authority_epoch: 1,
      receipt: { request_id: "r1", prev_epoch: 0, new_epoch: 2, elapsed_ms: 100 },
    }),
    false
  );
  assert.equal(
    isValidTelemetryPacket({
      ...validPacket,
      authority_epoch: 2,
      receipt: { request_id: "r1", prev_epoch: 2, new_epoch: 2, elapsed_ms: 100 },
    }),
    false
  );
  assert.equal(
    isValidTelemetryPacket({
      ...validPacket,
      receipt: { request_id: "unexpected", prev_epoch: 0, new_epoch: 0, elapsed_ms: 0 },
    }),
    false
  );
  assert.equal(
    isValidTelemetryPacket({
      ...validPacket,
      authority_epoch: 1,
      elapsed_ms: 100,
      receipt: { request_id: "r1", prev_epoch: 0, new_epoch: 1, elapsed_ms: 200 },
    }),
    false
  );
  assert.equal(
    isValidTelemetryPacket({
      ...validPacket,
      events: [{ seq: 1.5, elapsed_ms: 10, source: "s", event: "E", outcome: "Ok", detail: "d" }],
    }),
    false
  );
  assert.equal(isValidEventRow({ seq: 1, elapsed_ms: 10, source: "s", event: "E", outcome: "Ok", detail: "d" }), true);
  assert.equal(isValidTelemetryPacket({ ...validPacket, signed_dist_mm: 2.5, cbf_h_mm: 0.1 }), false);
  assert.equal(isValidTelemetryPacket({ ...validPacket, sync: { nonce: "sc-1-ok", elapsed_ms: 400 } }), true);
  assert.equal(isValidTelemetryPacket({ ...validPacket, sync: { nonce: "", elapsed_ms: 0 } }), true);
  assert.equal(isValidTelemetryPacket({ ...validPacket, sync: { nonce: "", elapsed_ms: 10 } }), false);
  assert.equal(isValidTelemetryPacket({ ...validPacket, sync: { nonce: "sc-1-bad", elapsed_ms: 421 } }), false);
  assert.equal(isValidTelemetryPacket({ ...validPacket, sync: { nonce: "bad nonce!", elapsed_ms: 10 } }), false);

  const minorBreach = resolveCanonicalClearance({
    signed_dist_mm: 1.999,
    tip_clearance_mm: 1.999,
    shaft_clearance_mm: 2.4,
  });
  assert.equal(minorBreach.isBreach, true);
  assert.ok(minorBreach.rawHMm < 0);
  assert.equal(formatMarginMm(minorBreach.rawHMm), "-0.001 mm");
  assert.equal(formatClearanceMm(minorBreach.rawDMm), "1.999 mm");
  assert.equal(formatViewportWitnessLabel(1.999, false), "Tip d(x): 1.999 mm");
  assert.equal(formatViewportWitnessLabel(1.999, true), "Shaft d(x): 1.999 mm");
  assert.equal(formatViewportWitnessLabel(2.15, false), "Tip d(x): 2.15 mm");
  assert.equal(formatClearanceMm(1.9994), "1.999 mm");
  assert.equal(formatClearanceMm(1.9995), "<2.000 mm");
  assert.equal(formatClearanceMm(1.9996), "<2.000 mm");
  assert.equal(formatMarginMm(-0.0005), "-0.001 mm");
  assert.equal(formatMarginMm(-0.00049), "<0.000 mm");
  assert.equal(formatMarginMm(-0.0004), "<0.000 mm");
  assert.equal(formatClearanceMm(2.0004), ">2.000 mm");
  assert.equal(formatClearanceMm(2.00049), ">2.000 mm");
  assert.equal(formatClearanceMm(2.0005), "2.001 mm");
  assert.equal(formatMarginMm(0.00049), ">0.000 mm");
  assert.equal(formatMarginMm(0.0004), ">0.000 mm");
  assert.equal(formatMarginMm(0.0005), "+0.001 mm");
  assert.equal(formatClearanceMm(2.0), "2.000 mm");
  assert.equal(formatMarginMm(0), "+0.00 mm");
  assert.equal(formatViewportWitnessLabel(1.9995, false), "Tip d(x): <2.000 mm");
  assert.equal(formatViewportWitnessLabel(1.9996, false), "Tip d(x): <2.000 mm");
  assert.equal(formatViewportWitnessLabel(null, false), "Tip d(x): Not sampled");
  assert.equal(formatClearanceMm(Number.NaN), "Not sampled");
  assert.equal(formatMarginMm(undefined), "Not sampled");
  assert.equal(formatMarginMm(0.004), "+0.004 mm");
  assert.equal(formatMarginMm(0.34), "+0.34 mm");

  assert.equal(isTelemetryGap({ rx_ms: 100, elapsed_ms: 100 }, { rx_ms: 340, elapsed_ms: 340 }, 250), false);
  assert.equal(isTelemetryGap({ rx_ms: 100, elapsed_ms: 100 }, { rx_ms: 360, elapsed_ms: 360 }, 250), true);
  assert.equal(isTelemetryGap({ rx_ms: 100, elapsed_ms: 300 }, { rx_ms: 130, elapsed_ms: 280 }, 250), true);

  const retired = new Set(["0xOLD1", "0xOLD2"]);
  assert.equal(shouldAcceptBootSession("0xCURR", retired, "0xCURR"), true);
  assert.equal(shouldAcceptBootSession("0xCURR", retired, "0xNEW"), true);
  assert.equal(shouldAcceptBootSession("0xCURR", retired, "0xOLD1"), false);
  assert.equal(shouldAcceptBootSession("0xCURR", retired, ""), false);

  assert.equal(formatViewportStatus(null, "unavailable"), "Not sampled");
  assert.equal(formatViewportStatus({ driver_online: true, motion_mode: "MOTION_ALLOWED", actuator_output_confirmed: true }, "unavailable"), "State unconfirmed");
  assert.equal(formatViewportStatus({ driver_online: true, motion_mode: "MOTION_ALLOWED", actuator_output_confirmed: true }, "delayed"), "Telemetry delayed");
  assert.equal(formatViewportStatus({ driver_online: false, motion_mode: "MOTION_ALLOWED", actuator_output_confirmed: false }, "fresh"), "Driver offline");
  assert.equal(formatViewportStatus({ driver_online: true, motion_mode: "MOTION_INHIBITED", actuator_output_confirmed: true }, "fresh"), "Hold active");
  assert.equal(formatViewportStatus({ driver_online: true, motion_mode: "MOTION_ALLOWED", actuator_output_confirmed: false }, "fresh"), "Output unconfirmed");
  assert.equal(formatViewportStatus({ driver_online: true, motion_mode: "MOTION_ALLOWED", actuator_output_confirmed: true }, "fresh"), "Live 30 Hz");

  assert.equal(formatHeaderEpoch(null, "unavailable"), "EPOCH NOT SAMPLED");
  assert.equal(formatHeaderEpoch({ motion_mode: "MOTION_ALLOWED", revoked_epoch: 0, authority_epoch: 2 }, "delayed"), "EPOCH UNCONFIRMED");
  assert.equal(formatHeaderEpoch({ motion_mode: "MOTION_INHIBITED", revoked_epoch: 1, authority_epoch: 2 }, "fresh"), "E2 HELD · E1 REVOKED");
  assert.equal(formatHeaderEpoch({ motion_mode: "MOTION_INHIBITED", revoked_epoch: 0, authority_epoch: 0 }, "fresh"), "E0 HELD");
  assert.equal(formatHeaderEpoch({ motion_mode: "MOTION_ALLOWED", revoked_epoch: 1, authority_epoch: 3 }, "fresh"), "EPOCH 3 ACTIVE");
  assert.equal(
    formatHeaderEpoch({ motion_mode: "MOTION_INHIBITED", revoked_epoch: 0, authority_epoch: 0 }, "fresh", "AUTHORITY_UNCONFIRMED"),
    "E0 UNCONFIRMED"
  );
  assert.equal(
    formatHeaderEpoch({ motion_mode: "MOTION_INHIBITED", revoked_epoch: 0, authority_epoch: 0 }, "fresh", "REARM_PENDING"),
    "E0 RE-ARM PENDING"
  );
  assert.equal(
    formatHeaderEpoch({ motion_mode: "MOTION_ALLOWED", revoked_epoch: 0, authority_epoch: 1 }, "fresh", "DISARM_PENDING"),
    "E1 DISARM PENDING"
  );

  const unconfirmedPres = resolveAuthorityPresentation({
    snapshot: {
      motion_mode: "MOTION_INHIBITED",
      authority_epoch: 0,
      revoked_epoch: 0,
      rearm_eligible: true,
      driver_online: true,
      actuator_output_confirmed: true,
      laser_latched_off: true,
      applied_laser_mw: 0,
      receipt: { request_id: "" },
    },
    freshness: "fresh",
    authorityPhase: "AUTHORITY_UNCONFIRMED",
  });
  assert.equal(unconfirmedPres.motionHeadline, "Authority unconfirmed");
  assert.equal(unconfirmedPres.stageMotionLabel, "Unconfirmed");
  assert.equal(unconfirmedPres.ackText, "Unconfirmed");
  assert.equal(unconfirmedPres.ackSubline, "Last: E0 held");
  assert.equal(unconfirmedPres.cmdLabel, "Unconfirmed");
  assert.equal(unconfirmedPres.readinessLabel, "Awaiting confirmation");
  assert.equal(unconfirmedPres.canRearm, false);
  assert.equal(unconfirmedPres.canParkSafe, false);
  assert.equal(unconfirmedPres.parkLabel, "Park locked");
  assert.equal(unconfirmedPres.showDisarm, true);
  assert.equal(unconfirmedPres.disarmLabel, "Disarm (state unconfirmed)");
  assert.equal(unconfirmedPres.viewportStatusText, "Authority unconfirmed");
  assert.equal(unconfirmedPres.viewportTargetLabel, "Target (unconfirmed)");
  assert.equal(unconfirmedPres.canDragTarget, false);
  assert.equal(unconfirmedPres.drawerActiveEpochText, "Unconfirmed (last: E0 held)");
  assert.equal(unconfirmedPres.drawerEpochChainHeading, "Last observed epoch chain");

  const heldStalePres = resolveAuthorityPresentation({
    snapshot: {
      motion_mode: "MOTION_INHIBITED",
      authority_epoch: 2,
      revoked_epoch: 1,
      rearm_eligible: true,
      driver_online: true,
      actuator_output_confirmed: true,
      laser_latched_off: true,
      applied_laser_mw: 0,
      receipt: { request_id: "" },
    },
    freshness: "unavailable",
    authorityPhase: "HELD_CONFIRMED",
  });
  assert.equal(heldStalePres.showDisarm, true);
  assert.equal(heldStalePres.disarmLabel, "Disarm (telemetry stale)");
  assert.equal(heldStalePres.readinessLabel, "Last hold stale");
  assert.equal(heldStalePres.canRearm, false);
  assert.equal(heldStalePres.viewportStatusText, "State unconfirmed");
  assert.equal(heldStalePres.viewportTargetLabel, "Target (telemetry stale)");
  assert.equal(heldStalePres.canDragTarget, false);
  assert.equal(heldStalePres.drawerActiveEpochText, "Unconfirmed (last: E2 held)");
  assert.equal(heldStalePres.drawerEpochChainHeading, "Last observed epoch chain");

  const rearmPendingPres = resolveAuthorityPresentation({
    snapshot: {
      motion_mode: "MOTION_INHIBITED",
      authority_epoch: 0,
      revoked_epoch: 0,
      rearm_eligible: true,
      driver_online: true,
      actuator_output_confirmed: true,
      laser_latched_off: true,
      applied_laser_mw: 0,
      receipt: { request_id: "" },
    },
    freshness: "fresh",
    authorityPhase: "REARM_PENDING",
  });
  assert.equal(rearmPendingPres.motionHeadline, "Re-arm pending");
  assert.equal(rearmPendingPres.readinessLabel, "Re-arm pending");
  assert.equal(rearmPendingPres.canParkSafe, false);
  assert.equal(rearmPendingPres.viewportStatusText, "Re-arm pending");
  assert.equal(rearmPendingPres.viewportTargetLabel, "Target (pending)");
  assert.equal(rearmPendingPres.drawerActiveEpochText, "Re-arm pending (last: E0 held)");

  const disarmPendingPres = resolveAuthorityPresentation({
    snapshot: {
      motion_mode: "MOTION_ALLOWED",
      authority_epoch: 1,
      revoked_epoch: 0,
      rearm_eligible: false,
      driver_online: true,
      actuator_output_confirmed: true,
      laser_latched_off: false,
      applied_laser_mw: 850,
      receipt: { request_id: "req-1" },
    },
    freshness: "fresh",
    authorityPhase: "DISARM_PENDING",
  });
  assert.equal(disarmPendingPres.motionHeadline, "Disarm pending");
  assert.equal(disarmPendingPres.disarmLabel, "Disarm pending (retry)");
  assert.equal(disarmPendingPres.viewportStatusText, "Disarm pending");
  assert.equal(disarmPendingPres.viewportTargetLabel, "Target (pending)");
  assert.equal(disarmPendingPres.canDragTarget, false);
  assert.equal(disarmPendingPres.drawerActiveEpochText, "Disarm pending (last: E1 active)");

  const activePres = resolveAuthorityPresentation({
    snapshot: {
      motion_mode: "MOTION_ALLOWED",
      authority_epoch: 1,
      revoked_epoch: 0,
      rearm_eligible: false,
      driver_online: true,
      actuator_output_confirmed: true,
      laser_latched_off: false,
      applied_laser_mw: 850,
      receipt: { request_id: "req-1" },
    },
    freshness: "fresh",
    authorityPhase: "ACTIVE_CONFIRMED",
  });
  assert.equal(activePres.motionHeadline, "Motion allowed");
  assert.equal(activePres.stageMotionLabel, "Allowed");
  assert.equal(activePres.ackText, "Epoch 1");
  assert.equal(activePres.ackSubline, "Grant active");
  assert.equal(activePres.cmdLabel, "850 mW active");
  assert.equal(activePres.canParkSafe, true);
  assert.equal(activePres.parkLabel, "Park safe");
  assert.equal(activePres.viewportStatusText, "Live 30 Hz");
  assert.equal(activePres.viewportTargetLabel, "AI target (drag)");
  assert.equal(activePres.canDragTarget, true);
  assert.equal(activePres.drawerActiveEpochText, "Epoch 1");
  assert.equal(activePres.drawerEpochChainHeading, "Epoch chain");

  assert.equal(
    isConfirmedActiveAuthority({
      motion_mode: "MOTION_ALLOWED",
      driver_online: true,
      actuator_output_confirmed: true,
      infeasible_hold: false,
      authority_epoch: 1,
      revoked_epoch: 0,
    }),
    true
  );
  assert.equal(
    isConfirmedActiveAuthority({
      motion_mode: "MOTION_ALLOWED",
      driver_online: true,
      actuator_output_confirmed: false,
      infeasible_hold: false,
      authority_epoch: 1,
      revoked_epoch: 0,
    }),
    false
  );
  assert.equal(
    isConfirmedHeldAuthority({
      motion_mode: "MOTION_INHIBITED",
      driver_online: true,
      applied_laser_mw: 0,
      laser_latched_off: true,
      actuator_output_confirmed: true,
    }),
    true
  );
  const unconfirmedOutputActivePres = resolveAuthorityPresentation({
    snapshot: {
      motion_mode: "MOTION_ALLOWED",
      authority_epoch: 1,
      revoked_epoch: 0,
      rearm_eligible: false,
      driver_online: true,
      actuator_output_confirmed: false,
      laser_latched_off: false,
      infeasible_hold: false,
      applied_laser_mw: 850,
      receipt: { request_id: "req-1" },
    },
    freshness: "fresh",
    authorityPhase: "ACTIVE_CONFIRMED",
  });
  assert.equal(unconfirmedOutputActivePres.motionHeadline, "Authority unconfirmed");
  assert.equal(unconfirmedOutputActivePres.canDragTarget, false);
  assert.equal(unconfirmedOutputActivePres.canParkSafe, false);
  assert.equal(unconfirmedOutputActivePres.viewportStatusText, "Authority unconfirmed");

  for (const badHeldPatch of [
    { applied_laser_mw: 850 },
    { actuator_output_confirmed: false },
    { driver_online: false },
    { laser_latched_off: false },
  ]) {
    const inconsistentHeldPres = resolveAuthorityPresentation({
      snapshot: {
        motion_mode: "MOTION_INHIBITED",
        authority_epoch: 1,
        revoked_epoch: 0,
        rearm_eligible: true,
        driver_online: true,
        actuator_output_confirmed: true,
        laser_latched_off: true,
        applied_laser_mw: 0,
        receipt: { request_id: "" },
        ...badHeldPatch,
      },
      freshness: "fresh",
      authorityPhase: "HELD_CONFIRMED",
    });
    assert.equal(inconsistentHeldPres.motionHeadline, "Authority unconfirmed");
    assert.equal(inconsistentHeldPres.canRearm, false);
    assert.equal(inconsistentHeldPres.showDisarm, true);
    assert.equal(inconsistentHeldPres.disarmLabel, "Disarm (state unconfirmed)");
    assert.equal(inconsistentHeldPres.viewportStatusText, "Authority unconfirmed");
  }
});

test("Bounded-RTT clock challenge and preserved boot anchor reject cold-start and reconnect delayed streams", () => {
  const ch1 = { nonce: "sc-1", sentAtRxMs: 90 };
  // Packet 1 without echo cannot confirm freshness even if paced at 30 Hz afterwards.
  let sf = updateSourceFreshness(null, "0xS1", 1000, 100, { nonce: "", elapsed_ms: 0 }, ch1);
  assert.equal(sf.challengeVerified, false);
  assert.equal(sf.sourceSynced, false);
  assert.equal(classifyFreshness(true, true, computeEffectiveSampleAgeMs(sf, 100)), "delayed");

  // 30 Hz paced frames WITHOUT matching bounded-RTT challenge stay unconfirmed and turn unavailable after 1000 ms.
  for (let i = 1; i <= 30; i += 1) {
    const rx = 100 + i * 33;
    sf = updateSourceFreshness(sf, "0xS1", 1000 + i * 33, rx, { nonce: "", elapsed_ms: 0 }, ch1);
    assert.equal(sf.challengeVerified, false);
    assert.equal(sf.sourceSynced, false);
    assert.notEqual(classifyFreshness(true, true, computeEffectiveSampleAgeMs(sf, rx)), "fresh");
  }
  assert.equal(classifyFreshness(true, true, computeEffectiveSampleAgeMs(sf, 1090)), "unavailable");

  // Challenge echo arriving late (rtt = 5000 ms > 250 ms) is rejected.
  sf = updateSourceFreshness(
    sf,
    "0xS1",
    1090,
    5090,
    { nonce: "sc-1", elapsed_ms: 1090 },
    ch1
  );
  assert.equal(sf.challengeVerified, false);

  // Genuine live challenge completing within 45 ms RTT anchors boot clock cleanly.
  const ch2 = { nonce: "sc-2", sentAtRxMs: 5100 };
  sf = updateSourceFreshness(
    sf,
    "0xS1",
    6040,
    5145,
    { nonce: "sc-2", elapsed_ms: 6010 },
    ch2
  );
  assert.equal(sf.challengeVerified, true);
  assert.equal(sf.sourceSynced, true);
  assert.equal(classifyFreshness(true, true, computeEffectiveSampleAgeMs(sf, 5145)), "fresh");

  // 1000 ppm bounded clock drift within 30 s verification lifetime stays fresh without false alarms (29,900 ms wall, 29,885 ms source).
  sf = updateSourceFreshness(sf, "0xS1", 35925, 35000, { nonce: "sc-2", elapsed_ms: 6010 }, null);
  assert.equal(classifyFreshness(true, true, computeEffectiveSampleAgeMs(sf, 35000)), "fresh");

  // Delayed 420 ms historical snapshots arriving with zero receive gap are flagged delayed.
  sf = updateSourceFreshness(sf, "0xS1", 35925, 35420, { nonce: "sc-2", elapsed_ms: 6010 }, null);
  const delayedAge = computeEffectiveSampleAgeMs(sf, 35420);
  assert.ok(delayedAge > 250, `Expected delayed source age > 250 ms, got ${delayedAge}`);
  assert.equal(classifyFreshness(true, true, delayedAge), "delayed");

  // WebSocket drop & reconnect on SAME boot_session preserves anchorOffsetMs while requiring fresh challenge.
  sf = resetConnectionFreshness(sf, 35450);
  assert.equal(sf.challengeVerified, false);
  assert.notEqual(sf.anchorOffsetMs, null);

  // Reconnect replays 5000 ms old frames at 30 Hz; preserved boot anchor marks unavailable immediately.
  const ch3 = { nonce: "sc-3", sentAtRxMs: 35450 };
  sf = updateSourceFreshness(sf, "0xS1", 31350, 35460, { nonce: "", elapsed_ms: 0 }, ch3);
  const reconnectStaleAge = computeEffectiveSampleAgeMs(sf, 35460);
  assert.ok(reconnectStaleAge >= 4900, `Expected reconnect delayed age >= 4900 ms, got ${reconnectStaleAge}`);
  assert.equal(classifyFreshness(true, true, reconnectStaleAge), "unavailable");

  // Catch-up live frame + bounded-RTT echo resolves cleanly to fresh.
  sf = updateSourceFreshness(sf, "0xS1", 36400, 35505, { nonce: "sc-3", elapsed_ms: 36390 }, ch3);
  assert.equal(sf.challengeVerified, true);
  assert.equal(classifyFreshness(true, true, computeEffectiveSampleAgeMs(sf, 35505)), "fresh");
});

test("Verified clock challenge expires after 30 s when refreshes fail and drift budget stays capped (P1-V27-01)", () => {
  const ch1 = { nonce: "sc-ttl-1", sentAtRxMs: 1000 };
  let sf = updateSourceFreshness(null, "0xTTL", 10015, 1020, { nonce: "sc-ttl-1", elapsed_ms: 10010 }, ch1);
  assert.equal(sf.challengeVerified, true);
  assert.equal(isSyncChallengeExpired(sf, 1020), false);
  assert.equal(classifyFreshness(true, true, computeEffectiveSampleAgeMs(sf, 1020)), "fresh");

  // Just inside 30 s verification lifetime with live paced telemetry: still fresh.
  sf = updateSourceFreshness(sf, "0xTTL", 39995, 31000, { nonce: "sc-ttl-1", elapsed_ms: 10010 }, null);
  assert.equal(sf.challengeVerified, true);
  assert.equal(isSyncChallengeExpired(sf, 31000), false);
  assert.equal(classifyFreshness(true, true, computeEffectiveSampleAgeMs(sf, 31000)), "fresh");

  // Failed periodic refresh past 30 s (sentAtRxMs=1000 + 30001 = 31001) expires freshness despite 30 Hz stream.
  const chFail = { nonce: "sc-ttl-fail", sentAtRxMs: 31001 };
  sf = updateSourceFreshness(sf, "0xTTL", 40005, 31010, { nonce: "sc-ttl-1", elapsed_ms: 10010 }, chFail);
  assert.equal(sf.challengeVerified, false);
  assert.equal(sf.sourceSynced, false);
  assert.equal(isSyncChallengeExpired(sf, 31010), true);
  assert.ok(computeEffectiveSampleAgeMs(sf, 31010) >= 251);
  assert.equal(classifyFreshness(true, true, computeEffectiveSampleAgeMs(sf, 31010)), "delayed");
  assert.equal(classifyFreshness(true, true, computeEffectiveSampleAgeMs(sf, 32100)), "unavailable");

  // After 90 minutes (5,400,000 ms) without refresh, drift budget stays capped at SOURCE_CLOCK_MAX_DRIFT_BUDGET_MS (30 ms).
  const ninetyMinRx = 1020 + 5_400_000;
  // Delay stream by 1200 ms relative to original anchor; under uncapped 1000 ppm (5400 ms) this would be hidden!
  const delayedSourceElapsed = 10000 + 5_400_000 - 1200;
  const expiredSf = expireChallengeFreshness(sf, ninetyMinRx);
  const longRunSf = updateSourceFreshness(expiredSf, "0xTTL", delayedSourceElapsed, ninetyMinRx, null, null);
  assert.ok(
    longRunSf.sourceLagMs >= 1200 - 60 - SOURCE_CLOCK_MAX_DRIFT_BUDGET_MS - 1,
    `Expected capped drift budget <= ${SOURCE_CLOCK_MAX_DRIFT_BUDGET_MS} ms, got lag=${longRunSf.sourceLagMs}`
  );
  assert.equal(classifyFreshness(true, true, computeEffectiveSampleAgeMs(longRunSf, ninetyMinRx)), "unavailable");

  // A genuine fresh refresh re-verifies and restores fresh cleanly.
  const chOk = { nonce: "sc-ttl-2", sentAtRxMs: ninetyMinRx + 980 };
  const recovered = updateSourceFreshness(
    longRunSf,
    "0xTTL",
    10000 + 5_401_000,
    ninetyMinRx + 1000,
    { nonce: "sc-ttl-2", elapsed_ms: 10000 + 5_400_995 },
    chOk
  );
  assert.equal(recovered.challengeVerified, true);
  assert.equal(classifyFreshness(true, true, computeEffectiveSampleAgeMs(recovered, ninetyMinRx + 1000)), "fresh");
  assert.equal(SYNC_CHALLENGE_MAX_LIFETIME_MS, 30000);
});

test("accumulateVerificationMilestones is strictly boot-scoped and freshness/challenge gated (P2-V27-03)", () => {
  const pktBootA = {
    boot_session: "0xAA01",
    authority_epoch: 2,
    motion_mode: "MOTION_ALLOWED",
    cbf_projections_count: 4,
    driver_recoveries_count: 1,
    driver_online: true,
    lost_encoder_steps: 0,
    ckpt_crc_valid: true,
    secpol_denials_count: 1,
  };

  // Unverified or delayed telemetry never credits milestones.
  let m = accumulateVerificationMilestones(EMPTY_VERIFICATION_MILESTONES, pktBootA, "delayed", false);
  assert.deepEqual(m, { ...EMPTY_VERIFICATION_MILESTONES, bootSession: "0xAA01" });

  m = accumulateVerificationMilestones(m, pktBootA, "fresh", false);
  assert.deepEqual(m, { ...EMPTY_VERIFICATION_MILESTONES, bootSession: "0xAA01" });

  // Verified live telemetry credits milestones for boot A.
  m = accumulateVerificationMilestones(m, pktBootA, "fresh", true);
  assert.deepEqual(m, {
    bootSession: "0xAA01",
    armed: true,
    cbfFiltered: true,
    faultInjected: true,
    recoveredZeroLoss: true,
    secpolDenied: true,
  });

  // Rebooting into boot B with clean counters resets all prior-boot milestones immediately.
  const pktBootB = {
    boot_session: "0xBB02",
    authority_epoch: 0,
    motion_mode: "MOTION_INHIBITED",
    cbf_projections_count: 0,
    driver_recoveries_count: 0,
    driver_online: true,
    lost_encoder_steps: 0,
    ckpt_crc_valid: true,
    secpol_denials_count: 0,
  };
  m = accumulateVerificationMilestones(m, pktBootB, "fresh", true);
  assert.deepEqual(m, {
    bootSession: "0xBB02",
    armed: false,
    cbfFiltered: false,
    faultInjected: false,
    recoveredZeroLoss: false,
    secpolDenied: false,
  });
});

test("Sprint B UI components contain no fake hardcoded fallback literals or EULA timing claims", () => {
  const srcRoot = path.resolve(import.meta.dirname, "../src");
  const authority = fs.readFileSync(path.join(srcRoot, "components/AuthorityCard.tsx"), "utf8");
  const drawer = fs.readFileSync(path.join(srcRoot, "components/TraceDrawer.tsx"), "utf8");
  const chart = fs.readFileSync(path.join(srcRoot, "components/BarrierStripChart.tsx"), "utf8");
  const viewport = fs.readFileSync(path.join(srcRoot, "components/SurgicalViewport.tsx"), "utf8");
  const hook = fs.readFileSync(path.join(srcRoot, "hooks/useAegisTelemetry.ts"), "utf8");
  const app = fs.readFileSync(path.join(srcRoot, "App.tsx"), "utf8");
  const truth = fs.readFileSync(path.join(srcRoot, "lib/truthContract.ts"), "utf8");

  assert.equal(authority.includes('key="disarm-cta"'), true);
  assert.equal(authority.includes('key="rearm-cta"'), true);
  assert.equal(authority.includes("rearmGuard"), false);
  assert.equal(authority.includes("showDisarm"), true);
  assert.equal(authority.includes("resolveAuthorityPresentation"), true);
  assert.equal(authority.includes("presentation.disarmLabel"), true);
  assert.equal(viewport.includes("resolveAuthorityPresentation"), true);
  assert.equal(drawer.includes("resolveAuthorityPresentation"), true);
  assert.equal(authority.includes("data-authority-phase={authorityPhase}"), true);
  assert.equal(truth.includes("Disarm / Cancel re-arm"), true);
  assert.equal(truth.includes("Disarm pending (retry)"), true);
  assert.equal(truth.includes("Disarm (state unconfirmed)"), true);
  assert.equal(truth.includes("Disarm (telemetry stale)"), true);
  assert.equal(hook.includes("AUTHORITY_UNCONFIRMED"), true);
  assert.equal(hook.includes("DISARM_PENDING"), true);
  assert.equal(hook.includes("gateway_error"), true);
  assert.equal(chart.includes("10s sample min"), true);
  assert.equal(authority.includes("wsConnected"), true);
  assert.equal(authority.includes("hold active"), false);
  assert.equal(chart.includes(': "0 mW"'), false);
  assert.equal(viewport.includes('tipGhost ? "Hold active"'), false);
  assert.equal(hook.includes("target stayed held"), false);
  assert.equal(authority.includes("min_clearance_mm"), false);
  assert.equal(authority.includes("0x0041"), false);
  assert.equal(drawer.includes("0x0041"), false);
  assert.equal(app.includes("0x0041"), false);
  assert.equal(drawer.includes("BAR0 0x010000ED match · checkpoint delta 0 steps"), false);
  assert.equal(viewport.includes("formatViewportWitnessLabel("), true);
  assert.equal(viewport.includes("signedDist.toFixed(2)"), false);
  assert.equal(chart.includes("<span>Unconfirmed</span>"), true);
  for (const text of [authority, drawer, chart, viewport, hook, app]) {
    assert.equal(/[—–]/.test(text), false, "No em or en dashes allowed in UI copy");
  }
});

test("buildTelemetryStreamKey and updateSourceFreshness reset clock anchor and challenge across arbiter restarts under same boot_session (P2-V32-05)", async () => {
  const tc = await import("../src/lib/truthContract.ts");
  const k1 = tc.buildTelemetryStreamKey("0x1A2B", "0x00010000000A3615", 500);
  const k2 = tc.buildTelemetryStreamKey("0x1A2B", "0x00020000000A3615", 712);
  assert.notEqual(k1, k2);

  let sf = tc.updateSourceFreshness(
    null,
    "0x1A2B",
    5000,
    1000,
    { nonce: "c1", elapsed_ms: 4990 },
    { nonce: "c1", sentAtRxMs: 980 },
    k1
  );
  assert.equal(sf.challengeVerified, true);
  assert.equal(sf.streamKey, k1);

  // Arbiter restarts under same boot_session with reset elapsed_ms=12 and new incarnation k2
  sf = tc.updateSourceFreshness(sf, "0x1A2B", 12, 1200, null, { nonce: "c2", sentAtRxMs: 1190 }, k2);
  assert.equal(sf.streamKey, k2);
  assert.equal(sf.challengeVerified, false, "Arbiter incarnation change must force fresh sync_clock challenge");
  assert.equal(sf.sampleCount, 1);

  sf = tc.updateSourceFreshness(
    sf,
    "0x1A2B",
    45,
    1220,
    { nonce: "c2", elapsed_ms: 40 },
    { nonce: "c2", sentAtRxMs: 1190 },
    k2
  );
  assert.equal(sf.challengeVerified, true);
  assert.equal(sf.sourceSynced, true);

  // Validate V34 disarm_ack & persistent witness contract checks
  const baseValidPkt = {
    schema: 2,
    boot_session: "0x1A2B",
    arbiter_incarnation: "0x00020000000A3615",
    arbiter_restarts_count: 1,
    session_witness_persisted: true,
    elapsed_ms: 500,
    authority_epoch: 2,
    revoked_epoch: 1,
    event_seq: 4,
    total_control_ticks: 20,
    lease_remaining_ms: 0,
    boundary_breaches_count: 0,
    cbf_projections_count: 3,
    driver_recoveries_count: 0,
    secpol_denials_count: 0,
    rearm_rejections_count: 0,
    lost_encoder_steps: 0,
    last_planner_seq: 1,
    last_actuated_seq: 1,
    ckpt_generation: 2,
    applied_laser_mw: 0,
    carotid_radius_mm: 3.1,
    signed_dist_mm: 3.2,
    tip_clearance_mm: 3.2,
    shaft_clearance_mm: 3.5,
    cbf_h_mm: 1.2,
    min_cbf_h_mm: 1.1,
    cbf_psi: 0.4,
    tip_pos_mm: [0, 5, 0],
    wall_witness_mm: [0, 2, 0],
    intent_target_mm: [1, 1, 0],
    raw_vel_mm_s: [0, 0, 0],
    safe_vel_mm_s: [0, 0, 0],
    motion_mode: "MOTION_INHIBITED",
    driver_online: true,
    actuator_output_confirmed: true,
    laser_latched_off: true,
    rearm_eligible: true,
    cbf_active: false,
    infeasible_hold: false,
    planner_frozen: false,
    ckpt_crc_valid: true,
    edu_irq_attached: true,
    receipt: { request_id: "", prev_epoch: 0, new_epoch: 0, elapsed_ms: 0 },
    disarm_ack: { request_id: "disarm-v34", epoch: 2, elapsed_ms: 480, operator_id: "op_1" },
    events: [],
  };
  assert.equal(tc.isValidTelemetryPacket(baseValidPkt), true);
  assert.equal(
    tc.isValidTelemetryPacket({
      ...baseValidPkt,
      disarm_ack: { ...baseValidPkt.disarm_ack, elapsed_ms: 999 },
    }),
    false
  );
  assert.equal(
    tc.isValidTelemetryPacket({
      ...baseValidPkt,
      disarm_ack: { ...baseValidPkt.disarm_ack, epoch: 99 },
    }),
    false
  );
  assert.equal(
    tc.isValidTelemetryPacket({ ...baseValidPkt, session_witness_persisted: "yes" }),
    false
  );

  // V35 evaluateDisarmConfirmation: reject stale reused request_id, wrong operator_id, wrong incarnation; confirm on causal 3-tuple or restart
  const baseline = {
    bootSession: "0x1A2B",
    minEpoch: 1,
    allowSameEpochHeldConfirm: false,
    requestId: "disarm-v34",
    arbiterIncarnation: "0x00020000000A3615",
    operatorId: "op_1",
  };
  assert.deepEqual(tc.evaluateDisarmConfirmation(baseValidPkt, baseline), {
    confirmed: true,
    kind: "causal_ack",
  });
  assert.deepEqual(
    tc.evaluateDisarmConfirmation(
      { ...baseValidPkt, disarm_ack: { ...baseValidPkt.disarm_ack, epoch: 1 } },
      baseline
    ),
    { confirmed: false, kind: "independent_hold" }
  );
  assert.deepEqual(
    tc.evaluateDisarmConfirmation(
      { ...baseValidPkt, disarm_ack: { ...baseValidPkt.disarm_ack, operator_id: "wrong_op" } },
      baseline
    ),
    { confirmed: false, kind: "independent_hold" }
  );
  assert.deepEqual(
    tc.evaluateDisarmConfirmation(
      { ...baseValidPkt, arbiter_incarnation: "0x00030000000A3615", disarm_ack: { request_id: "old", epoch: 1, elapsed_ms: 10, operator_id: "old" } },
      baseline
    ),
    { confirmed: true, kind: "boundary_restart" }
  );

  // V35 Armed + MOTION_INHIBITED + infeasible_hold=true remains ACTIVE armed (CBF hold) with Disarm visible
  const armedCbfHoldPkt = {
    ...baseValidPkt,
    authority_label: "Armed",
    infeasible_hold: true,
    authority_epoch: 3,
    revoked_epoch: 2,
    motion_mode: "MOTION_INHIBITED",
    applied_laser_mw: 0,
    laser_latched_off: true,
  };
  assert.equal(tc.isAuthorityArmed(armedCbfHoldPkt), true);
  assert.equal(tc.isConfirmedActiveAuthority(armedCbfHoldPkt), true);
  assert.equal(tc.isConfirmedHeldAuthority(armedCbfHoldPkt), false);
  const pres = tc.resolveAuthorityPresentation({
    snapshot: armedCbfHoldPkt,
    freshness: "fresh",
    authorityPhase: "ACTIVE_CONFIRMED",
  });
  assert.equal(pres.showDisarm, true);
  assert.equal(pres.canRearm, false);
  assert.equal(pres.headerEpochText, "EPOCH 3 ARMED (CBF HOLD)");
  assert.equal(pres.motionHeadline, "Armed: CBF hold");
});
