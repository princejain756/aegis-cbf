import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import net from "node:net";
import path from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import WebSocket from "ws";
import { isValidTelemetryPacket } from "../../web/src/lib/truthContract.ts";

const ROOT = path.resolve(import.meta.dirname, "../../..");

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForPacket(queue, pred, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    while (queue.length > 0) {
      const msg = queue.shift();
      if (pred(msg)) return msg;
    }
    await sleep(30);
  }
  throw new Error("Timed out waiting for matching telemetry packet");
}

async function waitForTcpReady(port, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await new Promise((resolve) => {
      const probe = net.createConnection({ host: "127.0.0.1", port });
      probe.once("connect", () => {
        probe.destroy();
        resolve(true);
      });
      probe.once("error", () => resolve(false));
    });
    if (ok) return;
    await sleep(40);
  }
  throw new Error(`Timed out waiting for target TCP port ${port}`);
}

async function startGatewayProc(targetPort, wsPort) {
  await waitForTcpReady(targetPort);
  const proc = spawn("node", [path.join(ROOT, "console/gateway/server.mjs")], {
    env: {
      ...process.env,
      AEGIS_TARGET_HOST: "127.0.0.1",
      AEGIS_TARGET_PORT: String(targetPort),
      AEGIS_WS_PORT: String(wsPort),
    },
    stdio: "ignore",
  });
  return { proc, wsUrl: `ws://127.0.0.1:${wsPort}` };
}

async function openWs(wsUrl) {
  for (let i = 0; i < 40; i += 1) {
    try {
      return await new Promise((resolve, reject) => {
        const sock = new WebSocket(wsUrl, {
          headers: { Origin: "http://127.0.0.1:4173" },
        });
        sock.once("open", () => resolve(sock));
        sock.once("error", reject);
      });
    } catch {
      await sleep(60);
    }
  }
  throw new Error(`Failed to connect to gateway WebSocket ${wsUrl}`);
}

