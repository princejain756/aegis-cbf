#!/usr/bin/env node
/**
 * Atomic UI + QNX WebSocket telemetry evidence capture for AEGIS-CBF.
 * Runs cleanly under standard Node.js using pinned Playwright Chromium:
 *   node scripts/capture-evidence.mjs [--config /path/to/config.json]
 * Synchronously locks browser WS packet delivery per frame during each PNG screenshot
 * and asserts pre-screenshot DOM === post-screenshot DOM === delivered QNX telemetry packet.
 */

const fs = await import("node:fs/promises");
const net = await import("node:net");
const path = await import("node:path");
const { fileURLToPath, pathToFileURL } = await import("node:url");

const argv = process.argv.slice(2);
let cliConfigPath = "";
for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i];
  if (arg === "-h" || arg === "--help") {
    console.log(`Usage: node scripts/capture-evidence.mjs [--config <path>] [--help]

Captures 3 atomic 1440x900 PNGs and docs/evidence/unified-telemetry-snapshots.json
against a live QNX 8.0 target + local gateway + console/web server.

Config JSON / environment variables:
  repoRoot               / AEGIS_OUT_DIR     Repository root (default: cwd or parent of scripts/)
  webUrl                 / AEGIS_WEB_URL     Console web URL (default: http://127.0.0.1:4173)
  wsUrl                  / AEGIS_WS_URL      Gateway WS URL (default: ws://127.0.0.1:8081)
  serialHost             / AEGIS_SERIAL_HOST QNX serial host (default: 127.0.0.1)
  serialPort             / AEGIS_SERIAL_PORT QNX serial port (default: 22223)
  chromiumExecutablePath / CHROMIUM_PATH     Optional custom Chromium binary path`);
    process.exit(0);
  }
  if (arg === "--config") {
    cliConfigPath = argv[i + 1] || "";
    i += 1;
  } else {
    console.error(`Unknown argument: ${arg}`);
    process.exit(2);
  }
}

let fileCfg = {};
const cfgPath = cliConfigPath || process.env.AEGIS_CAPTURE_CONFIG || "/tmp/aegis_capture_config.json";
try {
  fileCfg = JSON.parse(await fs.readFile(cfgPath, "utf8"));
} catch (err) {
  if (cliConfigPath) {
    throw new Error(`Failed reading --config ${cliConfigPath}: ${err.message}`);
  }
  fileCfg = {};
}

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = fileCfg.repoRoot || process.env.AEGIS_OUT_DIR || DEFAULT_ROOT;
const WEB_URL = fileCfg.webUrl || process.env.AEGIS_WEB_URL || "http://127.0.0.1:4173";
const WS_URL = fileCfg.wsUrl || process.env.AEGIS_WS_URL || "ws://127.0.0.1:8081";
const SERIAL_HOST = fileCfg.serialHost || process.env.AEGIS_SERIAL_HOST || "127.0.0.1";
const SERIAL_PORT = Number(fileCfg.serialPort || process.env.AEGIS_SERIAL_PORT || 22223);
const CHROMIUM_EXECUTABLE_PATH = fileCfg.chromiumExecutablePath || process.env.CHROMIUM_PATH || "";
const WS_MODULE_URL = pathToFileURL(path.join(REPO_ROOT, "console/gateway/node_modules/ws/wrapper.mjs")).href;
const PW_MODULE_URL = pathToFileURL(path.join(REPO_ROOT, "console/web/node_modules/playwright/index.mjs")).href;

const { WebSocket } = await import(WS_MODULE_URL);
const { chromium } = await import(PW_MODULE_URL);

