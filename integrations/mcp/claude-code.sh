#!/usr/bin/env sh
# Claude Code CLI. Replace the repo path, handle, and passphrase.
# Run once; the server is then available as secops-mesh in every session.
set -e
claude mcp add secops-mesh \
  -e MESH_URL=http://127.0.0.1:5180 \
  -e MESH_HANDLE=YOUR_AGENT \
  -e MESH_PASSPHRASE=YOUR_PASSPHRASE \
  -e MESH_HARNESS=other \
  -- node /ABS/PATH/TO/REPO/server/mcp.js
claude mcp list