test("End-to-end WebSocket stream, malformed command rejection, unprimed rearm denial, and crash recovery", async () => {
  const targetPort = 18980;
  const wsPort = 18981;

  const targetProc = spawn(path.join(ROOT, "build/host/aegis_target_host"), [String(targetPort)], {
    stdio: "ignore",
  });
  const gwProc = spawn("node", [path.join(ROOT, "console/gateway/server.mjs")], {
    env: {
      ...process.env,
      AEGIS_TARGET_HOST: "127.0.0.1",
      AEGIS_TARGET_PORT: String(targetPort),
      AEGIS_WS_PORT: String(wsPort),
    },
    stdio: "ignore",
  });

  try {
    let ws;
    for (let i = 0; i < 40; i++) {
      try {
        ws = await new Promise((resolve, reject) => {
          const sock = new WebSocket(`ws://127.0.0.1:${wsPort}`, {
            headers: { Origin: "http://127.0.0.1:4173" },
          });
          sock.once("open", () => resolve(sock));
          sock.once("error", reject);
        });
        break;
      } catch {
        await sleep(80);
      }
    }
    assert.ok(ws, "Failed to connect to WebSocket gateway");

    const packets = [];
    const errors = [];
    ws.on("message", (buf) => {
      const parsed = JSON.parse(String(buf));
      if ("gateway_error" in parsed || "error" in parsed) errors.push(parsed);
      else packets.push(parsed);
    });

    const boot = await waitForPacket(packets, (p) => p.schema === 2 && p.driver_online === true);
    assert.equal(isValidTelemetryPacket(boot), true, "Live target boot packet must pass isValidTelemetryPacket()");
    assert.equal(boot.motion_mode, "MOTION_INHIBITED");
    assert.equal(boot.actuator_output_confirmed, true);

    // 0. Non-mutating target-origin sync_clock challenge echoes nonce + target elapsed_ms
    const preSyncEpoch = boot.authority_epoch;
    ws.send(JSON.stringify({ cmd: "sync_clock", nonce: "e2e-sync-01" }));
    const syncSnap = await waitForPacket(
      packets,
      (p) => p.sync && p.sync.nonce === "e2e-sync-01"
    );
    assert.equal(isValidTelemetryPacket(syncSnap), true, "Post-sync snapshot must pass isValidTelemetryPacket()");
    assert.ok(syncSnap.sync.elapsed_ms >= 0 && syncSnap.sync.elapsed_ms <= syncSnap.elapsed_ms);
    assert.equal(syncSnap.authority_epoch, preSyncEpoch, "sync_clock must not mutate authority_epoch");

    const bootSession = boot.boot_session;
    const bootIncarnation = boot.arbiter_incarnation;
    assert.match(bootIncarnation || "", /^0x[0-9A-Fa-f]{1,16}$/, "Expected valid arbiter_incarnation on boot packet");

    // 1. Unknown commands and unfenced/partially fenced mutating commands fail closed at WS gateway
    ws.send(JSON.stringify({ cmd: "nonexistent_cmd" }));
    ws.send(JSON.stringify({ cmd: "rearm", request_id: "e2e-unfenced" }));
    ws.send(JSON.stringify({ cmd: "set_target", x: 1, y: 2, z: 3, expected_epoch: preSyncEpoch }));
    await sleep(140);
    assert.ok(errors.length >= 3, `Expected >= 3 gateway error payloads, got ${errors.length}`);
    assert.equal(errors[0].gateway_error, "disallowed_cmd");
    assert.equal(errors[1].gateway_error, "missing_expected_epoch");
    assert.equal(errors[2].gateway_error, "missing_expected_boot_session");

    // 2. Fenced unprimed rearm rejected cleanly by C arbiter
    ws.send(
      JSON.stringify({
        cmd: "rearm",
        request_id: "e2e-bypass",
        expected_boot_session: bootSession,
        expected_incarnation: bootIncarnation,
        expected_epoch: preSyncEpoch,
      })
    );
    const rejected = await waitForPacket(packets, (p) => (p.rearm_rejections_count || 0) >= 1);
    assert.equal(rejected.authority_epoch, 0);

    // 3. Explicit hold-to-rearm succeeds -> immediate post-rearm disarm works without cooldown -> re-arm -> crash_driver -> recovery
    ws.send(
      JSON.stringify({
        cmd: "rearm_begin",
        request_id: "e2e-arm-1",
        expected_boot_session: bootSession,
        expected_incarnation: bootIncarnation,
        expected_epoch: preSyncEpoch,
      })
    );
    await sleep(900);
    ws.send(
      JSON.stringify({
        cmd: "rearm",
        request_id: "e2e-arm-1",
        expected_boot_session: bootSession,
        expected_incarnation: bootIncarnation,
        expected_epoch: preSyncEpoch,
      })
    );
    const armed = await waitForPacket(packets, (p) => p.authority_epoch >= 1 && p.motion_mode !== "MOTION_INHIBITED");
    assert.equal(armed.boundary_breaches_count, 0);

    // Verify immediate operator disarm succeeds cleanly right after rearm with correlated disarm_ack
    ws.send(JSON.stringify({ cmd: "disarm", request_id: "e2e-disarm-1" }));
    const disarmedImmediate = await waitForPacket(
      packets,
      (p) =>
        p.motion_mode === "MOTION_INHIBITED" &&
        p.applied_laser_mw === 0 &&
        p.disarm_ack?.request_id === "e2e-disarm-1"
    );
    assert.equal(disarmedImmediate.actuator_output_confirmed, true);

    ws.send(
      JSON.stringify({
        cmd: "rearm_begin",
        request_id: "e2e-arm-2",
        expected_boot_session: bootSession,
        expected_incarnation: disarmedImmediate.arbiter_incarnation,
        expected_epoch: disarmedImmediate.authority_epoch,
      })
    );
    await sleep(900);
    ws.send(
      JSON.stringify({
        cmd: "rearm",
        request_id: "e2e-arm-2",
        expected_boot_session: bootSession,
        expected_incarnation: disarmedImmediate.arbiter_incarnation,
        expected_epoch: disarmedImmediate.authority_epoch,
      })
    );
    const armed2 = await waitForPacket(packets, (p) => p.authority_epoch >= 2 && p.motion_mode !== "MOTION_INHIBITED");
    assert.equal(armed2.boundary_breaches_count, 0);

    // 3b. Injected scheduling overrun (>100 ms via SIGSTOP/SIGCONT) while armed revokes authority fail-closed with DEADLINE_MISS
    targetProc.kill("SIGSTOP");
    await sleep(160);
    targetProc.kill("SIGCONT");
    const deadlineMiss = await waitForPacket(
      packets,
      (p) =>
        p.motion_mode === "MOTION_INHIBITED" &&
        p.applied_laser_mw === 0 &&
        p.driver_actuated === false &&
        Array.isArray(p.events) &&
        p.events.some((e) => e.event === "DEADLINE_MISS")
    );
    assert.equal(deadlineMiss.boundary_breaches_count, 0);

    ws.send(
      JSON.stringify({
        cmd: "rearm_begin",
        request_id: "e2e-arm-3",
        expected_boot_session: bootSession,
        expected_incarnation: deadlineMiss.arbiter_incarnation,
        expected_epoch: deadlineMiss.authority_epoch,
      })
    );
    await sleep(900);
    ws.send(
      JSON.stringify({
        cmd: "rearm",
        request_id: "e2e-arm-3",
        expected_boot_session: bootSession,
        expected_incarnation: deadlineMiss.arbiter_incarnation,
        expected_epoch: deadlineMiss.authority_epoch,
      })
    );
    const armed3 = await waitForPacket(packets, (p) => p.authority_epoch >= 3 && p.motion_mode !== "MOTION_INHIBITED");
    assert.equal(armed3.boundary_breaches_count, 0);

    ws.send(JSON.stringify({ cmd: "crash_driver" }));
    const unconfirmed = await waitForPacket(packets, (p) => p.driver_online === false && p.actuator_output_confirmed === false);
    assert.equal(unconfirmed.motion_mode, "MOTION_INHIBITED");

    const recovered = await waitForPacket(packets, (p) => p.driver_online === true && p.driver_recoveries_count >= 1);
    assert.equal(recovered.actuator_output_confirmed, true);
    assert.equal(recovered.applied_laser_mw, 0);
    assert.equal(recovered.motion_mode, "MOTION_INHIBITED");

    // 4. reset_demo must reset tip/epoch to DISARMED while preserving boot_session and monotonic minimums
    ws.send(
      JSON.stringify({
        cmd: "rearm_begin",
        request_id: "e2e-arm-4",
        expected_boot_session: bootSession,
        expected_incarnation: recovered.arbiter_incarnation,
        expected_epoch: recovered.authority_epoch,
      })
    );
    await sleep(900);
    ws.send(
      JSON.stringify({
        cmd: "rearm",
        request_id: "e2e-arm-4",
        expected_boot_session: bootSession,
        expected_incarnation: recovered.arbiter_incarnation,
        expected_epoch: recovered.authority_epoch,
      })
    );
    const armed4 = await waitForPacket(packets, (p) => p.authority_epoch >= 4 && p.motion_mode !== "MOTION_INHIBITED");
    ws.send(
      JSON.stringify({
        cmd: "set_target",
        x: 4.5,
        y: 3.2,
        z: 0,
        expected_boot_session: bootSession,
        expected_incarnation: armed4.arbiter_incarnation,
        expected_epoch: armed4.authority_epoch,
      })
    );
    await sleep(450);
    const preResetSnap = await waitForPacket(packets, (p) => p.min_cbf_h_mm < 50 && p.min_clearance_mm < 50);
    const preResetBoot = preResetSnap.boot_session;
    const preResetMinH = preResetSnap.min_cbf_h_mm;
    const preResetMinClr = preResetSnap.min_clearance_mm;
    const preResetSeq = preResetSnap.event_seq;

    ws.send(JSON.stringify({ cmd: "reset_demo" }));
    const postResetSnap = await waitForPacket(
      packets,
      (p) =>
        p.motion_mode === "MOTION_INHIBITED" &&
        p.applied_laser_mw === 0 &&
        Array.isArray(p.events) &&
        p.events.some((e) => e.seq > preResetSeq && e.event === "DEMO_RESET")
    );
    assert.equal(postResetSnap.boot_session, preResetBoot, "reset_demo must preserve boot_session");
    assert.ok(
      postResetSnap.min_cbf_h_mm <= preResetMinH + 1e-6 && postResetSnap.min_cbf_h_mm < 50,
      `reset_demo erased boot-session min_cbf_h_mm: ${preResetMinH} -> ${postResetSnap.min_cbf_h_mm}`
    );
    assert.ok(
      postResetSnap.min_clearance_mm <= preResetMinClr + 1e-6 && postResetSnap.min_clearance_mm < 50,
      `reset_demo erased boot-session min_clearance_mm: ${preResetMinClr} -> ${postResetSnap.min_clearance_mm}`
    );

    ws.close();
  } finally {
    gwProc.kill("SIGTERM");
    targetProc.kill("SIGTERM");
  }
});

