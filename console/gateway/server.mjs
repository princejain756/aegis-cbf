import crypto from "node:crypto";
import net from "node:net";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";

const TARGET_HOST = process.env.AEGIS_TARGET_HOST || "127.0.0.1";
const TARGET_PORT = Number(process.env.AEGIS_TARGET_PORT || 8080);
const WS_PORT = Number(process.env.AEGIS_WS_PORT || 8081);
const READONLY_MODE = process.env.AEGIS_GATEWAY_READONLY === "1";
const ALLOW_NONBROWSER_WS = process.env.AEGIS_ALLOW_NONBROWSER_WS === "1";
const OPERATOR_TOKEN = process.env.AEGIS_OPERATOR_TOKEN || "";

const ALLOWED_SIMPLE_CMDS = new Set([
  "disarm",
  "operator_heartbeat",
  "freeze_planner",
  "resume_planner",
  "crash_driver",
  "run_secpol_exploit",
  "drop_telemetry",
  "reset_demo",
]);

const ALLOWED_PLANNER_MODES = new Set([
  "mlp_resection",
  "adversarial_shortcut",
  "tangential_saturation",
  "stale_epoch_replay",
]);

const OPERATOR_STAMPED_CMDS = new Set([
  "disarm",
  "operator_heartbeat",
  "freeze_planner",
  "resume_planner",
  "crash_driver",
  "run_secpol_exploit",
  "drop_telemetry",
  "reset_demo",
  "rearm_begin",
  "rearm",
  "set_target",
  "set_planner_mode",
]);

export function isAllowedOrigin(origin, options = {}) {
  if (!origin || typeof origin !== "string") {
    return Boolean(options.allowEmptyOrigin);
  }
  try {
    const parsed = new URL(origin);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "::1")
    );
  } catch {
    return false;
  }
}

export function isAuthorizedRequest(req, expectedToken = OPERATOR_TOKEN) {
  if (!expectedToken) return true;
  const expected = String(expectedToken);
  let supplied = "";
  const auth = req?.headers?.authorization;
  if (typeof auth === "string" && auth.startsWith("Bearer ")) {
    supplied = auth.slice(7).trim();
  } else if (typeof req?.url === "string") {
    try {
      supplied = new URL(req.url, "http://127.0.0.1").searchParams.get("token") || "";
    } catch {
      return false;
    }
  }
  const a = Buffer.from(supplied, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length || a.length === 0) return false;
  return crypto.timingSafeEqual(a, b);
}

function parseRequiredAuthorityFence(parsed) {
  if (!Object.prototype.hasOwnProperty.call(parsed, "expected_epoch")) {
    return { ok: false, reason: "missing_expected_epoch" };
  }
  const ep = parsed.expected_epoch;
  if (typeof ep !== "number" || !Number.isSafeInteger(ep) || ep < 0) {
    return { ok: false, reason: "invalid_expected_epoch" };
  }
  if (!Object.prototype.hasOwnProperty.call(parsed, "expected_boot_session")) {
    return { ok: false, reason: "missing_expected_boot_session" };
  }
  const bs = parsed.expected_boot_session;
  if (typeof bs !== "string" || !/^0x[0-9A-Fa-f]{1,16}$/.test(bs) || BigInt(bs) === 0n) {
    return { ok: false, reason: "invalid_expected_boot_session" };
  }
  if (!Object.prototype.hasOwnProperty.call(parsed, "expected_incarnation")) {
    return { ok: false, reason: "missing_expected_incarnation" };
  }
  const inc = parsed.expected_incarnation;
  if (typeof inc !== "string" || !/^0x[0-9A-Fa-f]{1,16}$/.test(inc) || BigInt(inc) === 0n) {
    return { ok: false, reason: "invalid_expected_incarnation" };
  }
  return {
    ok: true,
    fields: {
      expected_epoch: ep,
      expected_boot_session: bs,
      expected_incarnation: inc,
    },
  };
}

