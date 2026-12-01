import assert from "node:assert/strict";
import net from "node:net";
import test from "node:test";
import { WebSocket } from "ws";
import {
  isAllowedOrigin,
  isAuthorizedRequest,
  startGateway,
  validateCommandMessage,
} from "../server.mjs";

test("isAllowedOrigin allows loopback origins and rejects empty or external origins", () => {
  assert.equal(isAllowedOrigin("http://127.0.0.1:4173"), true);
  assert.equal(isAllowedOrigin("http://localhost:5173"), true);
  assert.equal(isAllowedOrigin(""), false);
  assert.equal(isAllowedOrigin("", { allowEmptyOrigin: true }), true);
  assert.equal(isAllowedOrigin("https://evil.example.com"), false);
  assert.equal(isAllowedOrigin("not a url"), false);
});

test("isAuthorizedRequest validates optional operator bearer/query token", () => {
  assert.equal(isAuthorizedRequest({ headers: {}, url: "/" }, ""), true);
  assert.equal(
    isAuthorizedRequest({ headers: { authorization: "Bearer sec-123" }, url: "/" }, "sec-123"),
    true
  );
  assert.equal(
    isAuthorizedRequest({ headers: {}, url: "/?token=sec-123" }, "sec-123"),
    true
  );
  assert.equal(isAuthorizedRequest({ headers: {}, url: "/" }, "sec-123"), false);
  assert.equal(
    isAuthorizedRequest({ headers: { authorization: "Bearer wrong" }, url: "/" }, "sec-123"),
    false
  );
});

test("validateCommandMessage enforces strict allowlist, bounds, and readOnly guard", () => {
  assert.equal(validateCommandMessage('{"cmd":"rearm_begin","request_id":"op-1"}').ok, true);
  assert.equal(validateCommandMessage('{"cmd":"rearm","request_id":"op-1"}').ok, true);
  assert.equal(validateCommandMessage('{"cmd":"disarm"}').ok, true);
  assert.equal(validateCommandMessage('{"cmd":"set_planner_mode","mode":"adversarial_shortcut"}').ok, true);

  const clamped = validateCommandMessage('{"cmd":"set_target","x":99,"y":-99,"z":0}');
  assert.equal(clamped.ok, true);
  assert.equal(clamped.line, '{"cmd":"set_target","x":18,"y":-12,"z":0}');

  assert.equal(validateCommandMessage('{"cmd":"rearm","request_id":"bad id;rm"}').ok, false);
  assert.equal(validateCommandMessage('{"cmd":"shell_exec"}').ok, false);
  assert.equal(validateCommandMessage('{"cmd":"set_planner_mode","mode":"bogus"}').ok, false);
  assert.equal(validateCommandMessage("x".repeat(600)).ok, false);
  assert.equal(validateCommandMessage('{"cmd":"disarm"}', { readOnly: true }).ok, false);
});

test("startGateway reports target_unavailable when upstream TCP target is disconnected", async () => {
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const closedPort = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));

  const wss = startGateway({
    targetHost: "127.0.0.1",
    targetPort: closedPort,
    wsPort: 0,
    readOnly: false,
    allowEmptyOrigin: true,
    operatorToken: "",
  });

  try {
    await new Promise((resolve, reject) => {
      wss.once("listening", resolve);
      wss.once("error", reject);
    });
    const wsPort = wss.address().port;
    const ws = new WebSocket(`ws://127.0.0.1:${wsPort}`, {
      headers: { Origin: "http://127.0.0.1:4173" },
    });

    const msg = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for gateway_error")), 4000);
      ws.on("open", () => {
        ws.send(JSON.stringify({ cmd: "disarm" }));
      });
      ws.on("message", (buf) => {
        clearTimeout(timer);
        resolve(JSON.parse(buf.toString("utf8")));
      });
      ws.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    assert.equal(msg.gateway_error, "target_unavailable");
    assert.equal(msg.cmd, "disarm");
    ws.close();
  } finally {
    await wss.shutdown();
  }
});