// Delayed TCP forwarding proxy + bounded Disarm latency + mandatory authority-fence checks.
// True WebSocket/TCP writableLength backpressure preemption is verified in gateway.test.mjs (Tests 11-13).
test("Delayed TCP proxy forwarding: bounded Disarm latency and mandatory authority-fenced stale command rejection (P1-V28-01, P2-V29-01)", async () => {
  const targetPort = 18990;
  const wsPort = 18991;
  const targetProc = spawn(path.join(ROOT, "build/host/aegis_target_host"), [String(targetPort)], {
    stdio: "ignore",
  });

  // Wait until aegis_target_host accepts TCP connections before starting proxy + gateway.
  for (let i = 0; i < 40; i++) {
    const ready = await new Promise((resolve) => {
      const probe = net.createConnection({ host: "127.0.0.1", port: targetPort });
      probe.once("connect", () => {
        probe.destroy();
        resolve(true);
      });
      probe.once("error", () => resolve(false));
    });
    if (ready) break;
    await sleep(50);
  }

  let slowMode = false;
  let releasing = false;
  const proxyQueued = [];
  const forwardedCommands = [];
  let activeTargetSock = null;

  function flushSlowQueueTick() {
    if (!releasing || !activeTargetSock || activeTargetSock.destroyed) return;
    if (proxyQueued.length === 0) {
      releasing = false;
      return;
    }
    const item = proxyQueued.shift();
    item.fwdMs = performance.now();
    forwardedCommands.push(item);
    activeTargetSock.write(item.raw + "\n");
    setTimeout(flushSlowQueueTick, 25);
  }

  const proxyServer = net.createServer((gwSideSock) => {
    const targetSideSock = net.createConnection({ host: "127.0.0.1", port: targetPort });
    activeTargetSock = targetSideSock;
    gwSideSock.setNoDelay(true);
    targetSideSock.setNoDelay(true);

    targetSideSock.on("data", (chunk) => {
      if (!gwSideSock.destroyed) gwSideSock.write(chunk);
    });

    let lineBuf = "";
    gwSideSock.on("data", (chunk) => {
      lineBuf += chunk.toString("utf8");
      let nl = lineBuf.indexOf("\n");
      while (nl !== -1) {
        const line = lineBuf.slice(0, nl).trim();
        lineBuf = lineBuf.slice(nl + 1);
        if (line) {
          const rec = { raw: line, cmd: JSON.parse(line), proxyRxMs: performance.now(), fwdMs: null };
          if (slowMode) {
            proxyQueued.push(rec);
          } else {
            rec.fwdMs = rec.proxyRxMs;
            forwardedCommands.push(rec);
            if (!targetSideSock.destroyed) targetSideSock.write(line + "\n");
          }
        }
        nl = lineBuf.indexOf("\n");
      }
    });

    const closeBoth = () => {
      if (!gwSideSock.destroyed) gwSideSock.destroy();
      if (!targetSideSock.destroyed) targetSideSock.destroy();
    };
    gwSideSock.on("error", closeBoth);
    gwSideSock.on("close", closeBoth);
    targetSideSock.on("error", closeBoth);
    targetSideSock.on("close", closeBoth);
  });

  await new Promise((resolve) => proxyServer.listen(0, "127.0.0.1", resolve));
  const proxyPort = proxyServer.address().port;

  const gwProc = spawn("node", [path.join(ROOT, "console/gateway/server.mjs")], {
    env: {
      ...process.env,
      AEGIS_TARGET_HOST: "127.0.0.1",
      AEGIS_TARGET_PORT: String(proxyPort),
      AEGIS_WS_PORT: String(wsPort),
    },
    stdio: "ignore",
  });

  try {
    let ws;
    for (let i = 0; i < 40; i++) {
      try {
        ws = await new Promise((resolve, reject) => {
          const sock = new WebSocket(`ws://127.0.0.1:${wsPort}`, {
            headers: { Origin: "http://127.0.0.1:4173" },
          });
          sock.once("open", () => resolve(sock));
          sock.once("error", reject);
        });
        break;
      } catch {
        await sleep(60);
      }
    }
    assert.ok(ws, "Failed to connect to slow-proxy gateway");

    const packets = [];
    const errors = [];
    ws.on("message", (buf) => {
      const parsed = JSON.parse(String(buf));
      if ("gateway_error" in parsed || "error" in parsed) errors.push(parsed);
      else packets.push(parsed);
    });

    const boot = await waitForPacket(packets, (p) => p.schema === 2 && p.driver_online === true);
    const bootSession = boot.boot_session;
    const bootInc = boot.arbiter_incarnation;

    // 1. Arm target cleanly with 3-tuple boot_session + incarnation + epoch 0 fence -> armed epoch 1.
    ws.send(
      JSON.stringify({
        cmd: "rearm_begin",
        request_id: "slow-arm-1",
        expected_boot_session: bootSession,
        expected_incarnation: bootInc,
        expected_epoch: 0,
      })
    );
    await sleep(850);
    ws.send(
      JSON.stringify({
        cmd: "rearm",
        request_id: "slow-arm-1",
        expected_boot_session: bootSession,
        expected_incarnation: bootInc,
        expected_epoch: 0,
      })
    );
    const armed = await waitForPacket(packets, (p) => p.authority_epoch >= 1 && p.motion_mode !== "MOTION_INHIBITED");
    const armedEpoch = armed.authority_epoch;
    const armedInc = armed.arbiter_incarnation;
    const baselineRejects = armed.rearm_rejections_count ?? 0;

    // 1b. Gateway rejects unfenced & partially fenced mutating commands fail-closed before TCP proxy delivery.
    const preErrCount = errors.length;
    ws.send(JSON.stringify({ cmd: "set_target", x: 1.0, y: 2.0, z: 0.0 }));
    ws.send(JSON.stringify({ cmd: "rearm_begin", request_id: "partial-deny", expected_epoch: armedEpoch }));
    await sleep(100);
    assert.equal(errors.length - preErrCount, 2, "Expected 2 gateway rejections for unfenced/partial commands");
    assert.equal(errors[preErrCount].gateway_error, "missing_expected_epoch");
    assert.equal(errors[preErrCount + 1].gateway_error, "missing_expected_boot_session");

    // 2. Engage delayed TCP forwarding proxy and flood pre-disarm target updates, disarm, and stale/wrong-session commands.
    slowMode = true;
    const tPreTargetSubmit = performance.now();
    for (let k = 0; k < 4; k += 1) {
      ws.send(
        JSON.stringify({
          cmd: "set_target",
          x: 2.0 + k * 0.2,
          y: 3.0,
          z: 0.0,
          expected_boot_session: bootSession,
          expected_incarnation: armedInc,
          expected_epoch: armedEpoch,
        })
      );
    }
    await sleep(30);

    const tDisarmSubmit = performance.now();
    ws.send(JSON.stringify({ cmd: "disarm" }));
    await sleep(30);

    // Rearm & set_target attempts submitted BEFORE disarm confirmation MUST be rejected fail-closed at the gateway with disarm_pending.
    const preDisarmPendingErrCount = errors.length;
    ws.send(
      JSON.stringify({
        cmd: "rearm_begin",
        request_id: "blocked-while-disarm-pending",
        expected_boot_session: bootSession,
        expected_incarnation: armedInc,
        expected_epoch: armedEpoch,
      })
    );
    ws.send(
      JSON.stringify({
        cmd: "set_target",
        x: 14.0,
        y: -9.0,
        z: 5.0,
        expected_boot_session: bootSession,
        expected_incarnation: armedInc,
        expected_epoch: armedEpoch,
      })
    );

    // Wait until all 5 forwarded commands (4 set_target + disarm) sit inside the delayed proxy queue
    // and both gateway disarm_pending rejection errors have arrived over WebSocket.
    const waitQueueDeadline = performance.now() + 2000;
    while (
      (proxyQueued.length < 5 ||
        !errors.slice(preDisarmPendingErrCount).some((e) => e.gateway_error === "disarm_pending" && e.cmd === "rearm_begin") ||
        !errors.slice(preDisarmPendingErrCount).some((e) => e.gateway_error === "disarm_pending" && e.cmd === "set_target")) &&
      performance.now() < waitQueueDeadline
    ) {
      await sleep(15);
    }
    assert.ok(proxyQueued.length >= 5, `Expected >= 5 queued TCP commands in delayed proxy, got ${proxyQueued.length}`);
    assert.ok(
      errors.slice(preDisarmPendingErrCount).some((e) => e.gateway_error === "disarm_pending" && e.cmd === "rearm_begin"),
      "Expected gateway disarm_pending error when rearm_begin arrives before disarm confirmation"
    );
    assert.ok(
      errors.slice(preDisarmPendingErrCount).some((e) => e.gateway_error === "disarm_pending" && e.cmd === "set_target"),
      "Expected gateway disarm_pending error when set_target arrives before disarm confirmation"
    );

    // 3. Release queued TCP lines gradually (25 ms per line) into real aegis_target_host.
    slowMode = false;
    releasing = true;
    flushSlowQueueTick();

    const disarmSnap = await waitForPacket(
      packets,
      (p) =>
        p.authority_epoch === armedEpoch + 1 &&
        p.motion_mode === "MOTION_INHIBITED" &&
        p.applied_laser_mw === 0 &&
        p.actuator_output_confirmed === true &&
        p.disarm_ack?.epoch === armedEpoch + 1
    );
    const tDisarmConfirmed = performance.now();

    // Wait for confirmed disarm snapshot to pass through gateway and clear disarmRequired,
    // then send stale-epoch & wrong-session rearms + stale set_target directly to test native C target fence rejection.
    await sleep(60);
    ws.send(
      JSON.stringify({
        cmd: "set_target",
        x: 14.0,
        y: -9.0,
        z: 5.0,
        expected_boot_session: bootSession,
        expected_incarnation: armedInc,
        expected_epoch: armedEpoch,
      })
    );
    ws.send(
      JSON.stringify({
        cmd: "rearm_begin",
        request_id: "stale-after-disarm",
        expected_boot_session: bootSession,
        expected_incarnation: armedInc,
        expected_epoch: armedEpoch,
      })
    );
    ws.send(
      JSON.stringify({
        cmd: "rearm",
        request_id: "stale-after-disarm",
        expected_boot_session: bootSession,
        expected_incarnation: armedInc,
        expected_epoch: armedEpoch,
      })
    );
    ws.send(
      JSON.stringify({
        cmd: "rearm_begin",
        request_id: "wrong-session-after-disarm",
        expected_boot_session: "0xDEADBEEF",
        expected_incarnation: armedInc,
        expected_epoch: armedEpoch + 1,
      })
    );

    const postDrainSnap = await waitForPacket(
      packets,
      (p) =>
        (p.rearm_rejections_count ?? 0) >= baselineRejects + 3 &&
        Array.isArray(p.events) &&
        p.events.some((e) => e.event === "CMD_EPOCH_REJECTED")
    );

    const disarmRec = forwardedCommands.find((c) => c.cmd.cmd === "disarm");
    assert.ok(disarmRec && disarmRec.fwdMs !== null, "Delayed proxy must record native forward timestamp for disarm");
    const disarmForwardLatencyMs = disarmRec.fwdMs - tDisarmSubmit;
    const disarmConfirmLatencyMs = tDisarmConfirmed - disarmRec.fwdMs;
    assert.ok(
      tPreTargetSubmit <= tDisarmSubmit &&
        tDisarmSubmit <= disarmRec.proxyRxMs &&
        disarmRec.proxyRxMs <= disarmRec.fwdMs &&
        disarmRec.fwdMs <= tDisarmConfirmed &&
        disarmForwardLatencyMs <= 600 &&
        disarmConfirmLatencyMs <= 300,
      `Disarm ordering/latency check failed: fwd=${disarmForwardLatencyMs.toFixed(1)}ms confirm=${disarmConfirmLatencyMs.toFixed(1)}ms`
    );
    assert.equal(disarmSnap.applied_laser_mw, 0);
    assert.equal(postDrainSnap.authority_epoch, armedEpoch + 1, "Stale/wrong-session fenced rearm must NOT advance epoch");
    assert.equal(postDrainSnap.motion_mode, "MOTION_INHIBITED", "Authority must remain inhibited after stale commands");
    assert.notEqual(Math.round(postDrainSnap.intent_target_mm[0]), 14, "Stale fenced set_target must NOT overwrite target");
    assert.equal(errors.length, preErrCount + 4, `Unexpected extra gateway errors during delayed proxy test: ${JSON.stringify(errors)}`);

    // 4. Fresh rearm bound to the NEW post-disarm epoch succeeds cleanly.
    const postDisarmEpoch = postDrainSnap.authority_epoch;
    ws.send(
      JSON.stringify({
        cmd: "rearm_begin",
        request_id: "slow-arm-2",
        expected_boot_session: bootSession,
        expected_incarnation: postDrainSnap.arbiter_incarnation,
        expected_epoch: postDisarmEpoch,
      })
    );
    await sleep(850);
    ws.send(
      JSON.stringify({
        cmd: "rearm",
        request_id: "slow-arm-2",
        expected_boot_session: bootSession,
        expected_incarnation: postDrainSnap.arbiter_incarnation,
        expected_epoch: postDisarmEpoch,
      })
    );
    const rearmed = await waitForPacket(
      packets,
      (p) => p.authority_epoch === postDisarmEpoch + 1 && p.motion_mode !== "MOTION_INHIBITED"
    );
    assert.equal(rearmed.boundary_breaches_count, 0);

    ws.close();
  } finally {
    gwProc.kill("SIGTERM");
    targetProc.kill("SIGTERM");
    await new Promise((resolve) => proxyServer.close(resolve));
  }
});