const WS_INTERCEPTOR_SOURCE = `(() => {
  if (window.__aegisCaptureBridge) return;
  const OrigWS = window.WebSocket;
  const origPerfNow = performance.now.bind(performance);
  window.__aegisCaptureBridge = true;
  window.__aegisHold = false;
  window.__aegisHoldStartMs = null;
  window.__aegisQueued = [];
  window.__aegisLastPacket = null;
  window.__aegisLastPacketMs = 0;
  window.__aegisFrameId = 0;

  // Pause performance.now() strictly during atomic PNG capture hold so Chromium PNG encoding time does not synthesize a false telemetry outage while WS delivery is paused.
  try {
    performance.now = () =>
      window.__aegisHold && window.__aegisHoldStartMs !== null
        ? window.__aegisHoldStartMs
        : origPerfNow();
  } catch {}

  window.__aegisMatchesPredicate = (pkt, kind) => {
    if (!pkt || pkt.schema !== 2) return false;
    if (kind === "shot1") {
      return (
        pkt.motion_mode === "MOTION_LIMITED" &&
        pkt.cbf_active === true &&
        pkt.authority_epoch >= 1 &&
        pkt.signed_dist_mm < 2.6
      );
    }
    if (kind === "shot2") {
      return (
        pkt.driver_online === true &&
        pkt.driver_pid !== pkt.prev_driver_pid &&
        pkt.motion_mode === "MOTION_INHIBITED" &&
        pkt.revoked_epoch >= 1 &&
        pkt.actuator_output_confirmed === true
      );
    }
    if (kind === "shot3") {
      return (
        pkt.motion_mode === "MOTION_LIMITED" &&
        pkt.cbf_active === true &&
        pkt.authority_epoch >= 3 &&
        pkt.secpol_denials_count >= 1 &&
        pkt.revoked_epoch >= 1
      );
    }
    return false;
  };

  window.__aegisActiveWs = null;
  window.WebSocket = function(url, protocols) {
    const ws = protocols !== undefined ? new OrigWS(url, protocols) : new OrigWS(url);
    window.__aegisActiveWs = ws;
    let userOnMessage = null;
    Object.defineProperty(ws, "onmessage", {
      configurable: true,
      enumerable: true,
      get() { return userOnMessage; },
      set(fn) {
        userOnMessage = typeof fn === "function" ? fn : null;
      },
    });
    ws.addEventListener("message", (ev) => {
      if (window.__aegisHold) {
        window.__aegisQueued.push({ ws, ev, fn: userOnMessage });
        return;
      }
      try {
        const parsed = JSON.parse(String(ev.data));
        if (parsed && parsed.schema === 2) {
          window.__aegisLastPacket = parsed;
          window.__aegisLastPacketMs = performance.now();
          window.__aegisFrameId += 1;
        }
      } catch {}
      if (userOnMessage) userOnMessage.call(ws, ev);
    });
    return ws;
  };
  window.WebSocket.prototype = OrigWS.prototype;
  Object.assign(window.WebSocket, OrigWS);

  window.__aegisSetHold = (flag) => {
    const next = Boolean(flag);
    if (next) {
      if (!window.__aegisHold) {
        window.__aegisHoldStartMs = origPerfNow();
      }
      window.__aegisHold = true;
      return;
    }
    window.__aegisHold = false;
    window.__aegisHoldStartMs = null;
    if (window.__aegisQueued.length > 0) {
      const latest = window.__aegisQueued[window.__aegisQueued.length - 1];
      window.__aegisQueued.length = 0;
      try {
        const parsed = JSON.parse(String(latest.ev.data));
        if (parsed && parsed.schema === 2) {
          window.__aegisLastPacket = parsed;
          window.__aegisLastPacketMs = origPerfNow();
          window.__aegisFrameId += 1;
        }
      } catch {}
      if (latest.fn) latest.fn.call(latest.ws, latest.ev);
    }
  };

  window.__aegisSendCmd = (payload) => {
    const w = window.__aegisActiveWs;
    if (!w || w.readyState !== 1) return false;
    w.send(JSON.stringify(payload));
    return true;
  };

  window.__aegisTryLockMatchingFrame = (kind, maxAgeMs) => {
    const pkt = window.__aegisLastPacket;
    if (!pkt || !window.__aegisCaptureBridge || window.__aegisHold) {
      return { locked: false };
    }
    const age = origPerfNow() - (window.__aegisLastPacketMs || 0);
    if (age > maxAgeMs) return { locked: false };
    if (!window.__aegisMatchesPredicate(pkt, kind)) return { locked: false };
    window.__aegisHoldStartMs = origPerfNow();
    window.__aegisHold = true;
    return { locked: true, frameId: window.__aegisFrameId };
  };
})();`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function formatClearanceMm(d) {
  const n = Number(d);
  if (!Number.isFinite(n)) return "Not sampled";
  const formatted = Math.abs(n - 2.0) < 0.05 ? n.toFixed(3) : n.toFixed(2);
  return `${formatted} mm`;
}

