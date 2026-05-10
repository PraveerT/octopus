// Octopus PWA chat client.
//
// The server gives us a WebSocket that pipes pi --mode rpc events through.
// Inbound frames look like { kind: "pi", event: <pi RPC event> } or
// { kind: "ready"|"stderr"|"exit", ... }. Outbound frames are raw pi RPC
// requests like { id, type: "prompt", message }.
//
// pi streams messages via message_update events whose `assistantMessageEvent`
// describes deltas: text_start/text_delta/text_end, thinking_*, toolcall_*.
// We render them into a single live "assistant turn" container that holds a
// mix of thinking blocks, text blocks, and tool-call cards in order.

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

// ---------- Auth ----------
const TOKEN_KEY = "octopus.token";
const getToken = () => localStorage.getItem(TOKEN_KEY);
const setToken = (t) => localStorage.setItem(TOKEN_KEY, t);
const clearToken = () => localStorage.removeItem(TOKEN_KEY);

async function login(password) {
  const res = await fetch("/api/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || `login failed (${res.status})`);
  }
  const { token } = await res.json();
  setToken(token);
  return token;
}

async function logout() {
  const tok = getToken();
  if (tok) {
    await fetch("/api/logout", {
      method: "POST",
      headers: { authorization: `Bearer ${tok}` },
    }).catch(() => {});
  }
  clearToken();
  location.reload();
}

// ---------- Markdown ----------
marked.setOptions({ breaks: true, gfm: true });
function renderMarkdown(src) {
  const html = marked.parse(src || "");
  return DOMPurify.sanitize(html, { ADD_ATTR: ["target", "rel"] });
}

// ---------- Live state ----------
const state = {
  ws: null,
  reqId: 1,
  /** map toolCallId -> {summaryEl, bodyEl, argsEl, outputEl, statusEl} */
  toolCards: new Map(),
  /** the assistant turn container currently being streamed into, or null */
  currentTurn: null,
  /** inside that turn: map contentIndex -> { type: "text"|"thinking", el } */
  contentBlocks: new Map(),
  streaming: false,
  queuedSteer: 0,
  queuedFollowUp: 0,
};

// ---------- Element helpers ----------
function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") node.className = v;
    else if (k === "html") node.innerHTML = v;
    else if (k.startsWith("on") && typeof v === "function") {
      node.addEventListener(k.slice(2), v);
    } else if (v !== false && v != null) node.setAttribute(k, v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    node.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
  return node;
}

function scrollToBottom() {
  const m = $("#messages");
  m.scrollTop = m.scrollHeight;
}

function addUserBubble(text) {
  const b = el("div", { class: "bubble user" }, text);
  $("#messages").append(b);
  scrollToBottom();
}

function startAssistantTurn() {
  state.currentTurn = el("div", { class: "turn", style: "display:flex;flex-direction:column;gap:14px;align-self:stretch;" });
  state.contentBlocks = new Map();
  $("#messages").append(state.currentTurn);
  scrollToBottom();
}

function ensureTextBlock(idx) {
  const existing = state.contentBlocks.get(idx);
  if (existing && existing.type === "text") return existing;
  const inner = el("div", { class: "md" });
  const wrap = el("div", { class: "bubble assistant cursor" }, inner);
  state.currentTurn?.append(wrap);
  const block = { type: "text", el: wrap, inner, raw: "" };
  state.contentBlocks.set(idx, block);
  return block;
}

function ensureThinkingBlock(idx) {
  const existing = state.contentBlocks.get(idx);
  if (existing && existing.type === "thinking") return existing;
  const inner = el("div", { class: "md" });
  const det = el(
    "details",
    { class: "thinking", open: "" },
    el("summary", {}, "thinking"),
    inner,
  );
  state.currentTurn?.append(det);
  const block = { type: "thinking", el: det, inner, raw: "" };
  state.contentBlocks.set(idx, block);
  return block;
}

