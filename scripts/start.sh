#!/usr/bin/env bash
# Convenience launcher for local dev.
#
# Usage:
#   OCTOPUS_PASSWORD='hunter2' ./scripts/start.sh
#   PORT=8080 OCTOPUS_PASSWORD='hunter2' ./scripts/start.sh
#
# The pi binary must be on PATH. Install with:
#   curl -fsSL https://pi.dev/install.sh | sh
#   # or:  npm install -g @earendil-works/pi-coding-agent

set -euo pipefail

cd "$(dirname "$0")/.."

if ! command -v pi >/dev/null 2>&1; then
  echo "warning: 'pi' not found on PATH. The server will start but won't be useful."
  echo "         install with: npm install -g @mariozechner/pi-coding-agent"
fi

cd server
if [ ! -d node_modules ]; then
  npm install
fi
exec npm start
