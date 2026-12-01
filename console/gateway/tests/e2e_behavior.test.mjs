import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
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

    // 1. Invalid command rejected cleanly by WS gateway without killing telemetry
    ws.send(JSON.stringify({ cmd: "nonexistent_cmd" }));
    await sleep(120);
    assert.ok(errors.length >= 1, "Expected gateway error payload on unknown cmd");
    assert.equal(errors[0].gateway_error, "disallowed_cmd");

    // 2. Unprimed rearm rejected cleanly by C arbiter
    ws.send(JSON.stringify({ cmd: "rearm", request_id: "e2e-bypass" }));
    const rejected = await waitForPacket(packets, (p) => (p.rearm_rejections_count || 0) >= 1);
    assert.equal(rejected.authority_epoch, 0);

    // 3. Explicit hold-to-rearm succeeds -> immediate post-rearm disarm works without cooldown -> re-arm -> crash_driver -> recovery
    ws.send(JSON.stringify({ cmd: "rearm_begin", request_id: "e2e-arm-1" }));
    await sleep(900);
    ws.send(JSON.stringify({ cmd: "rearm", request_id: "e2e-arm-1" }));
    const armed = await waitForPacket(packets, (p) => p.authority_epoch >= 1 && p.motion_mode !== "MOTION_INHIBITED");
    assert.equal(armed.boundary_breaches_count, 0);

    // Verify immediate operator disarm succeeds cleanly right after rearm (P1-03)
    ws.send(JSON.stringify({ cmd: "disarm" }));
    const disarmedImmediate = await waitForPacket(
      packets,
      (p) => p.motion_mode === "MOTION_INHIBITED" && p.applied_laser_mw === 0
    );
    assert.equal(disarmedImmediate.actuator_output_confirmed, true);

    ws.send(JSON.stringify({ cmd: "rearm_begin", request_id: "e2e-arm-2" }));
    await sleep(900);
    ws.send(JSON.stringify({ cmd: "rearm", request_id: "e2e-arm-2" }));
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

    ws.send(JSON.stringify({ cmd: "rearm_begin", request_id: "e2e-arm-3" }));
    await sleep(900);
    ws.send(JSON.stringify({ cmd: "rearm", request_id: "e2e-arm-3" }));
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
    ws.send(JSON.stringify({ cmd: "rearm_begin", request_id: "e2e-arm-4" }));
    await sleep(900);
    ws.send(JSON.stringify({ cmd: "rearm", request_id: "e2e-arm-4" }));
    await waitForPacket(packets, (p) => p.authority_epoch >= 4 && p.motion_mode !== "MOTION_INHIBITED");
    ws.send(JSON.stringify({ cmd: "set_target", x: 4.5, y: 3.2, z: 0 }));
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
