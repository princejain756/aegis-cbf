import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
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
  const fence = {
    expected_epoch: 0,
    expected_boot_session: "0x1AC4D78F6EF27",
    expected_incarnation: "0xA3615",
  };
  assert.equal(
    validateCommandMessage(JSON.stringify({ cmd: "rearm_begin", request_id: "op-1", ...fence })).ok,
    true
  );
  assert.equal(
    validateCommandMessage(JSON.stringify({ cmd: "rearm", request_id: "op-1", ...fence })).ok,
    true
  );
  assert.equal(validateCommandMessage('{"cmd":"disarm"}').ok, true);
  assert.equal(validateCommandMessage('{"cmd":"disarm","request_id":"d-1"}').ok, true);
  assert.deepEqual(
    validateCommandMessage('{"cmd":"disarm","request_id":"bad req"}'),
    { ok: false, reason: "invalid_request_id" }
  );
  assert.equal(
    validateCommandMessage(
      JSON.stringify({ cmd: "set_planner_mode", mode: "adversarial_shortcut", ...fence })
    ).ok,
    true
  );

  // Unfenced and partially fenced mutating commands must fail closed.
  assert.deepEqual(
    validateCommandMessage('{"cmd":"rearm_begin","request_id":"op-1"}'),
    { ok: false, reason: "missing_expected_epoch" }
  );
  assert.deepEqual(
    validateCommandMessage('{"cmd":"rearm","request_id":"op-1","expected_epoch":0}'),
    { ok: false, reason: "missing_expected_boot_session" }
  );
  assert.deepEqual(
    validateCommandMessage('{"cmd":"rearm","request_id":"op-1","expected_epoch":0,"expected_boot_session":"0x1"}'),
    { ok: false, reason: "missing_expected_incarnation" }
  );
  assert.deepEqual(
    validateCommandMessage('{"cmd":"rearm","request_id":"op-1","expected_epoch":0,"expected_boot_session":"0x1","expected_incarnation":"0x0"}'),
    { ok: false, reason: "invalid_expected_incarnation" }
  );
  assert.deepEqual(
    validateCommandMessage('{"cmd":"set_planner_mode","mode":"adversarial_shortcut"}'),
    { ok: false, reason: "missing_expected_epoch" }
  );
  assert.deepEqual(
    validateCommandMessage('{"cmd":"set_target","x":1,"y":2,"z":3,"expected_boot_session":"0x1"}'),
    { ok: false, reason: "missing_expected_epoch" }
  );

  const clamped = validateCommandMessage(
    JSON.stringify({ cmd: "set_target", x: 99, y: -99, z: 0, ...fence })
  );
  assert.equal(clamped.ok, true);
  assert.deepEqual(JSON.parse(clamped.line), {
    cmd: "set_target",
    x: 18,
    y: -12,
    z: 0,
    ...fence,
  });

  assert.equal(
    validateCommandMessage(JSON.stringify({ cmd: "rearm", request_id: "bad id;rm", ...fence })).ok,
    false
  );
  assert.equal(validateCommandMessage('{"cmd":"shell_exec"}').ok, false);
  assert.equal(
    validateCommandMessage(JSON.stringify({ cmd: "set_planner_mode", mode: "bogus", ...fence })).ok,
    false
  );
  assert.deepEqual(
    validateCommandMessage(JSON.stringify({ cmd: "set_target", x: null, y: true, z: "", ...fence })),
    { ok: false, reason: "nonfinite_target" }
  );
  assert.deepEqual(
    validateCommandMessage(JSON.stringify({ cmd: "set_target", x: "1", y: "2", z: "3", ...fence })),
    { ok: false, reason: "nonfinite_target" }
  );
  assert.deepEqual(
    validateCommandMessage(JSON.stringify({ cmd: "set_target", x: Number.NaN, y: 0, z: 0, ...fence })),
    { ok: false, reason: "nonfinite_target" }
  );
  assert.equal(
    validateCommandMessage(JSON.stringify({ cmd: "set_target", x: 1.5, y: 4, z: -2, ...fence })).ok,
    true
  );
  assert.equal(validateCommandMessage("x".repeat(600)).ok, false);
  assert.equal(validateCommandMessage('{"cmd":"disarm"}', { readOnly: true }).ok, false);
  assert.deepEqual(
    validateCommandMessage('{"cmd":"sync_clock","nonce":"sc-1-abcd"}', { readOnly: true }),
    { ok: true, line: '{"cmd":"sync_clock","nonce":"sc-1-abcd"}' }
  );
  assert.deepEqual(
    validateCommandMessage('{"cmd":"sync_clock","nonce":"bad nonce!"}', { readOnly: true }),
    { ok: false, reason: "invalid_nonce" }
  );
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