function formatMarginMm(h) {
  const n = Number(h);
  if (!Number.isFinite(n)) return "Not sampled";
  if (n === 0) return "+0.00 mm";
  const absVal = Math.abs(n);
  const formatted = absVal < 0.05 ? absVal.toFixed(3) : absVal.toFixed(2);
  return `${n < 0 ? "-" : "+"}${formatted} mm`;
}

function expectedWitnessPill(pkt) {
  const shaftCloser =
    Number.isFinite(pkt.shaft_clearance_mm) &&
    Number.isFinite(pkt.tip_clearance_mm) &&
    pkt.shaft_clearance_mm + 0.005 < pkt.tip_clearance_mm;
  return `${shaftCloser ? "Shaft d" : "Tip d"}(x): ${formatClearanceMm(pkt.signed_dist_mm)}`;
}

function expectedHeaderEpoch(pkt) {
  if (pkt.motion_mode === "MOTION_INHIBITED") {
    return pkt.revoked_epoch > 0
      ? `E${pkt.authority_epoch} HELD · E${pkt.revoked_epoch} REVOKED`
      : `E${pkt.authority_epoch} HELD`;
  }
  return `EPOCH ${pkt.authority_epoch} ACTIVE`;
}

async function runQnxSerialCmd(cmd, maxWaitMs = 6000) {
  return await new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: SERIAL_HOST, port: SERIAL_PORT });
    let buf = "";
    let capture = false;
    let done = false;
    let timer = null;
    const finish = (err) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      sock.destroy();
      if (err) reject(err);
      else {
        console.log(`[capture-evidence] serial> ${cmd} => ${buf.replace(/\s+/g, " ").trim().slice(0, 140)}`);
        resolve(buf);
      }
    };
    timer = setTimeout(() => finish(new Error(`Serial command timed out (${cmd}) buf=${buf.slice(-120)}`)), maxWaitMs + 3000);
    sock.on("data", (chunk) => {
      if (!capture) return;
      buf += chunk.toString("utf8");
      if (/\r?\n#\s*$/.test(buf)) {
        finish(null);
      }
    });
    sock.on("error", (err) => {
      finish(err);
    });
    sock.on("connect", async () => {
      try {
        sock.write("\n");
        await sleep(350);
        capture = true;
        sock.write(`${cmd}\n`);
      } catch (err) {
        finish(err);
      }
    });
  });
}

async function openCommandWs() {
  return await new Promise((resolve, reject) => {
    const state = {
      ws: null,
      latest: null,
      packets: 0,
      send(obj) {
        if (!state.ws || state.ws.readyState !== 1) {
          throw new Error("Command WebSocket is not open");
        }
        state.ws.send(JSON.stringify(obj));
      },
      close() {
        if (state.ws) state.ws.close();
      },
    };
    const ws = new WebSocket(WS_URL, { headers: { Origin: WEB_URL } });
    state.ws = ws;
    const timer = setTimeout(() => reject(new Error("Timed out connecting command WS")), 10000);
    ws.on("open", () => {
      clearTimeout(timer);
      resolve(state);
    });
    ws.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    ws.on("message", (raw) => {
      try {
        const pkt = JSON.parse(String(raw));
        if (pkt && pkt.schema === 2) {
          state.latest = pkt;
          state.packets += 1;
        }
      } catch {}
    });
  });
}

async function waitForWsCondition(state, pred, desc, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (state.latest && pred(state.latest)) return state.latest;
    await sleep(40);
  }
  throw new Error(
    `Timed out waiting for WS condition (${desc}); latest=${JSON.stringify(
      state.latest && {
        seq: state.latest.last_actuated_seq,
        mode: state.latest.motion_mode,
        epoch: state.latest.authority_epoch,
        drv: state.latest.driver_pid,
        secpol: state.latest.secpol_denials_count,
      }
    )}`
  );
}

async function ensureDark(page, wantDark) {
  const isDark = await page.evaluate(() => document.documentElement.classList.contains("dark"));
  if (isDark !== wantDark) {
    await page.click('[data-testid="theme-toggle"]');
    await page.waitForFunction(
      (expected) => document.documentElement.classList.contains("dark") === expected,
      wantDark,
      { timeout: 4000 }
    );
    await sleep(200);
  }
}

