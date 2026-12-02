import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { chromium } from "playwright";

const DIST_DIR = path.resolve(import.meta.dirname, "../dist");

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".mp4": "video/mp4",
  ".svg": "image/svg+xml",
};

function startDistServer() {
  const server = http.createServer((req, res) => {
    const reqPath = (req.url || "/").split("?")[0];
    const rel = reqPath === "/" ? "index.html" : reqPath.replace(/^\/+/, "");
    const abs = path.resolve(DIST_DIR, rel);
    if (!abs.startsWith(DIST_DIR) || !fs.existsSync(abs) || fs.statSync(abs).isDirectory()) {
      res.writeHead(404);
      res.end("Not Found");
      return;
    }
    const ext = path.extname(abs).toLowerCase();
    res.writeHead(200, { "Content-Type": MIME_TYPES[ext] || "application/octet-stream" });
    fs.createReadStream(abs).pipe(res);
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function makePacket(st) {
  if (st.bootWallMs === undefined) {
    st.bootWallMs = performance.now() - st.elapsedMs;
  }
  const wallElapsed = Math.round(performance.now() - st.bootWallMs - (st.lagOffsetMs || 0));
  st.elapsedMs = st.exactMonotonic
    ? wallElapsed
    : Math.max(st.elapsedMs + 1, wallElapsed);
  st.ticks += 1;
  st.seq += 1;
  const active = !st.inhibited;
  return {
    schema: 2,
    source: "qnx_8_0_qemu_target",
    boot_session: st.bootSession || "0x1A2B3C4D5E6F",
    arbiter_incarnation: st.arbiterIncarnation || "0x00010000000A3615",
    arbiter_restarts_count: st.arbiterRestartsCount ?? 0,
    session_witness_persisted: st.sessionWitnessPersisted ?? true,
    elapsed_ms: st.elapsedMs,
    authority_epoch: st.epoch,
    revoked_epoch: st.revokedEpoch,
    event_seq: st.eventSeq,
    planner_pid: 315412,
    prev_planner_pid: 315412,
    arbiter_pid: st.arbiterPid || 311314,
    driver_pid: 299023,
    prev_driver_pid: 299023,
    planner_frozen: false,
    driver_online: st.driverOnline !== undefined ? st.driverOnline : true,
    motion_mode: st.motionMode || (active ? "MOTION_ALLOWED" : "MOTION_INHIBITED"),
    authority_label: st.authorityLabel ?? (active ? "Armed" : "Operator Disarmed"),
    planner_mode: 0,
    planner_mode_label: "MLP Resection Policy",
    last_reject_reason: "None",
    rearm_eligible: st.rearmEligible !== undefined ? st.rearmEligible : !active,
    rearm_block_reason: "",
    recent_secpol_denial: false,
    lease_remaining_ms: active ? 190 : 0,
    cardiac_phase: 0.4,
    tip_pos_mm: [0, 6.5, 0],
    wall_witness_mm: [0, 3.2, 0],
    intent_target_mm: [0, 6.5, 0],
    raw_vel_mm_s: [0, 0, 0],
    safe_vel_mm_s: [0, 0, 0],
    carotid_radius_mm: 3.2,
    signed_dist_mm: 3.1,
    tip_clearance_mm: 3.1,
    shaft_clearance_mm: 3.4,
    active_branch: 0,
    cbf_h_mm: 1.1,
    min_clearance_mm: 3.1,
    min_cbf_h_mm: 1.1,
    cbf_psi: 4.95,
    cbf_active: Boolean(st.cbfActive),
    laser_latched_off: st.laserLatchedOff !== undefined ? st.laserLatchedOff : !active,
    actuator_output_confirmed: st.actuatorConfirmed !== undefined ? st.actuatorConfirmed : true,
    driver_actuated: st.actuatorConfirmed !== undefined ? st.actuatorConfirmed : true,
    infeasible_hold: Boolean(st.infeasibleHold),
    applied_laser_mw: st.appliedLaserMw !== undefined ? st.appliedLaserMw : (active ? 850 : 0),
    cbf_projections_count: st.cbfProjectionsCount ?? 0,
    total_control_ticks: st.ticks,
    boundary_breaches_count: 0,
    secpol_denials_count: st.secpolDenialsCount ?? 0,
    arbiter_role_denials_count: 0,
    rearm_rejections_count: st.rearmRejections ?? 0,
    last_secpol_errno: 0,
    stale_epochs_rejected: 0,
    lease_expiries_count: 0,
    driver_recoveries_count: st.driverRecoveriesCount ?? 0,
    lost_encoder_steps: 0,
    last_planner_seq: st.seq,
    last_actuated_seq: active ? st.seq : st.heldSeq,
    edu_bar0_id: "0x010000ED",
    edu_bar0_liveness: "0x5AA50FF0",
    edu_irq_count: 1,
    edu_irq_raised_count: 1,
    edu_irq_handled_count: 1,
    edu_irq_vector: 259,
    edu_irq_attached: true,
    ckpt_generation: 1,
    ckpt_crc_valid: true,
    last_accepted_frame_mode: 0,
    last_actuated_frame_mode: 0,
    last_actuated_frame_epoch: st.epoch,
    mode_cbf_projections: [0, 0, 0, 0],
    mode_stale_rejections: [0, 0, 0, 0],
    invalid_mode_rejections: 0,
    sync: {
      nonce: st.syncNonce || "",
      elapsed_ms: st.syncNonce ? (st.syncElapsedMs ?? st.elapsedMs) : 0,
    },
    disarm_ack: {
      request_id: st.disarmReqId || "",
      epoch: st.disarmEpoch ?? 0,
      elapsed_ms: st.disarmElapsedMs ?? 0,
      operator_id: st.disarmOpId || "",
      boot_session: st.disarmBootSession || st.bootSession || "0x1A2B3C4D5E6F",
      arbiter_incarnation: st.disarmIncarnation || st.arbiterIncarnation || "0x00010000000A3615",
    },
    receipt: {
      request_id: st.reqId,
      prev_epoch: st.prevEpoch,
      new_epoch: st.epoch,
      elapsed_ms: st.elapsedMs,
    },
    events: [],
  };
}

function handleSyncClock(st, parsed, pushFn) {
  if (!parsed || parsed.cmd !== "sync_clock" || typeof parsed.nonce !== "string") {
    return false;
  }
  if (!st.blockSyncClock) {
    st.syncNonce = parsed.nonce;
    st.syncElapsedMs = st.elapsedMs;
    if (pushFn) pushFn();
  }
  return true;
}

test("Disarm stays enabled immediately on re-arm while suppressing originating release bounce", async () => {
  assert.equal(fs.existsSync(path.join(DIST_DIR, "index.html")), true, "Run npm run build before operatorDisarm.spec.mjs");
  const { server, url } = await startDistServer();
  const browser = await chromium.launch({ headless: true });

  const state = {
    inhibited: true,
    epoch: 0,
    prevEpoch: 0,
    revokedEpoch: 0,
    eventSeq: 1,
    elapsedMs: 1000,
    ticks: 10,
    seq: 100,
    heldSeq: 100,
    reqId: "",
  };
  const receivedCmds = [];
  let timer = null;
  let syntheticServerGrantMs = null;
  let disarmCmdReceivedAtMs = null;

  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();

    await page.routeWebSocket("ws://127.0.0.1:8081", (ws) => {
      const push = () => {
        try {
          ws.send(JSON.stringify(makePacket(state)));
        } catch {}
      };
      push();
      timer = setInterval(push, 40);

      ws.onMessage((msg) => {
        let parsed = null;
        try {
          parsed = JSON.parse(String(msg));
        } catch {
          return;
        }
        receivedCmds.push(parsed);
        if (handleSyncClock(state, parsed, push)) {
          return;
        }
        if (parsed.cmd === "rearm") {
          syntheticServerGrantMs = performance.now();
          state.prevEpoch = state.epoch;
          state.epoch = 1;
          state.inhibited = false;
          state.reqId = parsed.request_id || "";
          push();
        } else if (parsed.cmd === "disarm") {
          if (disarmCmdReceivedAtMs === null) {
            disarmCmdReceivedAtMs = performance.now();
          }
          state.prevEpoch = state.epoch;
          state.revokedEpoch = state.epoch;
          state.epoch = state.epoch + 1;
          state.inhibited = true;
          state.heldSeq = state.seq;
          state.disarmReqId = parsed.request_id || "";
          state.disarmEpoch = state.epoch;
          state.disarmElapsedMs = state.elapsedMs;
          state.disarmOpId = "ui";
          push();
        }
      });

      ws.onClose(() => {
        if (timer) {
          clearInterval(timer);
          timer = null;
        }
      });
    });

    await page.goto(url);
    const rearmBtn = page.locator('[data-testid="rearm-button"]');
    await rearmBtn.waitFor({ state: "visible", timeout: 10000 });
    await page.waitForFunction(() => {
      const b = document.querySelector('[data-testid="rearm-button"]');
      return b && !b.hasAttribute("disabled");
    });

    // Hold pointer on rearm-button until authority transitions to EPOCH 1 ACTIVE and disarm-button mounts
    const box = await rearmBtn.boundingBox();
    assert.ok(box, "Missing rearm-button bounding box");
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();

    const disarmBtn = page.locator('[data-testid="disarm-button"]');
    await page.waitForFunction(
      () => {
        const card = document.querySelector('[data-testid="authority-card"]');
        const btn = document.querySelector('[data-testid="disarm-button"]');
        return card?.getAttribute("data-authority-phase") === "ACTIVE_CONFIRMED" && Boolean(btn);
      },
      undefined,
      { polling: "raf", timeout: 5000 }
    );
    const browserGrantObservedMs = performance.now();

    // Critical P1-V20-01 assertion: disarm button must be enabled at 0 ms post-rearm (never disabled by timer lockout)
    const immediatelyDisabled = await disarmBtn.isDisabled();
    assert.equal(immediatelyDisabled, false, "disarm-button must remain enabled immediately after re-arm");
    assert.equal(
      await page.locator('[data-testid="authority-card"]').getAttribute("data-authority-phase"),
      "ACTIVE_CONFIRMED"
    );

    // Release originating pointer right over disarm-button; must NOT accidentally bounce-disarm
    await page.mouse.up();
    await page.waitForTimeout(30);
    assert.equal(
      receivedCmds.filter((c) => c.cmd === "disarm").length,
      0,
      "Originating hold-release over replaced button must not trigger accidental disarm"
    );
    assert.match(
      (await page.locator('[data-testid="header-epoch-badge"]').textContent()) || "",
      /EPOCH 1 ACTIVE/
    );

    // Fresh deliberate click must dispatch immediately after synthetic server grant
    const clickIssuedAtMs = performance.now();
    await disarmBtn.click();
    await page.waitForFunction(() => {
      const badge = document.querySelector('[data-testid="header-epoch-badge"]')?.textContent || "";
      const phase = document.querySelector('[data-testid="authority-card"]')?.getAttribute("data-authority-phase");
      return badge.includes("E2 HELD") && phase === "HELD_CONFIRMED";
    }, undefined, { timeout: 3000 });
    const heldAckRenderedAtMs = performance.now();
    assert.notEqual(syntheticServerGrantMs, null, "Expected server grant timestamp on rearm");
    assert.notEqual(disarmCmdReceivedAtMs, null, "Expected WebSocket server to receive disarm command");
    assert.equal(
      receivedCmds.filter((c) => c.cmd === "disarm").length,
      1,
      "Expected exactly 1 deliberate disarm command"
    );
    assert.ok(
      syntheticServerGrantMs <= browserGrantObservedMs &&
        browserGrantObservedMs <= clickIssuedAtMs &&
        clickIssuedAtMs <= disarmCmdReceivedAtMs &&
        disarmCmdReceivedAtMs <= heldAckRenderedAtMs,
      "Expected monotonic timestamps across server grant, browser render, disarm click, receipt, and held render"
    );
    const grantToRenderMs = browserGrantObservedMs - syntheticServerGrantMs;
    const browserDispatchMs = disarmCmdReceivedAtMs - clickIssuedAtMs;
    const syntheticGrantToDisarmReceiptMs = disarmCmdReceivedAtMs - syntheticServerGrantMs;
    const ackRenderMs = heldAckRenderedAtMs - disarmCmdReceivedAtMs;
    assert.ok(
      grantToRenderMs >= 0 && grantToRenderMs <= 250,
      `Grant-to-render latency exceeded 250 ms bound: ${grantToRenderMs.toFixed(1)} ms`
    );
    assert.ok(
      browserDispatchMs >= 0 && browserDispatchMs <= 250,
      `Browser disarm dispatch exceeded 250 ms bound: ${browserDispatchMs.toFixed(1)} ms`
    );
    assert.ok(
      syntheticGrantToDisarmReceiptMs >= 0 && syntheticGrantToDisarmReceiptMs <= 350,
      `Synthetic grant-to-disarm receipt exceeded 350 ms bound: ${syntheticGrantToDisarmReceiptMs.toFixed(1)} ms`
    );
    assert.ok(
      ackRenderMs >= 0 && ackRenderMs <= 1000,
      `Synthetic ack render latency exceeded 1000 ms bound: ${ackRenderMs.toFixed(1)} ms`
    );
  } finally {
    if (timer) clearInterval(timer);
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Disarm stays available and dispatches immediately during delayed re-arm acknowledgement", async () => {
  assert.equal(fs.existsSync(path.join(DIST_DIR, "index.html")), true, "Run npm run build before operatorDisarm.spec.mjs");
  const { server, url } = await startDistServer();
  const browser = await chromium.launch({ headless: true });

  const state = {
    inhibited: true,
    epoch: 0,
    prevEpoch: 0,
    revokedEpoch: 0,
    eventSeq: 1,
    elapsedMs: 1000,
    ticks: 10,
    seq: 200,
    heldSeq: 200,
    reqId: "",
  };
  const receivedCmds = [];
  let timer = null;
  let delayedAckTimer = null;
  let delayedAckFired = false;
  let rearmReceivedAtMs = null;
  let disarmCmdReceivedAtMs = null;

  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();

    await page.routeWebSocket("ws://127.0.0.1:8081", (ws) => {
      const push = () => {
        try {
          ws.send(JSON.stringify(makePacket(state)));
        } catch {}
      };
      push();
      timer = setInterval(push, 40);

      ws.onMessage((msg) => {
        let parsed = null;
        try {
          parsed = JSON.parse(String(msg));
        } catch {
          return;
        }
        receivedCmds.push(parsed);
        if (handleSyncClock(state, parsed, push)) {
          return;
        }
        if (parsed.cmd === "rearm") {
          rearmReceivedAtMs = performance.now();
          // Intentionally delay active-state acknowledgement by 750 ms while still streaming MOTION_INHIBITED frames
          delayedAckTimer = setTimeout(() => {
            delayedAckFired = true;
            state.prevEpoch = state.epoch;
            state.epoch = 1;
            state.inhibited = false;
            state.reqId = parsed.request_id || "";
            push();
          }, 750);
        } else if (parsed.cmd === "disarm") {
          disarmCmdReceivedAtMs = performance.now();
          if (delayedAckTimer) {
            clearTimeout(delayedAckTimer);
            delayedAckTimer = null;
          }
          state.prevEpoch = state.epoch;
          state.revokedEpoch = state.epoch;
          state.epoch = state.epoch + 1;
          state.inhibited = true;
          state.heldSeq = state.seq;
          state.disarmReqId = parsed.request_id || "";
          state.disarmEpoch = state.epoch;
          state.disarmElapsedMs = state.elapsedMs;
          state.disarmOpId = "ui";
          push();
        }
      });

      ws.onClose(() => {
        if (timer) {
          clearInterval(timer);
          timer = null;
        }
        if (delayedAckTimer) {
          clearTimeout(delayedAckTimer);
          delayedAckTimer = null;
        }
      });
    });

    await page.goto(url);
    const rearmBtn = page.locator('[data-testid="rearm-button"]');
    await rearmBtn.waitFor({ state: "visible", timeout: 10000 });
    await page.waitForFunction(() => {
      const b = document.querySelector('[data-testid="rearm-button"]');
      return b && !b.hasAttribute("disabled");
    });

    const box = await rearmBtn.boundingBox();
    assert.ok(box, "Missing rearm-button bounding box");
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();

    // P1-V21-01 assertion: disarm button must mount immediately while re-arm ack is still pending (even while telemetry still reports MOTION_INHIBITED)
    const disarmBtn = page.locator('[data-testid="disarm-button"]');
    await disarmBtn.waitFor({ state: "visible", timeout: 5000 });
    assert.equal(
      await page.locator('[data-testid="authority-card"]').getAttribute("data-authority-phase"),
      "REARM_PENDING"
    );
    assert.equal(await disarmBtn.isDisabled(), false, "disarm-button must remain enabled while re-arm ack is pending");
    assert.match((await disarmBtn.textContent()) || "", /Disarm \/ Cancel re-arm/);

    // Release originating hold over swapped button without bounce-disarming
    await page.mouse.up();
    await page.waitForTimeout(50);
    assert.equal(receivedCmds.filter((c) => c.cmd === "disarm").length, 0, "Hold release must not bounce-disarm during pending re-arm");

    // Deliberately cancel/disarm before the 750 ms delayed active acknowledgement arrives
    const clickIssuedAtMs = performance.now();
    await disarmBtn.click();
    await page.waitForFunction(() => {
      const badge = document.querySelector('[data-testid="header-epoch-badge"]')?.textContent || "";
      const phase = document.querySelector('[data-testid="authority-card"]')?.getAttribute("data-authority-phase");
      return badge.includes("E1 HELD") && phase === "HELD_CONFIRMED";
    }, undefined, { timeout: 3000 });

    assert.notEqual(rearmReceivedAtMs, null, "Expected rearm command on WebSocket");
    assert.notEqual(disarmCmdReceivedAtMs, null, "Expected disarm command while rearm ack was pending");
    assert.equal(delayedAckFired, false, "Disarm must cancel before delayed active ack fires");
    const pendingIntervalMs = disarmCmdReceivedAtMs - rearmReceivedAtMs;
    const browserDispatchMs = disarmCmdReceivedAtMs - clickIssuedAtMs;
    assert.ok(pendingIntervalMs < 700, `Expected disarm during pending ack window (<700 ms), got ${pendingIntervalMs.toFixed(1)} ms`);
    assert.ok(
      browserDispatchMs >= 0 && browserDispatchMs <= 250,
      `Pending-rearm disarm dispatch exceeded 250 ms bound: ${browserDispatchMs.toFixed(1)} ms`
    );
    await rearmBtn.waitFor({ state: "visible", timeout: 3000 });
  } finally {
    if (timer) clearInterval(timer);
    if (delayedAckTimer) clearTimeout(delayedAckTimer);
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Unresolved authority phases persist across re-arm timeout, withheld disarm ack, gateway error, and reconnect until fresh held ack", async () => {
  assert.equal(fs.existsSync(path.join(DIST_DIR, "index.html")), true, "Run npm run build before operatorDisarm.spec.mjs");
  const { server, url } = await startDistServer();
  const browser = await chromium.launch({ headless: true });

  const state = {
    inhibited: true,
    epoch: 0,
    prevEpoch: 0,
    revokedEpoch: 0,
    eventSeq: 1,
    elapsedMs: 1000,
    ticks: 10,
    seq: 300,
    heldSeq: 300,
    reqId: "",
  };
  let timer = null;
  let wsCount = 0;
  let disarmAttempt = 0;
  let activeWs = null;

  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();

    await page.routeWebSocket("ws://127.0.0.1:8081", (ws) => {
      wsCount += 1;
      activeWs = ws;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      const push = () => {
        try {
          ws.send(JSON.stringify(makePacket(state)));
        } catch {}
      };
      push();
      timer = setInterval(push, 40);

      ws.onMessage((msg) => {
        let parsed = null;
        try {
          parsed = JSON.parse(String(msg));
        } catch {
          return;
        }
        if (handleSyncClock(state, parsed, push)) {
          return;
        }
        if (parsed.cmd === "rearm") {
          // Intentionally withhold active ack indefinitely so client re-arm timer expires into AUTHORITY_UNCONFIRMED
          return;
        }
        if (parsed.cmd === "disarm") {
          disarmAttempt += 1;
          if (disarmAttempt === 1) {
            // 1st disarm: withhold held ack while stale epoch=0 MOTION_INHIBITED ticks keep arriving
            return;
          }
          if (disarmAttempt === 2) {
            // 2nd disarm: simulate gateway target_unavailable error
            ws.send(JSON.stringify({ gateway_error: "target_unavailable", cmd: "disarm" }));
            return;
          }
          if (disarmAttempt === 3) {
            // 3rd disarm: simulate gateway target_write_failed error
            ws.send(JSON.stringify({ gateway_error: "target_write_failed", cmd: "disarm" }));
            return;
          }
          // 4th disarm: issue genuine held ack on epoch 1
          state.prevEpoch = state.epoch;
          state.revokedEpoch = state.epoch;
          state.epoch = 1;
          state.inhibited = true;
          state.heldSeq = state.seq;
          state.disarmReqId = parsed.request_id || "";
          state.disarmEpoch = state.epoch;
          state.disarmElapsedMs = state.elapsedMs;
          state.disarmOpId = "ui";
          push();
        }
      });

      ws.onClose(() => {
        if (timer) {
          clearInterval(timer);
          timer = null;
        }
      });
    });

    await page.goto(url);
    const card = page.locator('[data-testid="authority-card"]');
    const rearmBtn = page.locator('[data-testid="rearm-button"]');
    const disarmBtn = page.locator('[data-testid="disarm-button"]');
    await rearmBtn.waitFor({ state: "visible", timeout: 10000 });
    await page.waitForFunction(() => {
      const b = document.querySelector('[data-testid="rearm-button"]');
      return b && !b.hasAttribute("disabled");
    });
    assert.equal(await card.getAttribute("data-authority-phase"), "HELD_CONFIRMED");

    // 1) Hold rearm until REARM_PENDING mounts Disarm CTA, then release hold without bouncing
    const box = await rearmBtn.boundingBox();
    assert.ok(box, "Missing rearm-button bounding box");
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await disarmBtn.waitFor({ state: "visible", timeout: 5000 });
    assert.equal(await card.getAttribute("data-authority-phase"), "REARM_PENDING");
    await page.mouse.up();

    // 2) Wait for REARM_TIMEOUT_MS (>3000 ms) into AUTHORITY_UNCONFIRMED; stale epoch=0 frames must NOT clear it
    await page.waitForFunction(() => {
      return document.querySelector('[data-testid="authority-card"]')?.getAttribute("data-authority-phase") === "AUTHORITY_UNCONFIRMED";
    }, undefined, { timeout: 6000 });
    await page.waitForTimeout(160);
    assert.equal(await card.getAttribute("data-authority-phase"), "AUTHORITY_UNCONFIRMED");
    assert.equal(await rearmBtn.count(), 0, "Re-arm CTA must not mount while authority is unconfirmed");
    assert.equal(await disarmBtn.isDisabled(), false, "Disarm CTA must stay enabled while authority is unconfirmed");

    // 3) 1st Disarm with withheld ack transitions to DISARM_PENDING and persists across epoch=0 ticks
    await disarmBtn.click();
    await page.waitForFunction(() => {
      return document.querySelector('[data-testid="authority-card"]')?.getAttribute("data-authority-phase") === "DISARM_PENDING";
    }, undefined, { timeout: 2000 });
    await page.waitForTimeout(160);
    assert.equal(await card.getAttribute("data-authority-phase"), "DISARM_PENDING");
    assert.equal(await disarmBtn.isDisabled(), false, "Disarm retry must remain enabled in DISARM_PENDING");
    assert.match((await disarmBtn.textContent()) || "", /Disarm pending \(retry\)/);

    // 4) 2nd Disarm hits gateway target_unavailable -> AUTHORITY_UNCONFIRMED with unified indicators/locks
    await disarmBtn.click();
    await page.waitForFunction(() => {
      const cardEl = document.querySelector('[data-testid="authority-card"]');
      const badge = document.querySelector('[data-testid="header-epoch-badge"]');
      const readiness = document.querySelector('[data-testid="readiness-label"]');
      const parkBtn = document.querySelector('[data-testid="park-safe-btn"]');
      return (
        cardEl?.getAttribute("data-authority-phase") === "AUTHORITY_UNCONFIRMED" &&
        (cardEl?.textContent || "").includes("target_unavailable") &&
        (cardEl?.textContent || "").includes("Authority unconfirmed") &&
        (badge?.textContent || "") === "E0 UNCONFIRMED" &&
        (readiness?.textContent || "") === "Awaiting confirmation" &&
        Boolean(parkBtn?.hasAttribute("disabled"))
      );
    }, undefined, { timeout: 2000 });
    assert.equal(await disarmBtn.isDisabled(), false);

    // 4b) 3rd Disarm hits gateway target_write_failed -> stays AUTHORITY_UNCONFIRMED with error notice
    await disarmBtn.click();
    await page.waitForFunction(() => {
      const cardEl = document.querySelector('[data-testid="authority-card"]');
      return (
        cardEl?.getAttribute("data-authority-phase") === "AUTHORITY_UNCONFIRMED" &&
        (cardEl?.textContent || "").includes("target_write_failed")
      );
    }, undefined, { timeout: 2000 });
    assert.equal(await disarmBtn.isDisabled(), false);

    // 5) Drop and reconnect WebSocket -> must stay AUTHORITY_UNCONFIRMED on epoch=0 frames after reconnect
    const prevWsCount = wsCount;
    assert.ok(activeWs, "Expected active WebSocket connection");
    activeWs.close();
    await page.waitForFunction(
      (expectedMin) => window.__aegisWsReconnectCheck === undefined || expectedMin > 0,
      prevWsCount + 1
    );
    const deadline = Date.now() + 5000;
    while (wsCount < prevWsCount + 1 && Date.now() < deadline) {
      await page.waitForTimeout(50);
    }
    assert.ok(wsCount >= prevWsCount + 1, "Expected WebSocket client to reconnect after server drop");
    await page.waitForFunction(() => {
      const b = document.querySelector('[data-testid="disarm-button"]');
      return b && !b.hasAttribute("disabled");
    }, undefined, { timeout: 4000 });
    await page.waitForTimeout(160);
    assert.equal(await card.getAttribute("data-authority-phase"), "AUTHORITY_UNCONFIRMED");

    // 6) Final deliberate Disarm receives epoch=1 held ack -> resolves cleanly to HELD_CONFIRMED
    await disarmBtn.click();
    await page.waitForFunction(() => {
      const badge = document.querySelector('[data-testid="header-epoch-badge"]')?.textContent || "";
      const phase = document.querySelector('[data-testid="authority-card"]')?.getAttribute("data-authority-phase");
      return badge.includes("E1 HELD") && phase === "HELD_CONFIRMED";
    }, undefined, { timeout: 3000 });
    await rearmBtn.waitFor({ state: "visible", timeout: 3000 });
  } finally {
    if (timer) clearInterval(timer);
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Uncorrelated rearm_rejections_count increment retains disarm in AUTHORITY_UNCONFIRMED until correlated grant or hold", async () => {
  assert.equal(fs.existsSync(path.join(DIST_DIR, "index.html")), true, "Run npm run build before operatorDisarm.spec.mjs");
  const { server, url } = await startDistServer();
  const browser = await chromium.launch({ headless: true });

  const state = {
    inhibited: true,
    epoch: 0,
    prevEpoch: 0,
    revokedEpoch: 0,
    eventSeq: 1,
    elapsedMs: 1000,
    ticks: 10,
    seq: 500,
    heldSeq: 500,
    reqId: "",
    rearmRejections: 0,
  };
  let timer = null;
  let pushFn = null;

  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();

    await page.routeWebSocket("ws://127.0.0.1:8081", (ws) => {
      pushFn = () => {
        try {
          const pkt = makePacket(state);
          pkt.rearm_rejections_count = state.rearmRejections;
          ws.send(JSON.stringify(pkt));
        } catch {}
      };
      pushFn();
      timer = setInterval(pushFn, 40);

      ws.onMessage((msg) => {
        let parsed = null;
        try {
          parsed = JSON.parse(String(msg));
        } catch {
          return;
        }
        if (handleSyncClock(state, parsed, pushFn)) {
          return;
        }
        if (parsed.cmd === "rearm") {
          // Do not correlate this request_id; next step simulates an unrelated cumulative rejection bump
          return;
        }
      });

      ws.onClose(() => {
        if (timer) {
          clearInterval(timer);
          timer = null;
        }
      });
    });

    await page.goto(url);
    const card = page.locator('[data-testid="authority-card"]');
    const rearmBtn = page.locator('[data-testid="rearm-button"]');
    const disarmBtn = page.locator('[data-testid="disarm-button"]');
    const parkBtn = page.locator('[data-testid="park-safe-btn"]');
    await rearmBtn.waitFor({ state: "visible", timeout: 10000 });
    await page.waitForFunction(() => {
      const b = document.querySelector('[data-testid="rearm-button"]');
      return b && !b.hasAttribute("disabled");
    });

    // 1) Hold rearm into REARM_PENDING and check unified presentation
    const box = await rearmBtn.boundingBox();
    assert.ok(box, "Missing rearm-button bounding box");
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await disarmBtn.waitFor({ state: "visible", timeout: 5000 });
    await page.mouse.up();
    await page.waitForFunction(() => {
      const c = document.querySelector('[data-testid="authority-card"]');
      const h = document.querySelector('[data-testid="header-epoch-badge"]');
      const r = document.querySelector('[data-testid="readiness-label"]');
      return (
        c?.getAttribute("data-authority-phase") === "REARM_PENDING" &&
        (h?.textContent || "") === "E0 RE-ARM PENDING" &&
        (c?.textContent || "").includes("Re-arm pending") &&
        (r?.textContent || "") === "Re-arm pending"
      );
    }, undefined, { timeout: 3000 });
    assert.equal(await parkBtn.isDisabled(), true);
    assert.equal(await disarmBtn.isDisabled(), false);

    // 2) Inject uncorrelated rearm_rejections_count increment at epoch=0 -> MUST stay unresolved in AUTHORITY_UNCONFIRMED
    state.rearmRejections = 1;
    state.eventSeq += 1;
    pushFn();

    await page.waitForFunction(() => {
      const c = document.querySelector('[data-testid="authority-card"]');
      const h = document.querySelector('[data-testid="header-epoch-badge"]');
      const r = document.querySelector('[data-testid="readiness-label"]');
      return (
        c?.getAttribute("data-authority-phase") === "AUTHORITY_UNCONFIRMED" &&
        (h?.textContent || "") === "E0 UNCONFIRMED" &&
        (r?.textContent || "") === "Awaiting confirmation" &&
        (c?.textContent || "").includes("Uncorrelated re-arm rejection observed")
      );
    }, undefined, { timeout: 3000 });
    await page.waitForTimeout(160);
    assert.equal(await card.getAttribute("data-authority-phase"), "AUTHORITY_UNCONFIRMED");
    assert.equal(await rearmBtn.count(), 0, "Uncorrelated rejection must NOT unmount Disarm or mount Re-arm");
    assert.equal(await parkBtn.isDisabled(), true);
    assert.equal(await disarmBtn.isDisabled(), false);

    // 3) Delayed active grant on epoch=1 -> transitions cleanly to ACTIVE_CONFIRMED
    state.prevEpoch = 0;
    state.epoch = 1;
    state.inhibited = false;
    state.eventSeq += 1;
    pushFn();

    await page.waitForFunction(() => {
      const c = document.querySelector('[data-testid="authority-card"]');
      const h = document.querySelector('[data-testid="header-epoch-badge"]');
      const d = document.querySelector('[data-testid="disarm-button"]');
      const p = document.querySelector('[data-testid="park-safe-btn"]');
      return (
        c?.getAttribute("data-authority-phase") === "ACTIVE_CONFIRMED" &&
        (h?.textContent || "") === "EPOCH 1 ACTIVE" &&
        (d?.textContent || "").includes("Disarm stage & laser") &&
        p &&
        !p.hasAttribute("disabled")
      );
    }, undefined, { timeout: 3000 });
  } finally {
    if (timer) clearInterval(timer);
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Driver SIGSEGV unconfirmed hold resolves to HELD_CONFIRMED on same-epoch respawn and ACTIVE_CONFIRMED on re-arm", async () => {
  assert.equal(fs.existsSync(path.join(DIST_DIR, "index.html")), true, "Run npm run build before operatorDisarm.spec.mjs");
  const { server, url } = await startDistServer();
  const browser = await chromium.launch({ headless: true });

  const state = {
    inhibited: false,
    motionMode: "MOTION_ALLOWED",
    epoch: 1,
    prevEpoch: 0,
    revokedEpoch: 0,
    eventSeq: 2,
    elapsedMs: 2000,
    ticks: 50,
    seq: 400,
    heldSeq: 350,
    reqId: "cap-rearm-1",
    driverOnline: true,
    actuatorConfirmed: true,
    rearmEligible: false,
    cbfActive: false,
    appliedLaserMw: 850,
  };
  let timer = null;
  let pushFn = null;

  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();

    await page.routeWebSocket("ws://127.0.0.1:8081", (ws) => {
      pushFn = () => {
        try {
          ws.send(JSON.stringify(makePacket(state)));
        } catch {}
      };
      pushFn();
      timer = setInterval(pushFn, 40);

      ws.onMessage((raw) => {
        try {
          handleSyncClock(state, JSON.parse(String(raw)), pushFn);
        } catch {}
      });

      ws.onClose(() => {
        if (timer) {
          clearInterval(timer);
          timer = null;
        }
      });
    });

    await page.goto(url);
    const card = page.locator('[data-testid="authority-card"]');
    const disarmBtn = page.locator('[data-testid="disarm-button"]');
    const rearmBtn = page.locator('[data-testid="rearm-button"]');
    await page.waitForFunction(
      () => document.querySelector('[data-testid="authority-card"]')?.getAttribute("data-authority-phase") === "ACTIVE_CONFIRMED",
      undefined,
      { timeout: 10000 }
    );
    await disarmBtn.waitFor({ state: "visible", timeout: 3000 });
    assert.equal(await card.getAttribute("data-authority-phase"), "ACTIVE_CONFIRMED");

    // 1) Driver SIGSEGV at epoch 2: MOTION_INHIBITED while actuator_output_confirmed=false -> AUTHORITY_UNCONFIRMED
    state.prevEpoch = 1;
    state.revokedEpoch = 1;
    state.epoch = 2;
    state.inhibited = true;
    state.motionMode = "MOTION_INHIBITED";
    state.driverOnline = false;
    state.actuatorConfirmed = false;
    state.rearmEligible = false;
    state.appliedLaserMw = 0;
    state.eventSeq += 1;
    pushFn();

    await page.waitForFunction(() => {
      const c = document.querySelector('[data-testid="authority-card"]');
      return (
        c?.getAttribute("data-authority-phase") === "AUTHORITY_UNCONFIRMED" &&
        (c?.textContent || "").includes("Arbiter inhibited without confirmed actuator hold")
      );
    }, undefined, { timeout: 3000 });
    assert.equal(await disarmBtn.isDisabled(), false, "Disarm must stay enabled during unconfirmed driver fault hold");
    assert.equal(await rearmBtn.count(), 0, "Re-arm must stay hidden while driver hold output is unconfirmed");

    // 2) Driver respawns at SAME epoch 2 with actuator_output_confirmed=true -> HELD_CONFIRMED + re-arm enabled
    state.driverOnline = true;
    state.actuatorConfirmed = true;
    state.rearmEligible = true;
    state.eventSeq += 1;
    pushFn();

    await page.waitForFunction(() => {
      const c = document.querySelector('[data-testid="authority-card"]');
      const b = document.querySelector('[data-testid="rearm-button"]');
      return (
        c?.getAttribute("data-authority-phase") === "HELD_CONFIRMED" &&
        Boolean(b) &&
        !b.hasAttribute("disabled") &&
        !(c?.textContent || "").includes("Arbiter inhibited without confirmed actuator hold")
      );
    }, undefined, { timeout: 3000 });

    // 3) External/headless re-arm advances to epoch 3 (MOTION_LIMITED with CBF active, 0 mW) -> ACTIVE_CONFIRMED
    state.prevEpoch = 2;
    state.epoch = 3;
    state.inhibited = false;
    state.motionMode = "MOTION_LIMITED";
    state.rearmEligible = false;
    state.cbfActive = true;
    state.appliedLaserMw = 0;
    state.reqId = "cap-rearm-2";
    state.eventSeq += 1;
    pushFn();

    await page.waitForFunction(() => {
      const c = document.querySelector('[data-testid="authority-card"]');
      const b = document.querySelector('[data-testid="disarm-button"]');
      return (
        c?.getAttribute("data-authority-phase") === "ACTIVE_CONFIRMED" &&
        (b?.textContent || "").includes("Disarm stage & laser") &&
        !(c?.textContent || "").includes("Arbiter inhibited without confirmed actuator hold")
      );
    }, undefined, { timeout: 3000 });
  } finally {
    if (timer) clearInterval(timer);
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Viewport, Diagnostics drawer, header badge, and AuthorityCard stay coherent across all 5 authority phases", async () => {
  assert.equal(fs.existsSync(path.join(DIST_DIR, "index.html")), true, "Run npm run build before operatorDisarm.spec.mjs");
  const { server, url } = await startDistServer();
  const browser = await chromium.launch({ headless: true });

  const state = {
    inhibited: true,
    epoch: 0,
    prevEpoch: 0,
    revokedEpoch: 0,
    eventSeq: 1,
    elapsedMs: 1000,
    ticks: 10,
    seq: 100,
    heldSeq: 100,
    reqId: "",
    rearmRejections: 0,
    withholdRearmAck: false,
  };
  let timer = null;
  let pushFn = null;
  let setTargetSent = 0;

  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();

    await page.routeWebSocket("ws://127.0.0.1:8081", (ws) => {
      pushFn = () => {
        try {
          ws.send(JSON.stringify(makePacket(state)));
        } catch {}
      };
      pushFn();
      timer = setInterval(pushFn, 40);

      ws.onMessage((raw) => {
        let parsed;
        try {
          parsed = JSON.parse(raw);
        } catch {
          return;
        }
        if (handleSyncClock(state, parsed, pushFn)) {
          return;
        }
        if (parsed.cmd === "set_target") {
          setTargetSent += 1;
        } else if (parsed.cmd === "rearm" && !state.withholdRearmAck) {
          setTimeout(() => {
            if (!state.inhibited) return;
            state.prevEpoch = state.epoch;
            state.epoch += 1;
            state.inhibited = false;
            state.reqId = parsed.request_id || "rearm-coherence";
            state.eventSeq += 1;
            pushFn();
          }, 420);
        } else if (parsed.cmd === "disarm") {
          setTimeout(() => {
            state.prevEpoch = state.epoch;
            state.epoch += 1;
            state.inhibited = true;
            state.heldSeq = state.seq;
            state.reqId = state.reqId || "prior-grant";
            state.disarmReqId = parsed.request_id || "";
            state.disarmEpoch = state.epoch;
            state.disarmElapsedMs = state.elapsedMs;
            state.disarmOpId = "ui";
            state.eventSeq += 1;
            pushFn();
          }, 420);
        }
      });

      ws.onClose(() => {
        if (timer) {
          clearInterval(timer);
          timer = null;
        }
      });
    });

    await page.goto(url);
    const rearmBtn = page.locator('[data-testid="rearm-button"]');
    await rearmBtn.waitFor({ state: "visible", timeout: 10000 });
    await page.click('[data-testid="inspect-trace-btn"]');
    await page.waitForSelector('[data-testid="drawer-active-epoch"]', { timeout: 5000 });
    await page.waitForFunction(
      () => document.querySelector('[data-testid="viewport-status-text"]')?.textContent?.trim() === "Hold active",
      undefined,
      { timeout: 3000 }
    );

    const snapUi = async () =>
      page.evaluate(() => ({
        phase: document.querySelector('[data-testid="authority-card"]')?.getAttribute("data-authority-phase"),
        header: document.querySelector('[data-testid="header-epoch-badge"]')?.textContent?.trim(),
        vpStatus: document.querySelector('[data-testid="viewport-status-text"]')?.textContent?.trim(),
        vpTarget: document.querySelector('[data-testid="viewport-canvas"]')?.getAttribute("data-target-label"),
        vpFrozen: document.querySelector('[data-testid="stage-viewport"]')?.getAttribute("data-frozen"),
        drawerEpoch: document.querySelector('[data-testid="drawer-active-epoch"]')?.textContent?.trim(),
      }));

    // Phase 1: HELD_CONFIRMED
    const p1 = await snapUi();
    assert.equal(p1.phase, "HELD_CONFIRMED");
    assert.equal(p1.vpStatus, "Hold active");
    assert.equal(p1.vpTarget, "Planner target (held)");
    assert.equal(p1.vpFrozen, "true");
    assert.equal(p1.drawerEpoch, "None (Held)");
    await page.click('[data-testid="stage-viewport"]');
    assert.equal(setTargetSent, 0, "Target drag must be disabled in HELD_CONFIRMED");

    // Hold re-arm -> Phase 2: REARM_PENDING
    const box = await rearmBtn.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.waitForFunction(
      () => document.querySelector('[data-testid="authority-card"]')?.getAttribute("data-authority-phase") === "REARM_PENDING",
      undefined,
      { timeout: 3000, polling: "raf" }
    );
    await page.mouse.up();

    const p2 = await snapUi();
    assert.equal(p2.phase, "REARM_PENDING");
    assert.equal(p2.header, "E0 RE-ARM PENDING");
    assert.equal(p2.vpStatus, "Re-arm pending");
    assert.equal(p2.vpTarget, "Target (pending)");
    assert.equal(p2.vpFrozen, "true");
    assert.equal(p2.drawerEpoch, "Re-arm pending (last: E0 held)");
    await page.click('[data-testid="stage-viewport"]');
    assert.equal(setTargetSent, 0, "Target drag must remain disabled in REARM_PENDING");

    // Wait for grant -> Phase 3: ACTIVE_CONFIRMED
    await page.waitForFunction(
      () => document.querySelector('[data-testid="authority-card"]')?.getAttribute("data-authority-phase") === "ACTIVE_CONFIRMED",
      undefined,
      { timeout: 4000 }
    );
    const p3 = await snapUi();
    assert.equal(p3.phase, "ACTIVE_CONFIRMED");
    assert.equal(p3.header, "EPOCH 1 ACTIVE");
    assert.equal(p3.vpStatus, "Live · 30 Hz loop");
    assert.equal(p3.vpTarget, "AI target (drag)");
    assert.equal(p3.vpFrozen, "false");
    assert.equal(p3.drawerEpoch, "Epoch 1");
    await page.click('[data-testid="stage-viewport"]');
    assert.equal(setTargetSent, 1, "Target drag must dispatch when ACTIVE_CONFIRMED");

    // Trigger Disarm -> Phase 4: DISARM_PENDING
    await page.click('[data-testid="disarm-button"]');
    await page.waitForFunction(
      () => document.querySelector('[data-testid="authority-card"]')?.getAttribute("data-authority-phase") === "DISARM_PENDING",
      undefined,
      { timeout: 2000, polling: "raf" }
    );
    const p4 = await snapUi();
    assert.equal(p4.phase, "DISARM_PENDING");
    assert.equal(p4.header, "E1 DISARM PENDING");
    assert.equal(p4.vpStatus, "Disarm pending");
    assert.equal(p4.vpTarget, "Target (pending)");
    assert.equal(p4.drawerEpoch, "Disarm pending (last: E1 active)");
    await page.click('[data-testid="stage-viewport"]');
    assert.equal(setTargetSent, 1, "Target drag must be blocked during DISARM_PENDING");

    // Wait for disarm completion -> HELD_CONFIRMED
    await page.waitForFunction(
      () => document.querySelector('[data-testid="authority-card"]')?.getAttribute("data-authority-phase") === "HELD_CONFIRMED",
      undefined,
      { timeout: 4000 }
    );

    // Phase 5: AUTHORITY_UNCONFIRMED via withheld ack on re-arm + uncorrelated rejection
    await rearmBtn.waitFor({ state: "visible", timeout: 4000 });
    const box2 = await rearmBtn.boundingBox();
    state.withholdRearmAck = true;
    await page.mouse.move(box2.x + box2.width / 2, box2.y + box2.height / 2);
    await page.mouse.down();
    await page.waitForFunction(
      () => document.querySelector('[data-testid="authority-card"]')?.getAttribute("data-authority-phase") === "REARM_PENDING",
      undefined,
      { timeout: 3000, polling: "raf" }
    );
    await page.mouse.up();
    state.rearmRejections += 1;
    state.eventSeq += 1;
    pushFn();
    await page.waitForFunction(
      () => document.querySelector('[data-testid="authority-card"]')?.getAttribute("data-authority-phase") === "AUTHORITY_UNCONFIRMED",
      undefined,
      { timeout: 3000 }
    );
    const p5 = await snapUi();
    assert.equal(p5.phase, "AUTHORITY_UNCONFIRMED");
    assert.equal(p5.header, "E2 UNCONFIRMED");
    assert.equal(p5.vpStatus, "Authority unconfirmed");
    assert.equal(p5.vpTarget, "Target (unconfirmed)");
    assert.equal(p5.drawerEpoch, "Unconfirmed (last: E2 held)");
    await page.click('[data-testid="stage-viewport"]');
    assert.equal(setTargetSent, 1, "Target drag must remain blocked during AUTHORITY_UNCONFIRMED");
  } finally {
    if (timer) clearInterval(timer);
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Stale held telemetry preserves best-effort Disarm over connected WebSocket", async () => {
  assert.equal(fs.existsSync(path.join(DIST_DIR, "index.html")), true, "Run npm run build before operatorDisarm.spec.mjs");
  const { server, url } = await startDistServer();
  const browser = await chromium.launch({ headless: true });

  const state = {
    inhibited: true,
    epoch: 0,
    prevEpoch: 0,
    revokedEpoch: 0,
    eventSeq: 1,
    elapsedMs: 1000,
    ticks: 10,
    seq: 100,
    heldSeq: 100,
    reqId: "",
  };
  let timer = null;
  let pushFn = null;
  let pausedTelemetry = false;
  let disarmCount = 0;

  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();

    await page.routeWebSocket("ws://127.0.0.1:8081", (ws) => {
      pushFn = () => {
        try {
          ws.send(JSON.stringify(makePacket(state)));
        } catch {}
      };
      pushFn();
      timer = setInterval(() => {
        if (!pausedTelemetry) pushFn();
      }, 40);

      ws.onMessage((raw) => {
        let parsed;
        try {
          parsed = JSON.parse(raw);
        } catch {
          return;
        }
        if (handleSyncClock(state, parsed, pushFn)) {
          return;
        }
        if (parsed.cmd === "disarm") {
          disarmCount += 1;
          setTimeout(() => {
            state.prevEpoch = state.epoch;
            state.epoch += 1;
            state.inhibited = true;
            state.heldSeq = state.seq;
            state.disarmReqId = parsed.request_id || "";
            state.disarmEpoch = state.epoch;
            state.disarmElapsedMs = state.elapsedMs;
            state.disarmOpId = "ui";
            state.eventSeq += 1;
            pausedTelemetry = false;
            pushFn();
          }, 120);
        }
      });

      ws.onClose(() => {
        if (timer) {
          clearInterval(timer);
          timer = null;
        }
      });
    });

    await page.goto(url);
    const card = page.locator('[data-testid="authority-card"]');
    const rearmBtn = page.locator('[data-testid="rearm-button"]');
    const disarmBtn = page.locator('[data-testid="disarm-button"]');
    await page.waitForFunction(() => {
      const c = document.querySelector('[data-testid="authority-card"]');
      const b = document.querySelector('[data-testid="rearm-button"]');
      return c?.getAttribute("data-authority-phase") === "HELD_CONFIRMED" && Boolean(b && !b.hasAttribute("disabled"));
    }, undefined, { timeout: 10000 });
    assert.equal(await card.getAttribute("data-authority-phase"), "HELD_CONFIRMED");

    // Halt telemetry without closing WS until sample age makes feed stale/unavailable
    pausedTelemetry = true;
    await page.waitForFunction(() => {
      const btn = document.querySelector('[data-testid="disarm-button"]');
      return Boolean(btn) && !btn.hasAttribute("disabled") && (btn.textContent || "").includes("Disarm (telemetry stale)");
    }, undefined, { timeout: 4000 });

    await disarmBtn.click();
    await page.waitForFunction(
      () => document.querySelector('[data-testid="authority-card"]')?.getAttribute("data-authority-phase") === "HELD_CONFIRMED" &&
            Boolean(document.querySelector('[data-testid="rearm-button"]')),
      undefined,
      { timeout: 4000 }
    );
    assert.equal(disarmCount, 1, "Disarm must dispatch over open WebSocket while held telemetry is stale");
  } finally {
    if (timer) clearInterval(timer);
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Contradictory active authority telemetry falls back fail-closed to AUTHORITY_UNCONFIRMED", async () => {
  assert.equal(fs.existsSync(path.join(DIST_DIR, "index.html")), true, "Run npm run build before operatorDisarm.spec.mjs");
  const { server, url } = await startDistServer();
  const browser = await chromium.launch({ headless: true });

  const state = {
    inhibited: false,
    motionMode: "MOTION_ALLOWED",
    epoch: 1,
    prevEpoch: 0,
    revokedEpoch: 0,
    eventSeq: 2,
    elapsedMs: 2000,
    ticks: 50,
    seq: 400,
    heldSeq: 350,
    reqId: "cap-rearm-1",
    driverOnline: true,
    actuatorConfirmed: true,
    rearmEligible: false,
    appliedLaserMw: 850,
  };
  let timer = null;
  let pushRawFn = null;
  let setTargetSent = 0;

  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();

    await page.routeWebSocket("ws://127.0.0.1:8081", (ws) => {
      pushRawFn = (pkt) => {
        try {
          ws.send(JSON.stringify(pkt));
        } catch {}
      };
      const push = () => pushRawFn(makePacket(state));
      push();
      timer = setInterval(push, 40);
      ws.onMessage((raw) => {
        try {
          const parsed = JSON.parse(raw);
          if (handleSyncClock(state, parsed, push)) return;
          if (parsed.cmd === "set_target") setTargetSent += 1;
        } catch {}
      });
      ws.onClose(() => {
        if (timer) {
          clearInterval(timer);
          timer = null;
        }
      });
    });

    await page.goto(url);
    await page.waitForFunction(
      () => document.querySelector('[data-testid="authority-card"]')?.getAttribute("data-authority-phase") === "ACTIVE_CONFIRMED",
      undefined,
      { timeout: 10000 }
    );

    // 1) Unconfirmed hardware output while active -> AUTHORITY_UNCONFIRMED, drag/park locked
    state.actuatorConfirmed = false;
    state.eventSeq += 1;
    await page.waitForFunction(() => {
      const card = document.querySelector('[data-testid="authority-card"]');
      const park = document.querySelector('[data-testid="park-safe-btn"]');
      const disarm = document.querySelector('[data-testid="disarm-button"]');
      return (
        card?.getAttribute("data-authority-phase") === "AUTHORITY_UNCONFIRMED" &&
        Boolean(park?.hasAttribute("disabled")) &&
        Boolean(disarm && !disarm.hasAttribute("disabled"))
      );
    }, undefined, { timeout: 3000 });
    await page.click('[data-testid="stage-viewport"]');
    assert.equal(setTargetSent, 0, "Target drag must be blocked when actuator output is unconfirmed");

    // 2) Restore active, then inject exact schema-impossible active packet (driver_online=false, revoked_epoch=3)
    state.actuatorConfirmed = true;
    state.epoch = 2;
    state.prevEpoch = 1;
    state.eventSeq += 1;
    await page.waitForFunction(
      () => document.querySelector('[data-testid="authority-card"]')?.getAttribute("data-authority-phase") === "ACTIVE_CONFIRMED",
      undefined,
      { timeout: 3000 }
    );
    clearInterval(timer);
    timer = null;
    const bad = makePacket(state);
    bad.motion_mode = "MOTION_ALLOWED";
    bad.driver_online = false;
    bad.actuator_output_confirmed = false;
    bad.authority_epoch = 3;
    bad.revoked_epoch = 3;
    pushRawFn(bad);

    await page.waitForFunction(() => {
      const card = document.querySelector('[data-testid="authority-card"]');
      return (
        card?.getAttribute("data-authority-phase") === "AUTHORITY_UNCONFIRMED" &&
        (card?.textContent || "").includes("Contradictory telemetry packet rejected")
      );
    }, undefined, { timeout: 3000 });
    await page.click('[data-testid="stage-viewport"]');
    assert.equal(setTargetSent, 0, "Contradictory active packet must never confirm target dragging");
  } finally {
    if (timer) clearInterval(timer);
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Delayed historical active telemetry triggers AUTHORITY_UNCONFIRMED until live held ack arrives", async () => {
  assert.equal(fs.existsSync(path.join(DIST_DIR, "index.html")), true, "Run npm run build before operatorDisarm.spec.mjs");
  const { server, url } = await startDistServer();
  const browser = await chromium.launch({ headless: true });

  const state = {
    inhibited: false,
    motionMode: "MOTION_ALLOWED",
    epoch: 1,
    prevEpoch: 0,
    revokedEpoch: 0,
    eventSeq: 2,
    elapsedMs: 2000,
    ticks: 50,
    seq: 400,
    heldSeq: 350,
    reqId: "cap-rearm-1",
    lagOffsetMs: 0,
    rearmEligible: false,
    appliedLaserMw: 850,
  };
  let timer = null;
  let delayedMode = false;
  let setTargetSent = 0;

  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();

    await page.routeWebSocket("ws://127.0.0.1:8081", (ws) => {
      const push = () => {
        try {
          if (delayedMode) {
            state.lagOffsetMs += 38;
          }
          ws.send(JSON.stringify(makePacket(state)));
        } catch {}
      };
      push();
      timer = setInterval(push, 50);
      ws.onMessage((raw) => {
        try {
          const parsed = JSON.parse(raw);
          if (!delayedMode && handleSyncClock(state, parsed, push)) return;
          if (parsed.cmd === "set_target") setTargetSent += 1;
        } catch {}
      });
      ws.onClose(() => {
        if (timer) {
          clearInterval(timer);
          timer = null;
        }
      });
    });

    await page.goto(url);
    await page.waitForFunction(
      () => document.querySelector('[data-testid="authority-card"]')?.getAttribute("data-authority-phase") === "ACTIVE_CONFIRMED",
      undefined,
      { timeout: 10000 }
    );

    // Replay sluggish historical Epoch 1 active frames every 50 ms (zero receive timeout gap)
    // while source elapsed_ms slips >300 ms behind anchored clock and target transitions to Epoch 2 held.
    delayedMode = true;
    await page.waitForFunction(() => {
      const card = document.querySelector('[data-testid="authority-card"]');
      const vpStatus = document.querySelector('[data-testid="viewport-status-text"]')?.textContent?.trim();
      const park = document.querySelector('[data-testid="park-safe-btn"]');
      return (
        card?.getAttribute("data-authority-phase") === "AUTHORITY_UNCONFIRMED" &&
        vpStatus === "Telemetry delayed" &&
        Boolean(park?.hasAttribute("disabled"))
      );
    }, undefined, { timeout: 3000 });
    await page.click('[data-testid="stage-viewport"]');
    assert.equal(setTargetSent, 0, "Delayed historical active frames must block target dragging");

    // Switch back to real-time Epoch 2 HELD_CONFIRMED delivery -> resolves cleanly to E2 HELD · E1 REVOKED
    delayedMode = false;
    state.lagOffsetMs = 0;
    state.prevEpoch = 1;
    state.revokedEpoch = 1;
    state.epoch = 2;
    state.inhibited = true;
    state.motionMode = "MOTION_INHIBITED";
    state.rearmEligible = true;
    state.appliedLaserMw = 0;
    state.eventSeq += 1;

    await page.waitForFunction(() => {
      const card = document.querySelector('[data-testid="authority-card"]');
      const badge = document.querySelector('[data-testid="header-epoch-badge"]')?.textContent?.trim();
      return (
        card?.getAttribute("data-authority-phase") === "HELD_CONFIRMED" &&
        badge === "E2 HELD · E1 REVOKED"
      );
    }, undefined, { timeout: 3000 });
  } finally {
    if (timer) clearInterval(timer);
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Contradictory held schema-2 telemetry rejects re-arm into AUTHORITY_UNCONFIRMED until fresh epoch hold (P1-V26-01)", async () => {
  assert.equal(fs.existsSync(path.join(DIST_DIR, "index.html")), true, "Run npm run build before operatorDisarm.spec.mjs");
  const { server, url } = await startDistServer();
  const browser = await chromium.launch({ headless: true });

  const state = {
    inhibited: true,
    motionMode: "MOTION_INHIBITED",
    epoch: 0,
    prevEpoch: 0,
    revokedEpoch: 0,
    eventSeq: 1,
    elapsedMs: 1200,
    ticks: 20,
    seq: 200,
    heldSeq: 200,
    reqId: "",
    driverOnline: true,
    actuatorConfirmed: true,
    rearmEligible: true,
    appliedLaserMw: 0,
  };
  let timer = null;
  let pushRawFn = null;

  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();

    await page.routeWebSocket("ws://127.0.0.1:8081", (ws) => {
      pushRawFn = (pkt) => {
        try {
          ws.send(JSON.stringify(pkt));
        } catch {}
      };
      const push = () => pushRawFn(makePacket(state));
      push();
      timer = setInterval(push, 40);
      ws.onMessage((raw) => {
        try {
          handleSyncClock(state, JSON.parse(String(raw)), push);
        } catch {}
      });
      ws.onClose(() => {
        if (timer) {
          clearInterval(timer);
          timer = null;
        }
      });
    });

    await page.goto(url);
    const rearmBtn = page.locator('[data-testid="rearm-button"]');
    const disarmBtn = page.locator('[data-testid="disarm-button"]');
    const card = page.locator('[data-testid="authority-card"]');
    await page.waitForFunction(() => {
      const c = document.querySelector('[data-testid="authority-card"]');
      const b = document.querySelector('[data-testid="rearm-button"]');
      return c?.getAttribute("data-authority-phase") === "HELD_CONFIRMED" && Boolean(b && !b.hasAttribute("disabled"));
    }, undefined, { timeout: 10000 });
    assert.equal(await card.getAttribute("data-authority-phase"), "HELD_CONFIRMED");

    // Halt valid 30 Hz ticks and inject contradictory held schema-2 packet (inhibited + applied_laser_mw=850)
    clearInterval(timer);
    timer = null;
    const badHeld = makePacket(state);
    badHeld.motion_mode = "MOTION_INHIBITED";
    badHeld.actuator_output_confirmed = true;
    badHeld.laser_latched_off = true;
    badHeld.applied_laser_mw = 850;
    badHeld.rearm_eligible = true;
    badHeld.event_seq += 1;
    pushRawFn(badHeld);

    await page.waitForFunction(() => {
      const c = document.querySelector('[data-testid="authority-card"]');
      const r = document.querySelector('[data-testid="rearm-button"]');
      const d = document.querySelector('[data-testid="disarm-button"]');
      return (
        c?.getAttribute("data-authority-phase") === "AUTHORITY_UNCONFIRMED" &&
        !r &&
        Boolean(d && !d.hasAttribute("disabled")) &&
        (c?.textContent || "").includes("Contradictory telemetry packet rejected")
      );
    }, undefined, { timeout: 3000 });

    assert.equal(await rearmBtn.count(), 0, "Re-arm must stay unmounted after contradictory held packet");
    assert.equal(await disarmBtn.isDisabled(), false, "Disarm must remain enabled after contradictory held packet");

    // Advance epoch with clean held telemetry -> recovers to HELD_CONFIRMED with Re-arm restored
    state.prevEpoch = 0;
    state.epoch = 1;
    state.revokedEpoch = 0;
    state.eventSeq += 2;
    pushRawFn(makePacket(state));
    await page.waitForFunction(() => {
      const c = document.querySelector('[data-testid="authority-card"]');
      const r = document.querySelector('[data-testid="rearm-button"]');
      return c?.getAttribute("data-authority-phase") === "HELD_CONFIRMED" && Boolean(r && !r.hasAttribute("disabled"));
    }, undefined, { timeout: 3000 });
  } finally {
    if (timer) clearInterval(timer);
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Cold-start and post-reconnect 5000 ms delayed 30 Hz streams never confirm authority without bounded sync_clock (P1-V26-02)", async () => {
  assert.equal(fs.existsSync(path.join(DIST_DIR, "index.html")), true, "Run npm run build before operatorDisarm.spec.mjs");
  const { server, url } = await startDistServer();
  const browser = await chromium.launch({ headless: true });

  const state = {
    inhibited: false,
    motionMode: "MOTION_ALLOWED",
    epoch: 1,
    prevEpoch: 0,
    revokedEpoch: 0,
    eventSeq: 2,
    elapsedMs: 15000,
    exactMonotonic: true,
    ticks: 50,
    seq: 400,
    heldSeq: 350,
    reqId: "cap-rearm-1",
    lagOffsetMs: 0,
    blockSyncClock: true,
    rearmEligible: false,
    appliedLaserMw: 850,
  };
  let timer = null;
  let activeWs = null;
  let wsCount = 0;
  let setTargetSent = 0;

  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();

    await page.addInitScript(() => {
      let perfOffset = 0;
      const origPerfNow = window.performance.now.bind(window.performance);
      window.performance.now = () => origPerfNow() + perfOffset;
      window.__advanceVirtualNow = (ms) => {
        perfOffset += ms;
      };
      window.__monitorActive = false;
      window.__forbiddenStates = [];
      const checkForbidden = () => {
        if (!window.__monitorActive) return;
        const card = document.querySelector('[data-testid="authority-card"]');
        const vpStatus = document.querySelector('[data-testid="viewport-status-text"]')?.textContent?.trim();
        if (!card || !vpStatus || vpStatus === "Not sampled") return;
        const phase = card.getAttribute("data-authority-phase");
        const parkDisabled = document.querySelector('[data-testid="park-safe-btn"]')?.hasAttribute("disabled");
        const rearmBtn = document.querySelector('[data-testid="rearm-button"]');
        const rearmEnabled = Boolean(rearmBtn && !rearmBtn.hasAttribute("disabled"));
        if (phase !== "AUTHORITY_UNCONFIRMED" || !parkDisabled || rearmEnabled || vpStatus === "Target active") {
          window.__forbiddenStates.push({ phase, parkDisabled, rearmEnabled, vpStatus });
        }
      };
      window.addEventListener("DOMContentLoaded", () => {
        const obs = new MutationObserver(checkForbidden);
        obs.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
        setInterval(checkForbidden, 25);
      });
    });

    await page.routeWebSocket("ws://127.0.0.1:8081", (ws) => {
      wsCount += 1;
      activeWs = ws;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      const push = () => {
        try {
          ws.send(JSON.stringify(makePacket(state)));
        } catch {}
      };
      push();
      timer = setInterval(push, 33);
      ws.onMessage((raw) => {
        try {
          const parsed = JSON.parse(String(raw));
          if (handleSyncClock(state, parsed, push)) return;
          if (parsed.cmd === "set_target") setTargetSent += 1;
        } catch {}
      });
      ws.onClose(() => {
        if (timer) {
          clearInterval(timer);
          timer = null;
        }
      });
    });

    // Advance virtual browser wall clock +5000 ms ahead of target clock before first packet.
    await page.goto(url);
    await page.evaluate(() => {
      window.__advanceVirtualNow(5000);
      window.__monitorActive = true;
    });
    await page.waitForFunction(
      () => document.querySelector('[data-testid="authority-card"]')?.getAttribute("data-authority-phase") === "AUTHORITY_UNCONFIRMED",
      undefined,
      { timeout: 10000 }
    );

    // Part A: Cold start receiving genuine monotonic +33 ms/frame 30 Hz frames 5000 ms delayed stays strictly unconfirmed.
    await page.waitForTimeout(400);
    await page.waitForFunction(() => {
      const vpStatus = document.querySelector('[data-testid="viewport-status-text"]')?.textContent?.trim();
      const park = document.querySelector('[data-testid="park-safe-btn"]');
      const disarm = document.querySelector('[data-testid="disarm-button"]');
      return (
        vpStatus === "State unconfirmed" &&
        Boolean(park?.hasAttribute("disabled")) &&
        Boolean(disarm && !disarm.hasAttribute("disabled"))
      );
    }, undefined, { timeout: 3000 });
    await page.click('[data-testid="stage-viewport"]');
    assert.equal(setTargetSent, 0, "Cold-start 5000 ms delayed 30 Hz stream must never allow target dragging");
    const forbiddenA = await page.evaluate(() => {
      window.__monitorActive = false;
      const out = [...window.__forbiddenStates];
      window.__forbiddenStates = [];
      return out;
    });
    assert.deepEqual(forbiddenA, [], "Continuous observer saw forbidden UI state during delayed cold start");

    // Unblock live sync_clock and catch up target stream to browser clock -> transitions cleanly to ACTIVE_CONFIRMED
    state.bootWallMs -= 5000;
    state.blockSyncClock = false;
    await page.waitForFunction(
      () => document.querySelector('[data-testid="authority-card"]')?.getAttribute("data-authority-phase") === "ACTIVE_CONFIRMED",
      undefined,
      { timeout: 3000 }
    );

    // Part B: Drop WS, advance browser wall clock +5000 ms on same boot_session while target replays genuine +33 ms frames 5000 ms behind.
    const prevWsCount = wsCount;
    state.blockSyncClock = true;
    state.syncNonce = "";
    state.syncElapsedMs = 0;
    await page.evaluate(() => {
      window.__advanceVirtualNow(5000);
    });
    activeWs.close();
    await page.waitForFunction(
      () => document.querySelector('[data-testid="authority-card"]')?.getAttribute("data-authority-phase") === "AUTHORITY_UNCONFIRMED",
      undefined,
      { timeout: 3000 }
    );
    await page.evaluate(() => {
      window.__forbiddenStates = [];
      window.__monitorActive = true;
    });

    const deadline = Date.now() + 5000;
    while (wsCount < prevWsCount + 1 && Date.now() < deadline) {
      await page.waitForTimeout(40);
    }
    assert.ok(wsCount >= prevWsCount + 1, "Expected WS reconnect in Part B");

    await page.waitForTimeout(450);
    await page.waitForFunction(() => {
      const card = document.querySelector('[data-testid="authority-card"]');
      const vpStatus = document.querySelector('[data-testid="viewport-status-text"]')?.textContent?.trim();
      const park = document.querySelector('[data-testid="park-safe-btn"]');
      return (
        card?.getAttribute("data-authority-phase") === "AUTHORITY_UNCONFIRMED" &&
        vpStatus === "State unconfirmed" &&
        Boolean(park?.hasAttribute("disabled"))
      );
    }, undefined, { timeout: 3000 });
    await page.click('[data-testid="stage-viewport"]');
    assert.equal(setTargetSent, 0, "Post-reconnect 5000 ms delayed 30 Hz stream must remain unconfirmed");
    const forbiddenB = await page.evaluate(() => {
      window.__monitorActive = false;
      return [...window.__forbiddenStates];
    });
    assert.deepEqual(forbiddenB, [], "Continuous observer saw forbidden UI state during delayed reconnect");

    // Catch up to real-time Epoch 2 HELD -> resolves cleanly to HELD_CONFIRMED
    state.bootWallMs -= 5000;
    state.blockSyncClock = false;
    state.prevEpoch = 1;
    state.revokedEpoch = 1;
    state.epoch = 2;
    state.inhibited = true;
    state.motionMode = "MOTION_INHIBITED";
    state.rearmEligible = true;
    state.appliedLaserMw = 0;
    state.eventSeq += 1;

    await page.waitForFunction(() => {
      const card = document.querySelector('[data-testid="authority-card"]');
      const badge = document.querySelector('[data-testid="header-epoch-badge"]')?.textContent?.trim();
      return (
        card?.getAttribute("data-authority-phase") === "HELD_CONFIRMED" &&
        badge === "E2 HELD · E1 REVOKED"
      );
    }, undefined, { timeout: 3000 });
  } finally {
    if (timer) clearInterval(timer);
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Verified sync_clock expires after 30 s when refreshes fail and milestones stay boot/freshness-scoped (P1-V27-01, P2-V27-03)", async () => {
  assert.equal(fs.existsSync(path.join(DIST_DIR, "index.html")), true, "Run npm run build before operatorDisarm.spec.mjs");
  const { server, url } = await startDistServer();
  const browser = await chromium.launch({ headless: true });

  const state = {
    bootSession: "0x1A2B3C4D5E6F",
    inhibited: false,
    motionMode: "MOTION_ALLOWED",
    epoch: 1,
    prevEpoch: 0,
    revokedEpoch: 0,
    eventSeq: 2,
    elapsedMs: 1000,
    exactMonotonic: true,
    ticks: 50,
    seq: 400,
    heldSeq: 350,
    reqId: "cap-rearm-1",
    blockSyncClock: true,
    rearmEligible: false,
    appliedLaserMw: 850,
    cbfProjectionsCount: 5,
    driverRecoveriesCount: 1,
    secpolDenialsCount: 2,
  };
  let timer = null;

  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();

    await page.addInitScript(() => {
      let perfOffset = 0;
      const origPerfNow = window.performance.now.bind(window.performance);
      window.performance.now = () => origPerfNow() + perfOffset;
      window.__advanceVirtualNow = (ms) => {
        perfOffset += ms;
      };
    });

    await page.routeWebSocket("ws://127.0.0.1:8081", (ws) => {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      const push = () => {
        try {
          ws.send(JSON.stringify(makePacket(state)));
        } catch {}
      };
      push();
      timer = setInterval(push, 33);
      ws.onMessage((raw) => {
        try {
          const parsed = JSON.parse(String(raw));
          handleSyncClock(state, parsed, push);
        } catch {}
      });
      ws.onClose(() => {
        if (timer) {
          clearInterval(timer);
          timer = null;
        }
      });
    });

    await page.goto(url);
    await page.waitForSelector('[data-testid="inspect-trace-btn"]', { timeout: 10000 });
    await page.click('[data-testid="inspect-trace-btn"]');
    await page.waitForSelector('[data-testid="judge-checklist"]', { timeout: 5000 });

    // Part A: Unverified stream with fault/CBF/secpol counters MUST NOT credit milestones.
    await page.waitForTimeout(250);
    const unverifiedChecklist = await page.evaluate(() => {
      const el = document.querySelector('[data-testid="judge-checklist"]');
      return {
        boot: el?.getAttribute("data-boot-session"),
        armed: el?.getAttribute("data-milestone-armed"),
        cbf: el?.getAttribute("data-milestone-cbf"),
        crash: el?.getAttribute("data-milestone-crash"),
        crc: el?.getAttribute("data-milestone-crc"),
        secpol: el?.getAttribute("data-milestone-secpol"),
      };
    });
    assert.deepEqual(unverifiedChecklist, {
      boot: "0x1A2B3C4D5E6F",
      armed: "false",
      cbf: "false",
      crash: "false",
      crc: "false",
      secpol: "false",
    });

    // Part B: Unblock sync_clock -> ACTIVE_CONFIRMED and all 5 milestones turn true for Boot A.
    state.blockSyncClock = false;
    await page.waitForFunction(() => {
      const card = document.querySelector('[data-testid="authority-card"]');
      const el = document.querySelector('[data-testid="judge-checklist"]');
      return (
        card?.getAttribute("data-authority-phase") === "ACTIVE_CONFIRMED" &&
        el?.getAttribute("data-milestone-armed") === "true" &&
        el?.getAttribute("data-milestone-secpol") === "true"
      );
    }, undefined, { timeout: 3000 });

    // Now block periodic refreshes and advance both clocks +31,500 ms (> 30,000 ms challenge lifetime).
    // Even with uninterrupted 30 Hz live telemetry, authority MUST drop to AUTHORITY_UNCONFIRMED.
    state.blockSyncClock = true;
    state.syncNonce = "";
    state.syncElapsedMs = 0;
    state.bootWallMs -= 31500;
    await page.evaluate(() => window.__advanceVirtualNow(31500));

    await page.waitForFunction(() => {
      const card = document.querySelector('[data-testid="authority-card"]');
      const vpStatus = document.querySelector('[data-testid="viewport-status-text"]')?.textContent?.trim();
      const park = document.querySelector('[data-testid="park-safe-btn"]');
      const disarm = document.querySelector('[data-testid="disarm-button"]');
      return (
        card?.getAttribute("data-authority-phase") === "AUTHORITY_UNCONFIRMED" &&
        vpStatus === "State unconfirmed" &&
        Boolean(park?.hasAttribute("disabled")) &&
        Boolean(disarm && !disarm.hasAttribute("disabled"))
      );
    }, undefined, { timeout: 3000 });

    // Part C: Target reboots into Boot B (clean zero counters, unblocked sync_clock) -> milestones reset cleanly!
    state.bootSession = "0x2B3C4D5E6F70";
    state.inhibited = true;
    state.motionMode = "MOTION_INHIBITED";
    state.epoch = 0;
    state.prevEpoch = 0;
    state.revokedEpoch = 0;
    state.reqId = "";
    state.appliedLaserMw = 0;
    state.rearmEligible = true;
    state.cbfProjectionsCount = 0;
    state.driverRecoveriesCount = 0;
    state.secpolDenialsCount = 0;
    state.ticks = 5;
    state.seq = 10;
    state.heldSeq = 10;
    state.eventSeq = 1;
    state.blockSyncClock = false;

    await page.waitForFunction(() => {
      const card = document.querySelector('[data-testid="authority-card"]');
      const el = document.querySelector('[data-testid="judge-checklist"]');
      return (
        card?.getAttribute("data-authority-phase") === "HELD_CONFIRMED" &&
        el?.getAttribute("data-boot-session") === "0x2B3C4D5E6F70" &&
        el?.getAttribute("data-milestone-cbf") === "false" &&
        el?.getAttribute("data-milestone-secpol") === "false"
      );
    }, undefined, { timeout: 3000 });
  } finally {
    if (timer) clearInterval(timer);
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Telemetry blackout withdraws operator_heartbeat immediately and dispatches fail-closed disarm (P1-V32-04)", async () => {
  assert.equal(fs.existsSync(path.join(DIST_DIR, "index.html")), true, "Run npm run build before operatorDisarm.spec.mjs");
  const { server, url } = await startDistServer();
  const browser = await chromium.launch({ headless: true });

  const state = {
    bootSession: "0x1A2B3C4D5E6F",
    arbiterIncarnation: "0x00010000000A3615",
    inhibited: false,
    motionMode: "MOTION_ALLOWED",
    epoch: 1,
    prevEpoch: 0,
    revokedEpoch: 0,
    eventSeq: 2,
    elapsedMs: 1000,
    ticks: 50,
    seq: 200,
    heldSeq: 150,
    reqId: "cap-rearm-1",
    appliedLaserMw: 850,
  };
  let timer = null;
  let silenceTelemetry = false;
  let recordAfterDrop = false;
  const cmdsAfterSilence = [];
  const cmdsAfterDrop = [];

  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();

    await page.routeWebSocket("ws://127.0.0.1:8081", (ws) => {
      const push = () => {
        if (silenceTelemetry) return;
        try {
          ws.send(JSON.stringify(makePacket(state)));
        } catch {}
      };
      push();
      timer = setInterval(push, 35);
      ws.onMessage((raw) => {
        try {
          const parsed = JSON.parse(String(raw));
          if (silenceTelemetry && parsed?.cmd) {
            cmdsAfterSilence.push(parsed.cmd);
            if (recordAfterDrop) cmdsAfterDrop.push(parsed.cmd);
          }
          handleSyncClock(state, parsed, push);
        } catch {}
      });
      ws.onClose(() => {
        if (timer) {
          clearInterval(timer);
          timer = null;
        }
      });
    });

    await page.goto(url);
    await page.waitForFunction(() => {
      const card = document.querySelector('[data-testid="authority-card"]');
      return card?.getAttribute("data-authority-phase") === "ACTIVE_CONFIRMED";
    }, undefined, { timeout: 5000 });

    // Cut telemetry -> within ~300 ms browser MUST drop to AUTHORITY_UNCONFIRMED, send fail-closed disarm,
    // and then transmit zero operator_heartbeats across an extended stale window.
    silenceTelemetry = true;
    await page.waitForFunction(() => {
      const card = document.querySelector('[data-testid="authority-card"]');
      return card?.getAttribute("data-authority-phase") === "AUTHORITY_UNCONFIRMED";
    }, undefined, { timeout: 1500 });
    recordAfterDrop = true;
    await page.waitForTimeout(950);

    const phaseAfterLoss = await page.evaluate(() =>
      document.querySelector('[data-testid="authority-card"]')?.getAttribute("data-authority-phase")
    );
    assert.equal(phaseAfterLoss, "AUTHORITY_UNCONFIRMED");
    assert.ok(cmdsAfterSilence.includes("disarm"), `Expected fail-closed disarm on telemetry loss, got ${JSON.stringify(cmdsAfterSilence)}`);
    assert.equal(
      cmdsAfterDrop.filter((c) => c === "operator_heartbeat").length,
      0,
      `Expected zero operator_heartbeat transmissions after stale transition, got ${JSON.stringify(cmdsAfterDrop)}`
    );
  } finally {
    if (timer) clearInterval(timer);
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Connected browser accepts restarted safety_arbiter stream under same boot_session with new arbiter_incarnation and monotonic epoch (P2-V32-05)", async () => {
  assert.equal(fs.existsSync(path.join(DIST_DIR, "index.html")), true, "Run npm run build before operatorDisarm.spec.mjs");
  const { server, url } = await startDistServer();
  const browser = await chromium.launch({ headless: true });

  const state = {
    bootSession: "0x1A2B3C4D5E6F",
    arbiterIncarnation: "0x00010000000A3615",
    arbiterPid: 311314,
    inhibited: false,
    motionMode: "MOTION_ALLOWED",
    epoch: 1,
    prevEpoch: 0,
    revokedEpoch: 0,
    eventSeq: 12,
    elapsedMs: 9000,
    ticks: 450,
    seq: 200,
    heldSeq: 150,
    reqId: "cap-rearm-1",
    appliedLaserMw: 850,
  };
  let timer = null;

  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();

    await page.routeWebSocket("ws://127.0.0.1:8081", (ws) => {
      const push = () => {
        try {
          ws.send(JSON.stringify(makePacket(state)));
        } catch {}
      };
      push();
      timer = setInterval(push, 35);
      ws.onMessage((raw) => {
        try {
          handleSyncClock(state, JSON.parse(String(raw)), push);
        } catch {}
      });
      ws.onClose(() => {
        if (timer) {
          clearInterval(timer);
          timer = null;
        }
      });
    });

    await page.goto(url);
    await page.waitForFunction(() => {
      const card = document.querySelector('[data-testid="authority-card"]');
      return card?.getAttribute("data-authority-phase") === "ACTIVE_CONFIRMED";
    }, undefined, { timeout: 5000 });

    // Simulate safety_arbiter respawn under same boot_session: ticks/eventSeq/elapsedMs/sync reset,
    // new arbiter_incarnation + pid, monotonic epoch 1 -> 2 held!
    state.arbiterIncarnation = "0x00020000000A3615";
    state.arbiterPid = 412000;
    state.bootWallMs = undefined;
    state.elapsedMs = 15;
    state.syncNonce = "";
    state.syncElapsedMs = 0;
    state.ticks = 1;
    state.eventSeq = 1;
    state.seq = 1;
    state.heldSeq = 1;
    state.inhibited = true;
    state.motionMode = "MOTION_INHIBITED";
    state.prevEpoch = 1;
    state.revokedEpoch = 1;
    state.epoch = 2;
    state.reqId = "";
    state.appliedLaserMw = 0;

    await page.waitForFunction(() => {
      const card = document.querySelector('[data-testid="authority-card"]');
      const badge = document.querySelector('[data-testid="header-epoch-badge"]')?.textContent?.trim();
      return (
        card?.getAttribute("data-authority-phase") === "HELD_CONFIRMED" &&
        badge === "E2 HELD · E1 REVOKED"
      );
    }, undefined, { timeout: 4000 });
  } finally {
    if (timer) clearInterval(timer);
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("DISARM_PENDING rejects uncorrelated disarm_ack snapshots and confirms only on matching request_id + epoch advance (P1-V33-01)", async () => {
  assert.equal(fs.existsSync(path.join(DIST_DIR, "index.html")), true, "Run npm run build before operatorDisarm.spec.mjs");
  const { server, url } = await startDistServer();
  const browser = await chromium.launch({ headless: true });

  const state = {
    bootSession: "0x1A2B3C4D5E6F",
    arbiterIncarnation: "0x00010000000A3615",
    inhibited: false,
    motionMode: "MOTION_ALLOWED",
    epoch: 1,
    prevEpoch: 0,
    revokedEpoch: 0,
    eventSeq: 5,
    elapsedMs: 3000,
    ticks: 100,
    seq: 80,
    heldSeq: 50,
    reqId: "init-rearm",
    appliedLaserMw: 850,
    disarmReqId: "stale-old-disarm",
    disarmEpoch: 1,
    disarmElapsedMs: 1200,
    disarmOpId: "old_op",
  };
  let capturedDisarmReqId = "";
  let pushRef = null;
  let timer = null;

  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();

    await page.routeWebSocket("ws://127.0.0.1:8081", (ws) => {
      const push = () => {
        try {
          ws.send(JSON.stringify(makePacket(state)));
        } catch {}
      };
      pushRef = push;
      push();
      timer = setInterval(push, 40);
      ws.onMessage((raw) => {
        try {
          const parsed = JSON.parse(String(raw));
          if (handleSyncClock(state, parsed, push)) return;
          if (parsed.cmd === "disarm") {
            capturedDisarmReqId = parsed.request_id || "";
            // Intentionally emit an uncorrelated held snapshot (wrong disarm_ack.request_id!)
            state.prevEpoch = 1;
            state.revokedEpoch = 1;
            state.epoch = 2;
            state.inhibited = true;
            state.motionMode = "MOTION_INHIBITED";
            state.appliedLaserMw = 0;
            state.disarmReqId = "wrong-uncorrelated-id";
            state.disarmEpoch = 2;
            state.disarmElapsedMs = state.elapsedMs;
            push();
          }
        } catch {}
      });
      ws.onClose(() => {
        if (timer) {
          clearInterval(timer);
          timer = null;
        }
      });
    });

    await page.goto(url);
    await page.waitForFunction(() => {
      const card = document.querySelector('[data-testid="authority-card"]');
      return card?.getAttribute("data-authority-phase") === "ACTIVE_CONFIRMED";
    }, undefined, { timeout: 5000 });

    await page.click('[data-testid="disarm-button"]');
    await page.waitForTimeout(250);

    // Must remain DISARM_PENDING despite epoch=2 MOTION_INHIBITED snapshot because disarm_ack.request_id mismatched!
    const phaseMismatch = await page.evaluate(() =>
      document.querySelector('[data-testid="authority-card"]')?.getAttribute("data-authority-phase")
    );
    assert.equal(phaseMismatch, "DISARM_PENDING");
    assert.ok(capturedDisarmReqId.length > 0, "UI must stamp request_id on disarm command");

    // Emit matching disarm_ack.request_id -> must transition cleanly to HELD_CONFIRMED
    state.disarmReqId = capturedDisarmReqId;
    state.disarmEpoch = 2;
    state.disarmElapsedMs = state.elapsedMs;
    if (pushRef) pushRef();

    await page.waitForFunction(() => {
      const card = document.querySelector('[data-testid="authority-card"]');
      return card?.getAttribute("data-authority-phase") === "HELD_CONFIRMED";
    }, undefined, { timeout: 4000 });
  } finally {
    if (timer) clearInterval(timer);
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("DISARM_PENDING preserves request_id across WS reconnect and rejects reused stale request_id on independent fault (P1-V34-01)", async () => {
  assert.equal(fs.existsSync(path.join(DIST_DIR, "index.html")), true, "Run npm run build before operatorDisarm.spec.mjs");
  const { server, url } = await startDistServer();
  const browser = await chromium.launch({ headless: true });

  const state = {
    bootSession: "0x1A2B3C4D5E6F",
    arbiterIncarnation: "0x00010000000A3615",
    inhibited: false,
    motionMode: "MOTION_ALLOWED",
    epoch: 3,
    prevEpoch: 2,
    revokedEpoch: 2,
    eventSeq: 8,
    elapsedMs: 3200,
    ticks: 110,
    seq: 90,
    heldSeq: 60,
    reqId: "init-rearm-3",
    appliedLaserMw: 850,
    disarmReqId: "stale-disarm-v34",
    disarmEpoch: 2,
    disarmElapsedMs: 1100,
    disarmOpId: "op_1",
  };
  let dropNextWs = true;
  let capturedReqId = "";
  let pushRef = null;
  let timer = null;

  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();

    await page.routeWebSocket("ws://127.0.0.1:8081", (ws) => {
      const push = () => {
        try {
          ws.send(JSON.stringify(makePacket(state)));
        } catch {}
      };
      pushRef = push;
      push();
      timer = setInterval(push, 40);
      ws.onMessage((raw) => {
        try {
          const parsed = JSON.parse(String(raw));
          if (handleSyncClock(state, parsed, push)) return;
          if (parsed.cmd === "disarm") {
            capturedReqId = parsed.request_id || "";
            ws.send(JSON.stringify({ gateway_error: "target_backpressured", cmd: "disarm" }));
            if (dropNextWs) {
              dropNextWs = false;
              setTimeout(() => ws.close(), 30);
            }
          }
        } catch {}
      });
      ws.onClose(() => {
        if (timer) {
          clearInterval(timer);
          timer = null;
        }
      });
    });

    await page.goto(url);
    await page.waitForFunction(() => {
      const card = document.querySelector('[data-testid="authority-card"]');
      return card?.getAttribute("data-authority-phase") === "ACTIVE_CONFIRMED";
    }, undefined, { timeout: 5000 });

    await page.click('[data-testid="disarm-button"]');
    await page.waitForTimeout(180);

    // Independent fault advances epoch 3 -> 4, reusing the EXACT same request_id at stale epoch=2!
    state.prevEpoch = 3;
    state.revokedEpoch = 3;
    state.epoch = 4;
    state.inhibited = true;
    state.motionMode = "MOTION_INHIBITED";
    state.appliedLaserMw = 0;
    state.disarmReqId = capturedReqId;
    state.disarmEpoch = 2;
    if (pushRef) pushRef();
    await page.waitForTimeout(350);

    const phaseBeforeCausal = await page.evaluate(() =>
      document.querySelector('[data-testid="authority-card"]')?.getAttribute("data-authority-phase")
    );
    assert.notEqual(
      phaseBeforeCausal,
      "HELD_CONFIRMED",
      "Stale disarm_ack.epoch after WS reconnect must not promote DISARM_PENDING to HELD_CONFIRMED"
    );

    // Causal disarm_ack (epoch=5 > baseline minEpoch=3) must confirm HELD_CONFIRMED
    state.prevEpoch = 4;
    state.epoch = 5;
    state.disarmEpoch = 5;
    state.disarmElapsedMs = state.elapsedMs;
    if (pushRef) pushRef();

    await page.waitForFunction(() => {
      const card = document.querySelector('[data-testid="authority-card"]');
      return card?.getAttribute("data-authority-phase") === "HELD_CONFIRMED";
    }, undefined, { timeout: 5000 });
  } finally {
    if (timer) clearInterval(timer);
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Armed MOTION_INHIBITED CBF infeasible hold keeps Disarm visible/enabled and avoids held label (P1-V34-02)", async () => {
  assert.equal(fs.existsSync(path.join(DIST_DIR, "index.html")), true, "Run npm run build before operatorDisarm.spec.mjs");
  const { server, url } = await startDistServer();
  const browser = await chromium.launch({ headless: true });

  const state = {
    bootSession: "0x1A2B3C4D5E6F",
    arbiterIncarnation: "0x00010000000A3615",
    inhibited: true,
    infeasibleHold: true,
    laserLatchedOff: true,
    rearmEligible: false,
    authorityLabel: "Armed",
    motionMode: "MOTION_INHIBITED",
    epoch: 3,
    prevEpoch: 2,
    revokedEpoch: 2,
    eventSeq: 9,
    elapsedMs: 3600,
    ticks: 130,
    seq: 95,
    heldSeq: 94,
    reqId: "init-rearm-3",
    appliedLaserMw: 0,
  };
  let timer = null;

  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();

    await page.routeWebSocket("ws://127.0.0.1:8081", (ws) => {
      const push = () => {
        try {
          ws.send(JSON.stringify(makePacket(state)));
        } catch {}
      };
      push();
      timer = setInterval(push, 40);
      ws.onMessage((raw) => {
        try {
          handleSyncClock(state, JSON.parse(String(raw)), push);
        } catch {}
      });
      ws.onClose(() => {
        if (timer) {
          clearInterval(timer);
          timer = null;
        }
      });
    });

    await page.goto(url);
    await page.waitForFunction(() => {
      const card = document.querySelector('[data-testid="authority-card"]');
      return card?.getAttribute("data-authority-phase") === "ACTIVE_CONFIRMED";
    }, undefined, { timeout: 5000 });

    await page.click('[data-testid="inspect-trace-btn"]');
    await page.waitForSelector('[data-testid="drawer-epoch-chain"]');

    const ui = await page.evaluate(() => ({
      badge: document.querySelector('[data-testid="header-epoch-badge"]')?.textContent?.trim(),
      disarmVisible: Boolean(document.querySelector('[data-testid="disarm-button"]')),
      disarmDisabled: document.querySelector('[data-testid="disarm-button"]')?.hasAttribute("disabled") ?? false,
      rearmVisible: Boolean(document.querySelector('[data-testid="rearm-button"]')),
      drawerChain: document.querySelector('[data-testid="drawer-epoch-chain"]')?.textContent?.trim(),
    }));
    assert.equal(ui.badge, "EPOCH 3 ARMED (CBF HOLD)");
    assert.equal(ui.disarmVisible, true);
    assert.equal(ui.disarmDisabled, false);
    assert.equal(ui.rearmVisible, false);
    assert.equal(ui.drawerChain, "E2 revoked → E3 armed (CBF hold)");
  } finally {
    if (timer) clearInterval(timer);
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
});