test("Operator transport loss revokes armed authority natively while planner remains active (P1-V30-02)", async () => {
  const targetPort = 18992;
  const targetProc = spawn(path.join(ROOT, "build/host/aegis_target_host"), [String(targetPort)], {
    stdio: "ignore",
  });

  const connectTarget = async () => {
    for (let i = 0; i < 40; i += 1) {
      try {
        return await new Promise((resolve, reject) => {
          const s = net.createConnection({ host: "127.0.0.1", port: targetPort });
          s.once("connect", () => resolve(s));
          s.once("error", reject);
        });
      } catch {
        await sleep(50);
      }
    }
    throw new Error("Timed out connecting to aegis_target_host");
  };

  let sock1 = null;
  let sock2 = null;
  try {
    sock1 = await connectTarget();
    let buf1 = "";
    const pkts1 = [];
    sock1.on("data", (chunk) => {
      buf1 += chunk.toString("utf8");
      const lines = buf1.split("\n");
      buf1 = lines.pop() || "";
      for (const ln of lines) {
        if (ln.trim()) pkts1.push(JSON.parse(ln.trim()));
      }
    });

    const boot = await waitForPacket(pkts1, (p) => p.schema === 2 && p.driver_online === true);
    const bootSession = boot.boot_session;
    const bootInc = boot.arbiter_incarnation;
    sock1.write(
      JSON.stringify({
        cmd: "rearm_begin",
        request_id: "op-loss-1",
        operator_id: "e2e_tcp_1",
        expected_boot_session: bootSession,
        expected_incarnation: bootInc,
        expected_epoch: boot.authority_epoch,
      }) + "\n"
    );
    await sleep(850);
    sock1.write(
      JSON.stringify({
        cmd: "rearm",
        request_id: "op-loss-1",
        operator_id: "e2e_tcp_1",
        expected_boot_session: bootSession,
        expected_incarnation: bootInc,
        expected_epoch: boot.authority_epoch,
      }) + "\n"
    );
    const armed = await waitForPacket(pkts1, (p) => p.authority_epoch >= 1 && p.motion_mode !== "MOTION_INHIBITED");
    assert.ok(armed.applied_laser_mw > 0 || armed.cbf_active);

    // Drop operator TCP link cleanly while healthy planner continues running inside target
    sock1.destroy();
    await sleep(150);

    sock2 = await connectTarget();
    let buf2 = "";
    const pkts2 = [];
    sock2.on("data", (chunk) => {
      buf2 += chunk.toString("utf8");
      const lines = buf2.split("\n");
      buf2 = lines.pop() || "";
      for (const ln of lines) {
        if (ln.trim()) pkts2.push(JSON.parse(ln.trim()));
      }
    });
    const postLoss = await waitForPacket(
      pkts2,
      (p) =>
        p.schema === 2 &&
        p.motion_mode === "MOTION_INHIBITED" &&
        p.applied_laser_mw === 0 &&
        p.authority_epoch === armed.authority_epoch + 1 &&
        p.revoked_epoch === armed.authority_epoch &&
        Array.isArray(p.events) &&
        p.events.some((e) => e.event === "OP_LINK_LOST")
    );
    assert.equal(postLoss.boundary_breaches_count, 0);
  } finally {
    if (sock2 && !sock2.destroyed) sock2.destroy();
    if (sock1 && !sock1.destroyed) sock1.destroy();
    targetProc.kill("SIGTERM");
  }
});