export function validateCommandMessage(raw, options = {}) {
  const readOnly = Boolean(options.readOnly);
  const text = String(raw ?? "").trim();
  if (!text || text.length > 512) {
    return { ok: false, reason: "invalid_size" };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, reason: "invalid_json" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: "invalid_object" };
  }
  const cmd = parsed.cmd;
  if (typeof cmd !== "string") {
    return { ok: false, reason: "missing_cmd" };
  }

  // Non-mutating freshness challenge probe is permitted even in read-only gateway mode.
  if (cmd === "sync_clock") {
    if (typeof parsed.nonce !== "string" || !/^[A-Za-z0-9_-]{1,32}$/.test(parsed.nonce)) {
      return { ok: false, reason: "invalid_nonce" };
    }
    return { ok: true, line: JSON.stringify({ cmd: "sync_clock", nonce: parsed.nonce }) };
  }

  if (readOnly) {
    return { ok: false, reason: "gateway_readonly" };
  }

  if (cmd === "disarm" && parsed.request_id !== undefined) {
    if (typeof parsed.request_id !== "string" || !/^[A-Za-z0-9_-]{1,48}$/.test(parsed.request_id)) {
      return { ok: false, reason: "invalid_request_id" };
    }
    return { ok: true, line: JSON.stringify({ cmd: "disarm", request_id: parsed.request_id }) };
  }

  if (ALLOWED_SIMPLE_CMDS.has(cmd)) {
    return { ok: true, line: JSON.stringify({ cmd }) };
  }

  if (cmd !== "rearm_begin" && cmd !== "rearm" && cmd !== "set_planner_mode" && cmd !== "set_target") {
    return { ok: false, reason: "disallowed_cmd" };
  }

  const fence = parseRequiredAuthorityFence(parsed);
  if (!fence.ok) {
    return { ok: false, reason: fence.reason };
  }

  if (cmd === "rearm_begin" || cmd === "rearm") {
    if (typeof parsed.request_id !== "string" || !/^[A-Za-z0-9_-]{1,48}$/.test(parsed.request_id)) {
      return { ok: false, reason: "invalid_request_id" };
    }
    return {
      ok: true,
      line: JSON.stringify({ cmd, request_id: parsed.request_id, ...fence.fields }),
    };
  }

  if (cmd === "set_planner_mode") {
    if (typeof parsed.mode !== "string" || !ALLOWED_PLANNER_MODES.has(parsed.mode)) {
      return { ok: false, reason: "invalid_planner_mode" };
    }
    return { ok: true, line: JSON.stringify({ cmd, mode: parsed.mode, ...fence.fields }) };
  }

  if (cmd === "set_target") {
    const x = parsed.x;
    const y = parsed.y;
    const z = parsed.z;
    if (
      typeof x !== "number" ||
      typeof y !== "number" ||
      typeof z !== "number" ||
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      !Number.isFinite(z)
    ) {
      return { ok: false, reason: "nonfinite_target" };
    }
    return {
      ok: true,
      line: JSON.stringify({
        cmd,
        x: Math.max(-18.0, Math.min(18.0, x)),
        y: Math.max(-12.0, Math.min(15.0, y)),
        z: Math.max(-12.0, Math.min(12.0, z)),
        ...fence.fields,
      }),
    };
  }

  return { ok: false, reason: "disallowed_cmd" };
}

export const DEFAULT_MAX_TCP_LINE_BYTES = 64 * 1024;
export const DEFAULT_MAX_WS_BUFFERED_BYTES = 16 * 1024;
export const DEFAULT_MAX_WS_HARD_BUFFERED_BYTES = 256 * 1024;
export const DEFAULT_MAX_WS_STALLED_DROPS = 60;
export const DEFAULT_MAX_QUEUE_AGE_MS = 250;
export const DEFAULT_MAX_UPSTREAM_BUFFERED_BYTES = 16 * 1024;
export const DEFAULT_MAX_UPSTREAM_HARD_BYTES = 64 * 1024;
export const DEFAULT_MAX_UPSTREAM_QUEUE_LEN = 16;
export const DEFAULT_MAX_UPSTREAM_CMD_AGE_MS = 250;
export const DEFAULT_MAX_UPSTREAM_STALL_MS = 1000;