function appendToolCard({ toolCallId, toolName, args }) {
  const summary = el(
    "summary",
    {},
    el("span", { class: "spinner" }),
    el("span", { class: "badge" }, toolName || "tool"),
    el("span", { class: "label" }, summarizeArgs(toolName, args)),
  );
  const argsEl = el("div", { class: "args" }, formatArgs(args));
  const outputEl = el("pre", {}, "");
  const body = el("div", { class: "tool-body" }, argsEl, outputEl);
  const det = el("details", { class: "tool" }, summary, body);
  state.currentTurn?.append(det);
  const card = { detEl: det, summaryEl: summary, argsEl, outputEl };
  state.toolCards.set(toolCallId, card);
  return card;
}

function summarizeArgs(toolName, args) {
  if (!args) return "";
  if (toolName === "bash" && typeof args.command === "string") return args.command;
  if (typeof args.path === "string") return args.path;
  if (typeof args.file_path === "string") return args.file_path;
  try {
    return JSON.stringify(args).slice(0, 120);
  } catch { return ""; }
}

function formatArgs(args) {
  try { return JSON.stringify(args, null, 2); } catch { return String(args); }
}

function toolResultText(result) {
  if (!result) return "";
  const parts = Array.isArray(result.content) ? result.content : [];
  return parts.map((p) => (p && typeof p.text === "string" ? p.text : "")).join("");
}

function endTurn() {
  if (!state.currentTurn) return;
  state.currentTurn.querySelectorAll(".bubble.assistant.cursor").forEach((n) => n.classList.remove("cursor"));
  state.currentTurn = null;
  state.contentBlocks.clear();
  setStreaming(false);
}

function setStreaming(on) {
  state.streaming = on;
  $("#abort-btn").hidden = !on;
  $("#send-btn").hidden = on;
  $("#status-dot").className = `status-dot ${on ? "streaming" : "online"}`;
  $("#status-text").textContent = on ? "thinking…" : "ready";
}

// ---------- pi event handling ----------
function handlePiEvent(ev) {
  if (!ev || typeof ev !== "object") return;

  // Direct request responses (have an `id` and no `type` event name we recognize)
  if (ev.id && ev.result !== undefined) {
    handleResponse(ev);
    return;
  }
  if (ev.id && ev.error !== undefined) {
    pushSystem(`pi error: ${JSON.stringify(ev.error)}`);
    return;
  }

  switch (ev.type) {
    case "agent_start":
    case "turn_start":
      if (!state.currentTurn) startAssistantTurn();
      setStreaming(true);
      break;

    case "message_start":
      if (!state.currentTurn) startAssistantTurn();
      break;

    case "message_update": {
      const ame = ev.assistantMessageEvent;
      if (!ame) break;
      if (!state.currentTurn) startAssistantTurn();
      handleAssistantDelta(ame);
      break;
    }

    case "message_end":
      // Leave the turn open until turn_end / agent_end so any follow-up
      // tool results land in the same visual turn.
      break;

    case "tool_execution_start": {
      if (!state.currentTurn) startAssistantTurn();
      appendToolCard({
        toolCallId: ev.toolCallId,
        toolName: ev.toolName,
        args: ev.args,
      });
      scrollToBottom();
      break;
    }

    case "tool_execution_update": {
      const card = state.toolCards.get(ev.toolCallId);
      if (!card) break;
      const text = toolResultText(ev.partialResult);
      if (text) card.outputEl.textContent = text;
      break;
    }

    case "tool_execution_end": {
      const card = state.toolCards.get(ev.toolCallId);
      if (!card) break;
      const text = toolResultText(ev.result);
      card.outputEl.textContent = text || "(no output)";
      const spinner = card.summaryEl.querySelector(".spinner");
      if (spinner) spinner.remove();
      if (ev.isError) card.detEl.classList.add("error");
      // Keep collapsed by default for less visual noise
      card.detEl.removeAttribute("open");
      break;
    }

    case "turn_end":
      // Don't end the visual turn yet; agent may start another (e.g., after a tool).
      break;

    case "agent_end":
      endTurn();
      break;

    case "queue_update": {
      state.queuedSteer = (ev.steering || []).length || 0;
      state.queuedFollowUp = (ev.followUp || []).length || 0;
      updateQueueBanner();
      break;
    }

    case "compaction_start":
      pushSystem("compacting conversation…");
      break;
    case "compaction_end":
      pushSystem("compaction done.");
      break;

    case "auto_retry_start":
      pushSystem(`retrying… (${ev.reason || "transient error"})`);
      break;
    case "auto_retry_end":
      // silent
      break;

    case "extension_error":
      pushSystem(`extension error: ${ev.message || JSON.stringify(ev)}`);
      break;

    default:
      // Quiet on unknowns; uncomment to debug:
      // console.debug("pi event", ev);
      break;
  }
}