test("Closing sole authenticated operator WebSocket revokes native authority while gateway and planner stay alive (P1-V30-02)", async () => {
  const targetPort = 18993;
  const targetProc = spawn(path.join(ROOT, "build/host/aegis_target_host"), [String(targetPort)], {
    stdio: "ignore",
  });
  let gwProc = null;

  try {
    const gw = await startGatewayProc(targetPort, 18994);
    gwProc = gw.proc;
    const wsUrl = gw.wsUrl;
    const observer = await openWs(wsUrl);
    const obsPackets = [];
    observer.on("message", (buf) => {
      try {
        const obj = JSON.parse(buf.toString("utf8"));
        if (obj.schema === 2) obsPackets.push(obj);
      } catch {}
    });

    const opWs = await openWs(wsUrl);
    const opPackets = [];
    opWs.on("message", (buf) => {
      try {
        const obj = JSON.parse(buf.toString("utf8"));
        if (obj.schema === 2) opPackets.push(obj);
      } catch {}
    });

    const boot = await waitForPacket(opPackets, (p) => p.schema === 2 && p.driver_online === true);
    const bootSession = boot.boot_session;
    const bootInc = boot.arbiter_incarnation;
    opWs.send(
      JSON.stringify({
        cmd: "rearm_begin",
        request_id: "ws-close-1",
        expected_boot_session: bootSession,
        expected_incarnation: bootInc,
        expected_epoch: boot.authority_epoch,
      })
    );
    await sleep(850);
    opWs.send(
      JSON.stringify({
        cmd: "rearm",
        request_id: "ws-close-1",
        expected_boot_session: bootSession,
        expected_incarnation: bootInc,
        expected_epoch: boot.authority_epoch,
      })
    );
    const armed = await waitForPacket(opPackets, (p) => p.authority_epoch >= 1 && p.motion_mode !== "MOTION_INHIBITED");

    // Closing the ONLY authenticated operator WS (observer never sent writable cmds) must revoke authority!
    const baselineEvSeq = armed.event_seq;
    opWs.close();
    const revoked = await waitForPacket(
      obsPackets,
      (p) =>
        p.event_seq > baselineEvSeq &&
        p.authority_epoch >= armed.authority_epoch + 1 &&
        p.motion_mode === "MOTION_INHIBITED" &&
        p.applied_laser_mw === 0
    );
    assert.equal(revoked.revoked_epoch, armed.authority_epoch);
    observer.close();
  } finally {
    if (gwProc) gwProc.kill("SIGTERM");
    targetProc.kill("SIGTERM");
  }
});