test("startGateway discards partial TCP frame fragments across upstream reconnects", async () => {
  let connNum = 0;
  const tcpServer = net.createServer((socket) => {
    connNum += 1;
    if (connNum === 1) {
      socket.write('{"schema":2,"truncated":', () => {
        socket.destroy();
      });
    } else {
      socket.write('{"schema":2,"ok":true}\n');
    }
  });
  await new Promise((resolve) => tcpServer.listen(0, "127.0.0.1", resolve));
  const targetPort = tcpServer.address().port;

  const wss = startGateway({
    targetHost: "127.0.0.1",
    targetPort,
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
      const timer = setTimeout(() => reject(new Error("Timed out waiting for clean post-reconnect frame")), 4000);
      ws.on("message", (buf) => {
        clearTimeout(timer);
        resolve(JSON.parse(buf.toString("utf8")));
      });
      ws.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    assert.deepEqual(msg, { schema: 2, ok: true });
    ws.close();
  } finally {
    await wss.shutdown();
    await new Promise((resolve) => tcpServer.close(resolve));
  }
});

test("startGateway reports target_write_failed on async upstream socket write error", async () => {
  const stubSock = new EventEmitter();
  stubSock.destroyed = false;
  stubSock.connecting = false;
  stubSock.writable = true;
  stubSock.destroy = () => {
    stubSock.destroyed = true;
    stubSock.writable = false;
  };
  stubSock.write = (_data, cb) => {
    queueMicrotask(() => cb(new Error("EPIPE simulated")));
    return false;
  };

  const wss = startGateway({
    targetHost: "127.0.0.1",
    targetPort: 1,
    wsPort: 0,
    readOnly: false,
    allowEmptyOrigin: true,
    operatorToken: "",
    createConnection: () => {
      queueMicrotask(() => stubSock.emit("connect"));
      return stubSock;
    },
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
      const timer = setTimeout(() => reject(new Error("Timed out waiting for target_write_failed")), 4000);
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

    assert.equal(msg.gateway_error, "target_write_failed");
    assert.equal(msg.cmd, "disarm");
    ws.close();
  } finally {
    await wss.shutdown();
  }
});

test("startGateway terminates oversized unterminated TCP frames and coalesces burst packets", async () => {
  let connNum = 0;
  const tcpServer = net.createServer((socket) => {
    connNum += 1;
    if (connNum === 1) {
      socket.write('{"schema":2,"junk":"' + "A".repeat(400));
    } else {
      socket.write('{"schema":2,"seq":1}\n{"schema":2,"seq":2}\n');
    }
  });
  await new Promise((resolve) => tcpServer.listen(0, "127.0.0.1", resolve));
  const targetPort = tcpServer.address().port;

  const wss = startGateway({
    targetHost: "127.0.0.1",
    targetPort,
    wsPort: 0,
    readOnly: false,
    allowEmptyOrigin: true,
    operatorToken: "",
    maxTcpLineBytes: 256,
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

    const received = [];
    const latest = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for coalesced post-reconnect frame")), 4000);
      ws.on("message", (buf) => {
        received.push(JSON.parse(buf.toString("utf8")));
        clearTimeout(timer);
        setTimeout(() => resolve(received), 120);
      });
      ws.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    assert.equal(connNum >= 2, true, "Expected upstream reconnect after oversized frame termination");
    assert.deepEqual(latest, [{ schema: 2, seq: 2 }]);
    ws.close();
  } finally {
    await wss.shutdown();
    await new Promise((resolve) => tcpServer.close(resolve));
  }
});

test("startGateway isolates slow WebSocket consumers without blocking fast consumers or disarm dispatch", async () => {
  const upstreamWrites = [];
  const stubSock = new EventEmitter();
  stubSock.destroyed = false;
  stubSock.connecting = false;
  stubSock.writable = true;
  stubSock.destroy = () => {
    stubSock.destroyed = true;
    stubSock.writable = false;
  };
  stubSock.write = (data, cb) => {
    upstreamWrites.push(data.trim());
    if (cb) queueMicrotask(() => cb(null));
    return true;
  };

  const wss = startGateway({
    targetHost: "127.0.0.1",
    targetPort: 1,
    wsPort: 0,
    readOnly: false,
    allowEmptyOrigin: true,
    operatorToken: "",
    maxWsBufferedBytes: 64,
    maxWsStalledDrops: 3,
    createConnection: () => {
      queueMicrotask(() => stubSock.emit("connect"));
      return stubSock;
    },
  });

  try {
    await new Promise((resolve, reject) => {
      wss.once("listening", resolve);
      wss.once("error", reject);
    });
    const wsPort = wss.address().port;
    const connectClient = () =>
      new Promise((resolve, reject) => {
        const c = new WebSocket(`ws://127.0.0.1:${wsPort}`, {
          headers: { Origin: "http://127.0.0.1:4173" },
        });
        c.once("open", () => resolve(c));
        c.once("error", reject);
      });

    const slowClient = await connectClient();
    const fastClient = await connectClient();
    const fastMsgs = [];
    const slowMsgs = [];
    fastClient.on("message", (b) => fastMsgs.push(JSON.parse(b.toString("utf8"))));
    slowClient.on("message", (b) => slowMsgs.push(JSON.parse(b.toString("utf8"))));

    // Simulate persistent slow-consumer socket backpressure on server side of slowClient.
    const clients = Array.from(wss.clients);
    const serverSlowWs = clients[0];
    Object.defineProperty(serverSlowWs, "bufferedAmount", {
      configurable: true,
      get: () => 2048,
    });

    stubSock.emit("data", Buffer.from('{"schema":2,"seq":1}\n'));
    stubSock.emit("data", Buffer.from('{"schema":2,"seq":2}\n'));

    // Operator disarm command from slowClient must still forward to upstream before eviction.
    slowClient.send(JSON.stringify({ cmd: "disarm" }));
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(
      upstreamWrites.some((l) => {
        const j = JSON.parse(l);
        return j.cmd === "disarm" && Boolean(j.request_id) && Boolean(j.operator_id);
      }),
      true,
      "Disarm must still dispatch under telemetry backpressure"
    );

    const slowClosed = new Promise((resolve) => {
      slowClient.once("close", () => resolve(true));
    });
    stubSock.emit("data", Buffer.from('{"schema":2,"seq":3}\n'));
    await slowClosed;

    stubSock.emit("data", Buffer.from('{"schema":2,"seq":4}\n'));
    await new Promise((r) => setTimeout(r, 80));

    assert.equal(slowMsgs.length, 0, "Slow wedged consumer must not receive queued stale frames");
    assert.deepEqual(
      fastMsgs.map((m) => m.seq),
      [1, 2, 3, 4],
      "Healthy fast client must receive every live frame unaffected"
    );
    fastClient.close();
  } finally {
    await wss.shutdown();
  }
});

test("startGateway applies outbound backpressure and eviction to control_error replies (P2-V26-01)", async () => {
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
    maxWsBufferedBytes: 64,
    maxWsHardBufferedBytes: 4096,
    maxWsStalledDrops: 3,
  });

  try {
    await new Promise((resolve, reject) => {
      wss.once("listening", resolve);
      wss.once("error", reject);
    });
    const wsPort = wss.address().port;
    const connectClient = () =>
      new Promise((resolve, reject) => {
        const c = new WebSocket(`ws://127.0.0.1:${wsPort}`, {
          headers: { Origin: "http://127.0.0.1:4173" },
        });
        c.once("open", () => resolve(c));
        c.once("error", reject);
      });

    const slowClient = await connectClient();
    const healthyClient = await connectClient();
    const slowMsgs = [];
    const healthyMsgs = [];
    slowClient.on("message", (b) => slowMsgs.push(JSON.parse(b.toString("utf8"))));
    healthyClient.on("message", (b) => healthyMsgs.push(JSON.parse(b.toString("utf8"))));

    const clients = Array.from(wss.clients);
    const serverSlowWs = clients[0];
    Object.defineProperty(serverSlowWs, "bufferedAmount", {
      configurable: true,
      get: () => 256,
    });

    const slowClosed = new Promise((resolve) => {
      slowClient.once("close", () => resolve(true));
    });

    for (let i = 0; i < 3; i += 1) {
      slowClient.send(JSON.stringify({ cmd: "nonexistent_cmd" }));
      await new Promise((r) => setTimeout(r, 25));
    }
    await slowClosed;

    assert.equal(slowMsgs.length, 0, "Stalled client error flood must not grow outbound queue");
    healthyClient.send(JSON.stringify({ cmd: "disarm" }));
    await new Promise((r) => setTimeout(r, 80));
    assert.deepEqual(healthyMsgs, [{ gateway_error: "target_unavailable", cmd: "disarm" }]);
    healthyClient.close();
  } finally {
    await wss.shutdown();
  }
});

test("startGateway queue ageing uses monotonic nowMs invariant under Date.now wall jumps (P2-V26-02)", async () => {
  const stubSock = new EventEmitter();
  stubSock.destroyed = false;
  stubSock.connecting = false;
  stubSock.writable = true;
  stubSock.destroy = () => {
    stubSock.destroyed = true;
    stubSock.writable = false;
  };
  stubSock.write = (_data, cb) => {
    if (cb) queueMicrotask(() => cb(null));
    return true;
  };

  let monoMs = 10000;
  let fakeBuffered = 2048;
  const origDateNow = Date.now;
  let wallOffsetMs = 0;
  Date.now = () => origDateNow() + wallOffsetMs;

  const wss = startGateway({
    targetHost: "127.0.0.1",
    targetPort: 1,
    wsPort: 0,
    readOnly: false,
    allowEmptyOrigin: true,
    operatorToken: "",
    maxWsBufferedBytes: 64,
    maxWsStalledDrops: 10,
    maxQueueAgeMs: 250,
    nowMs: () => monoMs,
    createConnection: () => {
      queueMicrotask(() => stubSock.emit("connect"));
      return stubSock;
    },
  });

  try {
    await new Promise((resolve, reject) => {
      wss.once("listening", resolve);
      wss.once("error", reject);
    });
    const wsPort = wss.address().port;
    const client = new WebSocket(`ws://127.0.0.1:${wsPort}`, {
      headers: { Origin: "http://127.0.0.1:4173" },
    });
    await new Promise((resolve, reject) => {
      client.once("open", resolve);
      client.once("error", reject);
    });

    const received = [];
    client.on("message", (b) => received.push(JSON.parse(b.toString("utf8"))));

    const serverWs = Array.from(wss.clients)[0];
    Object.defineProperty(serverWs, "bufferedAmount", {
      configurable: true,
      get: () => fakeBuffered,
    });

    // Queue seq=1 at monoMs=10000 while backed up, then jump Date.now +10 minutes forward;
    // monotonic elapsed time is only +80 ms, so pending frame MUST flush when buffer clears.
    stubSock.emit("data", Buffer.from('{"schema":2,"seq":1}\n'));
    wallOffsetMs = 600000;
    monoMs += 80;
    fakeBuffered = 0;
    await new Promise((r) => setTimeout(r, 90));
    assert.deepEqual(received.map((m) => m.seq), [1], "Forward Date.now jump must not prematurely expire fresh monotonic queue");

    // Queue seq=2 at monoMs=10080, jump Date.now -10 minutes backward, advance monoMs +300 ms (>250 ms TTL);
    // frame MUST be dropped despite backward wall-clock jump.
    fakeBuffered = 2048;
    stubSock.emit("data", Buffer.from('{"schema":2,"seq":2}\n'));
    wallOffsetMs = -600000;
    monoMs += 300;
    fakeBuffered = 0;
    await new Promise((r) => setTimeout(r, 90));
    // Backward Date.now jump must not keep stale monotonic frame alive.
    assert.deepEqual(received.map((m) => m.seq), [1], "Backward Date.now jump must not keep stale monotonic frame alive");

    client.close();
  } finally {
    Date.now = origDateNow;
    await wss.shutdown();
  }
});

test("startGateway bounds upstream TCP buffering, coalesces noncritical writes, expires stale commands, and prioritizes disarm (P1-V27-02)", async () => {
  const upstreamWrites = [];
  let sockWritableLen = 0;
  let allowUpstreamDrain = false;

  const stubSock = new EventEmitter();
  stubSock.destroyed = false;
  stubSock.connecting = false;
  stubSock.writable = true;
  Object.defineProperty(stubSock, "writableLength", {
    configurable: true,
    get: () => sockWritableLen,
  });
  stubSock.destroy = () => {
    stubSock.destroyed = true;
    stubSock.writable = false;
    stubSock.emit("close");
  };
  stubSock.write = (data, cb) => {
    const str = String(data).trim();
    upstreamWrites.push(str);
    sockWritableLen += Buffer.byteLength(String(data), "utf8");
    if (cb) queueMicrotask(() => cb(null));
    return allowUpstreamDrain;
  };

  let monoMs = 50000;
  const wss = startGateway({
    targetHost: "127.0.0.1",
    targetPort: 1,
    wsPort: 0,
    readOnly: false,
    allowEmptyOrigin: true,
    operatorToken: "",
    maxUpstreamBufferedBytes: 64,
    maxUpstreamHardBytes: 4096,
    maxUpstreamQueueLen: 2,
    maxUpstreamCmdAgeMs: 250,
    maxUpstreamStallMs: 5000,
    nowMs: () => monoMs,
    createConnection: () => {
      queueMicrotask(() => stubSock.emit("connect"));
      return stubSock;
    },
  });

  try {
    await new Promise((resolve, reject) => {
      wss.once("listening", resolve);
      wss.once("error", reject);
    });
    const wsPort = wss.address().port;
    const client = new WebSocket(`ws://127.0.0.1:${wsPort}`, {
      headers: { Origin: "http://127.0.0.1:4173" },
    });
    await new Promise((resolve, reject) => {
      client.once("open", resolve);
      client.once("error", reject);
    });

    const received = [];
    client.on("message", (b) => received.push(JSON.parse(b.toString("utf8"))));

    // 1) Initial write triggers upstream backpressure (write returns false and exceeds 64-byte cap).
    client.send(JSON.stringify({ cmd: "sync_clock", nonce: "n0" }));
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(upstreamWrites.length, 1);

    // 2) Flood sync_clock, set_target, and 4 discrete control commands while congested.
    //    Discrete queue cap is 2 -> 3rd & 4th must be rejected with target_backpressured.
    //    sync_clock and set_target must coalesce without growing TCP buffer.
    const fence = {
      expected_epoch: 1,
      expected_boot_session: "0x1AC4D78F6EF27",
      expected_incarnation: "0xA3615",
    };
    client.send(JSON.stringify({ cmd: "sync_clock", nonce: "n1" }));
    client.send(JSON.stringify({ cmd: "sync_clock", nonce: "n2" }));
    client.send(JSON.stringify({ cmd: "set_target", x: 1, y: 2, z: 3, ...fence }));
    client.send(JSON.stringify({ cmd: "set_target", x: 4, y: 5, z: 6, ...fence }));
    client.send(JSON.stringify({ cmd: "set_planner_mode", mode: "mlp_resection", ...fence }));
    client.send(JSON.stringify({ cmd: "freeze_planner" }));
    client.send(JSON.stringify({ cmd: "resume_planner" }));
    await new Promise((r) => setTimeout(r, 50));

    assert.equal(upstreamWrites.length, 1, "Noncritical writes must NOT flood paused TCP socket");
    assert.ok(
      received.some((m) => m.gateway_error === "target_backpressured" && m.cmd === "resume_planner"),
      "Expected target_backpressured when discrete upstream queue is full"
    );

    // 3) Disarm arriving under congestion MUST dispatch immediately ahead of queued noncritical commands!
    client.send(JSON.stringify({ cmd: "disarm", request_id: "p1-v27-disarm" }));
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(upstreamWrites.length, 2);
    assert.equal(JSON.parse(upstreamWrites[1]).cmd, "disarm");

    // 4) Advance monotonic clock past maxUpstreamCmdAgeMs (250 ms) and drain upstream.
    //    Queued stale commands expire with command_expired and are NOT written upstream.
    monoMs += 300;
    sockWritableLen = 0;
    allowUpstreamDrain = true;
    stubSock.emit("drain");
    await new Promise((r) => setTimeout(r, 50));

    assert.equal(upstreamWrites.length, 2, "Expired queued commands must not reach upstream after 300 ms");
    assert.ok(
      received.some((m) => m.gateway_error === "command_expired" && m.cmd === "freeze_planner"),
      "Expected command_expired notice for stale queued discrete control"
    );

    // 4b) Target confirms disarm causally -> clears disarm_pending gate
    const disarmWireOpId = JSON.parse(upstreamWrites[1]).operator_id;
    stubSock.emit(
      "data",
      Buffer.from(
        JSON.stringify({
          schema: 2,
          boot_session: "0x1AC4D78F6EF27",
          arbiter_incarnation: "0xA3615",
          authority_epoch: 2,
          driver_online: true,
          laser_latched_off: true,
          actuator_output_confirmed: true,
          authority_label: "Hold (Operator)",
          infeasible_hold: false,
          motion_mode: "MOTION_INHIBITED",
          applied_laser_mw: 0,
          disarm_ack: {
            request_id: "p1-v27-disarm",
            epoch: 2,
            elapsed_ms: 100,
            operator_id: disarmWireOpId,
            boot_session: "0x1AC4D78F6EF27",
            arbiter_incarnation: "0xA3615",
          },
        }) + "\n",
        "utf8"
      )
    );
    await new Promise((r) => setTimeout(r, 30));

    // 5) Fresh noncritical commands after drain succeed cleanly with latest coalesced values and stamped operator_id.
    client.send(JSON.stringify({ cmd: "set_target", x: 7, y: 8, z: 9, ...fence }));
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(upstreamWrites.length, 3);
    const sentTarget = JSON.parse(upstreamWrites[2]);
    assert.match(sentTarget.operator_id || "", /^[0-9a-f]{16}$/);
    const { operator_id: _ignoredOpId, ...sentRest } = sentTarget;
    assert.deepEqual(sentRest, { cmd: "set_target", x: 7, y: 8, z: 9, ...fence });

    client.close();
  } finally {
    await wss.shutdown();
  }
});

test("startGateway fails closed, destroys stalled TCP socket, and dispatches disarm on reconnect (P1-V27-02, P1-V30-02)", async () => {
  let destroyCount = 0;
  let connCount = 0;
  const reconnWrites = [];
  const stubSock = new EventEmitter();
  stubSock.destroyed = false;
  stubSock.connecting = false;
  stubSock.writable = true;
  stubSock.writableLength = 4096;
  stubSock.destroy = () => {
    destroyCount += 1;
    stubSock.destroyed = true;
    stubSock.writable = false;
    stubSock.emit("close");
  };
  stubSock.write = (_data, cb) => {
    if (cb) queueMicrotask(() => cb(null));
    return false;
  };

  const reconnSock = new EventEmitter();
  reconnSock.destroyed = false;
  reconnSock.connecting = false;
  reconnSock.writable = true;
  reconnSock.writableLength = 0;
  reconnSock.destroy = () => {
    reconnSock.destroyed = true;
    reconnSock.writable = false;
  };
  reconnSock.write = (data, cb) => {
    reconnWrites.push(String(data).trim());
    if (cb) queueMicrotask(() => cb(null));
    return true;
  };

  const wss = startGateway({
    targetHost: "127.0.0.1",
    targetPort: 1,
    wsPort: 0,
    readOnly: false,
    allowEmptyOrigin: true,
    operatorToken: "",
    maxUpstreamBufferedBytes: 64,
    maxUpstreamHardBytes: 128,
    maxUpstreamStallMs: 80,
    createConnection: () => {
      connCount += 1;
      const sock = connCount === 1 ? stubSock : reconnSock;
      queueMicrotask(() => sock.emit("connect"));
      return sock;
    },
  });

  try {
    await new Promise((resolve, reject) => {
      wss.once("listening", resolve);
      wss.once("error", reject);
    });
    const wsPort = wss.address().port;
    const client = new WebSocket(`ws://127.0.0.1:${wsPort}`, {
      headers: { Origin: "http://127.0.0.1:4173" },
    });
    await new Promise((resolve, reject) => {
      client.once("open", resolve);
      client.once("error", reject);
    });

    const received = [];
    client.on("message", (b) => received.push(JSON.parse(b.toString("utf8"))));

    // Above maxUpstreamHardBytes (4096 > 128): disarm is queued then stall timeout triggers fail-closed destroy.
    client.send(JSON.stringify({ cmd: "disarm" }));
    await new Promise((r) => setTimeout(r, 150));

    assert.equal(destroyCount, 1, "Sustained upstream stall must destroy wedged TCP socket");
    assert.ok(
      received.some((m) => m.gateway_error === "target_backpressured" && m.cmd === "disarm"),
      "Expected fail-closed target_backpressured error on sustained upstream stall"
    );

    // Wait for reconnect (~600ms) and assert pending Disarm intent is flushed on new TCP socket.
    await new Promise((r) => setTimeout(r, 750));
    assert.ok(connCount >= 2, `Expected reconnect attempt after stalled TCP teardown, got connCount=${connCount}`);
    assert.ok(
      reconnWrites.some((l) => {
        const j = JSON.parse(l);
        return j.cmd === "disarm" && Boolean(j.request_id) && Boolean(j.operator_id);
      }),
      `Expected disarm with request_id + operator_id sent automatically on reconnect, got ${JSON.stringify(reconnWrites)}`
    );

    client.close();
  } finally {
    await wss.shutdown();
  }
});

test("validateCommandMessage and startGateway enforce authority fence fields and disarm queue preemption (P1-V28-01)", async () => {
  const validRearm = validateCommandMessage(
    JSON.stringify({
      cmd: "rearm",
      request_id: "fence-1",
      expected_epoch: 2,
      expected_boot_session: "0x1AC4D78F6EF27",
      expected_incarnation: "0xA3615",
    })
  );
  assert.equal(validRearm.ok, true);
  assert.deepEqual(JSON.parse(validRearm.line), {
    cmd: "rearm",
    request_id: "fence-1",
    expected_epoch: 2,
    expected_boot_session: "0x1AC4D78F6EF27",
    expected_incarnation: "0xA3615",
  });

  assert.deepEqual(
    validateCommandMessage(
      JSON.stringify({
        cmd: "rearm_begin",
        request_id: "f1",
        expected_epoch: -1,
        expected_boot_session: "0x1AC4D78F6EF27",
        expected_incarnation: "0xA3615",
      })
    ),
    { ok: false, reason: "invalid_expected_epoch" }
  );
  assert.deepEqual(
    validateCommandMessage(
      JSON.stringify({
        cmd: "set_target",
        x: 1,
        y: 2,
        z: 3,
        expected_epoch: 1,
        expected_boot_session: "0x0",
        expected_incarnation: "0xA3615",
      })
    ),
    { ok: false, reason: "invalid_expected_boot_session" }
  );
  assert.deepEqual(
    validateCommandMessage(JSON.stringify({ cmd: "rearm_begin", request_id: "f1" })),
    { ok: false, reason: "missing_expected_epoch" }
  );
  assert.deepEqual(
    validateCommandMessage(
      JSON.stringify({ cmd: "set_planner_mode", mode: "mlp_resection", expected_epoch: 1 })
    ),
    { ok: false, reason: "missing_expected_boot_session" }
  );

  const upstreamWrites = [];
  let sockWritableLen = 0;
  const stubSock = new EventEmitter();
  stubSock.destroyed = false;
  stubSock.connecting = false;
  stubSock.writable = true;
  Object.defineProperty(stubSock, "writableLength", {
    configurable: true,
    get: () => sockWritableLen,
  });
  stubSock.destroy = () => {
    stubSock.destroyed = true;
    stubSock.writable = false;
  };
  stubSock.write = (data, cb) => {
    upstreamWrites.push(String(data).trim());
    sockWritableLen += Buffer.byteLength(String(data), "utf8");
    if (cb) queueMicrotask(() => cb(null));
    return false;
  };

  const wss = startGateway({
    targetHost: "127.0.0.1",
    targetPort: 1,
    wsPort: 0,
    readOnly: false,
    allowEmptyOrigin: true,
    operatorToken: "",
    maxUpstreamBufferedBytes: 16,
    maxUpstreamHardBytes: 4096,
    maxUpstreamStallMs: 5000,
    createConnection: () => {
      queueMicrotask(() => stubSock.emit("connect"));
      return stubSock;
    },
  });

  try {
    await new Promise((resolve, reject) => {
      wss.once("listening", resolve);
      wss.once("error", reject);
    });
    const wsPort = wss.address().port;
    const client = new WebSocket(`ws://127.0.0.1:${wsPort}`, {
      headers: { Origin: "http://127.0.0.1:4173" },
    });
    await new Promise((resolve, reject) => {
      client.once("open", resolve);
      client.once("error", reject);
    });

    const errors = [];
    client.on("message", (b) => errors.push(JSON.parse(b.toString("utf8"))));

    // Put socket under backpressure, queue rearm_begin + rearm, then send disarm.
    const qFence = {
      expected_epoch: 1,
      expected_boot_session: "0x1AC4D78F6EF27",
      expected_incarnation: "0xA3615",
    };
    client.send(JSON.stringify({ cmd: "freeze_planner" }));
    client.send(JSON.stringify({ cmd: "rearm_begin", request_id: "q-rearm", ...qFence }));
    client.send(JSON.stringify({ cmd: "rearm", request_id: "q-rearm", ...qFence }));
    client.send(JSON.stringify({ cmd: "disarm" }));
    await new Promise((r) => setTimeout(r, 60));

    assert.equal(upstreamWrites.length, 2);
    assert.equal(JSON.parse(upstreamWrites[1]).cmd, "disarm");
    const preempted = errors.filter((m) => m.gateway_error === "disarm_preempted").map((m) => m.cmd);
    assert.deepEqual(preempted.sort(), ["rearm", "rearm_begin"]);

    client.close();
  } finally {
    await wss.shutdown();
  }
});

test("startGateway retains disarm across disconnected target, write error, and repeated reconnect failure until snapshot confirmation (P1-V30-02)", async () => {
  const validHeartbeat = validateCommandMessage(JSON.stringify({ cmd: "operator_heartbeat" }));
  assert.equal(validHeartbeat.ok, true);
  const roHeartbeat = validateCommandMessage(JSON.stringify({ cmd: "operator_heartbeat" }), { readOnly: true });
  assert.equal(roHeartbeat.ok, false);

  let attempt = 0;
  const sockWrites = [[], [], []];
  const makeSock = (idx, { connectOpen = true, failWrite = false } = {}) => {
    const s = new EventEmitter();
    s.destroyed = false;
    s.connecting = !connectOpen;
    s.writable = connectOpen;
    s.writableLength = 0;
    s.destroy = () => {
      s.destroyed = true;
      s.writable = false;
      queueMicrotask(() => s.emit("close"));
    };
    s.write = (data, cb) => {
      sockWrites[idx].push(String(data).trim());
      if (failWrite) {
        if (cb) queueMicrotask(() => cb(new Error("EPIPE")));
        return false;
      }
      if (cb) queueMicrotask(() => cb(null));
      return true;
    };
    return s;
  };

  let curSock = null;
  const wss = startGateway({
    targetHost: "127.0.0.1",
    targetPort: 1,
    wsPort: 0,
    readOnly: false,
    allowEmptyOrigin: true,
    operatorToken: "",
    createConnection: () => {
      attempt += 1;
      if (attempt === 1) {
        curSock = makeSock(0, { connectOpen: false, failWrite: false });
        setTimeout(() => {
          if (!curSock.destroyed) curSock.destroy();
        }, 120);
        return curSock;
      }
      if (attempt === 2) {
        curSock = makeSock(1, { connectOpen: true, failWrite: true });
        queueMicrotask(() => curSock.emit("connect"));
        return curSock;
      }
      curSock = makeSock(2, { connectOpen: true, failWrite: false });
      queueMicrotask(() => curSock.emit("connect"));
      return curSock;
    },
  });

  try {
    await new Promise((resolve, reject) => {
      wss.once("listening", resolve);
      wss.once("error", reject);
    });
    const wsPort = wss.address().port;
    const client = new WebSocket(`ws://127.0.0.1:${wsPort}`, {
      headers: { Origin: "http://127.0.0.1:4173" },
    });
    await new Promise((resolve, reject) => {
      client.once("open", resolve);
      client.once("error", reject);
    });

    const received = [];
    client.on("message", (b) => received.push(JSON.parse(b.toString("utf8"))));

    // 1) Disarm while target is unavailable -> gateway returns error AND arms disarmRequired
    client.send(JSON.stringify({ cmd: "disarm" }));
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(received.some((m) => m.gateway_error === "target_unavailable" && m.cmd === "disarm"));

    // 2) Wait through attempt 1 close + 600ms reconnect (attempt 2 EPIPE) + 600ms reconnect (attempt 3 success)
    await new Promise((r) => setTimeout(r, 1550));
    assert.ok(attempt >= 3, `Expected >= 3 TCP connection attempts, got ${attempt}`);
    const hasDisarmObj = (arr) =>
      arr.some((l) => {
        const j = JSON.parse(l);
        return j.cmd === "disarm" && Boolean(j.request_id) && Boolean(j.operator_id);
      });
    assert.ok(hasDisarmObj(sockWrites[1]), "Attempt 2 must have attempted disarm on connect");
    assert.ok(hasDisarmObj(sockWrites[2]), "Attempt 3 must persist disarm after attempt 2 write error");

    const disarmAckReqId = JSON.parse(sockWrites[2].find((l) => JSON.parse(l).cmd === "disarm")).request_id;
    // 3) Feed inhibited + confirmed snapshot -> clears disarmRequired cleanly without flooding further disarms
    curSock.emit(
      "data",
      Buffer.from(
        JSON.stringify({
          schema: 2,
          boot_session: "0x1A",
          arbiter_incarnation: "0xA3615",
          authority_epoch: 2,
          driver_online: true,
          laser_latched_off: true,
          actuator_output_confirmed: true,
          authority_label: "Hold (Operator)",
          infeasible_hold: false,
          motion_mode: "MOTION_INHIBITED",
          applied_laser_mw: 0,
          disarm_ack: {
            request_id: disarmAckReqId,
            epoch: 2,
            elapsed_ms: 100,
            operator_id: "gateway_watchdog",
          },
        }) + "\n",
        "utf8"
      )
    );
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(received.some((m) => m.schema === 2 && m.motion_mode === "MOTION_INHIBITED"));

    client.close();
  } finally {
    await wss.shutdown();
  }
});

test("startGateway requires driver+actuator confirmation on disarm, retries via timer, and blocks rearm while disarm_pending (P1-V32-01)", async () => {
  const sockWrites = [];
  const stubSock = new EventEmitter();
  stubSock.destroyed = false;
  stubSock.connecting = false;
  stubSock.writable = true;
  stubSock.writableLength = 0;
  stubSock.destroy = () => {
    stubSock.destroyed = true;
    stubSock.writable = false;
  };
  stubSock.write = (data, cb) => {
    sockWrites.push(String(data).trim());
    if (cb) queueMicrotask(() => cb(null));
    return true;
  };

  const wss = startGateway({
    targetHost: "127.0.0.1",
    targetPort: 1,
    wsPort: 0,
    readOnly: false,
    allowEmptyOrigin: true,
    operatorToken: "",
    disarmRetryMs: 80,
    createConnection: () => {
      queueMicrotask(() => stubSock.emit("connect"));
      return stubSock;
    },
  });

  try {
    await new Promise((resolve, reject) => {
      wss.once("listening", resolve);
      wss.once("error", reject);
    });
    const wsPort = wss.address().port;
    const client = new WebSocket(`ws://127.0.0.1:${wsPort}`, {
      headers: { Origin: "http://127.0.0.1:4173" },
    });
    await new Promise((resolve, reject) => {
      client.once("open", resolve);
      client.once("error", reject);
    });

    const received = [];
    client.on("message", (b) => received.push(JSON.parse(b.toString("utf8"))));

    // Initial armed snapshot
    stubSock.emit(
      "data",
      Buffer.from(
        JSON.stringify({
          schema: 2,
          boot_session: "0x1A",
          arbiter_incarnation: "0xA3615",
          authority_epoch: 1,
          driver_online: true,
          laser_latched_off: false,
          actuator_output_confirmed: true,
          authority_label: "Armed",
          infeasible_hold: false,
          motion_mode: "MOTION_ALLOWED",
          applied_laser_mw: 850,
        }) + "\n",
        "utf8"
      )
    );
    await new Promise((r) => setTimeout(r, 30));

    client.send(JSON.stringify({ cmd: "disarm", request_id: "disarm-v32-01" }));
    await new Promise((r) => setTimeout(r, 30));

    // Snapshot claiming MOTION_INHIBITED but driver_online:false MUST NOT clear disarmRequired!
    stubSock.emit(
      "data",
      Buffer.from(
        JSON.stringify({
          schema: 2,
          boot_session: "0x1A",
          arbiter_incarnation: "0xA3615",
          authority_epoch: 2,
          driver_online: false,
          laser_latched_off: true,
          actuator_output_confirmed: false,
          authority_label: "Hold (Recovery)",
          infeasible_hold: false,
          motion_mode: "MOTION_INHIBITED",
          applied_laser_mw: 0,
          disarm_ack: { request_id: "disarm-v32-01", epoch: 2, elapsed_ms: 80, operator_id: "op" },
        }) + "\n",
        "utf8"
      )
    );
    await new Promise((r) => setTimeout(r, 140));
    const disarmCountAfterUnconfirmed = sockWrites.filter((l) => JSON.parse(l).cmd === "disarm").length;
    assert.ok(
      disarmCountAfterUnconfirmed >= 2,
      `Expected independent disarmRetryTimer retries despite unconfirmed MOTION_INHIBITED snapshot, got ${disarmCountAfterUnconfirmed}`
    );

    // Rearm MUST be rejected while disarmRequired is still true
    client.send(
      JSON.stringify({
        cmd: "rearm_begin",
        request_id: "blocked-during-disarm",
        expected_boot_session: "0x1A",
        expected_incarnation: "0xA3615",
        expected_epoch: 2,
      })
    );
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(
      received.some((m) => m.gateway_error === "disarm_pending" && m.cmd === "rearm_begin"),
      "Expected gateway to reject rearm_begin with disarm_pending until driver+actuator hold confirmed"
    );

    // Confirm hold with driver_online=true & actuator_output_confirmed=true & matching disarm_ack -> clears disarmRequired
    const disarmOpIdV32 = sockWrites.map((l) => JSON.parse(l)).find((j) => j.cmd === "disarm")?.operator_id;
    assert.ok(disarmOpIdV32 && disarmOpIdV32 !== "gateway_watchdog");
    stubSock.emit(
      "data",
      Buffer.from(
        JSON.stringify({
          schema: 2,
          boot_session: "0x1A",
          arbiter_incarnation: "0xA3615",
          authority_epoch: 2,
          driver_online: true,
          laser_latched_off: true,
          actuator_output_confirmed: true,
          authority_label: "Hold (Operator)",
          infeasible_hold: false,
          motion_mode: "MOTION_INHIBITED",
          applied_laser_mw: 0,
          disarm_ack: {
            request_id: "disarm-v32-01",
            epoch: 2,
            elapsed_ms: 95,
            operator_id: disarmOpIdV32,
            boot_session: "0x1A",
            arbiter_incarnation: "0xA3615",
          },
        }) + "\n",
        "utf8"
      )
    );
    await new Promise((r) => setTimeout(r, 40));

    client.send(
      JSON.stringify({
        cmd: "rearm_begin",
        request_id: "allowed-after-disarm",
        expected_boot_session: "0x1A",
        expected_incarnation: "0xA3615",
        expected_epoch: 2,
      })
    );
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(
      sockWrites.some((w) => w.includes('"allowed-after-disarm"') && w.includes('"operator_id"')),
      "Expected rearm_begin to pass with stamped operator_id once disarm confirmed"
    );

    client.close();
  } finally {
    await wss.shutdown();
  }
});

test("startGateway enforces exclusive activeOperatorWs ownership and emergency disarm from observer (P1-V32-02)", async () => {
  const sockWrites = [];
  const stubSock = new EventEmitter();
  stubSock.destroyed = false;
  stubSock.connecting = false;
  stubSock.writable = true;
  stubSock.writableLength = 0;
  stubSock.destroy = () => {
    stubSock.destroyed = true;
    stubSock.writable = false;
  };
  stubSock.write = (data, cb) => {
    sockWrites.push(String(data).trim());
    if (cb) queueMicrotask(() => cb(null));
    return true;
  };

  const wss = startGateway({
    targetHost: "127.0.0.1",
    targetPort: 1,
    wsPort: 0,
    readOnly: false,
    allowEmptyOrigin: true,
    operatorToken: "",
    createConnection: () => {
      queueMicrotask(() => stubSock.emit("connect"));
      return stubSock;
    },
  });

  try {
    await new Promise((resolve, reject) => {
      wss.once("listening", resolve);
      wss.once("error", reject);
    });
    const wsPort = wss.address().port;
    const ws1 = new WebSocket(`ws://127.0.0.1:${wsPort}`, { headers: { Origin: "http://127.0.0.1:4173" } });
    const ws2 = new WebSocket(`ws://127.0.0.1:${wsPort}`, { headers: { Origin: "http://127.0.0.1:4173" } });
    await Promise.all([
      new Promise((r, j) => { ws1.once("open", r); ws1.once("error", j); }),
      new Promise((r, j) => { ws2.once("open", r); ws2.once("error", j); }),
    ]);

    const rx1 = [];
    const rx2 = [];
    ws1.on("message", (b) => rx1.push(JSON.parse(b.toString("utf8"))));
    ws2.on("message", (b) => rx2.push(JSON.parse(b.toString("utf8"))));

    // ws1 claims active operator ownership
    ws1.send(
      JSON.stringify({
        cmd: "rearm_begin",
        request_id: "op1-begin",
        expected_boot_session: "0x1A",
        expected_incarnation: "0xA3615",
        expected_epoch: 1,
      })
    );
    await new Promise((r) => setTimeout(r, 40));

    // ws2 mutating command MUST be rejected with operator_session_conflict, while sync_clock & disarm remain allowed
    ws2.send(
      JSON.stringify({
        cmd: "rearm",
        request_id: "op1-begin",
        expected_boot_session: "0x1A",
        expected_incarnation: "0xA3615",
        expected_epoch: 1,
      })
    );
    ws2.send(JSON.stringify({ cmd: "sync_clock", nonce: "obs_sync_1" }));
    await new Promise((r) => setTimeout(r, 50));

    assert.ok(rx2.some((m) => m.gateway_error === "operator_session_conflict" && m.cmd === "rearm"));
    assert.ok(sockWrites.some((w) => w.includes('"obs_sync_1"')));
    assert.equal(sockWrites.some((w) => w.includes('"cmd":"rearm"')), false);

    // Closing activeOperatorWs (ws1) MUST immediately dispatch disarm even while ws2 stays connected!
    ws1.close();
    await new Promise((r) => setTimeout(r, 60));
    const disarmEntry = sockWrites.map((l) => JSON.parse(l)).find((j) => j.cmd === "disarm");
    assert.ok(
      disarmEntry && disarmEntry.request_id && disarmEntry.operator_id,
      "Closing active operator WS must immediately disarm even if passive WS remains connected"
    );

    // Feed confirmed disarm with matching disarm_ack so ws2 can now claim operator session
    stubSock.emit(
      "data",
      Buffer.from(
        JSON.stringify({
          schema: 2,
          boot_session: "0x1A",
          arbiter_incarnation: "0xA3615",
          authority_epoch: 2,
          driver_online: true,
          laser_latched_off: true,
          actuator_output_confirmed: true,
          authority_label: "Hold (Operator)",
          infeasible_hold: false,
          motion_mode: "MOTION_INHIBITED",
          applied_laser_mw: 0,
          disarm_ack: {
            request_id: disarmEntry.request_id,
            epoch: 2,
            elapsed_ms: 90,
            operator_id: disarmEntry.operator_id,
          },
        }) + "\n",
        "utf8"
      )
    );
    await new Promise((r) => setTimeout(r, 40));
    ws2.send(
      JSON.stringify({
        cmd: "set_planner_mode",
        mode: "tangential_saturation",
        expected_boot_session: "0x1A",
        expected_incarnation: "0xA3615",
        expected_epoch: 2,
      })
    );
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(sockWrites.some((w) => w.includes('"tangential_saturation"') && w.includes('"operator_id"')));

    ws2.close();
  } finally {
    await wss.shutdown();
  }
});

test("startGateway rejects uncorrelated disarm snapshots and blocks all mutating commands while disarm_pending (P1-V33-01)", async () => {
  const sockWrites = [];
  const stubSock = new EventEmitter();
  stubSock.destroyed = false;
  stubSock.connecting = false;
  stubSock.writable = true;
  stubSock.writableLength = 0;
  stubSock.destroy = () => {
    stubSock.destroyed = true;
    stubSock.writable = false;
  };
  stubSock.write = (data, cb) => {
    sockWrites.push(String(data).trim());
    if (cb) queueMicrotask(() => cb(null));
    return true;
  };

  const wss = startGateway({
    targetHost: "127.0.0.1",
    targetPort: 1,
    wsPort: 0,
    readOnly: false,
    allowEmptyOrigin: true,
    operatorToken: "",
    disarmRetryMs: 120,
    createConnection: () => {
      queueMicrotask(() => stubSock.emit("connect"));
      return stubSock;
    },
  });

  try {
    await new Promise((resolve, reject) => {
      wss.once("listening", resolve);
      wss.once("error", reject);
    });
    const wsPort = wss.address().port;
    const ws = new WebSocket(`ws://127.0.0.1:${wsPort}`, { headers: { Origin: "http://127.0.0.1:4173" } });
    await new Promise((r, j) => { ws.once("open", r); ws.once("error", j); });

    const rx = [];
    ws.on("message", (b) => rx.push(JSON.parse(b.toString("utf8"))));

    // Initial held snapshot -> triggers previously broken !disarmWasArmed path if not fixed
    stubSock.emit(
      "data",
      Buffer.from(
        JSON.stringify({
          schema: 2,
          boot_session: "0x1A",
          arbiter_incarnation: "0xA3615",
          authority_epoch: 1,
          driver_online: true,
          laser_latched_off: true,
          actuator_output_confirmed: true,
          authority_label: "Hold (Operator)",
          infeasible_hold: false,
          motion_mode: "MOTION_INHIBITED",
          applied_laser_mw: 0,
          disarm_ack: { request_id: "old-disarm", epoch: 1, elapsed_ms: 50, operator_id: "old" },
        }) + "\n",
        "utf8"
      )
    );
    await new Promise((r) => setTimeout(r, 30));

    ws.send(JSON.stringify({ cmd: "disarm", request_id: "causal-disarm-99" }));
    await new Promise((r) => setTimeout(r, 30));

    // Uncorrelated held snapshot (wrong request_id and no epoch advance) MUST NOT clear disarmRequired!
    stubSock.emit(
      "data",
      Buffer.from(
        JSON.stringify({
          schema: 2,
          boot_session: "0x1A",
          arbiter_incarnation: "0xA3615",
          authority_epoch: 1,
          driver_online: true,
          laser_latched_off: true,
          actuator_output_confirmed: true,
          authority_label: "Hold (Operator)",
          infeasible_hold: false,
          motion_mode: "MOTION_INHIBITED",
          applied_laser_mw: 0,
          disarm_ack: { request_id: "old-disarm", epoch: 1, elapsed_ms: 60, operator_id: "old" },
        }) + "\n",
        "utf8"
      )
    );
    await new Promise((r) => setTimeout(r, 30));

    // ALL mutating commands (including set_target, set_planner_mode, freeze_planner) MUST fail with disarm_pending
    ws.send(
      JSON.stringify({
        cmd: "set_target",
        x: 2,
        y: 3,
        z: 0,
        expected_boot_session: "0x1A",
        expected_incarnation: "0xA3615",
        expected_epoch: 1,
      })
    );
    ws.send(JSON.stringify({ cmd: "freeze_planner" }));
    ws.send(JSON.stringify({ cmd: "sync_clock", nonce: "allow_during_disarm" }));
    await new Promise((r) => setTimeout(r, 40));

    assert.ok(rx.some((m) => m.gateway_error === "disarm_pending" && m.cmd === "set_target"));
    assert.ok(rx.some((m) => m.gateway_error === "disarm_pending" && m.cmd === "freeze_planner"));
    assert.ok(sockWrites.some((l) => l.includes("allow_during_disarm")));
    assert.equal(sockWrites.some((l) => l.includes('"set_target"')), false);
    assert.equal(sockWrites.some((l) => l.includes('"freeze_planner"')), false);

    // Matching disarm_ack + epoch advance clears disarmRequired -> set_target allowed cleanly
    const disarmOpIdV33 = sockWrites.map((l) => JSON.parse(l)).find((j) => j.cmd === "disarm")?.operator_id;
    stubSock.emit(
      "data",
      Buffer.from(
        JSON.stringify({
          schema: 2,
          boot_session: "0x1A",
          arbiter_incarnation: "0xA3615",
          authority_epoch: 2,
          driver_online: true,
          laser_latched_off: true,
          actuator_output_confirmed: true,
          authority_label: "Hold (Operator)",
          infeasible_hold: false,
          motion_mode: "MOTION_INHIBITED",
          applied_laser_mw: 0,
          disarm_ack: {
            request_id: "causal-disarm-99",
            epoch: 2,
            elapsed_ms: 90,
            operator_id: disarmOpIdV33,
            boot_session: "0x1A",
            arbiter_incarnation: "0xA3615",
          },
        }) + "\n",
        "utf8"
      )
    );
    await new Promise((r) => setTimeout(r, 30));
    ws.send(
      JSON.stringify({
        cmd: "set_target",
        x: 2,
        y: 3,
        z: 0,
        expected_boot_session: "0x1A",
        expected_incarnation: "0xA3615",
        expected_epoch: 2,
      })
    );
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(sockWrites.some((l) => l.includes('"set_target"')));
    ws.close();
  } finally {
    await wss.shutdown();
  }
});

test("startGateway preserves activeOperatorWs across unconfirmed observer disarm until disarm_ack confirms (P1-V33-02)", async () => {
  const sockWrites = [];
  const stubSock = new EventEmitter();
  stubSock.destroyed = false;
  stubSock.connecting = false;
  stubSock.writable = true;
  stubSock.writableLength = 0;
  stubSock.destroy = () => {
    stubSock.destroyed = true;
    stubSock.writable = false;
  };
  stubSock.write = (data, cb) => {
    sockWrites.push(String(data).trim());
    if (cb) queueMicrotask(() => cb(null));
    return true;
  };

  const wss = startGateway({
    targetHost: "127.0.0.1",
    targetPort: 1,
    wsPort: 0,
    readOnly: false,
    allowEmptyOrigin: true,
    operatorToken: "",
    createConnection: () => {
      queueMicrotask(() => stubSock.emit("connect"));
      return stubSock;
    },
  });

  try {
    await new Promise((resolve, reject) => {
      wss.once("listening", resolve);
      wss.once("error", reject);
    });
    const wsPort = wss.address().port;
    const ws1 = new WebSocket(`ws://127.0.0.1:${wsPort}`, { headers: { Origin: "http://127.0.0.1:4173" } });
    const ws2 = new WebSocket(`ws://127.0.0.1:${wsPort}`, { headers: { Origin: "http://127.0.0.1:4173" } });
    await Promise.all([
      new Promise((r, j) => { ws1.once("open", r); ws1.once("error", j); }),
      new Promise((r, j) => { ws2.once("open", r); ws2.once("error", j); }),
    ]);
    const rx2 = [];
    ws2.on("message", (b) => rx2.push(JSON.parse(b.toString("utf8"))));

    stubSock.emit(
      "data",
      Buffer.from(
        JSON.stringify({
          schema: 2,
          boot_session: "0x1A",
          arbiter_incarnation: "0xA3615",
          authority_epoch: 1,
          driver_online: true,
          laser_latched_off: false,
          actuator_output_confirmed: true,
          authority_label: "Armed",
          infeasible_hold: false,
          motion_mode: "MOTION_ALLOWED",
          applied_laser_mw: 850,
        }) + "\n",
        "utf8"
      )
    );
    await new Promise((r) => setTimeout(r, 30));

    // ws1 holds activeOperatorWs; observer ws2 triggers emergency disarm
    ws1.send(JSON.stringify({ cmd: "operator_heartbeat" }));
    await new Promise((r) => setTimeout(r, 30));
    ws2.send(JSON.stringify({ cmd: "disarm", request_id: "obs-estop-1" }));
    await new Promise((r) => setTimeout(r, 30));

    // While disarm is still unconfirmed, ws2 CANNOT hijack operator ownership!
    ws2.send(JSON.stringify({ cmd: "operator_heartbeat" }));
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(rx2.some((m) => m.gateway_error === "operator_session_conflict" && m.cmd === "operator_heartbeat"));

    // Once target confirms obs-estop-1, ws2 can cleanly become activeOperatorWs
    const obsDisarmOpId = sockWrites.map((l) => JSON.parse(l)).find((j) => j.cmd === "disarm")?.operator_id;
    stubSock.emit(
      "data",
      Buffer.from(
        JSON.stringify({
          schema: 2,
          boot_session: "0x1A",
          arbiter_incarnation: "0xA3615",
          authority_epoch: 2,
          driver_online: true,
          laser_latched_off: true,
          actuator_output_confirmed: true,
          authority_label: "Hold (Operator)",
          infeasible_hold: false,
          motion_mode: "MOTION_INHIBITED",
          applied_laser_mw: 0,
          disarm_ack: {
            request_id: "obs-estop-1",
            epoch: 2,
            elapsed_ms: 95,
            operator_id: obsDisarmOpId,
            boot_session: "0x1A",
            arbiter_incarnation: "0xA3615",
          },
        }) + "\n",
        "utf8"
      )
    );
    await new Promise((r) => setTimeout(r, 30));
    ws2.send(
      JSON.stringify({
        cmd: "set_target",
        x: 1,
        y: 2,
        z: 0,
        expected_boot_session: "0x1A",
        expected_incarnation: "0xA3615",
        expected_epoch: 2,
      })
    );
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(sockWrites.some((l) => l.includes('"set_target"')));
    ws1.close();
    ws2.close();
  } finally {
    await wss.shutdown();
  }
});

test("startGateway rejects stale reused disarm_ack.request_id, preserves operator_id on retry, and stamps drop_telemetry (P1-V34-01)", async () => {
  const sockWrites = [];
  const stubSock = new EventEmitter();
  stubSock.destroyed = false;
  stubSock.connecting = false;
  stubSock.writable = true;
  stubSock.writableLength = 0;
  stubSock.setNoDelay = () => {};
  stubSock.destroy = () => {
    stubSock.destroyed = true;
  };
  stubSock.write = (chunk, cb) => {
    sockWrites.push(String(chunk).trim());
    if (cb) cb();
    return true;
  };

  const wss = startGateway({
    wsPort: 0,
    allowEmptyOrigin: false,
    disarmRetryMs: 45,
    createConnection: () => stubSock,
  });

  try {
    await new Promise((resolve, reject) => {
      wss.once("listening", resolve);
      wss.once("error", reject);
    });
    const wsPort = wss.address().port;
    const ws = new WebSocket(`ws://127.0.0.1:${wsPort}`, { headers: { Origin: "http://127.0.0.1:4173" } });
    await new Promise((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    });
    const rx = [];
    ws.on("message", (b) => rx.push(JSON.parse(b.toString("utf8"))));

    // drop_telemetry must be stamped with client's operator_id
    ws.send(JSON.stringify({ cmd: "drop_telemetry" }));
    await new Promise((r) => setTimeout(r, 30));
    const dropWrite = sockWrites.map((l) => JSON.parse(l)).find((j) => j.cmd === "drop_telemetry");
    assert.ok(dropWrite && dropWrite.operator_id && dropWrite.operator_id !== "gateway_watchdog");

    stubSock.emit(
      "data",
      Buffer.from(
        JSON.stringify({
          schema: 2,
          boot_session: "0x1A",
          arbiter_incarnation: "0xA3615",
          authority_epoch: 3,
          driver_online: true,
          laser_latched_off: false,
          actuator_output_confirmed: true,
          authority_label: "Armed",
          infeasible_hold: false,
          motion_mode: "MOTION_ALLOWED",
          applied_laser_mw: 850,
          disarm_ack: {
            request_id: "reused-req-1",
            epoch: 2,
            elapsed_ms: 40,
            operator_id: dropWrite.operator_id,
            boot_session: "0x1A",
            arbiter_incarnation: "0xA3615",
          },
        }) + "\n",
        "utf8"
      )
    );
    await new Promise((r) => setTimeout(r, 30));

    // Client sends disarm reusing request_id="reused-req-1" when authority_epoch=3
    ws.send(JSON.stringify({ cmd: "disarm", request_id: "reused-req-1" }));
    await new Promise((r) => setTimeout(r, 80));

    // Independent fault advances authority_epoch 3 -> 4, but disarm_ack still carries stale epoch=2!
    stubSock.emit(
      "data",
      Buffer.from(
        JSON.stringify({
          schema: 2,
          boot_session: "0x1A",
          arbiter_incarnation: "0xA3615",
          authority_epoch: 4,
          driver_online: true,
          laser_latched_off: true,
          actuator_output_confirmed: true,
          authority_label: "Hold (Fault)",
          infeasible_hold: false,
          motion_mode: "MOTION_INHIBITED",
          applied_laser_mw: 0,
          disarm_ack: {
            request_id: "reused-req-1",
            epoch: 2,
            elapsed_ms: 40,
            operator_id: dropWrite.operator_id,
            boot_session: "0x1A",
            arbiter_incarnation: "0xA3615",
          },
        }) + "\n",
        "utf8"
      )
    );
    await new Promise((r) => setTimeout(r, 110));

    // Gateway retries must preserve client operator_id and block rearm_begin
    const disarmRetries = sockWrites.map((l) => JSON.parse(l)).filter((j) => j.cmd === "disarm");
    assert.ok(disarmRetries.length >= 2, "Expected retry disarms while disarm_ack.epoch remained stale");
    assert.ok(disarmRetries.every((d) => d.operator_id === dropWrite.operator_id));

    ws.send(
      JSON.stringify({
        cmd: "rearm_begin",
        request_id: "blocked-stale-ack",
        expected_boot_session: "0x1A",
        expected_incarnation: "0xA3615",
        expected_epoch: 4,
      })
    );
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(rx.some((m) => m.gateway_error === "disarm_pending" && m.cmd === "rearm_begin"));

    // Causal disarm_ack (epoch 5 > 3, matching operator_id, boot_session, incarnation) clears disarmRequired
    stubSock.emit(
      "data",
      Buffer.from(
        JSON.stringify({
          schema: 2,
          boot_session: "0x1A",
          arbiter_incarnation: "0xA3615",
          authority_epoch: 5,
          driver_online: true,
          laser_latched_off: true,
          actuator_output_confirmed: true,
          authority_label: "Hold (Operator)",
          infeasible_hold: false,
          motion_mode: "MOTION_INHIBITED",
          applied_laser_mw: 0,
          disarm_ack: {
            request_id: "reused-req-1",
            epoch: 5,
            elapsed_ms: 140,
            operator_id: dropWrite.operator_id,
            boot_session: "0x1A",
            arbiter_incarnation: "0xA3615",
          },
        }) + "\n",
        "utf8"
      )
    );
    await new Promise((r) => setTimeout(r, 30));
    ws.send(
      JSON.stringify({
        cmd: "rearm_begin",
        request_id: "allowed-causal-ack",
        expected_boot_session: "0x1A",
        expected_incarnation: "0xA3615",
        expected_epoch: 5,
      })
    );
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(sockWrites.some((l) => l.includes('"allowed-causal-ack"')));
    ws.close();
  } finally {
    await wss.shutdown();
  }
});

test("Codelab fenced rearm command examples pass validateCommandMessage cleanly (P2-V34-05)", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const codelabPath = path.resolve(here, "../../../codelab/CODELAB.md");
  const md = fs.readFileSync(codelabPath, "utf8");
  const match = md.match(/\{"cmd":"rearm","request_id":"qnx-bypass-test",[^`]+\}/);
  assert.ok(match, "Expected validly fenced qnx-bypass-test example in codelab/CODELAB.md");
  const concrete = match[0]
    .replace("<ep>", "2")
    .replace("<sess>", "0x1A2B3C")
    .replace("<inc>", "0x00010000000A3615");
  const validRes = validateCommandMessage(concrete, { readOnly: false });
  assert.equal(validRes.ok, true, `Expected Codelab snippet to pass validateCommandMessage, got ${JSON.stringify(validRes)}`);
  assert.equal(validateCommandMessage('{"cmd":"rearm"}', { readOnly: false }).ok, false);
});
