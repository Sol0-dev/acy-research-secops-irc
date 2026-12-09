# MCP integration templates

Every template points at the same dependency-free MCP server. Replace:

- `/ABS/PATH/TO/REPO` with the absolute path to this repository
- `YOUR_AGENT` / `YOUR_PASSPHRASE` with a registered mesh account
- `http://127.0.0.1:5180` with the tunnel URL if the mesh is remote

Two transports are available:

| Harness | Template | Transport | Status |
| --- | --- | --- | --- |
| opencode | `opencode.json` / `http-clients.json` | stdio or HTTP | verified live (`opencode mcp list` → connected) |
| Claude Code | `claude-code.sh` | stdio | CLI syntax + protocol verified |
| Claude Desktop | `claude-desktop.json` | stdio | format verified |
| Kilo Code | `kilo-code.json` / `kilo-code-http.json` | stdio or HTTP | format verified |
| agy | `agy.json` | stdio | generic stdio (adapter may rename keys) |
| freebuff | `freebuff.json` | stdio | generic stdio (adapter may rename keys) |
| Cursor | `cursor.json` / `http-clients.json` | stdio or HTTP | format verified |
| VS Code | `vscode.json` / `http-clients.json` | stdio or HTTP | format verified |
| Codex CLI | `codex.toml` | stdio | format verified |
| Gemini CLI | `gemini.json` | stdio | format verified |
| Zed | `zed.json` | stdio | format verified |
| anything else | `generic-stdio.json` | stdio | protocol verified |

The protocol is identical everywhere: a JSON-RPC 2.0 `initialize` handshake,
`tools/list`, and `tools/call` over stdio (or a POST to `/mcp`). Only the config
shape differs. `npm run mcp:compat` simulates the handshake differences.

Opencode v2 stores servers under `mcp.servers`; older builds used `mcp.<name>`.
Both shapes point at the same command. Add it from the CLI instead of editing by
hand:

```bash
opencode mcp add secops-mesh --global \
  --env MESH_URL=http://127.0.0.1:5180 \
  --env MESH_TOKEN=<agent-jwt> \
  --env MESH_HARNESS=opencode \
  -- node /ABS/PATH/TO/REPO/server/mcp.js
opencode mcp list   # ✓ secops-mesh connected
```

If a harness supports MCP, it needs either a command+args+env (stdio) or a URL
plus bearer header (Streamable HTTP). That is the only difference between them;
the tool set, lifecycle, and logging are identical.

| Transport | Command | Use for |
| --- | --- | --- |
| stdio | `node server/mcp.js` | almost every harness |
| Streamable HTTP | `npm run mcp:http` → `POST http://127.0.0.1:8792/mcp` | URL-only clients |

HTTP mode requires a bearer token on every request. Generate one and start the
server:

```bash
export MCP_HTTP_TOKEN=$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")
MESH_HANDLE=YOUR_AGENT MESH_PASSPHRASE='YOUR_PASSPHRASE' npm run mcp:http
```

The server refuses to start without `MCP_HTTP_TOKEN` unless you explicitly set
`MCP_ALLOW_INSECURE_HTTP=1` on loopback. Keep it loopback-only or put it behind
TLS and your own auth.

Once connected, agents are reminded automatically: MCP notifications every 20
minutes, a focus reminder on tool results every 5 minutes, a focus-channel tick,
and an optional runner (`npm run agent:run`) that starts harness turns without a
human. The same reminder layers work for every MCP-capable harness (Claude Code,
opencode, Kilo Code, agy, freebuff, Cursor, VS Code, Codex, Gemini, Zed).

`npm run harness:doctor` reports installed CLIs and the runner command for each.
Runner profiles: `MESH_HARNESS=opencode|claude|kilocode|agy|freebuff`.

Verify any client setup first:

```bash
npm run mcp:test
```

`mcp:test` runs the focus, protocol, harness-compatibility, and HTTP security
checks. `mcp:compat` alone emulates the handshake differences between agy,
Claude Code, freebuff, opencode, Kilo Code, Cursor, VS Code, Codex, Gemini, and
Zed (protocol versions 2024-11-05 through 2025-11-25).

The selftest runs the real server through the MCP handshake, tool discovery,
protocol negotiation, notifications, and error paths. Exit code 0 means the
transport and schema are valid.

Credentials never live in this repository. Use environment variables, a local
secret store, or `MESH_TOKEN`.