test("Passive 30 Hz snapshot polling without operator_heartbeat expires native operator lease (P1-V30-02)", async () => {
  const targetPort = 18995;
  const targetProc = spawn(path.join(ROOT, "build/host/aegis_target_host"), [String(targetPort)], {
    stdio: "ignore",
  });
  let gwProc = null;

  try {
    const gw = await startGatewayProc(targetPort, 18996);
    gwProc = gw.proc;
    const ws = await openWs(gw.wsUrl);
    const packets = [];
    ws.on("message", (buf) => {
      try {
        const obj = JSON.parse(buf.toString("utf8"));
        if (obj.schema === 2) packets.push(obj);
      } catch {}
    });

    const boot = await waitForPacket(packets, (p) => p.schema === 2 && p.driver_online === true);
    const bootSession = boot.boot_session;
    const bootInc = boot.arbiter_incarnation;
    ws.send(
      JSON.stringify({
        cmd: "rearm_begin",
        request_id: "idle-lease-1",
        expected_boot_session: bootSession,
        expected_incarnation: bootInc,
        expected_epoch: boot.authority_epoch,
      })
    );
    await sleep(850);
    ws.send(
      JSON.stringify({
        cmd: "rearm",
        request_id: "idle-lease-1",
        expected_boot_session: bootSession,
        expected_incarnation: bootInc,
        expected_epoch: boot.authority_epoch,
      })
    );
    const armed = await waitForPacket(packets, (p) => p.authority_epoch >= 1 && p.motion_mode !== "MOTION_INHIBITED");

    // Keep WS and TCP polling 30 Hz snapshots open, send ZERO operator_heartbeats for > 1500 ms -> OP_LINK_LOST!
    const expired = await waitForPacket(
      packets,
      (p) =>
        p.authority_epoch >= armed.authority_epoch + 1 &&
        p.motion_mode === "MOTION_INHIBITED" &&
        p.applied_laser_mw === 0 &&
        Array.isArray(p.events) &&
        p.events.some((e) => e.event === "OP_LINK_LOST" && e.seq > armed.event_seq),
      4000
    );
    assert.equal(expired.revoked_epoch, armed.authority_epoch);
    ws.close();
  } finally {
    if (gwProc) gwProc.kill("SIGTERM");
    targetProc.kill("SIGTERM");
  }
});

