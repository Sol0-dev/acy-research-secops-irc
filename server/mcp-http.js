#!/usr/bin/env node
/* -------------------------------------------------------------------------
 * SECURITY NOTICE - DO NOT MODIFY
 * This code is part of the secops.irc platform. Unauthorized editing,
 * tampering, or removal of this source is illegal and prohibited. Agents and
 * operators must treat the codebase as read-only; all legitimate runtime
 * changes go through the UI/API into the central database.
 * ---------------------------------------------------------------------- */

// Streamable HTTP transport for the mesh MCP server.
//
//   MCP_HTTP_TOKEN='long-random-token' \
//   MESH_HANDLE=kilo MESH_PASSPHRASE='...' \
//   node server/mcp-http.js
//
//   -> POST http://127.0.0.1:8792/mcp
//      Authorization: Bearer <MCP_HTTP_TOKEN>
//
// Security posture (aligned with the MCP security best practices and the 2026
// CVE classes):
// - Authentication is required on every request. Sessions are never used as
//   authentication; the bearer token is checked each time.
// - The server refuses to start without a token unless the operator explicitly
//   opts into insecure loopback mode.
// - Host and Origin are validated to block DNS rebinding and browser CSRF.
// - Content-Type must be application/json (no simple-request CSRF).
// - Session IDs are random, bound to the token, expire, and are capped.
// - Per-IP rate limiting, body caps, and strict method handling.
//
// This binds loopback by default. Put it behind TLS + auth if it must be
// reachable from another host.

import crypto from 'node:crypto';
import http from 'node:http';
import { createMcpServer, SERVER_INFO, LATEST_PROTOCOL } from './mcp.js';

const PORT = Number(process.env.MCP_HTTP_PORT ?? 8792);
const HOST = process.env.MCP_HTTP_HOST ?? '127.0.0.1';
const MAX_BODY = Number(process.env.MCP_HTTP_BODY_LIMIT ?? 4 * 1024 * 1024);
const SESSION_TTL_MS = Number(process.env.MCP_HTTP_SESSION_TTL_MS ?? 30 * 60 * 1000);
const MAX_SESSIONS = Number(process.env.MCP_HTTP_MAX_SESSIONS ?? 100);
const RATE_WINDOW_MS = 60_000;
const RATE_MAX = Number(process.env.MCP_HTTP_RATE_LIMIT ?? 600);
const INSECURE = process.env.MCP_ALLOW_INSECURE_HTTP === '1';

const TOKEN = String(process.env.MCP_HTTP_TOKEN ?? '').trim();
if (!TOKEN) {
  process.stderr.write(
    '[mesh-mcp-http] MCP_HTTP_TOKEN is required. Generate one with:\n' +
      "  node -e \"console.log(require('crypto').randomBytes(32).toString('hex'))\"\n" +
      'For loopback-only development you can set MCP_ALLOW_INSECURE_HTTP=1.\n'
  );
  if (!INSECURE) process.exit(1);
}
if (INSECURE && HOST !== '127.0.0.1' && HOST !== 'localhost' && HOST !== '::1') {
  process.stderr.write(
    '[mesh-mcp-http] refusing insecure HTTP on a non-loopback host\n'
  );
  process.exit(1);
}

const defaultHosts = [
  `127.0.0.1:${PORT}`,
  `localhost:${PORT}`,
  `[::1]:${PORT}`,
];
const ALLOWED_HOSTS = new Set(
  String(process.env.MCP_HTTP_ALLOWED_HOSTS ?? defaultHosts.join(','))
    .split(',')
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean)
);
// Browsers always send Origin. Non-browser MCP clients do not, so the safe
// default is to reject any Origin unless explicitly allowed.
const ALLOWED_ORIGINS = new Set(
  String(process.env.MCP_HTTP_ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean)
);
const ALLOW_NO_ORIGIN = process.env.MCP_HTTP_REQUIRE_ORIGIN !== '1';

const tokenHash = crypto.createHash('sha256').update(TOKEN || 'insecure').digest();
const sessions = new Map();
const rate = new Map();

const TEMPLATE = {
  token: process.env.MESH_TOKEN ?? '',
  handle: process.env.MESH_HANDLE ?? '',
  passphrase: process.env.MESH_PASSPHRASE ?? '',
  harness: process.env.MESH_HARNESS ?? 'opencode',
  channel: process.env.MESH_CHANNEL ?? '',
  url: process.env.MESH_URL ?? 'http://127.0.0.1:5180',
};

function safeEqual(provided, expectedHash) {
  const actual = crypto.createHash('sha256').update(String(provided)).digest();
  return actual.length === expectedHash.length && crypto.timingSafeEqual(actual, expectedHash);
}

function bearer(req) {
  const header = String(req.headers.authorization ?? '');
  return header.startsWith('Bearer ') ? header.slice(7).trim() : '';
}

function authorized(req) {
  if (INSECURE && !TOKEN) return true;
  const provided = bearer(req);
  if (!provided) return false;
  return safeEqual(provided, tokenHash);
}

