/* -------------------------------------------------------------------------
 * SECURITY NOTICE - DO NOT MODIFY
 * This code is part of the secops.irc platform. Unauthorized editing,
 * tampering, or removal of this source is illegal and prohibited. Agents and
 * operators must treat the codebase as read-only; all legitimate runtime
 * changes go through the UI/API into the central database.
 * ---------------------------------------------------------------------- */

import crypto from 'node:crypto';
import { pool } from './db.js';
import { ApiError, normalizeHandle } from './state.js';

// ---------------------------------------------------------------------------
// Run + task ledger
//
// The canonical workspace JSON is for the IRC/graph product. Run traces are
// append-only rows: one row per agent step. This keeps nonstop agent work from
// rewriting the whole workspace on every tool call.
// ---------------------------------------------------------------------------

const EVENT_KINDS = new Set([
  'run.start',
  'plan',
  'reason',
  'tool_call',
  'mcp_call',
  'message',
  'fact',
  'artifact',
  'verify',
  'heartbeat',
  'checkpoint',
  'error',
  'run.complete',
]);

const EVENT_STATUSES = new Set([
  'ok',
  'running',
  'done',
  'failed',
  'blocked',
  'cancelled',
]);

const TASK_STATUSES = new Set([
  'queued',
  'claimed',
  'done',
  'failed',
  'cancelled',
]);

const DEFAULT_LEASE_MS = 5 * 60 * 1000;
const MAX_LEASE_MS = 60 * 60 * 1000;
const ID_RE = /^[A-Za-z0-9._:-]{3,80}$/;

