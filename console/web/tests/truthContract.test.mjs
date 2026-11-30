import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  classifyFreshness,
  classifySource,
  formatActiveBranch,
  formatActuatorPowerState,
  formatCheckpointStatus,
  formatHeaderEpoch,
  formatViewportStatus,
  isValidTelemetryPacket,
  resolveSessionMinH,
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
  assert.equal(isValidTelemetryPacket({ error: "bad packet" }), false);
  assert.equal(isValidTelemetryPacket({ schema: 2 }), false);
  assert.equal(
    isValidTelemetryPacket({
      schema: 2,
      boot_session: "0x1AF0",
      motion_mode: "MOTION_INHIBITED",
      tip_pos_mm: [0, 6.5, 0],
      signed_dist_mm: 3.1,
    }),
    true
  );

  assert.equal(formatViewportStatus(null, "unavailable"), "Not sampled");
  assert.equal(formatViewportStatus({ driver_online: true, motion_mode: "MOTION_ALLOWED" }, "unavailable"), "State unconfirmed");
  assert.equal(formatViewportStatus({ driver_online: true, motion_mode: "MOTION_ALLOWED" }, "delayed"), "Telemetry delayed");
  assert.equal(formatViewportStatus({ driver_online: false, motion_mode: "MOTION_ALLOWED" }, "fresh"), "Driver offline");
  assert.equal(formatViewportStatus({ driver_online: true, motion_mode: "MOTION_INHIBITED" }, "fresh"), "Hold active");
  assert.equal(formatViewportStatus({ driver_online: true, motion_mode: "MOTION_ALLOWED" }, "fresh"), "Live 30 Hz");

  assert.equal(formatHeaderEpoch(null, "unavailable"), "EPOCH NOT SAMPLED");
  assert.equal(formatHeaderEpoch({ motion_mode: "MOTION_ALLOWED", revoked_epoch: 0, authority_epoch: 2 }, "delayed"), "EPOCH UNCONFIRMED");
  assert.equal(formatHeaderEpoch({ motion_mode: "MOTION_INHIBITED", revoked_epoch: 1, authority_epoch: 1 }, "fresh"), "EPOCH HELD (REVOKED #1)");
  assert.equal(formatHeaderEpoch({ motion_mode: "MOTION_ALLOWED", revoked_epoch: 1, authority_epoch: 3 }, "fresh"), "EPOCH 3 ACTIVE");
});

test("Sprint B UI components contain no fake hardcoded fallback literals or EULA timing claims", () => {
  const srcRoot = path.resolve(import.meta.dirname, "../src");
  const authority = fs.readFileSync(path.join(srcRoot, "components/AuthorityCard.tsx"), "utf8");
  const drawer = fs.readFileSync(path.join(srcRoot, "components/TraceDrawer.tsx"), "utf8");
  const chart = fs.readFileSync(path.join(srcRoot, "components/BarrierStripChart.tsx"), "utf8");
  const viewport = fs.readFileSync(path.join(srcRoot, "components/SurgicalViewport.tsx"), "utf8");
  const hook = fs.readFileSync(path.join(srcRoot, "hooks/useAegisTelemetry.ts"), "utf8");
  const app = fs.readFileSync(path.join(srcRoot, "App.tsx"), "utf8");

  assert.equal(authority.includes('key="disarm-cta"'), true);
  assert.equal(authority.includes('key="rearm-cta"'), true);
  assert.equal(authority.includes("lastArmedAtRef"), true);
  assert.equal(authority.includes("hold active"), false);
  assert.equal(chart.includes(': "0 mW"'), false);
  assert.equal(viewport.includes('tipGhost ? "Hold active"'), false);
  assert.equal(hook.includes("target stayed held"), false);
  assert.equal(authority.includes("min_clearance_mm"), false);
  assert.equal(authority.includes("0x0041"), false);
  assert.equal(drawer.includes("0x0041"), false);
  assert.equal(app.includes("0x0041"), false);
  assert.equal(drawer.includes("BAR0 0x010000ED match · checkpoint delta 0 steps"), false);
  for (const text of [authority, drawer, chart, viewport, hook, app]) {
    assert.equal(/[—–]/.test(text), false, "No em or en dashes allowed in UI copy");
  }
});