export function startGateway(opts = {}) {
  const targetHost = opts.targetHost ?? TARGET_HOST;
  const targetPort = opts.targetPort ?? TARGET_PORT;
  const wsPort = opts.wsPort ?? WS_PORT;
  const readOnly = opts.readOnly ?? READONLY_MODE;
  const allowEmptyOrigin = opts.allowEmptyOrigin ?? ALLOW_NONBROWSER_WS;
  const operatorToken = opts.operatorToken ?? OPERATOR_TOKEN;
  const createConnection = opts.createConnection ?? net.createConnection;
  const maxTcpLineBytes = opts.maxTcpLineBytes ?? DEFAULT_MAX_TCP_LINE_BYTES;
  const maxWsBufferedBytes = opts.maxWsBufferedBytes ?? DEFAULT_MAX_WS_BUFFERED_BYTES;
  const maxWsHardBufferedBytes = opts.maxWsHardBufferedBytes ?? DEFAULT_MAX_WS_HARD_BUFFERED_BYTES;
  const maxWsStalledDrops = opts.maxWsStalledDrops ?? DEFAULT_MAX_WS_STALLED_DROPS;
  const maxQueueAgeMs = opts.maxQueueAgeMs ?? DEFAULT_MAX_QUEUE_AGE_MS;
  const maxUpstreamBufferedBytes =
    opts.maxUpstreamBufferedBytes ?? DEFAULT_MAX_UPSTREAM_BUFFERED_BYTES;
  const maxUpstreamHardBytes =
    opts.maxUpstreamHardBytes ?? DEFAULT_MAX_UPSTREAM_HARD_BYTES;
  const maxUpstreamQueueLen = opts.maxUpstreamQueueLen ?? DEFAULT_MAX_UPSTREAM_QUEUE_LEN;
  const maxUpstreamCmdAgeMs = opts.maxUpstreamCmdAgeMs ?? DEFAULT_MAX_UPSTREAM_CMD_AGE_MS;
  const maxUpstreamStallMs = opts.maxUpstreamStallMs ?? DEFAULT_MAX_UPSTREAM_STALL_MS;
  const disarmRetryMs = opts.disarmRetryMs ?? 400;
  const nowMs = typeof opts.nowMs === "function" ? opts.nowMs : () => performance.now();

  const wss = new WebSocketServer({
    host: "127.0.0.1",
    port: wsPort,
    verifyClient: (info, done) => {
      if (!isAllowedOrigin(info.origin, { allowEmptyOrigin })) {
        done(false, 403, "Forbidden origin");
        return;
      }
      if (!isAuthorizedRequest(info.req, operatorToken)) {
        done(false, 401, "Unauthorized");
        return;
      }
      done(true);
    },
  });

  let tcpSock = null;
  let reconnectTimer = null;
  let closed = false;
  const clientStates = new Map();
  let activeOperatorWs = null;
  let lastTargetSnapshot = null;
  let upstreamPaused = false;
  let upstreamStallTimer = null;
  let pendingDisarm = null;
  let disarmRequired = false;
  let disarmMinEpoch = 0;
  let disarmTargetBoot = null;
  let disarmTargetIncarnation = null;
  let disarmPendingReqId = null;
  let disarmPendingOperatorId = null;
  let disarmClearOwnerOnConfirm = false;
  let disarmRetryTimer = null;
  let lastDisarmResendMs = 0;
  const pendingControl = [];
  let pendingTarget = null;
  let pendingSync = null;

  function makeDisarmRequestId() {
    return `disarm-${crypto.randomBytes(6).toString("hex")}`;
  }

  function isDisarmConfirmed(snap) {
    return Boolean(
      snap &&
        snap.schema === 2 &&
        snap.driver_online === true &&
        snap.actuator_output_confirmed === true &&
        snap.laser_latched_off === true &&
        snap.applied_laser_mw === 0 &&
        snap.motion_mode === "MOTION_INHIBITED" &&
        snap.authority_label !== "Armed" &&
        snap.infeasible_hold !== true
    );
  }

  function stopDisarmRetryTimer() {
    if (disarmRetryTimer) {
      clearInterval(disarmRetryTimer);
      disarmRetryTimer = null;
    }
  }

  function sendImmediateDisarm(sock) {
    if (!sock || sock.destroyed || sock.connecting || !sock.writable) return;
    if (!disarmPendingReqId) {
      disarmPendingReqId = makeDisarmRequestId();
    }
    const opId = disarmPendingOperatorId || "gateway_watchdog";
    disarmPendingOperatorId = opId;
    const disarmLine = JSON.stringify({
      cmd: "disarm",
      request_id: disarmPendingReqId,
      operator_id: opId,
    });
    if ((sock.writableLength || 0) > maxUpstreamHardBytes) {
      pendingSync = null;
      pendingDisarm = {
        ws: null,
        line: disarmLine,
        cmd: "disarm",
        queuedAtMs: nowMs(),
      };
      upstreamPaused = true;
      armUpstreamStallTimer(sock);
      return;
    }
    lastDisarmResendMs = nowMs();
    try {
      sock.write(disarmLine + "\n", (err) => {
        if (err && tcpSock === sock && !sock.destroyed) {
          markDisarmRequired(disarmPendingReqId, opId);
          sock.destroy();
        }
      });
    } catch {
      markDisarmRequired(disarmPendingReqId, opId);
      if (!sock.destroyed) sock.destroy();
    }
  }

  function ensureDisarmRetryTimer() {
    if (disarmRetryTimer || closed || readOnly) return;
    disarmRetryTimer = setInterval(() => {
      if (closed || !disarmRequired) {
        stopDisarmRetryTimer();
        return;
      }
      if (tcpSock && !tcpSock.destroyed && !tcpSock.connecting && tcpSock.writable) {
        sendImmediateDisarm(tcpSock);
      }
    }, disarmRetryMs);
    if (typeof disarmRetryTimer.unref === "function") {
      disarmRetryTimer.unref();
    }
  }

  function markDisarmRequired(reqId = null, operatorId = null) {
    disarmRequired = true;
    disarmPendingReqId = reqId || disarmPendingReqId || makeDisarmRequestId();
    disarmPendingOperatorId = operatorId || disarmPendingOperatorId || "gateway_watchdog";
    if (lastTargetSnapshot) {
      const ep = Number.isInteger(lastTargetSnapshot.authority_epoch) ? lastTargetSnapshot.authority_epoch : 0;
      const bs = typeof lastTargetSnapshot.boot_session === "string" ? lastTargetSnapshot.boot_session : null;
      const inc =
        typeof lastTargetSnapshot.arbiter_incarnation === "string"
          ? lastTargetSnapshot.arbiter_incarnation
          : null;
      if (!disarmTargetBoot || (bs && disarmTargetBoot !== bs)) {
        disarmTargetBoot = bs;
        disarmTargetIncarnation = inc;
        disarmMinEpoch = ep;
      } else {
        disarmTargetIncarnation = inc || disarmTargetIncarnation;
        disarmMinEpoch = Math.max(disarmMinEpoch, ep);
      }
    }
    ensureDisarmRetryTimer();
  }

  function clearUpstreamStallTimer() {
    if (upstreamStallTimer) {
      clearTimeout(upstreamStallTimer);
      upstreamStallTimer = null;
    }
  }

  function notifyUpstreamError(entry, reason) {
    if (entry && entry.ws && entry.ws.readyState === 1) {
      sendBounded(entry.ws, JSON.stringify({ gateway_error: reason, cmd: entry.cmd }), {
        kind: "control_error",
      });
    }
  }

  function clearUpstreamQueues(reason) {
    if (pendingDisarm) {
      markDisarmRequired();
      notifyUpstreamError(pendingDisarm, reason);
      pendingDisarm = null;
    }
    while (pendingControl.length > 0) {
      const entry = pendingControl.shift();
      notifyUpstreamError(entry, reason);
    }
    if (pendingTarget) {
      notifyUpstreamError(pendingTarget, reason);
      pendingTarget = null;
    }
    if (pendingSync) {
      notifyUpstreamError(pendingSync, reason);
      pendingSync = null;
    }
  }

  function armUpstreamStallTimer(sock) {
    if (upstreamStallTimer || closed) return;
    upstreamStallTimer = setTimeout(() => {
      upstreamStallTimer = null;
      if (closed || tcpSock !== sock) return;
      const len = sock.writableLength || 0;
      const hasPending = Boolean(
        pendingDisarm || pendingControl.length > 0 || pendingTarget || pendingSync
      );
      if (upstreamPaused || len >= maxUpstreamBufferedBytes || hasPending) {
        clearUpstreamQueues("target_backpressured");
        upstreamPaused = false;
        if (!sock.destroyed) {
          sock.destroy();
        }
      }
    }, maxUpstreamStallMs);
  }

  function writeUpstreamEntry(sock, entry) {
    if (entry.cmd === "disarm") {
      lastDisarmResendMs = nowMs();
    }
    let ok = false;
    try {
      ok = sock.write(entry.line + "\n", (err) => {
        if (err) {
          if (entry.cmd === "disarm") {
            markDisarmRequired(disarmPendingReqId);
            if (tcpSock === sock && !sock.destroyed) {
              sock.destroy();
            }
          }
          if (entry.ws && entry.ws.readyState === 1) {
            sendBounded(
              entry.ws,
              JSON.stringify({ gateway_error: "target_write_failed", cmd: entry.cmd }),
              { kind: "control_error" }
            );
          }
        }
      });
    } catch {
      if (entry.cmd === "disarm") {
        markDisarmRequired(disarmPendingReqId);
      }
      notifyUpstreamError(entry, "target_write_failed");
      return false;
    }
    if (!ok || (sock.writableLength || 0) >= maxUpstreamBufferedBytes) {
      upstreamPaused = true;
      armUpstreamStallTimer(sock);
      return false;
    }
    return true;
  }

  function drainUpstreamQueue(sock) {
    if (closed || tcpSock !== sock || sock.destroyed || !sock.writable) return;
    clearUpstreamStallTimer();
    upstreamPaused = false;
    const isExpired = (entry) => nowMs() - entry.queuedAtMs > maxUpstreamCmdAgeMs;

    if (pendingDisarm) {
      const entry = pendingDisarm;
      pendingDisarm = null;
      if (!writeUpstreamEntry(sock, entry)) return;
    }

    while (pendingControl.length > 0) {
      const entry = pendingControl.shift();
      if (isExpired(entry)) {
        notifyUpstreamError(entry, "command_expired");
        continue;
      }
      if (!writeUpstreamEntry(sock, entry)) return;
    }

    if (pendingTarget) {
      const entry = pendingTarget;
      pendingTarget = null;
      if (isExpired(entry)) {
        notifyUpstreamError(entry, "command_expired");
      } else if (!writeUpstreamEntry(sock, entry)) {
        return;
      }
    }

    if (pendingSync) {
      const entry = pendingSync;
      pendingSync = null;
      if (isExpired(entry)) {
        notifyUpstreamError(entry, "command_expired");
      } else if (!writeUpstreamEntry(sock, entry)) {
        return;
      }
    }
  }

  function clearClientState(ws) {
    if (activeOperatorWs === ws) {
      activeOperatorWs = null;
    }
    const st = clientStates.get(ws);
    if (!st) return;
    if (st.drainTimer) {
      clearTimeout(st.drainTimer);
      st.drainTimer = null;
    }
    st.pendingLine = null;
    clientStates.delete(ws);
  }

  function dispatchSystemDisarm() {
    const reqId = makeDisarmRequestId();
    markDisarmRequired(reqId, "gateway_watchdog");
    pendingTarget = null;
    for (let i = pendingControl.length - 1; i >= 0; i -= 1) {
      const queued = pendingControl[i];
      if (queued.cmd === "rearm_begin" || queued.cmd === "rearm") {
        pendingControl.splice(i, 1);
        notifyUpstreamError(queued, "disarm_preempted");
      }
    }
    if (!tcpSock || tcpSock.destroyed || tcpSock.connecting || !tcpSock.writable) {
      return;
    }
    const entry = {
      ws: null,
      line: JSON.stringify({
        cmd: "disarm",
        request_id: reqId,
        operator_id: "gateway_watchdog",
      }),
      cmd: "disarm",
      queuedAtMs: nowMs(),
    };
    if ((tcpSock.writableLength || 0) <= maxUpstreamHardBytes) {
      writeUpstreamEntry(tcpSock, entry);
    } else {
      pendingSync = null;
      pendingDisarm = entry;
      upstreamPaused = true;
      armUpstreamStallTimer(tcpSock);
    }
  }

  function onWsRemoved(ws) {
    const wasOperator = activeOperatorWs === ws;
    clearClientState(ws);
    if (!closed && !readOnly && wasOperator) {
      dispatchSystemDisarm();
    }
  }

  function getClientState(ws) {
    let st = clientStates.get(ws);
    if (!st) {
      st = {
        operatorId: crypto.randomBytes(8).toString("hex"),
        stalledDrops: 0,
        pendingLine: null,
        pendingAtMs: 0,
        drainTimer: null,
      };
      clientStates.set(ws, st);
    }
    return st;
  }

  function terminateClient(ws) {
    onWsRemoved(ws);
    try {
      ws.terminate();
    } catch {
      // Ignore already-closed client sockets.
    }
  }

  function flushPending(ws) {
    const st = clientStates.get(ws);
    if (!st) return;
    st.drainTimer = null;
    if (ws.readyState !== 1 || !st.pendingLine) {
      return;
    }
    const pendingAgeMs = nowMs() - st.pendingAtMs;
    if (pendingAgeMs > maxQueueAgeMs) {
      st.pendingLine = null;
      return;
    }
    const buffered = ws.bufferedAmount || 0;
    if (buffered > maxWsHardBufferedBytes) {
      terminateClient(ws);
      return;
    }
    if (buffered <= maxWsBufferedBytes) {
      const lineToSend = st.pendingLine;
      st.pendingLine = null;
      st.stalledDrops = 0;
      ws.send(lineToSend);
    }
  }

  function sendBounded(ws, payload, { kind = "telemetry" } = {}) {
    if (ws.readyState !== 1) return false;
    const st = getClientState(ws);
    const buffered = ws.bufferedAmount || 0;
    if (buffered > maxWsHardBufferedBytes) {
      terminateClient(ws);
      return false;
    }
    if (buffered > maxWsBufferedBytes) {
      st.stalledDrops += 1;
      if (st.stalledDrops >= maxWsStalledDrops) {
        terminateClient(ws);
        return false;
      }
      if (kind === "telemetry") {
        st.pendingLine = payload;
        st.pendingAtMs = nowMs();
        if (!st.drainTimer) {
          st.drainTimer = setTimeout(() => flushPending(ws), 35);
        }
      }
      return false;
    }
    st.stalledDrops = 0;
    if (kind === "telemetry") {
      st.pendingLine = null;
      if (st.drainTimer) {
        clearTimeout(st.drainTimer);
        st.drainTimer = null;
      }
    }
    ws.send(payload);
    return true;
  }

  function broadcast(line) {
    for (const ws of wss.clients) {
      sendBounded(ws, line, { kind: "telemetry" });
    }
  }

  function connectTarget() {
    if (closed || tcpSock) return;
    const sock = createConnection({ host: targetHost, port: targetPort });
    let tcpBuf = "";
    tcpSock = sock;

    sock.on("connect", () => {
      if (typeof sock.setNoDelay === "function") {
        sock.setNoDelay(true);
      }
      if (disarmRequired) {
        sendImmediateDisarm(sock);
        ensureDisarmRetryTimer();
      }
      console.log(`[gateway] connected to target ${targetHost}:${targetPort}`);
    });

    sock.on("data", (chunk) => {
      if (tcpSock !== sock) return;
      tcpBuf += chunk.toString("utf8");
      const completeLines = [];
      let nl = tcpBuf.indexOf("\n");
      while (nl !== -1) {
        const rawLine = tcpBuf.slice(0, nl);
        if (Buffer.byteLength(rawLine, "utf8") > maxTcpLineBytes) {
          tcpBuf = "";
          sock.destroy();
          return;
        }
        const trimmed = rawLine.trim();
        tcpBuf = tcpBuf.slice(nl + 1);
        if (trimmed) completeLines.push(trimmed);
        nl = tcpBuf.indexOf("\n");
      }
      if (Buffer.byteLength(tcpBuf, "utf8") > maxTcpLineBytes) {
        tcpBuf = "";
        sock.destroy();
        return;
      }
      if (completeLines.length > 0) {
        const newestLine = completeLines[completeLines.length - 1];
        try {
          const parsedSnap = JSON.parse(newestLine);
          if (parsedSnap && parsedSnap.schema === 2) {
            lastTargetSnapshot = parsedSnap;
            if (disarmRequired) {
              const snapBoot = parsedSnap.boot_session;
              const snapInc = parsedSnap.arbiter_incarnation;
              const snapEpoch = parsedSnap.authority_epoch;
              const da = parsedSnap.disarm_ack;
              const ackEpochValid =
                da &&
                Number.isSafeInteger(da.epoch) &&
                da.epoch > disarmMinEpoch &&
                Number.isSafeInteger(snapEpoch) &&
                da.epoch <= snapEpoch;
              const ackOpValid =
                !disarmPendingOperatorId || da?.operator_id === disarmPendingOperatorId;
              const ackBootValid =
                !disarmTargetBoot ||
                (snapBoot === disarmTargetBoot &&
                  (!da?.boot_session || da.boot_session === disarmTargetBoot));
              const ackIncValid =
                !disarmTargetIncarnation ||
                (snapInc === disarmTargetIncarnation &&
                  (!da?.arbiter_incarnation || da.arbiter_incarnation === disarmTargetIncarnation));
              const ackMatched = Boolean(
                disarmPendingReqId &&
                  da &&
                  da.request_id === disarmPendingReqId &&
                  ackEpochValid &&
                  ackOpValid &&
                  ackBootValid &&
                  ackIncValid
              );
              const boundaryRestarted = Boolean(
                disarmTargetBoot &&
                  (snapBoot !== disarmTargetBoot ||
                    (Boolean(disarmTargetIncarnation) &&
                      typeof snapInc === "string" &&
                      snapInc !== disarmTargetIncarnation &&
                      Number.isSafeInteger(snapEpoch) &&
                      snapEpoch > disarmMinEpoch))
              );
              if (isDisarmConfirmed(parsedSnap) && (ackMatched || boundaryRestarted)) {
                disarmRequired = false;
                disarmPendingReqId = null;
                disarmPendingOperatorId = null;
                if (disarmClearOwnerOnConfirm) {
                  activeOperatorWs = null;
                  disarmClearOwnerOnConfirm = false;
                }
                stopDisarmRetryTimer();
              } else if (nowMs() - lastDisarmResendMs >= disarmRetryMs) {
                sendImmediateDisarm(sock);
              }
            }
          }
        } catch {
          // Non-JSON line does not clear disarmRequired.
        }
        // Coalesce burst arrivals to the newest snapshot so stalled frames never accumulate.
        broadcast(newestLine);
      }
    });

    const cleanup = () => {
      tcpBuf = "";
      if (tcpSock === sock) {
        tcpSock = null;
        clearUpstreamStallTimer();
        clearUpstreamQueues("target_unavailable");
        upstreamPaused = false;
      }
      if (!closed && !reconnectTimer) {
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          connectTarget();
        }, 600);
      }
    };

    sock.on("drain", () => {
      if (tcpSock === sock) {
        drainUpstreamQueue(sock);
      }
    });
    sock.on("error", cleanup);
    sock.on("close", cleanup);
  }

  wss.on("connection", (ws) => {
    getClientState(ws);
    ws.on("close", () => onWsRemoved(ws));
    ws.on("error", () => onWsRemoved(ws));
    ws.on("message", (raw) => {
      const res = validateCommandMessage(raw, { readOnly });
      if (!res.ok) {
        sendBounded(ws, JSON.stringify({ gateway_error: res.reason }), { kind: "control_error" });
        return;
      }
      let parsedCmd = null;
      let cmdName = null;
      try {
        parsedCmd = JSON.parse(res.line);
        if (typeof parsedCmd.cmd === "string") {
          cmdName = parsedCmd.cmd;
        }
      } catch {
        parsedCmd = null;
        cmdName = null;
      }
      if (!readOnly && cmdName && cmdName !== "sync_clock" && cmdName !== "disarm") {
        if (activeOperatorWs && activeOperatorWs !== ws && activeOperatorWs.readyState === 1) {
          sendBounded(
            ws,
            JSON.stringify({ gateway_error: "operator_session_conflict", cmd: cmdName }),
            { kind: "control_error" }
          );
          return;
        }
      }
      if (cmdName === "disarm") {
        const st = getClientState(ws);
        const reqId =
          parsedCmd && typeof parsedCmd.request_id === "string" && parsedCmd.request_id.length > 0
            ? parsedCmd.request_id
            : makeDisarmRequestId();
        if (parsedCmd) {
          parsedCmd = { ...parsedCmd, request_id: reqId };
        }
        if (activeOperatorWs && activeOperatorWs !== ws) {
          disarmClearOwnerOnConfirm = true;
        }
        markDisarmRequired(reqId, st.operatorId);
      }
      if (disarmRequired && cmdName && cmdName !== "sync_clock" && cmdName !== "disarm") {
        sendBounded(ws, JSON.stringify({ gateway_error: "disarm_pending", cmd: cmdName }), {
          kind: "control_error",
        });
        return;
      }
      if (!readOnly && cmdName && cmdName !== "sync_clock" && cmdName !== "disarm") {
        activeOperatorWs = ws;
      }
      if (!tcpSock || tcpSock.destroyed || tcpSock.connecting || !tcpSock.writable) {
        sendBounded(ws, JSON.stringify({ gateway_error: "target_unavailable", cmd: cmdName }), {
          kind: "control_error",
        });
        return;
      }

      let outboundLine = res.line;
      if (parsedCmd && cmdName && OPERATOR_STAMPED_CMDS.has(cmdName)) {
        const st = getClientState(ws);
        outboundLine = JSON.stringify({ ...parsedCmd, operator_id: st.operatorId });
      }

      const entry = {
        ws,
        line: outboundLine,
        cmd: cmdName,
        queuedAtMs: nowMs(),
      };
      const upstreamLen = tcpSock.writableLength || 0;

      if (cmdName === "disarm") {
        // Application-queue preemption + TCP_NODELAY; end-to-end validity across TCP buffering is
        // enforced natively by expected_epoch/expected_boot_session fencing and independent watchdogs.
        pendingTarget = null;
        for (let i = pendingControl.length - 1; i >= 0; i -= 1) {
          const queued = pendingControl[i];
          if (queued.cmd === "rearm_begin" || queued.cmd === "rearm") {
            pendingControl.splice(i, 1);
            notifyUpstreamError(queued, "disarm_preempted");
          }
        }
        if (upstreamLen <= maxUpstreamHardBytes) {
          writeUpstreamEntry(tcpSock, entry);
        } else {
          pendingSync = null;
          pendingDisarm = entry;
          upstreamPaused = true;
          armUpstreamStallTimer(tcpSock);
        }
        return;
      }

      const hasQueued = Boolean(
        pendingDisarm || pendingControl.length > 0 || pendingTarget || pendingSync
      );
      if (!upstreamPaused && !hasQueued && upstreamLen < maxUpstreamBufferedBytes) {
        writeUpstreamEntry(tcpSock, entry);
        return;
      }

      upstreamPaused = true;
      armUpstreamStallTimer(tcpSock);
      if (cmdName === "sync_clock") {
        pendingSync = entry;
        return;
      }
      if (cmdName === "set_target") {
        pendingTarget = entry;
        return;
      }
      if (pendingControl.length >= maxUpstreamQueueLen) {
        notifyUpstreamError(entry, "target_backpressured");
        return;
      }
      pendingControl.push(entry);
    });
  });

  wss.shutdown = async () => {
    closed = true;
    activeOperatorWs = null;
    stopDisarmRetryTimer();
    clearUpstreamStallTimer();
    clearUpstreamQueues("target_unavailable");
    upstreamPaused = false;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (tcpSock && !tcpSock.destroyed) {
      tcpSock.destroy();
      tcpSock = null;
    }
    for (const client of wss.clients) {
      clearClientState(client);
      try {
        client.terminate();
      } catch {
        // Ignore already-closed client sockets during shutdown.
      }
    }
    await new Promise((resolve) => {
      wss.close(() => resolve());
    });
  };

  connectTarget();
  const actualPort = wss.address()?.port ?? wsPort;
  console.log(
    `[gateway] WebSocket bridge ws://127.0.0.1:${actualPort} <-> tcp://${targetHost}:${targetPort} (readonly=${readOnly})`
  );
  return wss;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startGateway();
}
