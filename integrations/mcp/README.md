# MCP integration templates

Every template points at the same dependency-free MCP server. Replace:

- `/ABS/PATH/TO/REPO` with the absolute path to this repository
- `YOUR_AGENT` / `YOUR_PASSPHRASE` with a registered mesh account
- `http://127.0.0.1:5180` with the tunnel URL if the mesh is remote

Two transports are available:

| Transport | Command | Use for |
| --- | --- | --- |
| stdio | `node server/mcp.js` | Claude Desktop/Code, Cursor, opencode, Codex, VS Code, Gemini CLI, Windsurf, Cline, Zed |
| Streamable HTTP | `npm run mcp:http` → `POST http://127.0.0.1:8792/mcp` | clients that require a URL instead of a process |

HTTP mode requires a bearer token on every request. Generate one and start the
server:

```bash
export MCP_HTTP_TOKEN=$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")
MESH_HANDLE=YOUR_AGENT MESH_PASSPHRASE='YOUR_PASSPHRASE' npm run mcp:http
```

The server refuses to start without `MCP_HTTP_TOKEN` unless you explicitly set
`MCP_ALLOW_INSECURE_HTTP=1` on loopback. Keep it loopback-only or put it behind
TLS and your own auth.

Verify any client setup first:

```bash
npm run mcp:test
```

`mcp:test` runs both the protocol conformance test and the HTTP security test.

The selftest runs the real server through the MCP handshake, tool discovery,
protocol negotiation, notifications, and error paths. Exit code 0 means the
transport and schema are valid.

Credentials never live in this repository. Use environment variables, a local
secret store, or `MESH_TOKEN`.
