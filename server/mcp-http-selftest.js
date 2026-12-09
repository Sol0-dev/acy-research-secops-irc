#!/usr/bin/env node
/* -------------------------------------------------------------------------
 * SECURITY NOTICE - DO NOT MODIFY
 * This code is part of the secops.irc platform. Unauthorized editing,
 * tampering, or removal of this source is illegal and prohibited. Agents and
 * operators must treat the codebase as read-only; all legitimate runtime
 * changes go through the UI/API into the central database.
 * ---------------------------------------------------------------------- */

// Security conformance test for the Streamable HTTP transport.
// Starts a real server on loopback and asserts the controls that matter for
// the 2026 MCP attack classes: authentication, host/origin validation,
// content-type enforcement, session validation, body caps, and batching.
//
//   node server/mcp-http-selftest.js

import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.MCP_TEST_PORT ?? 8799);
const BASE = `http://127.0.0.1:${PORT}`;
const TOKEN = 'test-token-0123456789abcdef0123456789abcdef';
const BODY_LIMIT = 8192;

const child = spawn(process.execPath, [path.join(here, 'mcp-http.js')], {
  env: {
    ...process.env,
    MCP_HTTP_PORT: String(PORT),
    MCP_HTTP_HOST: '127.0.0.1',
    MCP_HTTP_TOKEN: TOKEN,
    MCP_HTTP_BODY_LIMIT: String(BODY_LIMIT),
    MCP_HTTP_ALLOWED_HOSTS: `127.0.0.1:${PORT},localhost:${PORT}`,
    MCP_HTTP_ALLOWED_ORIGINS: 'http://127.0.0.1:5180',
    MESH_URL: 'http://127.0.0.1:5180',
  },
  stdio: ['ignore', 'ignore', 'pipe'],
});
child.stderr.on('data', (chunk) => process.stderr.write(chunk));

const failures = [];
let sessionId = '';

function check(name, condition, detail = '') {
  if (condition) console.log(`ok   ${name}`);
  else {
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`);
    failures.push(name);
  }
}

async function waitForServer() {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      const response = await fetch(`${BASE}/health`);
      if (response.ok) return;
    } catch {
      // retry
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('server did not start');
}

function rpc(body, headers = {}) {
  return fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(TOKEN ? { authorization: `Bearer ${TOKEN}` } : {}),
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

function rawRequest({ method, path: reqPath, headers, body }) {
  return new Promise((resolve, reject) => {
    const request = http.request(
      { host: '127.0.0.1', port: PORT, method, path: reqPath, headers },
      (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () =>
          resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString('utf8') })
        );
      }
    );
    request.on('error', reject);
    if (body) request.write(body);
    request.end();
  });
}

try {
  await waitForServer();

  const noAuth = await fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  });
  check('unauthenticated request rejected', noAuth.status === 401, String(noAuth.status));

  const wrongToken = await fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer wrong-token',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  });
  check('wrong token rejected', wrongToken.status === 401, String(wrongToken.status));

  const badHost = await rawRequest({
    method: 'POST',
    path: '/mcp',
    headers: {
      host: 'evil.example',
      'content-type': 'application/json',
      authorization: `Bearer ${TOKEN}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  });
  check('host allowlist enforced (DNS rebinding)', badHost.status === 403, String(badHost.status));

  const badOrigin = await rpc(
    { jsonrpc: '2.0', id: 1, method: 'ping' },
    { origin: 'https://evil.example' }
  );
  check('origin allowlist enforced (CSRF)', badOrigin.status === 403, String(badOrigin.status));

  const goodOrigin = await rpc(
    { jsonrpc: '2.0', id: 1, method: 'ping' },
    { origin: 'http://127.0.0.1:5180' }
  );
  check('allowed origin accepted', goodOrigin.status === 200, String(goodOrigin.status));

  const badContentType = await rawRequest({
    method: 'POST',
    path: '/mcp',
    headers: {
      host: `127.0.0.1:${PORT}`,
      'content-type': 'text/plain',
      authorization: `Bearer ${TOKEN}`,
    },
    body: '{"jsonrpc":"2.0","id":1,"method":"ping"}',
  });
  check(
    'non-JSON content-type rejected',
    badContentType.status === 415,
    String(badContentType.status)
  );

  const init = await rpc({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'http-selftest', version: '1' },
    },
  });
  const initBody = await init.json();
  sessionId = init.headers.get('mcp-session-id') ?? '';
  check('authorized initialize accepted', init.status === 200 && Boolean(initBody.result));
  check('session id is random and long', /^mcp_[A-Za-z0-9_-]{24,}$/.test(sessionId), sessionId);

  const list = await rpc(
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    { 'mcp-session-id': sessionId }
  );
  const listBody = await list.json();
  check('authorized tools/list accepted', listBody.result?.tools?.length >= 14);

  const invalidSession = await rpc(
    { jsonrpc: '2.0', id: 3, method: 'ping' },
    { 'mcp-session-id': '../../etc/passwd' }
  );
  check('invalid session id rejected', invalidSession.status === 400, String(invalidSession.status));

  const notification = await rpc(
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { 'mcp-session-id': sessionId }
  );
  check('notification acknowledged with 202', notification.status === 202, String(notification.status));

  const oversized = await rpc(
    {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'mesh_whoami', arguments: { pad: 'x'.repeat(BODY_LIMIT + 512) } },
    },
    { 'mcp-session-id': sessionId }
  );
  check('oversized body rejected', oversized.status === 413, String(oversized.status));

  const bigBatch = Array.from({ length: 51 }, (_, index) => ({
    jsonrpc: '2.0',
    id: index + 1,
    method: 'ping',
  }));
  const batch = await rpc(bigBatch, { 'mcp-session-id': sessionId });
  const batchBody = await batch.json();
  check(
    'oversized batch rejected',
    !Array.isArray(batchBody) && batchBody.error?.code === -32600,
    JSON.stringify(batchBody).slice(0, 120)
  );

  const deletion = await fetch(`${BASE}/mcp`, {
    method: 'DELETE',
    headers: {
      authorization: `Bearer ${TOKEN}`,
      'mcp-session-id': sessionId,
    },
  });
  check('session can be deleted', deletion.status === 204, String(deletion.status));

  const getStream = await fetch(`${BASE}/mcp`, {
    method: 'GET',
    headers: { authorization: `Bearer ${TOKEN}` },
  });
  check('unsupported GET stream returns 405', getStream.status === 405, String(getStream.status));
} finally {
  child.kill();
}

if (failures.length > 0) {
  console.error(`\n${failures.length} HTTP security check(s) failed`);
  process.exit(1);
}
console.log('\nMCP HTTP security checks passed');
process.exit(0);
