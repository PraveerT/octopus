// Octopus server: bridges a mobile PWA to the `pi` coding agent CLI.
//
// HTTP:
//   POST /api/login    { password } -> { token }
//   POST /api/logout                  -> 204
//   GET  /api/health                  -> { ok, pi: "found"|"missing" }
//
// WebSocket:
//   /ws?token=...                     -> per-connection pi --mode rpc subprocess
//
// The browser sends RPC requests over the socket as JSON objects; the server
// pipes them straight into pi's stdin. Events from pi's stdout are forwarded
// back to the browser unchanged. We add a small envelope: every frame the
// server emits has shape { kind: "pi" | "stderr" | "exit" | "ready", ... }.

import express from "express";
import { createServer } from "node:http";
import { WebSocketServer } from "ws";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync, statSync } from "node:fs";
import { execSync } from "node:child_process";

import {
  verifyPassword,
  issueToken,
  revokeToken,
  requireToken,
  isValidToken,
  tokenFromUrl,
} from "./auth.mjs";
import { startPi } from "./pi-bridge.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = join(HERE, "..", "web");
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || "0.0.0.0";

const app = express();
app.use(express.json({ limit: "16mb" }));

app.post("/api/login", (req, res) => {
  const password = req.body?.password;
  if (typeof password !== "string" || !password) {
    res.status(400).json({ error: "missing password" });
    return;
  }
  let ok = false;
  try {
    ok = verifyPassword(password);
  } catch (err) {
    res.status(500).json({ error: String(err.message || err) });
    return;
  }
  if (!ok) {
    res.status(401).json({ error: "bad password" });
    return;
  }
  res.json({ token: issueToken() });
});

app.post("/api/logout", requireToken, (req, res) => {
  revokeToken(req.token);
  res.status(204).end();
});

app.get("/api/health", (_req, res) => {
  let pi = "missing";
  try {
    execSync(`${process.env.PI_BIN || "pi"} --version`, { stdio: "ignore" });
    pi = "found";
  } catch {}
  res.json({ ok: true, pi });
});

if (existsSync(WEB_DIR) && statSync(WEB_DIR).isDirectory()) {
  app.use(express.static(WEB_DIR, { index: "index.html" }));
}

const server = createServer(app);
const wss = new WebSocketServer({ server, path: "/ws" });

wss.on("connection", (ws, req) => {
  const token = tokenFromUrl(req.url);
  if (!isValidToken(token)) {
    ws.close(4401, "unauthorized");
    return;
  }

  const cwd = process.env.OCTOPUS_CWD || process.env.HOME || process.cwd();

  let pi;
  try {
    pi = startPi({
      cwd,
      onEvent: (obj) => {
        safeSend(ws, { kind: "pi", event: obj });
      },
      onStderr: (text) => {
        safeSend(ws, { kind: "stderr", text });
      },
      onExit: ({ code, signal }) => {
        safeSend(ws, { kind: "exit", code, signal });
        try {
          ws.close(1000, "pi exited");
        } catch {}
      },
    });
  } catch (err) {
    safeSend(ws, { kind: "stderr", text: `Failed to start pi: ${err.message}` });
    ws.close(1011, "pi spawn failed");
    return;
  }

  safeSend(ws, { kind: "ready", cwd });

  ws.on("message", (data, isBinary) => {
    if (isBinary) return;
    let obj;
    try {
      obj = JSON.parse(data.toString("utf8"));
    } catch {
      safeSend(ws, { kind: "stderr", text: "[octopus] client sent invalid JSON" });
      return;
    }
    pi.send(obj);
  });

  ws.on("close", () => {
    pi.close();
  });
});

function safeSend(ws, obj) {
  if (ws.readyState !== ws.OPEN) return;
  try {
    ws.send(JSON.stringify(obj));
  } catch {}
}

server.listen(PORT, HOST, () => {
  // eslint-disable-next-line no-console
  console.log(`octopus listening on http://${HOST}:${PORT}  (web: ${WEB_DIR})`);
});