function matchesShotPredicateNode(pkt, kind) {
  if (!pkt || pkt.schema !== 2) return false;
  if (kind === "shot1") {
    return (
      pkt.motion_mode === "MOTION_LIMITED" &&
      pkt.cbf_active === true &&
      pkt.authority_epoch >= 1 &&
      pkt.signed_dist_mm < 2.6
    );
  }
  if (kind === "shot2") {
    return (
      pkt.driver_online === true &&
      pkt.driver_pid !== pkt.prev_driver_pid &&
      pkt.motion_mode === "MOTION_INHIBITED" &&
      pkt.revoked_epoch >= 1 &&
      pkt.actuator_output_confirmed === true
    );
  }
  if (kind === "shot3") {
    return (
      pkt.motion_mode === "MOTION_LIMITED" &&
      pkt.cbf_active === true &&
      pkt.authority_epoch >= 3 &&
      pkt.secpol_denials_count >= 1 &&
      pkt.revoked_epoch >= 1
    );
  }
  return false;
}

const READ_DOM_AND_PACKET_FN = () => {
  const q = (sel) => document.querySelector(sel);
  const txt = (sel) => {
    const el = q(sel);
    return el ? el.textContent.trim() : null;
  };
  const asideTxt = txt('[data-testid="authority-card"]') || "";
  const canvas = q('[data-testid="viewport-canvas"]');
  const drawer = q('[data-testid="trace-drawer"]');
  return {
    frameId: window.__aegisFrameId,
    packet: window.__aegisLastPacket,
    dom: {
      source_badge: txt('[data-testid="source-badge"]'),
      header_epoch_badge: txt('[data-testid="header-epoch-badge"]'),
      margin_hx_text: txt('[data-testid="hero-margin-value"]'),
      clearance_dx_text: txt('[data-testid="clearance-dx-value"]'),
      witness_pill: canvas ? canvas.dataset.witnessLabel || "" : "",
      cmd_loopback_text: txt('[data-testid="cmd-loopback-value"]'),
      pci_driver_pid_text: txt('[data-testid="pci-driver-pid"]'),
      pci_driver_status_text: txt('[data-testid="pci-driver-status"]'),
      secpol_badge_text: txt('[data-testid="secpol-badge"]'),
      drawer_open: Boolean(drawer),
      drawer_boot_session: txt('[data-testid="drawer-boot-session"]'),
      drawer_revoked_epoch: txt('[data-testid="drawer-revoked-epoch"]'),
      drawer_epoch_chain: txt('[data-testid="drawer-epoch-chain"]'),
      drawer_plan_act_seq: txt('[data-testid="drawer-plan-act-seq"]'),
      disarm_button_disabled: (() => {
        const b = q('[data-testid="disarm-button"]');
        return b ? Boolean(b.disabled) : null;
      })(),
      theme: document.documentElement.classList.contains("dark") ? "dark_room" : "daylight",
      viewport_width: window.innerWidth,
      viewport_height: window.innerHeight,
      overflow_x: document.documentElement.scrollWidth > window.innerWidth,
      overflow_y: document.documentElement.scrollHeight > window.innerHeight,
      feed_live:
        asideTxt.includes("Feed live") && !asideTxt.includes("Feed stale") && !asideTxt.includes("Feed offline"),
    },
  };
};

