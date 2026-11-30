import net from "node:net";
import { WebSocketServer } from "ws";

const TARGET_HOST = process.env.AEGIS_TARGET_HOST || "127.0.0.1";
const TARGET_PORT = Number(process.env.AEGIS_TARGET_PORT || 8080);
const WS_PORT = Number(process.env.AEGIS_WS_PORT || 8081);

const wss = new WebSocketServer({ host: "127.0.0.1", port: WS_PORT });
let tcpSock = null;
let tcpBuf = "";
let reconnectTimer = null;

function broadcast(line) {
  for (const ws of wss.clients) {
    if (ws.readyState === 1) {
      ws.send(line);
    }
  }
}

function connectTarget() {
  if (tcpSock) return;
  const sock = net.createConnection({ host: TARGET_HOST, port: TARGET_PORT });
  tcpSock = sock;

  sock.on("connect", () => {
    console.log(`[gateway] connected to target ${TARGET_HOST}:${TARGET_PORT}`);
  });

  sock.on("data", (chunk) => {
    tcpBuf += chunk.toString("utf8");
    let nl = tcpBuf.indexOf("\n");
    while (nl !== -1) {
      const line = tcpBuf.slice(0, nl).trim();
      tcpBuf = tcpBuf.slice(nl + 1);
      if (line) broadcast(line);
      nl = tcpBuf.indexOf("\n");
    }
  });

  const cleanup = () => {
    if (tcpSock === sock) tcpSock = null;
    if (!reconnectTimer) {
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connectTarget();
      }, 600);
    }
  };

  sock.on("error", cleanup);
  sock.on("close", cleanup);
}

wss.on("connection", (ws) => {
  ws.on("message", (raw) => {
    const line = String(raw).trim();
    if (line && tcpSock && !tcpSock.destroyed) {
      tcpSock.write(line + "\n");
    }
  });
});

connectTarget();
console.log(`[gateway] WebSocket bridge ws://127.0.0.1:${WS_PORT} <-> tcp://${TARGET_HOST}:${TARGET_PORT}`);
