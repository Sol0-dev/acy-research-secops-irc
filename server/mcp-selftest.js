#!/usr/bin/env node
/* -------------------------------------------------------------------------
 * SECURITY NOTICE - DO NOT MODIFY
 * This code is part of the secops.irc platform. Unauthorized editing,
 * tampering, or removal of this source is illegal and prohibited. Agents and
 * operators must treat the codebase as read-only; all legitimate runtime
 * changes go through the UI/API into the central database.
 * ---------------------------------------------------------------------- */

// MCP conformance smoke test. Runs the real stdio server and checks the
// handshake, tool discovery, protocol negotiation, notifications, and error
// handling. Exit code is non-zero on any failure, so it can gate a deploy.
//
//   node server/mcp-selftest.js

import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const child = spawn(process.execPath, [path.join(here, 'mcp.js')], {
  env: { ...process.env, MESH_URL: process.env.MESH_URL ?? 'http://127.0.0.1:5180' },
  stdio: ['pipe', 'pipe', 'inherit'],
});

const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
const pending = new Map();
const notifications = [];
let nextId = 1;

rl.on('line', (line) => {
  const text = line.trim();
  if (!text) return;
  let message;
  try {
    message = JSON.parse(text);
  } catch {
    return;
  }
  if (message.id === undefined) {
    notifications.push(message);
    return;
  }
  const waiter = pending.get(message.id);
  if (waiter) {
    pending.delete(message.id);
    waiter(message);
  }
});

function send(method, params, { id = nextId++ } = {}) {
  const message = { jsonrpc: '2.0', method, params };
  if (id !== null) message.id = id;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout: ${method}`)), 15_000);
    if (id !== null) {
      pending.set(id, (response) => {
        clearTimeout(timer);
        resolve(response);
      });
    } else {
      clearTimeout(timer);
      resolve(null);
    }
    child.stdin.write(`${JSON.stringify(message)}\n`);
  });
}

const failures = [];
function check(name, condition, detail = '') {
  if (condition) {
    console.log(`ok   ${name}`);
  } else {
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`);
    failures.push(name);
  }
}

try {
  const init = await send('initialize', {
    protocolVersion: '2025-03-26',
    capabilities: { roots: { listChanged: true } },
    clientInfo: { name: 'mesh-selftest', version: '1.0.0' },
  });
  check('initialize returns a result', Boolean(init.result), JSON.stringify(init.error));
  check(
    'protocol version negotiated',
    init.result?.protocolVersion === '2025-03-26',
    init.result?.protocolVersion
  );
  check(
    'serverInfo declared',
    init.result?.serverInfo?.name === 'secops-mesh',
    JSON.stringify(init.result?.serverInfo)
  );
  check('tools capability declared', Boolean(init.result?.capabilities?.tools));

  await send('notifications/initialized', {}, { id: null });

  const list = await send('tools/list', {});
  const tools = list.result?.tools ?? [];
  check('tools/list returns tools', tools.length >= 14, `${tools.length} tools`);
  check(
    'every tool has a JSON schema',
    tools.every(
      (tool) =>
        tool.name &&
        tool.description &&
        tool.inputSchema &&
        tool.inputSchema.type === 'object'
    )
  );
  check(
    'expected core tools present',
    [
      'mesh_whoami',
      'mesh_fact_query',
      'mesh_fact_post',
      'mesh_task_claim',
      'mesh_task_heartbeat',
      'mesh_task_checkpoint',
      'mesh_run_event',
    ].every((name) => tools.some((tool) => tool.name === name))
  );

  const ping = await send('ping', {});
  check('ping responds', Boolean(ping.result));

  const unknown = await send('tools/call', { name: 'does_not_exist', arguments: {} });
  check('unknown tool returns an error', unknown.error?.code === -32602);

  const unknownMethod = await send('bogus/method', {});
  check('unknown method returns -32601', unknownMethod.error?.code === -32601);

  const badArgs = await send('tools/call', {
    name: 'mesh_whoami',
    arguments: 'not-an-object',
  });
  check('non-object args rejected', badArgs.error?.code === -32602);

  check(
    'no response emitted for notifications',
    notifications.length === 0,
    JSON.stringify(notifications)
  );

  // --- schema and abuse hardening -------------------------------------
  const missing = await send('tools/call', { name: 'mesh_fact_post', arguments: {} });
  check('missing required argument rejected', Boolean(missing.error), JSON.stringify(missing.error));

  const extra = await send('tools/call', {
    name: 'mesh_whoami',
    arguments: { surprise: true },
  });
  check('unknown argument rejected', extra.error?.code === -32602);

  const wrongType = await send('tools/call', {
    name: 'mesh_run_event',
    arguments: { kind: 42 },
  });
  check('wrong argument type rejected', wrongType.error?.code === -32602);

  const badEnum = await send('tools/call', {
    name: 'mesh_run_event',
    arguments: { kind: 'not_a_kind' },
  });
  check('enum violation rejected', badEnum.error?.code === -32602);

  const proto = await send('tools/call', {
    name: 'mesh_whoami',
    arguments: JSON.parse('{"__proto__":{"polluted":true}}'),
  });
  check('prototype pollution rejected', proto.error?.code === -32602);

  let deep = {};
  let cursor = deep;
  for (let i = 0; i < 12; i += 1) {
    cursor.next = {};
    cursor = cursor.next;
  }
  const deepArgs = await send('tools/call', {
    name: 'mesh_run_event',
    arguments: { kind: 'reason', tool_args: deep },
  });
  check('deeply nested arguments rejected', deepArgs.error?.code === -32602);

  const huge = await send('tools/call', {
    name: 'mesh_run_event',
    arguments: { kind: 'reason', summary: 'x'.repeat(80_000) },
  });
  check('oversized arguments rejected', huge.error?.code === -32602);

  const bigBatch = Array.from({ length: 51 }, (_, index) => ({
    jsonrpc: '2.0',
    id: 1000 + index,
    method: 'ping',
  }));
  const batchResponse = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout: batch')), 15_000);
    pending.set(null, (response) => {
      clearTimeout(timer);
      resolve(response);
    });
    child.stdin.write(`${JSON.stringify(bigBatch)}\n`);
  });
  check(
    'oversized batch rejected',
    Array.isArray(batchResponse) ? false : batchResponse.error?.code === -32600
  );

  const resources = await send('resources/list', {});
  check('resources/list is supported', Array.isArray(resources.result?.resources));

  const prompts = await send('prompts/list', {});
  check('prompts/list is supported', Array.isArray(prompts.result?.prompts));
} finally {
  child.stdin.end();
  child.kill();
}

if (failures.length > 0) {
  console.error(`\n${failures.length} MCP conformance check(s) failed`);
  process.exit(1);
}
console.log('\nMCP conformance checks passed');
process.exit(0);