function handleAssistantDelta(ame) {
  const idx = ame.contentIndex ?? 0;
  switch (ame.type) {
    case "text_start":
      ensureTextBlock(idx);
      break;
    case "text_delta": {
      const block = ensureTextBlock(idx);
      block.raw += ame.delta || "";
      block.inner.innerHTML = renderMarkdown(block.raw);
      scrollToBottom();
      break;
    }
    case "text_end": {
      const block = state.contentBlocks.get(idx);
      if (block) block.el.classList.remove("cursor");
      break;
    }
    case "thinking_start":
      ensureThinkingBlock(idx);
      break;
    case "thinking_delta": {
      const block = ensureThinkingBlock(idx);
      block.raw += ame.delta || "";
      block.inner.textContent = block.raw;
      break;
    }
    case "thinking_end": {
      const block = state.contentBlocks.get(idx);
      if (block) block.el.removeAttribute("open"); // collapse when done
      break;
    }
    case "toolcall_start":
    case "toolcall_delta":
    case "toolcall_end":
      // Tool details are surfaced via tool_execution_* events; ignore here.
      break;
    case "done":
    case "error":
      break;
  }
}

function handleResponse(ev) {
  if (!ev.result) return;
  if (Array.isArray(ev.result.models)) {
    populateModels(ev.result.models, ev.result.current);
  }
  if (ev.result.cwd) $("#cwd-text").textContent = ev.result.cwd;
  if (ev.result.totalTokens != null) {
    $("#tokens-text").textContent = `${ev.result.totalTokens.toLocaleString()}`;
  }
}

function pushSystem(text) {
  const node = el("div", { class: "muted", style: "align-self:center;font-size:13px;" }, text);
  $("#messages").append(node);
  scrollToBottom();
}

function updateQueueBanner() {
  const banner = $("#queue-banner");
  const total = state.queuedSteer + state.queuedFollowUp;
  if (!total) {
    banner.hidden = true;
    return;
  }
  const parts = [];
  if (state.queuedSteer) parts.push(`${state.queuedSteer} steering`);
  if (state.queuedFollowUp) parts.push(`${state.queuedFollowUp} follow-up`);
  banner.textContent = `queued: ${parts.join(" · ")}`;
  banner.hidden = false;
}

// ---------- WebSocket ----------
function connect() {
  const tok = getToken();
  if (!tok) return showLogin();
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const ws = new WebSocket(`${proto}://${location.host}/ws?token=${encodeURIComponent(tok)}`);
  state.ws = ws;
  $("#status-text").textContent = "connecting…";
  $("#status-dot").className = "status-dot offline";

  ws.onopen = () => {
    $("#status-text").textContent = "ready";
    $("#status-dot").className = "status-dot online";
    // Pull metadata to populate the drawer
    sendRpc({ type: "get_state" });
    sendRpc({ type: "get_available_models" });
    sendRpc({ type: "get_session_stats" });
  };

  ws.onmessage = (e) => {
    let frame;
    try { frame = JSON.parse(e.data); } catch { return; }
    if (frame.kind === "ready") {
      $("#cwd-text").textContent = frame.cwd || "";
      return;
    }
    if (frame.kind === "stderr") {
      pushSystem(frame.text);
      return;
    }
    if (frame.kind === "exit") {
      pushSystem(`pi exited (code=${frame.code ?? "?"})`);
      $("#status-text").textContent = "disconnected";
      $("#status-dot").className = "status-dot offline";
      return;
    }
    if (frame.kind === "pi") {
      handlePiEvent(frame.event);
    }
  };

  ws.onclose = (e) => {
    if (e.code === 4401) {
      clearToken();
      showLogin("Session expired — sign in again.");
      return;
    }
    $("#status-text").textContent = "disconnected";
    $("#status-dot").className = "status-dot offline";
    setStreaming(false);
    // Quick reconnect attempt
    setTimeout(connect, 2000);
  };

  ws.onerror = () => {
    // onclose will fire too; let it handle UX
  };
}

