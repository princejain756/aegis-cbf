import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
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
  st.elapsedMs += 40;
  st.ticks += 1;
  st.seq += 1;
  const active = !st.inhibited;
  return {
    schema: 2,
    source: "qnx_8_0_qemu_target",
    boot_session: "0x19B7F40BD3CC6",
    elapsed_ms: st.elapsedMs,
    authority_epoch: st.epoch,
    revoked_epoch: st.revokedEpoch,
    event_seq: st.eventSeq,
    planner_pid: 315412,
    prev_planner_pid: 315412,
    arbiter_pid: 311314,
    driver_pid: 299023,
    prev_driver_pid: 299023,
    planner_frozen: false,
    driver_online: true,
    motion_mode: active ? "MOTION_ALLOWED" : "MOTION_INHIBITED",
    authority_label: active ? "Armed" : "Operator Disarmed",
    planner_mode: 0,
    planner_mode_label: "MLP Resection Policy",
    last_reject_reason: "None",
    rearm_eligible: !active,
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
    cbf_active: false,
    laser_latched_off: !active,
    actuator_output_confirmed: true,
    driver_actuated: true,
    infeasible_hold: false,
    applied_laser_mw: active ? 850 : 0,
    cbf_projections_count: 0,
    total_control_ticks: st.ticks,
    boundary_breaches_count: 0,
    secpol_denials_count: 0,
    arbiter_role_denials_count: 0,
    rearm_rejections_count: 0,
    last_secpol_errno: 0,
    stale_epochs_rejected: 0,
    lease_expiries_count: 0,
    driver_recoveries_count: 0,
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
    receipt: {
      request_id: st.reqId,
      prev_epoch: st.prevEpoch,
      new_epoch: st.epoch,
      elapsed_ms: st.elapsedMs,
    },
    events: [],
  };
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
        if (parsed.cmd === "rearm") {
          state.prevEpoch = state.epoch;
          state.epoch = 1;
          state.inhibited = false;
          state.reqId = parsed.request_id || "";
          push();
        } else if (parsed.cmd === "disarm") {
          state.prevEpoch = state.epoch;
          state.revokedEpoch = state.epoch;
          state.epoch = state.epoch + 1;
          state.inhibited = true;
          state.heldSeq = state.seq;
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
    await disarmBtn.waitFor({ state: "visible", timeout: 5000 });
    const armedAtMs = Date.now();

    // Critical P1-V20-01 assertion: disarm button must be enabled at 0 ms post-rearm (never disabled by timer lockout)
    const immediatelyDisabled = await disarmBtn.isDisabled();
    assert.equal(immediatelyDisabled, false, "disarm-button must remain enabled immediately after re-arm");

    // Release originating pointer right over disarm-button; must NOT accidentally bounce-disarm
    await page.mouse.up();
    await page.waitForTimeout(80);
    assert.equal(
      receivedCmds.filter((c) => c.cmd === "disarm").length,
      0,
      "Originating hold-release over replaced button must not trigger accidental disarm"
    );
    assert.match(
      (await page.locator('[data-testid="header-epoch-badge"]').textContent()) || "",
      /EPOCH 1 ACTIVE/
    );

    // Fresh deliberate click within < 250 ms post-rearm must disarm immediately
    await disarmBtn.click();
    await page.waitForFunction(() => {
      const badge = document.querySelector('[data-testid="header-epoch-badge"]')?.textContent || "";
      return badge.includes("E2 HELD");
    }, undefined, { timeout: 3000 });
    const disarmDelayMs = Date.now() - armedAtMs;
    assert.equal(
      receivedCmds.filter((c) => c.cmd === "disarm").length,
      1,
      `Expected deliberate fresh disarm click (${disarmDelayMs}ms after grant) to send disarm immediately`
    );
  } finally {
    if (timer) clearInterval(timer);
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
});
