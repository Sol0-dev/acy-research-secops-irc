#!/usr/bin/env node
// Emulates the handshake differences between agentic harnesses (agy, Claude
// Code, freebuff, opencode, Kilo Code, Cursor, VS Code, Codex, Gemini, Zed).
// Verifies: every supported protocol version negotiates, notifications are
// silent, tools/list works before/after initialized, extra clientInfo and
// logging/cancel notifications are tolerated, and errors stay JSON-RPC.
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const child = spawn(process.execPath, [path.join(here, 'mcp.js')], {
  env: { ...process.env, MESH_URL: 'http://127.0.0.1:5180' },
  stdio: ['pipe', 'pipe', 'inherit'],
});
const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
const pending = new Map();
let id = 0;
const notifications = [];
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.id === undefined) return notifications.push(msg);
  const wait = pending.get(msg.id);
  if (wait) { pending.delete(msg.id); wait(msg); }
});
function send(method, params, customId) {
  const rid = customId ?? ++id;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout ${method}`)), 15000);
    pending.set(rid, (msg) => { clearTimeout(timer); resolve(msg); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: rid, method, params })}\n`);
  });
}
const failures = [];
const check = (name, ok, detail='') => {
  if (ok) console.log(`ok   ${name}`);
  else { console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`); failures.push(name); }
};

try {
  for (const version of ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']) {
    const res = await send('initialize', {
      protocolVersion: version,
      capabilities: { roots: { listChanged: true }, sampling: {} },
      clientInfo: { name: `harness-${version}`, version: '1', extra: true },
    });
    check(`negotiates ${version}`, res.result?.protocolVersion === version, res.result?.protocolVersion);
    check(`tools advertised for ${version}`, Boolean(res.result?.capabilities?.tools));
  }
  // Some harnesses list tools before sending initialized.
  const early = await send('tools/list', {});
  check('tools/list works before initialized', Array.isArray(early.result?.tools) && early.result.tools.length >= 16);

  // Notification methods used by different clients must never get a response.
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } }) + '\n');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: {} }) + '\n');
  const logging = await send('logging/setLevel', { level: 'info' });
  check('logging/setLevel is accepted', logging.result !== undefined);

  const complete = await send('completion/complete', { ref: {}, argument: { name: 'x', value: 'y' } });
  check('completion/complete is accepted', Array.isArray(complete.result?.completion?.values));

  const bad = await send('tools/call', { name: 'mesh_run_event', arguments: { kind: 'nope' } });
  check('invalid enum returns a JSON-RPC error', bad.error?.code === -32602);

  await new Promise((r) => setTimeout(r, 200));
  check('notifications produced no response', notifications.length === 0, JSON.stringify(notifications));
} finally {
  child.stdin.end();
  child.kill();
}

if (failures.length) { console.error(`\n${failures.length} compatibility check(s) failed`); process.exit(1); }
console.log('\nMCP harness compatibility checks passed');