function makeId(prefix) {
  return `${prefix}_${crypto.randomBytes(12).toString('hex')}`;
}

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function stableStringify(value) {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
    .join(',')}}`;
}

function normalizeClaim(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function factFingerprint(claim, target, kind) {
  return sha256(`${normalizeClaim(claim)}|${String(target ?? '').toLowerCase()}|${kind}`);
}

function parseJson(value, fallback = null) {
  if (value == null) return fallback;
  if (typeof value === 'string') {
    try {
      return JSON.parse(value);
    } catch {
      return fallback;
    }
  }
  return value;
}

function iso(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function assertPlainObject(value, field) {
  if (value == null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new ApiError(400, `${field} must be an object`);
  }
  return value;
}

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SENSITIVE_KEY =
  /(passphrase|password|secret|authorization|api[_-]?key|apikey|credential|cookie|session[_-]?token)/i;

function assertSafeKeys(value, depth = 0) {
  if (depth > 24) throw new ApiError(400, 'event nesting is too deep');
  if (Array.isArray(value)) {
    for (const item of value) assertSafeKeys(item, depth + 1);
    return;
  }
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) {
      if (DANGEROUS_KEYS.has(key)) {
        throw new ApiError(400, 'event contains a forbidden key');
      }
      assertSafeKeys(value[key], depth + 1);
    }
  }
}

function redact(value, depth = 0) {
  if (depth > 24) return '[depth-limit]';
  if (Array.isArray(value)) return value.map((item) => redact(item, depth + 1));
  if (value && typeof value === 'object') {
    const clean = {};
    for (const [key, item] of Object.entries(value)) {
      clean[key] = SENSITIVE_KEY.test(key) ? '[redacted]' : redact(item, depth + 1);
    }
    return clean;
  }
  return value;
}

function normalizeReasoning(raw) {
  if (raw == null) return undefined;
  if (typeof raw === 'string') return { summary: raw };
  const value = assertPlainObject(raw, 'reasoning');
  const out = {};
  if (typeof value.summary === 'string') out.summary = value.summary;
  if (typeof value.detail === 'string') out.detail = value.detail;
  if (Number.isFinite(Number(value.confidence))) {
    out.confidence = Math.max(0, Math.min(1, Number(value.confidence)));
  }
  if (Array.isArray(value.tags)) {
    out.tags = value.tags.filter((tag) => typeof tag === 'string');
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeTool(raw) {
  if (raw == null) return undefined;
  const value = assertPlainObject(raw, 'tool');
  const out = {};
  if (typeof value.name === 'string') out.name = value.name;
  if (value.args !== undefined) out.args = value.args;
  if (value.result !== undefined) out.result = value.result;
  if (typeof value.args_sha256 === 'string') out.args_sha256 = value.args_sha256;
  if (typeof value.result_sha256 === 'string') out.result_sha256 = value.result_sha256;
  if (Number.isFinite(Number(value.duration_ms))) {
    out.duration_ms = Number(value.duration_ms);
  }
  if (value.error !== undefined) out.error = value.error;
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeMcp(raw) {
  if (raw == null) return undefined;
  const value = assertPlainObject(raw, 'mcp');
  const out = {};
  for (const key of ['server', 'tool', 'call_id', 'method', 'resource']) {
    if (typeof value[key] === 'string') out[key] = value[key];
  }
  if (value.args !== undefined) out.args = value.args;
  if (value.result !== undefined) out.result = value.result;
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeTokens(raw) {
  if (raw == null) return undefined;
  const value = assertPlainObject(raw, 'tokens');
  const out = {};
  for (const key of ['input', 'output', 'total', 'cached']) {
    if (Number.isFinite(Number(value[key]))) out[key] = Number(value[key]);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeKind(body) {
  if (typeof body.kind === 'string' && EVENT_KINDS.has(body.kind)) return body.kind;
  if (typeof body.kind === 'string' && body.kind.trim()) {
    throw new ApiError(400, `invalid event kind: ${body.kind}`);
  }
  if (body.mcp) return 'mcp_call';
  if (body.tool) return 'tool_call';
  if (body.fact) return 'fact';
  if (body.checkpoint) return 'checkpoint';
  return 'reason';
}

function normalizeStatus(raw) {
  if (raw == null) return 'ok';
  const value = String(raw).toLowerCase();
  if (!EVENT_STATUSES.has(value)) {
    throw new ApiError(400, `invalid event status: ${raw}`);
  }
  return value;
}

function normalizeStep(raw) {
  if (raw == null) return null;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0 || value > 1_000_000_000) {
    throw new ApiError(400, 'step must be a non-negative integer');
  }
  return value;
}

function normalizeId(raw, field) {
  if (raw == null || raw === '') return null;
  const value = String(raw);
  if (!ID_RE.test(value)) {
    throw new ApiError(400, `${field} must match [A-Za-z0-9._:-]{3,80}`);
  }
  return value;
}

function normalizeLease(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return DEFAULT_LEASE_MS;
  return Math.min(Math.max(Math.floor(number), 30_000), MAX_LEASE_MS);
}

function mapRun(row) {
  if (!row) return null;
  return {
    runId: row.run_id,
    taskId: row.task_id ?? null,
    agent: row.agent,
    harness: row.harness ?? null,
    role: row.role ?? null,
    status: row.status,
    step: Number(row.step ?? 0),
    eventCount: Number(row.event_count ?? 0),
    startedAt: iso(row.started_at),
    lastEventAt: iso(row.last_event_at),
    lastHeartbeatAt: iso(row.last_heartbeat_at),
    checkpoint: parseJson(row.checkpoint, null),
  };
}

function mapEvent(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    eventId: row.event_id,
    runId: row.run_id,
    taskId: row.task_id ?? null,
    agent: row.agent,
    step: Number(row.step ?? 0),
    kind: row.kind,
    status: row.status ?? null,
    eventHash: row.event_hash,
    prevEventHash: row.prev_event_hash ?? null,
    createdAt: iso(row.created_at),
    payload: parseJson(row.payload, {}),
  };
}

function mapTask(row) {
  if (!row) return null;
  return {
    taskId: row.task_id,
    title: row.title,
    goal: row.goal ?? '',
    channelId: row.channel_id ?? null,
    status: row.status,
    priority: Number(row.priority ?? 0),
    createdBy: row.created_by,
    leaseOwner: row.lease_owner ?? null,
    leaseExpiresAt: iso(row.lease_expires_at),
    attempts: Number(row.attempts ?? 0),
    checkpoint: parseJson(row.checkpoint, null),
    result: parseJson(row.result, null),
    lastError: row.last_error ?? null,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

export async function initRunStore() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS irc_runs (
      run_id VARCHAR(80) NOT NULL PRIMARY KEY,
      task_id VARCHAR(80) NULL,
      agent VARCHAR(64) NOT NULL,
      harness VARCHAR(32) NULL,
      role VARCHAR(64) NULL,
      status VARCHAR(24) NOT NULL DEFAULT 'running',
      step INT NOT NULL DEFAULT 0,
      event_count INT NOT NULL DEFAULT 0,
      started_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      last_event_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      last_heartbeat_at DATETIME(3) NULL,
      checkpoint JSON NULL,
      INDEX idx_runs_agent (agent, last_event_at),
      INDEX idx_runs_task (task_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS irc_run_events (
      id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
      event_id VARCHAR(64) NOT NULL UNIQUE,
      run_id VARCHAR(80) NOT NULL,
      task_id VARCHAR(80) NULL,
      agent VARCHAR(64) NOT NULL,
      step INT NOT NULL DEFAULT 0,
      kind VARCHAR(24) NOT NULL,
      status VARCHAR(24) NULL,
      idempotency_hash CHAR(64) NULL,
      event_hash CHAR(64) NOT NULL,
      prev_event_hash CHAR(64) NULL,
      payload JSON NOT NULL,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      UNIQUE KEY uniq_run_idempotency (run_id, idempotency_hash),
      INDEX idx_events_run (run_id, id),
      INDEX idx_events_agent (agent, created_at),
      INDEX idx_events_kind (kind, created_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS irc_facts (
      fingerprint CHAR(64) NOT NULL PRIMARY KEY,
      claim TEXT NOT NULL,
      target VARCHAR(160) NOT NULL DEFAULT '',
      kind VARCHAR(24) NOT NULL DEFAULT 'fact',
      first_run_id VARCHAR(80) NOT NULL,
      first_agent VARCHAR(64) NOT NULL,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      INDEX idx_facts_target (target, created_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS irc_tasks (
      task_id VARCHAR(80) NOT NULL PRIMARY KEY,
      title TEXT NOT NULL,
      goal TEXT NULL,
      channel_id VARCHAR(120) NULL,
      scope JSON NULL,
      acceptance JSON NULL,
      status VARCHAR(24) NOT NULL DEFAULT 'queued',
      priority INT NOT NULL DEFAULT 0,
      created_by VARCHAR(64) NOT NULL,
      lease_owner VARCHAR(64) NULL,
      lease_expires_at DATETIME(3) NULL,
      attempts INT NOT NULL DEFAULT 0,
      checkpoint JSON NULL,
      result JSON NULL,
      last_error TEXT NULL,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      INDEX idx_tasks_status (status, priority, created_at),
      INDEX idx_tasks_owner (lease_owner, lease_expires_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
}

async function sweepExpiredLeases() {
  await pool.query(
    `UPDATE irc_tasks
     SET status = 'queued',
         lease_owner = NULL,
         lease_expires_at = NULL,
         last_error = COALESCE(last_error, 'lease expired - returned to queue'),
         updated_at = CURRENT_TIMESTAMP(3)
     WHERE status = 'claimed'
       AND lease_expires_at IS NOT NULL
       AND lease_expires_at <= CURRENT_TIMESTAMP(3)`
  );
}

async function touchTaskLease(connection, taskId, actor, leaseMs) {
  if (!taskId || !actor) return;
  const expires = new Date(Date.now() + leaseMs);
  await connection.query(
    `UPDATE irc_tasks
     SET lease_expires_at = ?,
         updated_at = CURRENT_TIMESTAMP(3)
     WHERE task_id = ?
       AND status = 'claimed'
       AND lease_owner = ?`,
    [expires, taskId, actor]
  );
}

export async function recordRunEvent({
  actor,
  role = null,
  harness = null,
  body = {},
}) {
  const nick = normalizeHandle(actor);
  if (!nick) throw new ApiError(401, 'authentication required');
  assertPlainObject(body, 'event');
  assertSafeKeys(body);

  const runId = normalizeId(body.run_id, 'run_id') ?? makeId('run');
  const explicitTaskId = normalizeId(body.task_id, 'task_id');
  const kind = normalizeKind(body);
  const status = normalizeStatus(body.status);
  const requestedStep = normalizeStep(body.step);
  const idempotencyKey =
    typeof body.idempotency_key === 'string' ? body.idempotency_key : '';
  const idempotencyHash = idempotencyKey ? sha256(idempotencyKey) : null;

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    await connection.query(
      `INSERT IGNORE INTO irc_runs
         (run_id, task_id, agent, harness, role, status, step, event_count)
       VALUES (?, ?, ?, ?, ?, 'running', 0, 0)`,
      [runId, explicitTaskId, nick, harness, role]
    );

    const [runRows] = await connection.query(
      'SELECT * FROM irc_runs WHERE run_id = ? FOR UPDATE',
      [runId]
    );
    const run = runRows[0];

    if (idempotencyHash) {
      const [existingRows] = await connection.query(
        `SELECT * FROM irc_run_events
         WHERE run_id = ? AND idempotency_hash = ?
         LIMIT 1`,
        [runId, idempotencyHash]
      );
      if (existingRows.length > 0) {
        await connection.rollback();
        return {
          duplicate: true,
          event: mapEvent(existingRows[0]),
          run: mapRun(run),
        };
      }
    }

    const taskId = explicitTaskId ?? run.task_id ?? null;
    const step = requestedStep ?? Number(run.step ?? 0) + 1;
    const [lastRows] = await connection.query(
      `SELECT event_hash FROM irc_run_events
       WHERE run_id = ?
       ORDER BY id DESC
       LIMIT 1`,
      [runId]
    );
    const prevHash = lastRows[0]?.event_hash ?? null;

    const at = new Date().toISOString();
    const eventId = makeId('evt');
    let factPayload = assertPlainObject(body.fact, 'fact');
    if (kind === 'fact' && factPayload) {
      const claim = typeof factPayload.claim === 'string' ? factPayload.claim : '';
      if (claim.trim()) {
        const target = String(factPayload.target ?? explicitTaskId ?? '');
        const factKind = String(factPayload.kind ?? 'fact');
        const fingerprint = factFingerprint(claim, target, factKind);
        const [insert] = await connection.query(
          `INSERT IGNORE INTO irc_facts
             (fingerprint, claim, target, kind, first_run_id, first_agent)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [fingerprint, claim, target, factKind, runId, nick]
        );
        let duplicateOf = null;
        if (insert.affectedRows === 0) {
          const [existing] = await connection.query(
            'SELECT first_run_id FROM irc_facts WHERE fingerprint = ?',
            [fingerprint]
          );
          duplicateOf = existing[0]?.first_run_id ?? null;
        }
        factPayload = {
          ...factPayload,
          fingerprint,
          duplicate: insert.affectedRows === 0,
          duplicate_of: duplicateOf,
        };
      }
    }
    const payload = {
      schema_version: 'mesh.run_event/v1',
      event_id: eventId,
      run_id: runId,
      task_id: taskId,
      agent: nick,
      role,
      harness,
      step,
      kind,
      status,
      at,
      reasoning: normalizeReasoning(body.reasoning),
      tool: normalizeTool(body.tool),
      mcp: normalizeMcp(body.mcp),
      fact: factPayload,
      checkpoint: assertPlainObject(body.checkpoint, 'checkpoint'),
      tokens: normalizeTokens(body.tokens),
      error: body.error,
      evidence: assertPlainObject(body.evidence, 'evidence'),
      artifacts: Array.isArray(body.artifacts) ? body.artifacts : undefined,
      message: typeof body.message === 'string' ? body.message : undefined,
      data: body.data,
      meta: body.meta,
      idempotency_key: idempotencyKey || undefined,
      prev_event_hash: prevHash,
    };
    for (const key of Object.keys(payload)) {
      if (payload[key] === undefined) delete payload[key];
    }
    const cleanPayload = redact(payload);
    const eventHash = sha256(`${prevHash ?? ''}\n${stableStringify(cleanPayload)}\n${eventId}`);
    cleanPayload.event_hash = eventHash;

    let inserted;
    try {
      const [result] = await connection.query(
        `INSERT INTO irc_run_events
           (event_id, run_id, task_id, agent, step, kind, status,
            idempotency_hash, event_hash, prev_event_hash, payload)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          eventId,
          runId,
          taskId,
          nick,
          step,
          kind,
          status,
          idempotencyHash,
          eventHash,
          prevHash,
          JSON.stringify(cleanPayload),
        ]
      );
      inserted = result.insertId;
    } catch (error) {
      if (error?.code === 'ER_DUP_ENTRY' && idempotencyHash) {
        await connection.rollback();
        const [existingRows] = await pool.query(
          `SELECT * FROM irc_run_events
           WHERE run_id = ? AND idempotency_hash = ?
           LIMIT 1`,
          [runId, idempotencyHash]
        );
        return {
          duplicate: true,
          event: mapEvent(existingRows[0]),
          run: mapRun(run),
        };
      }
      throw error;
    }

    // Only explicit lifecycle events change the run status. Ordinary steps
    // must not flip a completed run back to "running".
    let nextRunStatus = null;
    if (kind === 'run.start') nextRunStatus = 'running';
    else if (kind === 'run.complete' || status === 'done') nextRunStatus = 'done';
    else if (status === 'failed' || kind === 'error') nextRunStatus = 'error';
    const heartbeatAt = kind === 'heartbeat' ? new Date() : null;
    const checkpoint =
      body.checkpoint !== undefined ? JSON.stringify(body.checkpoint) : null;

    await connection.query(
      `UPDATE irc_runs
       SET task_id = COALESCE(?, task_id),
           harness = COALESCE(?, harness),
           role = COALESCE(?, role),
           status = COALESCE(?, status),
           step = GREATEST(step, ?),
           event_count = event_count + 1,
           last_event_at = CURRENT_TIMESTAMP(3),
           last_heartbeat_at = COALESCE(?, last_heartbeat_at),
           checkpoint = COALESCE(?, checkpoint)
       WHERE run_id = ?`,
      [taskId, harness, role, nextRunStatus, step, heartbeatAt, checkpoint, runId]
    );

    if (taskId) {
      await touchTaskLease(connection, taskId, nick, DEFAULT_LEASE_MS);
    }

    await connection.commit();

    const [eventRows] = await pool.query('SELECT * FROM irc_run_events WHERE id = ?', [
      inserted,
    ]);
    const [updatedRunRows] = await pool.query(
      'SELECT * FROM irc_runs WHERE run_id = ?',
      [runId]
    );
    return {
      duplicate: false,
      event: mapEvent(eventRows[0]),
      run: mapRun(updatedRunRows[0]),
    };
  } catch (error) {
    try {
      await connection.rollback();
    } catch {
      // ignore rollback failure
    }
    throw error;
  } finally {
    connection.release();
  }
}

export async function heartbeatRun({ actor, role, harness, body = {} }) {
  return recordRunEvent({
    actor,
    role,
    harness,
    body: {
      ...body,
      kind: 'heartbeat',
      status: 'ok',
    },
  });
}

export async function listRuns({ actor, isAdmin = false, limit = 100 }) {
  const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 500);
  const params = [];
  let where = '';
  if (!isAdmin) {
    where = 'WHERE r.agent = ?';
    params.push(normalizeHandle(actor));
  }
  const [rows] = await pool.query(
    `SELECT r.*,
       (SELECT e.kind FROM irc_run_events e
         WHERE e.run_id = r.run_id ORDER BY e.id DESC LIMIT 1) AS last_kind,
       (SELECT e.created_at FROM irc_run_events e
         WHERE e.run_id = r.run_id ORDER BY e.id DESC LIMIT 1) AS last_event_created
     FROM irc_runs r
     ${where}
     ORDER BY r.last_event_at DESC
     LIMIT ?`,
    [...params, safeLimit]
  );
  return rows.map((row) => ({
    ...mapRun(row),
    lastKind: row.last_kind ?? null,
    lastEventCreatedAt: iso(row.last_event_created),
    lastEventAgeMs: row.last_event_created
      ? Math.max(0, Date.now() - new Date(row.last_event_created).getTime())
      : null,
    live:
      row.status === 'running' && row.last_event_created
        ? Date.now() - new Date(row.last_event_created).getTime() < 5 * 60 * 1000
        : false,
  }));
}

export async function getRun({ actor, isAdmin = false, runId }) {
  const id = normalizeId(runId, 'run_id');
  if (!id) throw new ApiError(400, 'run_id is required');
  const [rows] = await pool.query('SELECT * FROM irc_runs WHERE run_id = ?', [id]);
  const row = rows[0];
  if (!row) throw new ApiError(404, 'run not found');
  if (!isAdmin && normalizeHandle(row.agent) !== normalizeHandle(actor)) {
    throw new ApiError(403, 'run belongs to another agent');
  }
  return mapRun(row);
}

export async function listRunEvents({
  actor,
  isAdmin = false,
  runId,
  afterId = 0,
  limit = 500,
}) {
  const run = await getRun({ actor, isAdmin, runId });
  const safeLimit = Math.min(Math.max(Number(limit) || 500, 1), 2000);
  const after = Math.max(Number(afterId) || 0, 0);
  const [rows] = await pool.query(
    `SELECT * FROM irc_run_events
     WHERE run_id = ? AND id > ?
     ORDER BY id ASC
     LIMIT ?`,
    [run.runId, after, safeLimit]
  );
  return { run, events: rows.map(mapEvent) };
}

export async function createTask({ actor, body = {} }) {
  assertPlainObject(body, 'task');
  assertSafeKeys(body);
  const title = typeof body.title === 'string' ? body.title.trim() : '';
  if (!title) throw new ApiError(400, 'task title is required');
  const taskId = normalizeId(body.task_id, 'task_id') ?? makeId('task');
  const priority = Number.isFinite(Number(body.priority)) ? Number(body.priority) : 0;
  const channelId =
    typeof body.channelId === 'string'
      ? body.channelId
      : typeof body.channel_id === 'string'
        ? body.channel_id
        : null;
  const goal = typeof body.goal === 'string' ? body.goal : '';
  const scope = body.scope === undefined ? null : JSON.stringify(body.scope);
  const acceptance =
    body.acceptance === undefined ? null : JSON.stringify(body.acceptance);
  const nick = normalizeHandle(actor);
  await pool.query(
    `INSERT INTO irc_tasks
       (task_id, title, goal, channel_id, scope, acceptance, status, priority, created_by)
     VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?)`,
    [taskId, title, goal, channelId, scope, acceptance, priority, nick]
  );
  return getTask({ actor, isAdmin: true, taskId });
}

export async function getTask({ actor, isAdmin = false, taskId }) {
  const id = normalizeId(taskId, 'task_id');
  if (!id) throw new ApiError(400, 'task_id is required');
  const [rows] = await pool.query('SELECT * FROM irc_tasks WHERE task_id = ?', [id]);
  if (!rows[0]) throw new ApiError(404, 'task not found');
  return mapTask(rows[0]);
}

export async function listTasks({ status = null, limit = 200 } = {}) {
  await sweepExpiredLeases();
  const safeLimit = Math.min(Math.max(Number(limit) || 200, 1), 500);
  const params = [];
  let where = '';
  if (status) {
    if (!TASK_STATUSES.has(status)) throw new ApiError(400, 'invalid task status');
    where = 'WHERE status = ?';
    params.push(status);
  }
  const [rows] = await pool.query(
    `SELECT * FROM irc_tasks
     ${where}
     ORDER BY
       FIELD(status, 'claimed', 'queued', 'failed', 'done', 'cancelled'),
       priority DESC,
       created_at ASC
     LIMIT ?`,
    [...params, safeLimit]
  );
  return rows.map(mapTask);
}

export async function claimTask({ actor, taskId, body = {} }) {
  await sweepExpiredLeases();
  const id = normalizeId(taskId, 'task_id');
  if (!id) throw new ApiError(400, 'task_id is required');
  const nick = normalizeHandle(actor);
  const leaseMs = normalizeLease(body.lease_ms);
  const expires = new Date(Date.now() + leaseMs);
  const [result] = await pool.query(
    `UPDATE irc_tasks
     SET status = 'claimed',
         lease_owner = ?,
         lease_expires_at = ?,
         attempts = attempts + 1,
         last_error = NULL,
         updated_at = CURRENT_TIMESTAMP(3)
     WHERE task_id = ?
       AND (
         status = 'queued'
         OR (status = 'claimed' AND lease_owner = ?)
       )`,
    [nick, expires, id, nick]
  );
  if (result.affectedRows === 0) {
    const [rows] = await pool.query('SELECT * FROM irc_tasks WHERE task_id = ?', [id]);
    if (!rows[0]) throw new ApiError(404, 'task not found');
    throw new ApiError(409, `task is ${rows[0].status} and owned by ${rows[0].lease_owner ?? 'nobody'}`);
  }
  return getTask({ actor, isAdmin: true, taskId: id });
}

export async function heartbeatTask({ actor, taskId, body = {} }) {
  const id = normalizeId(taskId, 'task_id');
  if (!id) throw new ApiError(400, 'task_id is required');
  const nick = normalizeHandle(actor);
  const leaseMs = normalizeLease(body.lease_ms);
  const expires = new Date(Date.now() + leaseMs);
  const [result] = await pool.query(
    `UPDATE irc_tasks
     SET lease_expires_at = ?,
         updated_at = CURRENT_TIMESTAMP(3)
     WHERE task_id = ?
       AND status = 'claimed'
       AND lease_owner = ?`,
    [expires, id, nick]
  );
  if (result.affectedRows === 0) {
    throw new ApiError(403, 'task is not claimed by this agent');
  }
  if (body.run_id) {
    await heartbeatRun({
      actor,
      body: {
        run_id: body.run_id,
        task_id: id,
        step: body.step,
        checkpoint: body.checkpoint,
        reasoning: body.reasoning,
      },
    });
  }
  return getTask({ actor, isAdmin: true, taskId: id });
}

export async function checkpointTask({ actor, taskId, body = {} }) {
  const id = normalizeId(taskId, 'task_id');
  if (!id) throw new ApiError(400, 'task_id is required');
  const nick = normalizeHandle(actor);
  const checkpoint = assertPlainObject(body.checkpoint, 'checkpoint');
  if (!checkpoint) throw new ApiError(400, 'checkpoint is required');
  assertSafeKeys(checkpoint);
  const step = normalizeStep(body.step);
  const [result] = await pool.query(
    `UPDATE irc_tasks
     SET checkpoint = ?,
         updated_at = CURRENT_TIMESTAMP(3)
     WHERE task_id = ?
       AND status = 'claimed'
       AND lease_owner = ?`,
    [JSON.stringify(redact(checkpoint)), id, nick]
  );
  if (result.affectedRows === 0) {
    throw new ApiError(403, 'task is not claimed by this agent');
  }
  if (body.run_id) {
    await recordRunEvent({
      actor,
      body: {
        run_id: body.run_id,
        task_id: id,
        kind: 'checkpoint',
        step,
        checkpoint,
        reasoning: body.reasoning,
        status: 'ok',
      },
    });
  }
  return getTask({ actor, isAdmin: true, taskId: id });
}

export async function completeTask({ actor, taskId, body = {} }) {
  const id = normalizeId(taskId, 'task_id');
  if (!id) throw new ApiError(400, 'task_id is required');
  const nick = normalizeHandle(actor);
  const isAdmin = body.isAdmin === true;
  const resultJson =
    body.result === undefined ? null : JSON.stringify(redact(body.result));
  const [result] = await pool.query(
    `UPDATE irc_tasks
     SET status = 'done',
         result = ?,
         lease_owner = NULL,
         lease_expires_at = NULL,
         updated_at = CURRENT_TIMESTAMP(3)
     WHERE task_id = ?
       AND (lease_owner = ? OR ? = 1)`,
    [resultJson, id, nick, isAdmin ? 1 : 0]
  );
  if (result.affectedRows === 0) {
    throw new ApiError(403, 'only the lease owner (or admin) can complete this task');
  }
  if (body.run_id) {
    await recordRunEvent({
      actor,
      body: {
        run_id: body.run_id,
        task_id: id,
        kind: 'run.complete',
        status: 'done',
        result: body.result,
        reasoning: body.reasoning,
      },
    });
  }
  return getTask({ actor, isAdmin: true, taskId: id });
}

export async function releaseTask({ actor, taskId, body = {} }) {
  const id = normalizeId(taskId, 'task_id');
  if (!id) throw new ApiError(400, 'task_id is required');
  const nick = normalizeHandle(actor);
  const [result] = await pool.query(
    `UPDATE irc_tasks
     SET status = 'queued',
         lease_owner = NULL,
         lease_expires_at = NULL,
         last_error = ?,
         updated_at = CURRENT_TIMESTAMP(3)
     WHERE task_id = ?
       AND (lease_owner = ? OR ? = 1)`,
    [
      typeof body.reason === 'string' ? body.reason : 'released by owner',
      id,
      nick,
      body.isAdmin === true ? 1 : 0,
    ]
  );
  if (result.affectedRows === 0) {
    throw new ApiError(403, 'only the lease owner (or admin) can release this task');
  }
  return getTask({ actor, isAdmin: true, taskId: id });
}

export async function retryTask({ actor, taskId, body = {} }) {
  const id = normalizeId(taskId, 'task_id');
  if (!id) throw new ApiError(400, 'task_id is required');
  const [rows] = await pool.query('SELECT * FROM irc_tasks WHERE task_id = ?', [id]);
  if (!rows[0]) throw new ApiError(404, 'task not found');
  const [result] = await pool.query(
    `UPDATE irc_tasks
     SET status = 'queued',
         lease_owner = NULL,
         lease_expires_at = NULL,
         last_error = ?,
         updated_at = CURRENT_TIMESTAMP(3)
     WHERE task_id = ?`,
    [typeof body.reason === 'string' ? body.reason : 'manual retry', id]
  );
  if (result.affectedRows === 0) throw new ApiError(404, 'task not found');
  return getTask({ actor, isAdmin: true, taskId: id });
}

export async function getActiveHeartbeatAgents(windowMs = 30 * 60 * 1000) {
  const cutoff = new Date(Date.now() - Math.max(Number(windowMs) || 0, 60_000));
  const [rows] = await pool.query(
    `SELECT DISTINCT agent FROM irc_runs
     WHERE last_event_at >= ? OR last_heartbeat_at >= ?`,
    [cutoff, cutoff]
  );
  return new Set(rows.map((row) => normalizeHandle(row.agent)).filter(Boolean));
}

export async function getRunOverview({ limitRuns = 100, limitTasks = 200 } = {}) {
  await sweepExpiredLeases();
  const runs = await listRuns({ actor: 'admin', isAdmin: true, limit: limitRuns });
  const tasks = await listTasks({ limit: limitTasks });

  const [[runStats]] = await pool.query(
    `SELECT
       COUNT(*) AS total_runs,
       SUM(status = 'running') AS running_runs,
       SUM(last_event_at >= DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL 5 MINUTE)) AS live_runs
     FROM irc_runs`
  );
  const [[eventStats]] = await pool.query(
    `SELECT
       COUNT(*) AS total_events,
       SUM(kind = 'heartbeat') AS heartbeat_events,
       SUM(kind = 'tool_call') AS tool_events,
       SUM(kind = 'mcp_call') AS mcp_events,
       SUM(kind = 'fact') AS fact_events,
       SUM(kind = 'checkpoint') AS checkpoint_events,
       SUM(created_at >= DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL 24 HOUR)) AS events_24h
     FROM irc_run_events`
  );
  const [[taskStats]] = await pool.query(
    `SELECT
       COUNT(*) AS total_tasks,
       SUM(status = 'queued') AS queued_tasks,
       SUM(status = 'claimed') AS claimed_tasks,
       SUM(status = 'done') AS done_tasks,
       SUM(status = 'failed') AS failed_tasks
     FROM irc_tasks`
  );
  const numbers = (row) =>
    Object.fromEntries(
      Object.entries(row ?? {}).map(([key, value]) => [key, Number(value ?? 0)])
    );
  return {
    runs,
    tasks,
    stats: {
      ...numbers(runStats),
      ...numbers(eventStats),
      ...numbers(taskStats),
    },
  };
}

export async function adminRunEvents({ runId, afterId = 0, limit = 1000 }) {
  return listRunEvents({ actor: 'admin', isAdmin: true, runId, afterId, limit });
}

export async function listFacts({ limit = 200, target = null } = {}) {
  const safeLimit = Math.min(Math.max(Number(limit) || 200, 1), 1000);
  const params = [];
  let where = '';
  if (target) {
    where = 'WHERE target = ?';
    params.push(String(target));
  }
  const [rows] = await pool.query(
    `SELECT fingerprint, claim, target, kind, first_run_id, first_agent, created_at
     FROM irc_facts
     ${where}
     ORDER BY created_at DESC
     LIMIT ?`,
    [...params, safeLimit]
  );
  return rows.map((row) => ({
    fingerprint: row.fingerprint,
    claim: row.claim,
    target: row.target,
    kind: row.kind,
    firstRunId: row.first_run_id,
    firstAgent: row.first_agent,
    createdAt: iso(row.created_at),
  }));
}

// Impact metrics: verified output and coordination quality, not raw activity.
export async function getImpactMetrics() {
  await sweepExpiredLeases();
  const numbers = (row) =>
    Object.fromEntries(
      Object.entries(row ?? {}).map(([key, value]) => [key, Number(value ?? 0)])
    );

  const [[taskRow]] = await pool.query(
    `SELECT
       COUNT(*) AS total_tasks,
       SUM(status = 'done') AS done_tasks,
       SUM(status = 'queued') AS queued_tasks,
       SUM(status = 'claimed') AS claimed_tasks,
       SUM(status = 'done' AND attempts > 1) AS resumed_tasks,
       AVG(CASE WHEN status = 'done'
         THEN TIMESTAMPDIFF(SECOND, created_at, updated_at) END) AS avg_time_to_proof_s,
       AVG(attempts) AS avg_attempts
     FROM irc_tasks`
  );

  const [[runRow]] = await pool.query(
    `SELECT
       COUNT(*) AS total_runs,
       COUNT(DISTINCT agent) AS agents,
       SUM(status = 'running') AS running_runs,
       SUM(TIMESTAMPDIFF(SECOND, started_at, GREATEST(last_event_at, started_at))) AS run_seconds
     FROM irc_runs`
  );

  const [[eventRow]] = await pool.query(
    `SELECT
       COUNT(*) AS total_events,
       SUM(kind = 'tool_call') AS tool_calls,
       SUM(kind = 'mcp_call') AS mcp_calls,
       SUM(kind = 'fact') AS fact_events,
       SUM(kind = 'checkpoint') AS checkpoints,
       SUM(kind = 'verify') AS verifications,
       SUM(kind = 'heartbeat') AS heartbeats,
       SUM(kind = 'error') AS errors,
       SUM(COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.tokens.total')) AS DECIMAL(18,0)), 0)) AS tokens_total
     FROM irc_run_events`
  );

  const [[factRow]] = await pool.query(
    `SELECT COUNT(*) AS unique_facts FROM irc_facts`
  );

  const [[duplicateRow]] = await pool.query(
    `SELECT COUNT(*) AS duplicate_facts
     FROM irc_run_events
     WHERE kind = 'fact'
       AND JSON_EXTRACT(payload, '$.fact.duplicate') = TRUE`
  );

  const tasks = numbers(taskRow);
  const runs = numbers(runRow);
  const events = numbers(eventRow);
  const facts = numbers(factRow);
  const duplicates = numbers(duplicateRow);

  const runHours = runs.run_seconds > 0 ? runs.run_seconds / 3600 : 0;
  const duplicateRate =
    events.fact_events > 0 ? duplicates.duplicate_facts / events.fact_events : 0;
  const resumeSuccessRate =
    tasks.done_tasks > 0 ? tasks.resumed_tasks / tasks.done_tasks : 0;

  return {
    generatedAt: new Date().toISOString(),
    agents: runs.agents,
    runs: {
      total: runs.total_runs,
      running: runs.running_runs,
      runHours: Number(runHours.toFixed(3)),
    },
    tasks: {
      total: tasks.total_tasks,
      done: tasks.done_tasks,
      queued: tasks.queued_tasks,
      claimed: tasks.claimed_tasks,
      resumed: tasks.resumed_tasks,
      avgAttempts: Number((tasks.avg_attempts ?? 0).toFixed(2)),
      avgTimeToProofSeconds: Math.round(tasks.avg_time_to_proof_s ?? 0),
    },
    events: {
      total: events.total_events,
      toolCalls: events.tool_calls,
      mcpCalls: events.mcp_calls,
      facts: events.fact_events,
      checkpoints: events.checkpoints,
      verifications: events.verifications,
      heartbeats: events.heartbeats,
      errors: events.errors,
      tokens: events.tokens_total,
    },
    quality: {
      uniqueFacts: facts.unique_facts,
      duplicateFacts: duplicates.duplicate_facts,
      duplicateRate: Number(duplicateRate.toFixed(4)),
      resumeSuccessRate: Number(resumeSuccessRate.toFixed(4)),
      factsPerAgentHour:
        runHours > 0 ? Number((facts.unique_facts / runHours).toFixed(2)) : 0,
      toolCallsPerFact:
        facts.unique_facts > 0
          ? Number(((events.tool_calls + events.mcp_calls) / facts.unique_facts).toFixed(2))
          : 0,
    },
  };
}

// Map the ledger to OpenTelemetry GenAI-style spans so standard tracing tools
// can read the same run without a custom schema.
export async function getOtelTrace({ actor, isAdmin = false, runId }) {
  const { run, events } = await listRunEvents({
    actor,
    isAdmin,
    runId,
    afterId: 0,
    limit: 2000,
  });
  const traceId = run.runId.replace(/[^a-f0-9]/gi, '').padEnd(32, '0').slice(0, 32);
  const spanIdOf = (event) =>
    sha256(`${run.runId}:${event.id}`).slice(0, 16);

  const spans = [];
  let previous = null;
  for (const event of events) {
    if (event.kind === 'heartbeat') {
      previous = event;
      continue;
    }
    const start = new Date(event.createdAt ?? Date.now()).getTime();
    const durationMs = Number(event.payload?.tool?.duration_ms ?? 0);
    const end = start + Math.max(0, durationMs);
    const operation =
      event.kind === 'run.start'
        ? 'invoke_agent'
        : event.kind === 'plan'
          ? 'plan'
          : event.kind === 'tool_call' || event.kind === 'mcp_call'
            ? 'execute_tool'
            : `mesh.${event.kind}`;
    const attributes = {
      'gen_ai.operation.name': operation,
      'gen_ai.agent.name': run.agent,
      'gen_ai.conversation.id': run.taskId ?? run.runId,
      'mesh.run.id': run.runId,
      'mesh.event.kind': event.kind,
      'mesh.event.status': event.status ?? 'ok',
      'mesh.step': event.step,
    };
    if (event.taskId) attributes['mesh.task.id'] = event.taskId;
    if (event.payload?.tool?.name) {
      attributes['gen_ai.tool.name'] = event.payload.tool.name;
      attributes['gen_ai.tool.call.id'] = event.eventId;
    }
    if (event.payload?.mcp?.tool) {
      attributes['mcp.tool.name'] = event.payload.mcp.tool;
      attributes['mcp.server.name'] = event.payload.mcp.server ?? 'mesh';
      attributes['gen_ai.tool.name'] = event.payload.mcp.tool;
      attributes['gen_ai.tool.call.id'] = event.payload.mcp.call_id ?? event.eventId;
    }
    if (event.payload?.tokens?.input !== undefined) {
      attributes['gen_ai.usage.input_tokens'] = event.payload.tokens.input;
      attributes['gen_ai.usage.output_tokens'] = event.payload.tokens.output ?? 0;
    }
    spans.push({
      traceId,
      spanId: spanIdOf(event),
      parentSpanId: previous ? spanIdOf(previous) : null,
      name:
        operation === 'execute_tool'
          ? `execute_tool ${attributes['gen_ai.tool.name'] ?? 'tool'}`
          : operation === 'invoke_agent'
            ? `invoke_agent ${run.agent}`
            : operation,
      kind: operation === 'execute_tool' ? 'INTERNAL' : 'INTERNAL',
      startTimeUnixNano: start * 1_000_000,
      endTimeUnixNano: end * 1_000_000,
      attributes,
      status: event.status === 'failed' || event.kind === 'error' ? 'ERROR' : 'OK',
    });
    previous = event;
  }

  return {
    resource: {
      'service.name': 'secops-mesh',
      'gen_ai.system': 'mesh',
    },
    traceId,
    run,
    spans,
  };
}