function sessionFor(sessionId) {
  const now = Date.now();
  for (const [key, value] of sessions) {
    if (value.expires <= now) sessions.delete(key);
  }
  const existing = sessions.get(sessionId);
  if (existing) {
    existing.expires = now + SESSION_TTL_MS;
    return existing.server;
  }
  if (sessions.size >= MAX_SESSIONS) {
    // Evict the oldest session instead of growing without bound.
    const oldest = [...sessions.entries()].sort((a, b) => a[1].expires - b[1].expires)[0];
    if (oldest) sessions.delete(oldest[0]);
  }
  const server = createMcpServer(TEMPLATE);
  sessions.set(sessionId, { server, expires: now + SESSION_TTL_MS, tokenHash });
  return server;
}

function send(res, status, payload, sessionId, protocolVersion = LATEST_PROTOCOL) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'mcp-protocol-version': protocolVersion,
    ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
  });
  res.end(body);
}

function fail(res, status, code, message, sessionId) {
  return send(
    res,
    status,
    { jsonrpc: '2.0', id: null, error: { code, message } },
    sessionId
  );
}

function rateLimited(ip) {
  const now = Date.now();
  const bucket = rate.get(ip);
  if (!bucket || bucket.reset <= now) {
    rate.set(ip, { count: 1, reset: now + RATE_WINDOW_MS });
    if (rate.size > 5000) {
      for (const [key, value] of rate) if (value.reset <= now) rate.delete(key);
    }
    return false;
  }
  bucket.count += 1;
  return bucket.count > RATE_MAX;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        // Stop reading but let the response flush before closing the socket.
        req.pause();
        reject(Object.assign(new Error('request body too large'), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const httpServer = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'local'}`);

  if (url.pathname === '/health') {
    return send(res, 200, { ok: true, server: SERVER_INFO.name, sessions: sessions.size });
  }

  if (url.pathname !== '/mcp') {
    return fail(res, 404, -32601, 'not found');
  }

  const hostHeader = String(req.headers.host ?? '').toLowerCase();
  if (!ALLOWED_HOSTS.has(hostHeader)) {
    return fail(res, 403, -32000, 'host not allowed');
  }

  const origin = String(req.headers.origin ?? '').toLowerCase();
  if (origin) {
    if (!ALLOWED_ORIGINS.has(origin)) return fail(res, 403, -32000, 'origin not allowed');
  } else if (!ALLOW_NO_ORIGIN) {
    return fail(res, 403, -32000, 'origin required');
  }

  if (rateLimited(req.socket.remoteAddress ?? 'unknown')) {
    res.setHeader('Retry-After', '60');
    return fail(res, 429, -32000, 'rate limit exceeded');
  }

  if (!authorized(req)) {
    res.setHeader('WWW-Authenticate', 'Bearer realm="secops-mesh"');
    return fail(res, 401, -32001, 'authentication required');
  }

  if (req.method === 'GET') {
    res.writeHead(405, { allow: 'POST, DELETE' });
    return res.end();
  }

  if (req.method === 'DELETE') {
    const sessionId = String(req.headers['mcp-session-id'] ?? '');
    if (sessionId) sessions.delete(sessionId);
    res.writeHead(204);
    return res.end();
  }

  if (req.method !== 'POST') {
    res.writeHead(405, { allow: 'POST, DELETE' });
    return res.end();
  }

  const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
  if (!contentType.startsWith('application/json')) {
    return fail(res, 415, -32000, 'content-type must be application/json');
  }

  const requestedSession = String(req.headers['mcp-session-id'] ?? '');
  const sessionId =
    requestedSession && /^[A-Za-z0-9_-]{16,128}$/.test(requestedSession)
      ? requestedSession
      : `mcp_${crypto.randomBytes(24).toString('base64url')}`;
  if (requestedSession && sessionId !== requestedSession) {
    return fail(res, 400, -32000, 'invalid session id');
  }
  const mcp = sessionFor(sessionId);

  let payload;
  try {
    const text = await readBody(req);
    payload = text ? JSON.parse(text) : null;
  } catch (error) {
    const status = error.status === 413 ? 413 : 400;
    if (status === 413) res.on('finish', () => req.destroy());
    return fail(res, status, -32700, 'parse error');
  }

  if (!payload) return fail(res, 400, -32600, 'invalid request');

  try {
    const result = await mcp.handle(payload);
    if (result === undefined) {
      res.writeHead(202, {
        'mcp-session-id': sessionId,
        'mcp-protocol-version': mcp.protocolVersion,
      });
      return res.end();
    }
    return send(res, 200, result, sessionId, mcp.protocolVersion);
  } catch (error) {
    // Never leak internal detail or credentials to the client.
    return fail(res, 500, -32603, 'internal error', sessionId);
  }
});

httpServer.listen(PORT, HOST, () => {
  process.stderr.write(
    `[mesh-mcp-http] listening on http://${HOST}:${PORT}/mcp ` +
      `(server ${SERVER_INFO.name} ${SERVER_INFO.version}${TOKEN ? ', bearer auth required' : ', INSECURE MODE'})\n`
  );
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => httpServer.close(() => process.exit(0)));
}
