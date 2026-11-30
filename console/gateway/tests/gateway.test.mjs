import assert from "node:assert/strict";
import test from "node:test";
import { isAllowedOrigin, isAuthorizedRequest, validateCommandMessage } from "../server.mjs";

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
