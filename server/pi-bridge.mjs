// Spawns `pi --mode rpc` and exposes a small message-passing interface.
//
// The RPC protocol uses strict LF-delimited JSONL — Node's readline is
// explicitly NOT compliant (it splits on Unicode separators inside JSON
// strings), so we frame manually on the raw stdout buffer.
//
// We do NOT correlate request IDs with responses here; pi's RPC is mostly
// notification-driven (events stream out as the agent works). The caller
// just hooks `onEvent` and calls `send(obj)` to push JSONL records in.

import { spawn } from "node:child_process";

const PI_BIN = process.env.PI_BIN || "pi";
const PI_ARGS = (process.env.PI_ARGS || "--mode rpc").split(/\s+/).filter(Boolean);

export function startPi({ cwd, onEvent, onExit, onStderr } = {}) {
  const child = spawn(PI_BIN, PI_ARGS, {
    cwd: cwd || process.cwd(),
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1" },
  });

  let stdoutBuf = Buffer.alloc(0);
  child.stdout.on("data", (chunk) => {
    stdoutBuf = Buffer.concat([stdoutBuf, chunk]);
    let nl;
    while ((nl = stdoutBuf.indexOf(0x0a)) !== -1) {
      let line = stdoutBuf.subarray(0, nl);
      stdoutBuf = stdoutBuf.subarray(nl + 1);
      // tolerate optional CR before LF
      if (line.length && line[line.length - 1] === 0x0d) {
        line = line.subarray(0, line.length - 1);
      }
      if (line.length === 0) continue;
      const text = line.toString("utf8");
      let obj;
      try {
        obj = JSON.parse(text);
      } catch (err) {
        // Not valid JSON — surface as a stderr-style event so the UI can show
        // it instead of swallowing silently.
        onStderr?.(`[pi non-JSON line] ${text}`);
        continue;
      }
      onEvent?.(obj);
    }
  });

  child.stderr.on("data", (chunk) => {
    onStderr?.(chunk.toString("utf8"));
  });

  child.on("exit", (code, signal) => {
    onExit?.({ code, signal });
  });

  // Spawn errors (ENOENT etc.) come asynchronously; surface them to the caller
  // instead of letting Node crash on an unhandled 'error' event.
  child.on("error", (err) => {
    onStderr?.(`[pi spawn error] ${err.message}`);
    onExit?.({ code: null, signal: null, error: err.message });
  });

  // stdin can also error if the child dies mid-write; swallow rather than crash.
  child.stdin.on("error", () => {});

  function send(obj) {
    if (child.killed || child.exitCode !== null) return false;
    const line = JSON.stringify(obj) + "\n";
    return child.stdin.write(line);
  }

  function close() {
    try {
      child.stdin.end();
    } catch {}
    // Give pi a moment to flush, then SIGTERM if it's still around.
    setTimeout(() => {
      if (child.exitCode === null) {
        try {
          child.kill("SIGTERM");
        } catch {}
      }
    }, 500);
  }

  return { send, close, child };
}
