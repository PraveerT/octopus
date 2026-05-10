# Octopus

A mobile-first chat front-end for the [`pi` coding agent](https://pi.dev/) — like Claude's mobile app, but pointed at your own machine running `pi --mode rpc`.

You run a tiny Node server on your laptop/desktop. Your phone opens a PWA in the browser, signs in with a password, and starts chatting. Each session spawns its own `pi` subprocess; messages, streamed markdown, tool calls (Bash/Read/Write/Edit), and "thinking" blocks all render in real time.

## Why

You want to drive a coding agent from your phone — start a refactor on the train, check on a long task in bed, ask "what does this repo do?" without opening a laptop. `pi`'s `--mode rpc` is built for exactly this kind of integration; this project is just a nice phone UI for it.

## Architecture

```
┌─ phone browser ────────────┐         ┌─ your laptop ─────────────────┐
│  PWA (web/)                │         │  server/index.mjs (Node)      │
│   chat UI, markdown,       │ ◀──ws──▶│   ├─ /api/login (password)    │
│   tool cards, abort, etc.  │         │   ├─ /ws  (per-conn pi)       │
└────────────────────────────┘         │   └─ static web/              │
                                       │         │                     │
                                       │   spawns: pi --mode rpc       │
                                       │   (JSONL on stdin/stdout)     │
                                       └───────────────────────────────┘
```

- **Server** (Node, no build step): Express + `ws`, spawns `pi --mode rpc` per WebSocket connection, frames JSONL on stdio (strict `\n`-only as the protocol requires), forwards events both ways.
- **Web** (vanilla PWA, no build step): mobile-first dark UI, message bubbles, streaming markdown via `marked` + `dompurify`, collapsible tool-call cards, abort, model picker, thinking-level picker, installable to home screen.

## Setup

### 1. Install `pi`

```bash
# easiest: official installer
curl -fsSL https://pi.dev/install.sh | sh

# or via npm
npm install -g @earendil-works/pi-coding-agent

# then either set a provider key…
export ANTHROPIC_API_KEY=sk-ant-...
# …or run `pi /login` once for OAuth
```

Verify it works:

```bash
pi --version
echo "what's 2+2" | pi --print
```

### 2. Install the server

```bash
cd server
npm install
```

### 3. Set a password and start

```bash
# from repo root
OCTOPUS_PASSWORD='something-strong' ./scripts/start.sh
```

You should see: `octopus listening on http://0.0.0.0:8787`.

### 4. Open it on your phone

Find your laptop's LAN IP (`ipconfig getifaddr en0` on macOS, `hostname -I` on Linux) and visit `http://<your-ip>:8787` in your phone's browser. Sign in with the password. On iOS use Safari → Share → Add to Home Screen to install it as an app.

> **Heads up:** browsers limit some PWA features (and microphone, etc.) on plain `http://`. For LAN-only personal use it's fine. If you want HTTPS without certificate hassle, expose the laptop via [Tailscale](https://tailscale.com) and access it over your tailnet hostname; then run a local TLS proxy in front, or use Tailscale Funnel.

## Configuration

All optional, all via env (or `server/config.json` for the password):

| Var | Default | Purpose |
|---|---|---|
| `OCTOPUS_PASSWORD` | _required_ | Password for login |
| `PORT` | `8787` | HTTP port |
| `HOST` | `0.0.0.0` | Bind address |
| `OCTOPUS_CWD` | `$HOME` | Working directory each `pi` subprocess starts in |
| `OCTOPUS_CONFIG` | `server/config.json` | Path to JSON config file |
| `PI_BIN` | `pi` | Path to the `pi` binary |
| `PI_ARGS` | `--mode rpc` | Args passed to `pi` |

`server/config.example.json` shows the config-file alternative.

## What the UI supports today

- Sign in / out with a password (token stored in `localStorage`, 30-day TTL)
- Send a message, watch tokens stream in as markdown
- Bash / Read / Write / Edit tool calls render as collapsible cards with the command/path on the summary and live output inside
- Thinking blocks (when the model thinks) collapse after they finish
- Abort the in-flight turn (■) — `pi`'s `abort` request
- "Steer" mid-stream: typing while `pi` is still working sends `streamingBehavior: "steer"`
- Switch model (drawer → Model)
- Switch thinking level (drawer → Thinking)
- New session (+ in the top bar)
- Sign out

## Not yet wired (easy follow-ups)

- Image attachments (`pi` accepts base64 images on `prompt`)
- Session list / switch / fork / clone (RPC methods exist)
- Compaction status / manual compact button
- Token + cost stats live in the drawer (we fetch once on connect; could update each turn)
- Push notifications when a long turn finishes (would need a background worker on the server)

See `pi`'s [RPC docs](https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/docs/rpc.md) for the full method list.

## Layout

```
octopus/
├── server/
│   ├── index.mjs           # express + ws, mounts static web/
│   ├── pi-bridge.mjs       # spawn pi --mode rpc, JSONL framing
│   ├── auth.mjs            # password → bearer token
│   ├── config.example.json
│   └── package.json
├── web/                    # static PWA, no build step
│   ├── index.html
│   ├── app.js
│   ├── styles.css
│   ├── manifest.webmanifest
│   ├── sw.js
│   └── icons/icon.svg
├── scripts/start.sh
├── README.md
└── .gitignore
```

## Security notes

- The login is a single shared password. Tokens are random 32-byte strings, kept in memory only. Restarting the server logs everyone out.
- Anyone who has the password can run arbitrary commands on the host as the server user, because `pi`'s job is to do exactly that. Don't expose the port to the public internet without a stronger auth layer (or a Tailscale-only bind).
- Set `OCTOPUS_ALLOWED_ORIGINS` if you'd like to lock CORS down further (default `*`, since the PWA is served from the same origin anyway).