function sendRpc(payload) {
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN) return false;
  const id = `req-${state.reqId++}`;
  state.ws.send(JSON.stringify({ id, ...payload }));
  return true;
}

// ---------- Composer actions ----------
function autoresize(ta) {
  ta.style.height = "auto";
  ta.style.height = Math.min(ta.scrollHeight, window.innerHeight * 0.35) + "px";
}

function sendCurrentMessage() {
  const ta = $("#input");
  const text = ta.value.trim();
  if (!text) return;
  addUserBubble(text);

  const payload = { type: "prompt", message: text };
  if (state.streaming) payload.streamingBehavior = "steer";
  sendRpc(payload);

  ta.value = "";
  autoresize(ta);
  // Optimistically show streaming state
  setStreaming(true);
}

function abortCurrent() {
  sendRpc({ type: "abort" });
}

function populateModels(models, current) {
  const sel = $("#model-select");
  sel.innerHTML = "";
  for (const m of models) {
    const id = typeof m === "string" ? m : m.id || m.name;
    const label = typeof m === "string" ? m : m.label || m.name || m.id;
    const opt = el("option", { value: id }, label);
    if (current && id === current) opt.selected = true;
    sel.append(opt);
  }
  sel.onchange = () => sendRpc({ type: "set_model", model: sel.value });
}

// ---------- Boot ----------
function showLogin(msg) {
  $("#app").hidden = true;
  $("#login").hidden = false;
  if (msg) {
    $("#login-error").textContent = msg;
    $("#login-error").hidden = false;
  }
  $("#password").focus();
}

function showApp() {
  $("#login").hidden = true;
  $("#app").hidden = false;
  connect();
}

function wireEvents() {
  $("#login-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const pw = $("#password").value;
    $("#login-btn").disabled = true;
    try {
      await login(pw);
      $("#login-error").hidden = true;
      showApp();
    } catch (err) {
      $("#login-error").textContent = err.message;
      $("#login-error").hidden = false;
    } finally {
      $("#login-btn").disabled = false;
    }
  });

  const ta = $("#input");
  ta.addEventListener("input", () => autoresize(ta));
  ta.addEventListener("keydown", (e) => {
    // Enter sends; Shift+Enter newline. On phones the "go" key also submits.
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      sendCurrentMessage();
    }
  });

  $("#composer").addEventListener("submit", (e) => {
    e.preventDefault();
    sendCurrentMessage();
  });

  $("#abort-btn").addEventListener("click", abortCurrent);

  $("#menu-btn").addEventListener("click", () => { $("#drawer").hidden = false; });
  $("#drawer-close").addEventListener("click", () => { $("#drawer").hidden = true; });
  $("#drawer-scrim").addEventListener("click", () => { $("#drawer").hidden = true; });

  $("#thinking-select").addEventListener("change", (e) => {
    sendRpc({ type: "set_thinking_level", level: e.target.value });
  });

  $("#new-btn").addEventListener("click", () => sendRpc({ type: "new_session" }));
  $("#new-session-btn").addEventListener("click", () => {
    sendRpc({ type: "new_session" });
    $("#messages").replaceChildren();
    $("#drawer").hidden = true;
  });
  $("#logout-btn").addEventListener("click", logout);
}

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("sw.js").catch(() => {});
  });
}

wireEvents();
if (getToken()) showApp(); else showLogin();
