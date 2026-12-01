import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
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
  assert.deepEqual(
    validateCommandMessage('{"cmd":"set_target","x":null,"y":true,"z":""}'),
    { ok: false, reason: "nonfinite_target" }
  );
  assert.deepEqual(
    validateCommandMessage('{"cmd":"set_target","x":"1","y":"2","z":"3"}'),
    { ok: false, reason: "nonfinite_target" }
  );
  assert.deepEqual(
    validateCommandMessage(JSON.stringify({ cmd: "set_target", x: Number.NaN, y: 0, z: 0 })),
    { ok: false, reason: "nonfinite_target" }
  );
  assert.equal(validateCommandMessage('{"cmd":"set_target","x":1.5,"y":4,"z":-2}').ok, true);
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
    assert.equal(upstreamWrites.includes('{"cmd":"disarm"}'), true, "Disarm must still dispatch under telemetry backpressure");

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
    assert.deepEqual(received.map((m) => m.seq), [1], "Backward Date.now jump must not keep stale monotonic frame alive");

    client.close();
  } finally {
    Date.now = origDateNow;
    await wss.shutdown();
  }
});