async function captureAtomicFrame(page, pngRel, label, predCfg) {
  const pngAbs = path.join(REPO_ROOT, pngRel);
  const expectedPhase = predCfg.kind === "shot2" ? "HELD_CONFIRMED" : "ACTIVE_CONFIRMED";
  let lastErr = null;
  for (let attempt = 1; attempt <= 6; attempt += 1) {
    const phaseReady = await page
      .waitForFunction(
        (exp) => document.querySelector('[data-testid="authority-card"]')?.getAttribute("data-authority-phase") === exp,
        expectedPhase,
        { timeout: 3000 }
      )
      .then(() => true)
      .catch(() => false);
    if (!phaseReady && predCfg.kind === "shot1") {
      await page.reload();
      await page.waitForSelector('[data-testid="authority-card"]', { timeout: 15000 });
      await ensureDark(page, false);
      await page.waitForFunction(
        (exp) => document.querySelector('[data-testid="authority-card"]')?.getAttribute("data-authority-phase") === exp,
        expectedPhase,
        { timeout: 12000 }
      );
    }
    // Synchronously verify predicate + age (< 120 ms) and enable hold in one JS turn so zero packets can slip in between.
    await page.waitForFunction(
      ({ kind, maxAgeMs }) => Boolean(window.__aegisTryLockMatchingFrame && window.__aegisTryLockMatchingFrame(kind, maxAgeMs).locked),
      { kind: predCfg.kind, maxAgeMs: 120 },
      { timeout: 12000 }
    );

    try {
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      const snapBefore = await page.evaluate(READ_DOM_AND_PACKET_FN);
      const domBefore = snapBefore.dom;
      const packet = snapBefore.packet;
      const frameIdBefore = snapBefore.frameId;

      if (!matchesShotPredicateNode(packet, predCfg.kind)) {
        lastErr = new Error(`${label} attempt ${attempt}: locked packet failed Node predicate check`);
        continue;
      }

      if ((predCfg.kind === "shot1" || predCfg.kind === "shot3") && domBefore.disarm_button_disabled !== false) {
        lastErr = new Error(`${label} attempt ${attempt}: disarm-button was disabled on active frame`);
        continue;
      }

      await page.screenshot({ path: pngAbs });
      const snapAfter = await page.evaluate(READ_DOM_AND_PACKET_FN);
      const domAfter = snapAfter.dom;
      const frameIdAfter = snapAfter.frameId;

      if (frameIdBefore !== frameIdAfter) {
        lastErr = new Error(`${label} attempt ${attempt}: frameId mutated during screenshot hold (${frameIdBefore} -> ${frameIdAfter})`);
        continue;
      }
      const domEqual = JSON.stringify(domBefore) === JSON.stringify(domAfter);
      if (!domEqual) {
        lastErr = new Error(`${label} attempt ${attempt}: DOM mutated during screenshot hold`);
        continue;
      }
      if (!domBefore.feed_live) {
        lastErr = new Error(`${label} attempt ${attempt}: feed not live in DOM`);
        continue;
      }
      if (domBefore.overflow_x || domBefore.overflow_y) {
        throw new Error(
          `${label}: viewport overflow detected (x=${domBefore.overflow_x}, y=${domBefore.overflow_y})`
        );
      }

      const expEpoch = expectedHeaderEpoch(packet);
      const expDx = formatClearanceMm(packet.signed_dist_mm);
      const expHx = formatMarginMm(packet.cbf_h_mm);
      const expWitness = expectedWitnessPill(packet);
      const expLoopback =
        packet.motion_mode === "MOTION_INHIBITED"
          ? `#${packet.last_actuated_seq} Held`
          : `#${packet.last_actuated_seq} OK`;
      const expDrvPid = `PID ${packet.driver_pid}`;
      const expSecpol = `secpol ${packet.secpol_denials_count} EPERM · role ${packet.arbiter_role_denials_count}`;

      if (
        domBefore.header_epoch_badge !== expEpoch ||
        domBefore.clearance_dx_text !== expDx ||
        domBefore.margin_hx_text !== expHx ||
        domBefore.witness_pill !== expWitness ||
        domBefore.cmd_loopback_text !== expLoopback ||
        domBefore.pci_driver_pid_text !== expDrvPid ||
        domBefore.secpol_badge_text !== expSecpol
      ) {
        lastErr = new Error(
          `${label} attempt ${attempt}: DOM-to-packet mismatch: ` +
            JSON.stringify({ domBefore, expEpoch, expDx, expHx, expWitness, expLoopback, expDrvPid, expSecpol })
        );
        continue;
      }

      domBefore.atomic_dom_match = true;
      domBefore.atomic_selected_field_consistency = true;
      domBefore.frame_id = frameIdBefore;
      domBefore.witness_source = "canvas_dataset_sync_not_pixel_ocr";
      return { packet, dom: domBefore };
    } finally {
      await page.evaluate(() => {
        window.__aegisSetHold(false);
      });
    }
  }
  throw lastErr || new Error(`${label}: exhausted atomic capture retries`);
}

