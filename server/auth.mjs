// Single-password login that hands out long-lived bearer tokens.
// The password lives in env (OCTOPUS_PASSWORD) or config.json next to this file.
// Tokens are stored in memory; restarting the server logs everyone out, which
// is a feature for a personal tool.

import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = process.env.OCTOPUS_CONFIG || join(HERE, "config.json");
const TOKEN_TTL_MS = 1000 * 60 * 60 * 24 * 30; // 30 days

const tokens = new Map(); // token -> expiresAt (ms epoch)

function loadPassword() {
  if (process.env.OCTOPUS_PASSWORD) return process.env.OCTOPUS_PASSWORD;
  if (existsSync(CONFIG_PATH)) {
    const cfg = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
    if (cfg.password) return String(cfg.password);
  }
  throw new Error(
    `No password configured. Set OCTOPUS_PASSWORD or write a 'password' field in ${CONFIG_PATH}`,
  );
}

function safeEqual(a, b) {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

export function verifyPassword(candidate) {
  return safeEqual(candidate, loadPassword());
}

export function issueToken() {
  const tok = randomBytes(32).toString("base64url");
  tokens.set(tok, Date.now() + TOKEN_TTL_MS);
  return tok;
}

export function revokeToken(tok) {
  tokens.delete(tok);
}

export function isValidToken(tok) {
  if (!tok) return false;
  const exp = tokens.get(tok);
  if (!exp) return false;
  if (exp < Date.now()) {
    tokens.delete(tok);
    return false;
  }
  return true;
}

function extractBearer(header) {
  if (!header) return null;
  const [scheme, value] = header.split(" ");
  if (scheme && scheme.toLowerCase() === "bearer" && value) return value.trim();
  return null;
}

export function requireToken(req, res, next) {
  const tok = extractBearer(req.headers.authorization);
  if (!isValidToken(tok)) {
    res.status(401).json({ error: "unauthorized" });
    return;
  }
  req.token = tok;
  next();
}

export function tokenFromUrl(urlString) {
  // For WebSocket upgrades the browser can't set headers, so we accept ?token=
  try {
    const u = new URL(urlString, "http://x");
    return u.searchParams.get("token");
  } catch {
    return null;
  }
}