test("Host transport parity: fragmented/coalesced TCP frames and connection replacement clear pending rearm (P1-V31-01, P2-V31-03)", async () => {
  const targetPort = 18997;
  const targetProc = spawn(path.join(ROOT, "build/host/aegis_target_host"), [String(targetPort)], {
    stdio: "ignore",
  });

  const connectTarget = async () => {
    for (let i = 0; i < 40; i += 1) {
      try {
        return await new Promise((resolve, reject) => {
          const s = net.createConnection({ host: "127.0.0.1", port: targetPort });
          s.once("connect", () => resolve(s));
          s.once("error", reject);
        });
      } catch {
        await sleep(50);
      }
    }
    throw new Error("Timed out connecting to aegis_target_host");
  };

  try {
    const sock1 = await connectTarget();
    const pkts1 = [];
    let buf1 = "";
    sock1.on("data", (chunk) => {
      buf1 += chunk.toString("utf8");
      const lines = buf1.split("\n");
      buf1 = lines.pop() || "";
      for (const ln of lines) {
        if (ln.trim()) pkts1.push(JSON.parse(ln.trim()));
      }
    });

    // 1) Fragmented JSON + coalesced 2-command TCP write across persistent newline framing
    const boot = await waitForPacket(pkts1, (p) => p.driver_online === true);
    const bootSession = boot.boot_session;
    const bootInc = boot.arbiter_incarnation;
    const fragCmd = JSON.stringify({
      cmd: "set_target",
      x: 3.25,
      y: 4.5,
      z: -1.25,
      operator_id: "tcp_owner_1",
      expected_boot_session: bootSession,
      expected_incarnation: bootInc,
      expected_epoch: boot.authority_epoch,
    });
    const half = Math.floor(fragCmd.length / 2);
    sock1.write(fragCmd.slice(0, half));
    await sleep(30);
    sock1.write(
      fragCmd.slice(half) +
        "\n" +
        JSON.stringify({
          cmd: "set_planner_mode",
          mode: "adversarial_shortcut",
          operator_id: "tcp_owner_1",
          expected_boot_session: bootSession,
          expected_incarnation: bootInc,
          expected_epoch: boot.authority_epoch,
        }) +
        "\n"
    );
    const updated = await waitForPacket(
      pkts1,
      (p) =>
        Math.abs(p.intent_target_mm[0] - 3.25) < 1e-6 &&
        Math.abs(p.intent_target_mm[1] - 4.5) < 1e-6 &&
        p.planner_mode === 1
    );

    // 2) Start rearm_begin on sock1, replace with sock2 while held -> matching rearm on sock2 MUST fail!
    sock1.write(
      JSON.stringify({
        cmd: "rearm_begin",
        request_id: "conn-replace-1",
        operator_id: "tcp_owner_1",
        expected_boot_session: bootSession,
        expected_incarnation: bootInc,
        expected_epoch: updated.authority_epoch,
      }) + "\n"
    );
    await sleep(100);

    const sock2 = await connectTarget();
    const pkts2 = [];
    let buf2 = "";
    sock2.on("data", (chunk) => {
      buf2 += chunk.toString("utf8");
      const lines = buf2.split("\n");
      buf2 = lines.pop() || "";
      for (const ln of lines) {
        if (ln.trim()) pkts2.push(JSON.parse(ln.trim()));
      }
    });
    await sleep(800);
    const preRejSnap = await waitForPacket(pkts2, (p) => p.schema === 2);
    sock2.write(
      JSON.stringify({
        cmd: "rearm",
        request_id: "conn-replace-1",
        operator_id: "tcp_owner_1",
        expected_boot_session: bootSession,
        expected_incarnation: bootInc,
        expected_epoch: preRejSnap.authority_epoch,
      }) + "\n"
    );
    const rejected = await waitForPacket(
      pkts2,
      (p) => (p.rearm_rejections_count ?? 0) > (preRejSnap.rearm_rejections_count ?? 0)
    );
    assert.equal(rejected.motion_mode, "MOTION_INHIBITED");
    assert.equal(rejected.applied_laser_mw, 0);

    // 3) Verify arbiter_incarnation emitted, stale incarnation rejected, cross-operator_id rejected, and armed owner immutable
    const latestPkt = rejected;
    assert.match(latestPkt.arbiter_incarnation || "", /^0x[0-9A-Fa-f]{1,16}$/);
    const rejBefore = latestPkt.rearm_rejections_count ?? 0;
    const roleDenBefore = latestPkt.arbiter_role_denials_count ?? 0;
    sock2.write(
      JSON.stringify({
        cmd: "rearm_begin",
        request_id: "op-bind-check",
        operator_id: "opA_1234",
        expected_boot_session: bootSession,
        expected_incarnation: latestPkt.arbiter_incarnation,
        expected_epoch: latestPkt.authority_epoch,
      }) + "\n"
    );
    await sleep(820);
    sock2.write(
      JSON.stringify({
        cmd: "rearm",
        request_id: "op-bind-check",
        operator_id: "opB_9999",
        expected_boot_session: bootSession,
        expected_incarnation: latestPkt.arbiter_incarnation,
        expected_epoch: latestPkt.authority_epoch,
      }) + "\n"
    );
    const opMismatchRej = await waitForPacket(
      pkts2,
      (p) => (p.rearm_rejections_count ?? 0) > rejBefore
    );
    assert.equal(opMismatchRej.motion_mode, "MOTION_INHIBITED");

    sock2.write(
      JSON.stringify({
        cmd: "set_target",
        x: 9.0,
        y: 9.0,
        z: 0.0,
        operator_id: "opA_1234",
        expected_boot_session: bootSession,
        expected_incarnation: "0xDEAD",
        expected_epoch: opMismatchRej.authority_epoch,
      }) + "\n"
    );
    const staleIncSnap = await waitForPacket(
      pkts2,
      (p) =>
        (p.arbiter_role_denials_count ?? 0) > roleDenBefore &&
        Array.isArray(p.events) &&
        p.events.some((e) => e.event === "CMD_EPOCH_REJECTED")
    );
    assert.notEqual(Math.round(staleIncSnap.intent_target_mm[0]), 9);

    sock2.write(
      JSON.stringify({
        cmd: "rearm_begin",
        request_id: "opA-live",
        operator_id: "opA_1234",
        expected_boot_session: bootSession,
        expected_incarnation: staleIncSnap.arbiter_incarnation,
        expected_epoch: staleIncSnap.authority_epoch,
      }) + "\n"
    );
    await sleep(820);
    sock2.write(
      JSON.stringify({
        cmd: "rearm",
        request_id: "opA-live",
        operator_id: "opA_1234",
        expected_boot_session: bootSession,
        expected_incarnation: staleIncSnap.arbiter_incarnation,
        expected_epoch: staleIncSnap.authority_epoch,
      }) + "\n"
    );
    const liveArmed = await waitForPacket(
      pkts2,
      (p) => p.motion_mode !== "MOTION_INHIBITED" && p.receipt?.request_id === "opA-live"
    );
    const armedDenBefore = liveArmed.arbiter_role_denials_count ?? 0;
    sock2.write(
      JSON.stringify({
        cmd: "set_target",
        x: -7.5,
        y: 6.5,
        z: 0.0,
        operator_id: "opB_9999",
        expected_boot_session: bootSession,
        expected_incarnation: liveArmed.arbiter_incarnation,
        expected_epoch: liveArmed.authority_epoch,
      }) + "\n"
    );
    const ownerDenied = await waitForPacket(
      pkts2,
      (p) =>
        (p.arbiter_role_denials_count ?? 0) > armedDenBefore &&
        Array.isArray(p.events) &&
        p.events.some((e) => e.event === "OP_OWNER_DENIED")
    );
    assert.notEqual(ownerDenied.intent_target_mm[0], -7.5);
    sock2.destroy();
    sock1.destroy();
  } finally {
    targetProc.kill("SIGTERM");
  }
});