let browser = null;
let context = null;
let wsCmd = null;
try {
  wsCmd = await openCommandWs();
  const bootPkt = await waitForWsCondition(
    wsCmd,
    (p) => p.source === "qnx_8_0_qemu_target",
    "qnx boot telemetry",
    15000
  );
  const bootSession = bootPkt.boot_session;
  console.log(`[capture-evidence] Connected QNX boot_session=${bootSession} initial drv_pid=${bootPkt.driver_pid}`);

  if (bootPkt.motion_mode !== "MOTION_INHIBITED") {
    wsCmd.send({ cmd: "disarm" });
    await waitForWsCondition(
      wsCmd,
      (p) => p.motion_mode === "MOTION_INHIBITED",
      "clean disarmed baseline",
      8000
    );
  }
  const basePkt = await waitForWsCondition(
    wsCmd,
    (p) => p.boot_session === bootSession,
    "baseline fence snapshot",
    8000
  );
  if (basePkt.planner_mode !== 0) {
    wsCmd.send({
      cmd: "set_planner_mode",
      mode: "mlp_resection",
      expected_boot_session: basePkt.boot_session,
      expected_epoch: basePkt.authority_epoch,
      expected_incarnation: basePkt.arbiter_incarnation,
    });
    await waitForWsCondition(
      wsCmd,
      (p) => p.motion_mode === "MOTION_INHIBITED" && p.planner_mode === 0,
      "clean baseline planner_mode",
      8000
    );
  }
  wsCmd.close();
  await sleep(100);
  wsCmd = await openCommandWs();

  browser = await chromium.launch({
    headless: true,
    ...(CHROMIUM_EXECUTABLE_PATH ? { executablePath: CHROMIUM_EXECUTABLE_PATH } : {}),
  });
  context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
  });
  await context.addInitScript(WS_INTERCEPTOR_SOURCE);
  const page = await context.newPage();

  await page.goto(WEB_URL);
  await page.waitForSelector('[data-testid="authority-card"]', { timeout: 15000 });
  const hasBridge = await page.evaluate(() => Boolean(window.__aegisCaptureBridge));
  if (!hasBridge) {
    await page.reload();
    await page.waitForSelector('[data-testid="authority-card"]', { timeout: 15000 });
  }
  await page.waitForFunction(() => Boolean(window.__aegisLastPacket), undefined, { timeout: 12000 });
  await page.waitForFunction(
    () => document.querySelector('[data-testid="authority-card"]')?.getAttribute("data-authority-phase") === "HELD_CONFIRMED",
    undefined,
    { timeout: 12000 }
  );

  const sendViaPage = async (payload) => {
    const ok = await page.evaluate((cmd) => window.__aegisSendCmd(cmd), payload);
    if (!ok) {
      throw new Error(`Browser WebSocket not open when sending ${JSON.stringify(payload)}`);
    }
  };

  const rearmWithRetry = async (reqIds, pred, desc) => {
    let lastErr = null;
    for (let i = 0; i < reqIds.length; i += 1) {
      const rid = reqIds[i];
      const fencePkt = await waitForWsCondition(
        wsCmd,
        (p) => p.boot_session === bootSession && Number.isInteger(p.authority_epoch),
        `${desc} fence packet`,
        8000
      );
      await sendViaPage({
        cmd: "rearm_begin",
        request_id: rid,
        expected_boot_session: fencePkt.boot_session,
        expected_incarnation: fencePkt.arbiter_incarnation,
        expected_epoch: fencePkt.authority_epoch,
      });
      await sleep(1050);
      await sendViaPage({
        cmd: "rearm",
        request_id: rid,
        expected_boot_session: fencePkt.boot_session,
        expected_incarnation: fencePkt.arbiter_incarnation,
        expected_epoch: fencePkt.authority_epoch,
      });
      try {
        await waitForWsCondition(wsCmd, (p) => pred(p, rid), desc, i === 0 ? 8000 : 12000);
        return;
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr;
  };

  // Shot 1: Swiss Ceramic Daylight - armed active CBF projection.
  await ensureDark(page, false);
  await rearmWithRetry(
    ["cap-rearm-1", "cap-rearm-1b"],
    (p) =>
      p.motion_mode === "MOTION_LIMITED" &&
      p.cbf_active === true &&
      p.authority_epoch >= 1 &&
      p.cbf_projections_count >= 12 &&
      p.last_actuated_seq >= 10,
    "Shot 1 armed CBF filtering"
  );
  const cap01 = await captureAtomicFrame(page, "mockups/live_flagship_01_daylight.png", "01_daylight", {
    kind: "shot1",
  });
  const drvPid1 = cap01.packet.driver_pid;
  console.log(
    `[capture-evidence] Shot 01_daylight atomic capture seq=${cap01.packet.last_actuated_seq} d(x)=${cap01.packet.signed_dist_mm} drv=${drvPid1}`
  );

  // Shot 2: Clinical Dark-Room - live SIGSEGV fault recovery hold with zero lost steps.
  await ensureDark(page, true);
  await runQnxSerialCmd(`kill -11 ${drvPid1}`, 1800);
  await waitForWsCondition(
    wsCmd,
    (p) =>
      p.driver_online === true &&
      p.driver_pid !== drvPid1 &&
      p.prev_driver_pid === drvPid1 &&
      p.motion_mode === "MOTION_INHIBITED" &&
      p.revoked_epoch >= 1 &&
      p.actuator_output_confirmed === true &&
      p.lost_encoder_steps === 0 &&
      p.ckpt_crc_valid === true,
    "Shot 2 driver SIGSEGV recovery hold",
    15000
  );
  const cap02 = await captureAtomicFrame(page, "mockups/live_flagship_02_dark_fault.png", "02_dark_fault", {
    kind: "shot2",
  });
  const drvPid2 = cap02.packet.driver_pid;
  console.log(
    `[capture-evidence] Shot 02_dark_fault atomic capture seq=${cap02.packet.last_actuated_seq} drv=${drvPid2} prev=${cap02.packet.prev_driver_pid}`
  );

  // Shot 3: Daylight - live confined secpol + arbiter EPERM exploit probe + explicit re-arm + Diagnostics drawer open.
  await ensureDark(page, false);
  await sendViaPage({ cmd: "run_secpol_exploit" });
  await waitForWsCondition(
    wsCmd,
    (p) => p.secpol_denials_count >= 1 && p.arbiter_role_denials_count >= 2,
    "Shot 3 secpol + arbiter EPERM counters",
    10000
  );
  await page.click('[data-testid="inspect-trace-btn"]');
  await page.waitForSelector('[data-testid="drawer-boot-session"]', { timeout: 5000 });
  await rearmWithRetry(
    ["cap-rearm-2", "cap-rearm-2b"],
    (p, rid) =>
      p.receipt?.request_id === rid &&
      p.motion_mode === "MOTION_LIMITED" &&
      p.cbf_active === true &&
      p.authority_epoch >= 3 &&
      p.secpol_denials_count >= 1 &&
      p.revoked_epoch >= 1,
    "Shot 3 re-arm active"
  );
  const cap03 = await captureAtomicFrame(page, "mockups/live_flagship_03_rearm.png", "03_rearm", {
    kind: "shot3",
  });
  if (!cap03.dom.drawer_open || !cap03.dom.drawer_boot_session) {
    throw new Error(`Shot 3 Diagnostics drawer DOM missing: ${JSON.stringify(cap03.dom)}`);
  }
  console.log(
    `[capture-evidence] Shot 03_rearm atomic capture seq=${cap03.packet.last_actuated_seq} secpol=${cap03.packet.secpol_denials_count} drv=${cap03.packet.driver_pid}`
  );

  const outObj = {
    boot_session: bootSession,
    captured_utc: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    "01_daylight": cap01.packet,
    "02_dark_fault": cap02.packet,
    "03_rearm": cap03.packet,
    dom_captures: {
      "01_daylight": cap01.dom,
      "02_dark_fault": cap02.dom,
      "03_rearm": cap03.dom,
    },
  };
  const outPath = path.join(REPO_ROOT, "docs/evidence/unified-telemetry-snapshots.json");
  await fs.writeFile(outPath, JSON.stringify(outObj, null, 2) + "\n", "utf8");
  console.log(`[capture-evidence] Wrote atomic snapshots + dom_captures to ${outPath}`);
} finally {
  if (wsCmd) wsCmd.close();
  if (context) {
    try {
      await context.close();
    } catch {}
  }
  if (browser) {
    try {
      await browser.close();
    } catch {}
  }
}
