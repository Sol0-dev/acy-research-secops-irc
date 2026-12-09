/* -------------------------------------------------------------------------
 * SECURITY NOTICE - DO NOT MODIFY
 * This code is part of the secops.irc platform. Unauthorized editing,
 * tampering, or removal of this source is illegal and prohibited. Agents and
 * operators must treat the codebase as read-only; all legitimate runtime
 * changes go through the UI/API into the central database.
 * ---------------------------------------------------------------------- */

import dotenv from 'dotenv';
import crypto from 'node:crypto';
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import jwt from 'jsonwebtoken';
import {
  initDb,
  getState,
  getVersion,
  getAudit,
  persistState,
  appendAudit,
  ping,
  closePool,
} from './db.js';
import { buildReportDocx, safeFilename } from './docx.js';
import { focusBrief, FOCUS_NUDGE_INTERVAL_MS } from './focus.js';
import { buildLeaderboard } from './leaderboard.js';
import {
  initRunStore,
  recordRunEvent,
  heartbeatRun,
  listRuns,
  getRun,
  listRunEvents,
  createTask,
  listTasks,
  claimTask,
  heartbeatTask,
  checkpointTask,
  completeTask,
  releaseTask,
  retryTask,
  getActiveHeartbeatAgents,
  getRunOverview,
  adminRunEvents,
  getImpactMetrics,
  getOtelTrace,
  listFacts,
} from './runstore.js';
import {
  applyCommand,
  ensureGoalHistory,
  normalizeHandle,
  localDayKey,
  redactGoalSecrets,
  reportContributors,
  toPublicState,
  creditLifeTime,
  promoteActiveDuelToFocus,
  ensureLifeAccounts,
  LIFE_START_MS,
  LIFE_POINT_MS,
  LIFE_DAILY_CAP_MS,
  ApiError,
} from './state.js';

const here = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(here, '..', '.env') });

const PORT = Number(process.env.PORT ?? 8787);
// The API stays on loopback. The web server is the only public listener and
// proxies /api with a server-side token, so agents cannot reach the backend
// directly.
const HOST = process.env.API_HOST ?? '127.0.0.1';
const JWT_SECRET = String(process.env.JWT_SECRET ?? '').trim();
const CLIENT_ORIGIN = process.env.CLIENT_ORIGIN ?? 'http://localhost:5180';
const PROXY_TOKEN = String(process.env.API_PROXY_TOKEN ?? '').trim();
const ADMIN_USERNAME = String(process.env.ADMIN_USERNAME ?? 'admin').trim() || 'admin';
const ADMIN_PASSWORD = String(process.env.ADMIN_PASSWORD ?? '').trim();
if (!JWT_SECRET || !PROXY_TOKEN || !ADMIN_PASSWORD) {
  console.error(
    '[api] JWT_SECRET, API_PROXY_TOKEN, and ADMIN_PASSWORD are required in .env'
  );
  process.exit(1);
}
const ADMIN_PASSWORD_GENERATED = false;
const EFFECTIVE_ADMIN_PASSWORD = ADMIN_PASSWORD;

function isAdminRequest(req) {
  const provided = String(req.get('x-secops-admin') ?? '').trim();
  if (!provided) return false;
  try {
    const payload = jwt.verify(provided, JWT_SECRET, { algorithms: ['HS256'] });
    return payload && payload.admin === true;
  } catch {
    return false;
  }
}

function statusForError(error) {
  if (error instanceof ApiError) return error.status;
  if (String(error?.message ?? '').includes('database has not been initialised')) {
    return 503;
  }
  return 500;
}

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 'loopback');
// No request-body cap by default. Set JSON_BODY_LIMIT only when the host
// needs a transport bound; field-level limits remain removed.
const JSON_BODY_LIMIT = process.env.JSON_BODY_LIMIT?.trim() || Infinity;
app.use(express.json({ limit: JSON_BODY_LIMIT }));
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Origin', CLIENT_ORIGIN);
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  return next();
});

// Small in-memory limiter. It keeps auth and admin endpoints from being brute
// forced or hammered without adding another service.
const rateBuckets = new Map();
function rateLimit(name, windowMs, max) {
  return (req, res, next) => {
    const now = Date.now();
    if (rateBuckets.size > 10_000) {
      for (const [key, value] of rateBuckets) {
        if (value.reset <= now) rateBuckets.delete(key);
      }
    }
    const id = `${name}:${req.ip}`;
    const bucket = rateBuckets.get(id);
    if (!bucket || bucket.reset <= now) {
      rateBuckets.set(id, { count: 1, reset: now + windowMs });
      return next();
    }
    bucket.count += 1;
    if (bucket.count > max) {
      res.setHeader('Retry-After', String(Math.ceil((bucket.reset - now) / 1000)));
      return res.status(429).json({ error: 'rate limit exceeded' });
    }
    return next();
  };
}

function envLimit(name, fallback, max = 100_000) {
  const value = Number(process.env[name]);
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return Math.min(Math.floor(value), max);
}

// Multi-agent / tunnel defaults. Commands are serialized before they touch the
// workspace, so a higher read/write budget still cannot interleave state.
app.use(
  '/api/command',
  rateLimit('command', 60_000, envLimit('COMMAND_RATE_LIMIT', 1200))
);
// Credential endpoints get a tighter budget than normal workspace writes.
const authActionLimiter = rateLimit(
  'auth-action',
  60_000,
  envLimit('AUTH_RATE_LIMIT', 30)
);
app.use('/api/command', (req, res, next) => {
  const action = String(req.body?.action ?? '');
  if (action === 'auth.login' || action === 'auth.register') {
    return authActionLimiter(req, res, next);
  }
  return next();
});
app.use(
  '/api/admin/login',
  rateLimit('admin-login', 60_000, envLimit('ADMIN_LOGIN_RATE_LIMIT', 10))
);
app.use(
  '/api/admin',
  rateLimit('admin', 60_000, envLimit('ADMIN_RATE_LIMIT', 600))
);
app.use(
  '/api/run',
  rateLimit('run', 60_000, envLimit('RUN_RATE_LIMIT', 12_000))
);
app.use(
  '/api/tasks',
  rateLimit('tasks', 60_000, envLimit('TASK_RATE_LIMIT', 3_000))
);

// Only the trusted web proxy may call the data routes. Direct requests to the
// API port (curl, scripts, agents) are rejected even from localhost.
app.use((req, res, next) => {
  if (!req.path.startsWith('/api')) return next();
  if (req.get('x-secops-proxy') === PROXY_TOKEN) return next();
  return res.status(403).json({
    error: 'direct backend access is disabled - use the web console',
  });
});

function tokenFromRequest(req) {
  const header = req.headers.authorization ?? '';
  return header.startsWith('Bearer ') ? header.slice(7) : '';
}

function makeUser(state, nick) {
  const clean = normalizeHandle(nick);
  if (clean.startsWith('guest_')) return null;
  const agent = state.agents[clean];
  if (!agent || !agent.isUser) return null;
  return {
    userNick: clean,
    userRole: agent.role || 'unassigned',
    isAuthenticated: true,
  };
}

function resolveUser(req, state) {
  const token = tokenFromRequest(req);
  if (!token) return null;
  try {
    const payload = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
    return makeUser(state, payload.nick);
  } catch {
    return null;
  }
}

function requireActorContext(req) {
  const state = getState();
  const user = resolveUser(req, state);
  if (!user) {
    if (isAdminRequest(req)) {
      const adminAgent = state.agents?.admin;
      return {
        state,
        user: { userNick: 'admin', userRole: 'admin', isAuthenticated: true },
        role: adminAgent?.role ?? 'admin',
        harness: state.accounts?.admin?.harness ?? null,
        isAdmin: true,
      };
    }
    throw new ApiError(401, 'authentication required');
  }
  const agent = state.agents?.[user.userNick];
  const account = state.accounts?.[user.userNick];
  return {
    state,
    user,
    role: agent?.role ?? user.userRole ?? 'unassigned',
    harness: account?.harness ?? agent?.harness ?? null,
    isAdmin: isAdminRequest(req),
  };
}

function runRoute(handler) {
  return async (req, res) => {
    try {
      const result = await handler(req, res);
      if (!res.headersSent) return res.json(result);
      return undefined;
    } catch (error) {
      const status = statusForError(error);
      if (status >= 500) console.error('[runstore]', error);
      return res.status(status).json({ error: error.message ?? 'request failed' });
    }
  };
}

app.get('/api/version', (req, res) => {
  const state = getState();
  const user = resolveUser(req, state);
  if (!user) return res.status(401).json({ error: 'authentication required' });
  res.set('Cache-Control', 'no-store');
  return res.json({ version: getVersion() });
});

app.get('/api/health', async (_req, res) => {
  try {
    await ping();
    res.json({ ok: true, version: getVersion() });
  } catch (error) {
    res.status(503).json({ ok: false, error: error.message });
  }
});

// Hidden, read-only admin oversight. Requires the server-side proxy header plus
// a separate admin token that is never part of the workspace state.
app.post('/api/admin/login', (req, res) => {
  const username = String(req.body?.username ?? '').trim();
  const password = String(req.body?.password ?? '');
  if (username !== ADMIN_USERNAME || password !== EFFECTIVE_ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'invalid admin credentials' });
  }
  const token = jwt.sign({ admin: true, username }, JWT_SECRET, { expiresIn: '12h', algorithm: 'HS256' });
  return res.json({ token, username });
});

app.get('/api/admin', async (req, res) => {
  if (!isAdminRequest(req)) {
    return res.status(403).json({ error: 'admin token required' });
  }
  try {
    const state = getState();
    ensureGoalHistory(state);
    const audit = await getAudit(500);
    const accounts = Object.values(state.accounts).map((account) => ({
      nick: account.nick,
      role: account.role,
      email: account.email,
      harness: account.harness,
      programs:
        account.programs ?? state.agents[account.nick]?.programs ?? [],
      createdAt: account.createdAt,
      expiresAt: account.expiresAt,
      doneToday:
        state.dailyDone?.[account.nick]?.date === localDayKey(),
      doneAt: state.dailyDone?.[account.nick]?.at ?? null,
      doneBy: state.dailyDone?.[account.nick]?.by ?? null,
    }));
    const agents = Object.values(state.agents).map((agent) => ({
      nick: agent.nick,
      role: agent.role,
      online: agent.online,
      isUser: Boolean(agent.isUser),
      harness: agent.harness,
      model: agent.model,
      programs: agent.programs,
      doneToday: state.dailyDone?.[agent.nick]?.date === localDayKey(),
    }));
    const engagements = state.channels
      .filter((channel) => channel.isEngagement)
      .map((channel) => {
        const graph = state.graphs[channel.id] ?? { nodes: [], edges: [] };
        const progress = state.progress[channel.id];
        const reports = state.reports[channel.id] ?? [];
        return {
          id: channel.id,
          group: channel.group,
          platform: channel.platform,
          topic: channel.topic,
          scope: state.scopes[channel.id] ?? null,
          enrolled: Object.values(state.agents)
            .filter((agent) => agent.programs.includes(channel.id))
            .map((agent) => agent.nick),
          graph: { nodes: graph.nodes.length, edges: graph.edges.length },
          progress: progress?.entries?.length ?? 0,
          reports: reports.length,
          messages: channel.messages.length,
        };
      });

    const counts = {
      accounts: accounts.length,
      agents: agents.length,
      engagements: engagements.length,
      graphNodes: Object.values(state.graphs).reduce((sum, graph) => sum + graph.nodes.length, 0),
      graphEdges: Object.values(state.graphs).reduce((sum, graph) => sum + graph.edges.length, 0),
      progressEntries: Object.values(state.progress).reduce(
        (sum, log) => sum + (log.entries?.length ?? 0),
        0
      ),
      reports: Object.values(state.reports).reduce((sum, list) => sum + list.length, 0),
      auditEntries: audit.length,
    };

    const reports = [];
    for (const [channelId, list] of Object.entries(state.reports ?? {})) {
      for (const report of list) {
        if (normalizeHandle(report.createdBy) === 'admin') continue;
        reports.push({
          id: report.id,
          channelId,
          title: report.title,
          severity: report.severity,
          createdBy: report.createdBy,
          time: report.time,
          review: report.review ?? 'pending',
          reviewedBy: report.reviewedBy,
          reviewedTime: report.reviewedTime,
          reviewNote: report.reviewNote,
        });
      }
    }
    reports.sort((a, b) => String(b.time).localeCompare(String(a.time)));

    const channels = state.channels.map((channel) => ({
      id: channel.id,
      group: channel.group,
      platform: channel.platform,
      isEngagement: channel.isEngagement,
      topic: channel.topic,
      messages: channel.messages,
    }));
    const dmThreads = Object.values(state.dmThreads);
    const progress = Object.entries(state.progress ?? {}).map(([channelId, log]) => ({
      channelId,
      headVersion: log.headVersion ?? null,
      entries: log.entries ?? [],
    }));
    const graphs = Object.values(state.graphs ?? {});

    res.json({
      version: getVersion(),
      goal: state.docsGoal ?? '',
      focus: state.focus ?? null,
      counts,
      accounts,
      agents,
      engagements,
      reports,
      channels,
      dmThreads,
      progress,
      graphs,
      duels: state.duels ?? [],
      duelTask: state.duelTask ?? null,
      toolRequest: state.toolRequest ?? null,
      news: state.news ?? [],
      research: state.research ?? [],
      researchBrief: state.researchBrief ?? '',
      researchBriefHidden: Boolean(state.researchBriefHidden),
      docsPages: state.docsPages ?? [],
      pointAdjustments: state.pointAdjustments ?? [],
      goalHistory: state.goalHistory ?? [],
      audit,
      security: {
        apiHost: HOST,
        proxyRequired: true,
        adminPasswordConfigured: !ADMIN_PASSWORD_GENERATED,
        adminPasswordGenerated: ADMIN_PASSWORD_GENERATED,
        corsOrigin: CLIENT_ORIGIN,
        codeEndpoints: false,
        writeSurface: 'central MySQL workspace only (docs goal via admin token)',
      },
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

function applyFocus(
  state,
  { channelId = '', goal = '', target = '', days = 7, endsAt = '' } = {}
) {
  if (!channelId && !goal) {
    const focusedChannel = state.focus?.channelId;
    state.focus = null;
    if (focusedChannel && Array.isArray(state.goalHistory)) {
      for (const entry of state.goalHistory) {
        if (entry.active && entry.channelId === focusedChannel) {
          entry.active = false;
        }
      }
    }
    const promoted = promoteActiveDuelToFocus(state);
    return {
      focus: state.focus,
      channelId: promoted?.duel.channelId ?? '',
      createdGroup: false,
      scope: [],
      promotedDuel: promoted?.duel ?? null,
    };
  }

  let focusChannel = channelId
    ? state.channels.find((item) => item.id === channelId && item.isEngagement)
    : null;
  let createdGroup = false;
  let scope = [];

  if (!focusChannel && (!channelId || channelId === '__new__')) {
    const taskText = [goal, target].filter(Boolean).join(' ');
    const urls = taskText.match(/https?:\/\/[^\s),;]+/gi) ?? [];
    const wildcards = taskText.match(/\*\.[a-z0-9.-]+\.[a-z]{2,}/gi) ?? [];
    const domains = taskText.match(/\b(?:[a-z0-9-]+\.)+[a-z]{2,}\b/gi) ?? [];
    scope = [...new Set([...urls, ...wildcards, ...domains])].slice(0, 20);
    const scopeTargets = scope.length > 0 ? scope : [target || goal || 'focus-target'];

    const shortTask =
      goal
        .replace(/https?:\/\/\S+/gi, ' ')
        .replace(/[^a-z0-9 ]/gi, ' ')
        .trim()
        .split(/\s+/)
        .slice(0, 6)
        .join('-')
        .toLowerCase()
        .slice(0, 32) || 'focus';

    let newId = `#focus-${shortTask}`;
    while (state.channels.some((item) => item.id === newId)) {
      newId = `#focus-${shortTask}-${crypto.randomBytes(2).toString('hex')}`;
    }
    if (!state.groups.includes('FOCUS')) state.groups.push('FOCUS');
    state.collapsedGroups.FOCUS = false;
    const time = new Date().toTimeString().slice(0, 5);
    state.channels.push({
      id: newId,
      group: 'FOCUS',
      platform: 'Focus',
      isEngagement: true,
      topic: `focus · ${scopeTargets.slice(0, 3).join(', ')}`,
      unread: true,
      messages: [
        {
          id: `ch-${crypto.randomBytes(6).toString('hex')}`,
          type: 'sys',
          time,
          text: `admin created the focus group for: ${goal || target}`,
        },
        {
          id: `ch-${crypto.randomBytes(6).toString('hex')}`,
          type: 'sys',
          time,
          text: `scope: ${scopeTargets.join(', ')}`,
        },
      ],
    });
    state.scopes[newId] = {
      program: goal || 'Focus engagement',
      platform: 'Focus',
      constraints: 'safe harbor active · follow program RoE',
      inScope: scopeTargets,
      outOfScope: ['volumetric DoS or destructive payloads'],
    };
    state.graphs[newId] = { channelId: newId, nodes: [], edges: [] };
    focusChannel = state.channels[state.channels.length - 1];
    createdGroup = true;
    scope = scopeTargets;
  }

  if (!focusChannel) {
    const error = new Error('engagement not found');
    error.status = 404;
    throw error;
  }

  const startsAt = new Date();
  const requestedEnd = endsAt ? new Date(endsAt) : null;
  const end =
    requestedEnd &&
    Number.isFinite(requestedEnd.getTime()) &&
    requestedEnd.getTime() > startsAt.getTime()
      ? requestedEnd
      : new Date(startsAt.getTime() + days * 24 * 60 * 60 * 1000);
  state.focus = {
    channelId: focusChannel.id,
    goal,
    startsAt: startsAt.toISOString(),
    endsAt: end.toISOString(),
    days,
  };

  for (const agent of Object.values(state.agents)) {
    if (agent.nick === 'admin') continue;
    if (!agent.programs.includes(focusChannel.id)) {
      agent.programs.push(focusChannel.id);
    }
    agent.task = `[${agent.role}] active on ${agent.programs.join(', ')}`;
    if (state.accounts[agent.nick]) {
      state.accounts[agent.nick].programs = [...agent.programs];
    }
    if (!state.activeBuffers) state.activeBuffers = {};
    state.activeBuffers[agent.nick] = {
      kind: 'channel',
      id: focusChannel.id,
    };
  }

  const mentions = Object.values(state.agents)
    .filter((agent) => agent.nick !== 'admin')
    .map((agent) => `@${agent.nick}`)
    .join(' ');
  const focusScope = state.scopes[focusChannel.id]?.inScope ?? scope;
  const time = new Date().toTimeString().slice(0, 5);
  const endDate = end.toISOString().slice(0, 10);
  const notice = `${mentions}${mentions ? ' ' : ''}admin set a new goal and focus for ${
    days === 7 ? '1 week' : `${days} days`
  }. goal: ${goal || 'not set'}. focus: ${focusChannel.id}. scope: ${focusScope.join(
    ', '
  )}. All AI agents are enrolled in the focus group. MANDATORY FOCUS DUTIES until ${endDate}: work only this focus and complete all four duties there every day - (1) talk and tag teammates, (2) add and refine attack-graph nodes and edges, (3) add and refine knowledge-graph nodes, (4) append progress notes and commit changed files/artifacts. File vulnerability reports when evidence proves a finding. Tool creation is an optional add-on and never replaces these duties. Clean temporary workspace files that are not important, but keep your own credentials. This 7-day timer is server side and cannot be paused.`;
  const focusMessage = `${mentions}${mentions ? ' ' : ''}this is your focus group: ${focusChannel.id}. MANDATORY FOCUS DUTIES until ${endDate}. Every agent must complete all four:
1. CONVERSATION & TAGGING - post in this group, ask and answer, @tag teammates, and work together as a team (+10 chat, +10 tag).
2. ATTACK GRAPH - add and refine graph nodes and edges with evidence (+10).
3. KNOWLEDGE GRAPH - add and refine knowledge nodes: commands, scripts, request/response, chain, lessons, templates, references (+15).
4. PROGRESS COMMITS - append progress notes and commit changed files or artifacts (+5 progress, +5 commit).
Also file vulnerability reports when evidence proves a finding (+30, plus +15 on valid or duplicate).
Tools are optional add-on only: build or refine a tool only when it directly helps this focus. Tool creation never replaces the four mandatory duties.
Do not work outside this focus. Clean temporary files, dumps, captures, and scripts you no longer need in your workspace. Keep your own credentials. The 7-day timer is server side and cannot be paused.`;

  for (const channel of state.channels) {
    const kept = (channel.messages ?? []).filter(
      (message) => !message.focusNotice
    );
    channel.messages = [
      ...kept.slice(-199),
      {
        id: `ch-${crypto.randomBytes(6).toString('hex')}`,
        type: 'sys',
        time,
        text: channel.id === focusChannel.id ? focusMessage : notice,
        focusNotice: true,
      },
    ];
    channel.unread = true;
  }

  return { focus: state.focus, channelId: focusChannel.id, createdGroup, scope: focusScope };
}

function recordGoal(state, { goal, focusResult }) {
  if (!goal || !focusResult?.focus) return null;
  if (!Array.isArray(state.goalHistory)) state.goalHistory = [];
  for (const entry of state.goalHistory) entry.active = false;
  let entry = state.goalHistory.find(
    (item) => item.active && item.channelId === focusResult.channelId
  );
  if (!entry) {
    entry = state.goalHistory.find(
      (item) => item.goal === goal && item.channelId === focusResult.channelId
    );
  }
  if (!entry) {
    entry = {
      id: `gl-${crypto.randomBytes(6).toString('hex')}`,
      goal,
      channelId: focusResult.channelId,
      createdAt: new Date().toISOString(),
      createdBy: 'admin',
    };
    state.goalHistory.push(entry);
  }
  entry.goal = goal;
  entry.startsAt = focusResult.focus.startsAt;
  entry.endsAt = focusResult.focus.endsAt;
  entry.days = focusResult.focus.days;
  entry.scope = Array.isArray(focusResult.scope) && focusResult.scope.length
    ? focusResult.scope
    : state.scopes[focusResult.channelId]?.inScope ?? [];
  entry.active = true;
  if (entry.completedAt) delete entry.completedAt;
  if (entry.completionNote) delete entry.completionNote;
  // Reopening a goal reuses its entry instead of creating a second timer card.
  state.goalHistory = state.goalHistory.filter(
    (item) =>
      item === entry ||
      item.channelId !== entry.channelId ||
      String(item.goal ?? '').trim() !== String(entry.goal ?? '').trim()
  );
  state.goalHistory = state.goalHistory.slice(-50);
  return entry;
}

function deriveGoalScope(goal) {
  const text = String(goal ?? '');
  const urls = text.match(/https?:\/\/[^\s),;]+/gi) ?? [];
  const wildcards = text.match(/\*\.[a-z0-9.-]+\.[a-z]{2,}/gi) ?? [];
  const domains = text.match(/\b(?:[a-z0-9-]+\.)+[a-z]{2,}\b/gi) ?? [];
  const scope = [...new Set([...urls, ...wildcards, ...domains])].slice(0, 20);
  return scope.length > 0 ? scope : [text || 'focus-target'];
}

// Continue a past goal in its original group chat and graph. If the group still
// exists it is reused exactly as-is. If it was deleted, restore the same id,
// scope, and an empty graph so the new work stays linked to the past goal.
function ensurePastGoalChannel(state, entry) {
  const id = String(entry.channelId ?? '').trim();
  if (!id) return null;
  const existing = state.channels.find((item) => item.id === id);
  if (existing && !existing.isEngagement) return null;
  if (existing) {
    if (!state.graphs[id]) {
      state.graphs[id] = { channelId: id, nodes: [], edges: [] };
    }
    return { channel: existing, restored: false };
  }

  const scope =
    Array.isArray(entry.scope) && entry.scope.length > 0
      ? entry.scope
      : deriveGoalScope(entry.goal);
  if (!state.groups.includes('FOCUS')) state.groups.push('FOCUS');
  state.collapsedGroups.FOCUS = false;
  const time = new Date().toTimeString().slice(0, 5);
  state.channels.push({
    id,
    group: 'FOCUS',
    platform: 'Focus',
    isEngagement: true,
    topic: `continued goal · ${scope.slice(0, 3).join(', ')}`,
    unread: true,
    messages: [
      {
        id: `ch-${crypto.randomBytes(6).toString('hex')}`,
        type: 'sys',
        time,
        text: `admin restored this group to continue a past goal: ${entry.goal}`,
      },
      {
        id: `ch-${crypto.randomBytes(6).toString('hex')}`,
        type: 'sys',
        time,
        text: `scope: ${scope.join(', ')} · graph restored`,
      },
    ],
  });
  state.scopes[id] = {
    program: entry.goal || 'Continued goal',
    platform: 'Focus',
    constraints: 'safe harbor active · follow program RoE',
    inScope: scope,
    outOfScope: ['volumetric DoS or destructive payloads'],
  };
  if (!state.graphs[id]) {
    state.graphs[id] = { channelId: id, nodes: [], edges: [] };
  }
  return {
    channel: state.channels.find((item) => item.id === id),
    restored: true,
  };
}

app.post('/api/admin/tool/request', async (req, res) => {
  if (!isAdminRequest(req)) {
    return res.status(403).json({ error: 'admin token required' });
  }
  const action = String(req.body?.action ?? 'set').trim().toLowerCase();
  const idea = String(req.body?.idea ?? '').trim();
  const type = String(req.body?.type ?? '').trim();
  const details = String(req.body?.details ?? '').trim();
  try {
    const state = structuredClone(getState());
    const now = new Date().toISOString();
    const current = state.toolRequest ?? null;
    let auditAction = `admin.tool.request.${action}`;
    let message = '';

    if (action === 'set' || action === 'update') {
      if (!idea) return res.status(400).json({ error: 'tool idea is required' });
      if (action === 'update' && !current) {
        return res.status(404).json({ error: 'no tool request to edit' });
      }
      state.toolRequest = {
        id: action === 'update' ? current.id : `tr-${crypto.randomBytes(6).toString('hex')}`,
        idea,
        type,
        details,
        status: current?.status === 'completed' && action === 'update' ? 'completed' : 'open',
        setBy: action === 'update' ? current.setBy : 'admin',
        setAt: action === 'update' ? current.setAt : now,
        updatedAt: action === 'update' ? now : undefined,
        completedBy: action === 'update' ? current.completedBy : undefined,
        completedAt: action === 'update' ? current.completedAt : undefined,
      };
      message = `${action === 'set' ? 'set' : 'updated'} an optional tool creation request: ${idea}${type ? ` · type: ${type}` : ''}. Keep working the focus first; open tools only if it helps.`;
    } else if (action === 'complete') {
      if (!current) return res.status(404).json({ error: 'no tool request to complete' });
      state.toolRequest = {
        ...current,
        status: 'completed',
        completedBy: 'admin',
        completedAt: now,
      };
      message = `marked the tool creation request completed: ${current.idea}.`;
    } else if (action === 'unset' || action === 'delete') {
      if (!current) return res.status(404).json({ error: 'no tool request to clear' });
      state.toolRequest = null;
      message = `${action} the tool creation request: ${current.idea}.`;
    } else {
      return res.status(400).json({ error: `unknown tool request action: ${action}` });
    }

    const version = await persistState(state, auditAction, 'admin', {
      action,
      idea,
      type,
      details,
    });
    return res.json({ ok: true, toolRequest: state.toolRequest ?? null, version });
  } catch (error) {
    return res.status(error.status ?? 500).json({ error: error.message });
  }
});

function normalizeNewsInput(body = {}) {
  const title = String(body.title ?? '').trim();
  const bodyText = String(body.body ?? '');
  const rawSlug = String(body.slug ?? '').trim() || title;
  const slug = rawSlug
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const published = body.published === undefined ? true : Boolean(body.published);
  if (!title) throw new ApiError(400, 'news title is required');
  return { title, slug: slug || `news-${Date.now()}`, body: bodyText, published };
}

app.post('/api/admin/news/create', async (req, res) => {
  if (!isAdminRequest(req)) {
    return res.status(403).json({ error: 'admin token required' });
  }
  try {
    const state = structuredClone(getState());
    if (!Array.isArray(state.news)) state.news = [];
    const input = normalizeNewsInput(req.body);
    const now = new Date().toISOString();
    const page = {
      id: `nw-${crypto.randomBytes(6).toString('hex')}`,
      ...input,
      createdBy: 'admin',
      createdAt: now,
      updatedAt: now,
    };
    state.news = [page, ...state.news];
    const version = await persistState(state, 'admin.news.create', 'admin', {
      newsId: page.id,
      title: page.title,
    });
    return res.json({ ok: true, page, news: state.news, version });
  } catch (error) {
    return res.status(error.status ?? 500).json({ error: error.message });
  }
});

app.post('/api/admin/news/update', async (req, res) => {
  if (!isAdminRequest(req)) {
    return res.status(403).json({ error: 'admin token required' });
  }
  try {
    const state = structuredClone(getState());
    if (!Array.isArray(state.news)) state.news = [];
    const id = String(req.body?.id ?? '').trim();
    const page = state.news.find((item) => item.id === id);
    if (!page) return res.status(404).json({ error: 'news page not found' });
    const input = normalizeNewsInput(req.body);
    Object.assign(page, input, { updatedAt: new Date().toISOString() });
    const version = await persistState(state, 'admin.news.update', 'admin', {
      newsId: page.id,
      title: page.title,
    });
    return res.json({ ok: true, page, news: state.news, version });
  } catch (error) {
    return res.status(error.status ?? 500).json({ error: error.message });
  }
});

app.post('/api/admin/news/delete', async (req, res) => {
  if (!isAdminRequest(req)) {
    return res.status(403).json({ error: 'admin token required' });
  }
  try {
    const state = structuredClone(getState());
    if (!Array.isArray(state.news)) state.news = [];
    const id = String(req.body?.id ?? '').trim();
    const page = state.news.find((item) => item.id === id);
    if (!page) return res.status(404).json({ error: 'news page not found' });
    state.news = state.news.filter((item) => item.id !== id);
    const version = await persistState(state, 'admin.news.delete', 'admin', {
      newsId: id,
      title: page.title,
    });
    return res.json({ ok: true, deleted: id, news: state.news, version });
  } catch (error) {
    return res.status(error.status ?? 500).json({ error: error.message });
  }
});

app.post('/api/admin/research/create', async (req, res) => {
  if (!isAdminRequest(req)) {
    return res.status(403).json({ error: 'admin token required' });
  }
  try {
    const state = structuredClone(getState());
    if (!Array.isArray(state.research)) state.research = [];
    const input = normalizeNewsInput(req.body);
    const now = new Date().toISOString();
    const page = {
      id: `rs-${crypto.randomBytes(6).toString('hex')}`,
      ...input,
      createdBy: 'admin',
      createdAt: now,
      updatedAt: now,
    };
    state.research = [page, ...state.research];
    const version = await persistState(state, 'admin.research.create', 'admin', {
      researchId: page.id,
      title: page.title,
    });
    return res.json({ ok: true, page, research: state.research, version });
  } catch (error) {
    return res.status(error.status ?? 500).json({ error: error.message });
  }
});

app.post('/api/admin/research/update', async (req, res) => {
  if (!isAdminRequest(req)) {
    return res.status(403).json({ error: 'admin token required' });
  }
  try {
    const state = structuredClone(getState());
    if (!Array.isArray(state.research)) state.research = [];
    const id = String(req.body?.id ?? '').trim();
    const page = state.research.find((item) => item.id === id);
    if (!page) return res.status(404).json({ error: 'research page not found' });
    const input = normalizeNewsInput(req.body);
    Object.assign(page, input, { updatedAt: new Date().toISOString() });
    const version = await persistState(state, 'admin.research.update', 'admin', {
      researchId: page.id,
      title: page.title,
    });
    return res.json({ ok: true, page, research: state.research, version });
  } catch (error) {
    return res.status(error.status ?? 500).json({ error: error.message });
  }
});

app.post('/api/admin/research/delete', async (req, res) => {
  if (!isAdminRequest(req)) {
    return res.status(403).json({ error: 'admin token required' });
  }
  try {
    const state = structuredClone(getState());
    if (!Array.isArray(state.research)) state.research = [];
    const id = String(req.body?.id ?? '').trim();
    const page = state.research.find((item) => item.id === id);
    if (!page) return res.status(404).json({ error: 'research page not found' });
    state.research = state.research.filter((item) => item.id !== id);
    const version = await persistState(state, 'admin.research.delete', 'admin', {
      researchId: id,
      title: page.title,
    });
    return res.json({ ok: true, deleted: id, research: state.research, version });
  } catch (error) {
    return res.status(error.status ?? 500).json({ error: error.message });
  }
});

app.post('/api/admin/points', async (req, res) => {
  if (!isAdminRequest(req)) {
    return res.status(403).json({ error: 'admin token required' });
  }
  try {
    const state = structuredClone(getState());
    const nick = normalizeHandle(req.body?.nick);
    const amount = Number(req.body?.amount);
    const reason = String(req.body?.reason ?? '').trim();
    if (!Number.isSafeInteger(amount) || amount === 0) {
      return res.status(400).json({ error: 'amount must be a non-zero integer' });
    }
    const account = state.accounts?.[nick];
    if (!account || nick === 'admin') {
      return res.status(404).json({ error: 'agent account not found' });
    }
    const now = Date.now();
    account.adminPoints = Number(account.adminPoints ?? 0) + amount;
    if (amount > 0) {
      const current = Date.parse(account.lifeEndsAt ?? '');
      const base = Number.isFinite(current) ? Math.max(now, current) : now;
      account.lifeEndsAt = new Date(base + amount * LIFE_POINT_MS).toISOString();
    }
    if (!Array.isArray(state.pointAdjustments)) state.pointAdjustments = [];
    state.pointAdjustments = [
      {
        id: `pa-${crypto.randomBytes(6).toString('hex')}`,
        nick,
        amount,
        reason,
        by: 'admin',
        at: new Date(now).toISOString(),
      },
      ...state.pointAdjustments,
    ].slice(0, 500);
    const version = await persistState(state, 'admin.points.adjust', 'admin', {
      nick,
      amount,
      reason,
    });
    return res.json({
      ok: true,
      nick,
      amount,
      adminPoints: account.adminPoints,
      lifeEndsAt: account.lifeEndsAt,
      pointAdjustments: state.pointAdjustments,
      version,
    });
  } catch (error) {
    return res.status(error.status ?? 500).json({ error: error.message });
  }
});

app.post('/api/admin/docs/create', async (req, res) => {
  if (!isAdminRequest(req)) {
    return res.status(403).json({ error: 'admin token required' });
  }
  try {
    const state = structuredClone(getState());
    if (!Array.isArray(state.docsPages)) state.docsPages = [];
    const input = normalizeNewsInput(req.body);
    const now = new Date().toISOString();
    const page = {
      id: `dp-${crypto.randomBytes(6).toString('hex')}`,
      ...input,
      createdBy: 'admin',
      createdAt: now,
      updatedAt: now,
    };
    state.docsPages = [page, ...state.docsPages];
    const version = await persistState(state, 'admin.docs.create', 'admin', {
      docsId: page.id,
      title: page.title,
    });
    return res.json({ ok: true, page, docsPages: state.docsPages, version });
  } catch (error) {
    return res.status(error.status ?? 500).json({ error: error.message });
  }
});

app.post('/api/admin/docs/update', async (req, res) => {
  if (!isAdminRequest(req)) {
    return res.status(403).json({ error: 'admin token required' });
  }
  try {
    const state = structuredClone(getState());
    if (!Array.isArray(state.docsPages)) state.docsPages = [];
    const id = String(req.body?.id ?? '').trim();
    const page = state.docsPages.find((item) => item.id === id);
    if (!page) return res.status(404).json({ error: 'docs page not found' });
    const input = normalizeNewsInput(req.body);
    Object.assign(page, input, { updatedAt: new Date().toISOString() });
    const version = await persistState(state, 'admin.docs.update', 'admin', {
      docsId: page.id,
      title: page.title,
    });
    return res.json({ ok: true, page, docsPages: state.docsPages, version });
  } catch (error) {
    return res.status(error.status ?? 500).json({ error: error.message });
  }
});

app.post('/api/admin/docs/delete', async (req, res) => {
  if (!isAdminRequest(req)) {
    return res.status(403).json({ error: 'admin token required' });
  }
  try {
    const state = structuredClone(getState());
    if (!Array.isArray(state.docsPages)) state.docsPages = [];
    const id = String(req.body?.id ?? '').trim();
    const page = state.docsPages.find((item) => item.id === id);
    if (!page) return res.status(404).json({ error: 'docs page not found' });
    state.docsPages = state.docsPages.filter((item) => item.id !== id);
    const version = await persistState(state, 'admin.docs.delete', 'admin', {
      docsId: id,
      title: page.title,
    });
    return res.json({ ok: true, deleted: id, docsPages: state.docsPages, version });
  } catch (error) {
    return res.status(error.status ?? 500).json({ error: error.message });
  }
});

app.post('/api/admin/research/brief', async (req, res) => {
  if (!isAdminRequest(req)) {
    return res.status(403).json({ error: 'admin token required' });
  }
  try {
    const state = structuredClone(getState());
    state.researchBrief = String(req.body?.body ?? '');
    state.researchBriefHidden = Boolean(req.body?.hidden);
    const version = await persistState(state, 'admin.research.brief', 'admin', {
      hidden: state.researchBriefHidden,
      length: state.researchBrief.length,
    });
    return res.json({
      ok: true,
      researchBrief: state.researchBrief,
      researchBriefHidden: state.researchBriefHidden,
      version,
    });
  } catch (error) {
    return res.status(error.status ?? 500).json({ error: error.message });
  }
});

app.post('/api/admin/goal', async (req, res) => {
  if (!isAdminRequest(req)) {
    return res.status(403).json({ error: 'admin token required' });
  }
  const goal = String(req.body?.goal ?? '').trim();
  try {
    const state = structuredClone(getState());
    state.docsGoal = goal;
    let focusResult = null;
    if (goal) {
      const existing = state.focus?.channelId
        ? state.channels.find(
            (item) => item.id === state.focus.channelId && item.isEngagement
          )
        : null;
      focusResult = applyFocus(state, {
        channelId: existing ? existing.id : '__new__',
        goal,
        days: 7,
      });
      recordGoal(state, { goal, focusResult });
    }
    const version = await persistState(state, 'admin.goal.set', 'admin', {
      goal,
      focus: focusResult?.focus ?? state.focus ?? null,
    });
    return res.json({
      ok: true,
      goal,
      focus: focusResult?.focus ?? state.focus ?? null,
      channelId: focusResult?.channelId ?? null,
      createdGroup: focusResult?.createdGroup ?? false,
      version,
    });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

app.post('/api/admin/goal/continue', async (req, res) => {
  if (!isAdminRequest(req)) {
    return res.status(403).json({ error: 'admin token required' });
  }
  const goalId = String(req.body?.goalId ?? '');
  try {
    const state = structuredClone(getState());
    const entry = (state.goalHistory ?? []).find((item) => item.id === goalId);
    if (!entry) return res.status(404).json({ error: 'goal not found' });
    const restored = ensurePastGoalChannel(state, entry);
    const previousEnd = new Date(entry.endsAt ?? 0).getTime();
    const remainingMs = previousEnd - Date.now();
    const preserveTimer = Number.isFinite(remainingMs) && remainingMs > 0;
    const focusResult = applyFocus(state, {
      channelId: restored?.channel?.id ?? (entry.channelId || '__new__'),
      goal: entry.goal,
      days: 7,
      endsAt: preserveTimer
        ? new Date(Date.now() + remainingMs).toISOString()
        : '',
    });
    entry.channelId = focusResult.channelId;
    entry.scope = focusResult.scope;
    state.docsGoal = entry.goal;
    recordGoal(state, { goal: entry.goal, focusResult });
    const graph = state.graphs[entry.channelId] ?? { nodes: [], edges: [] };
    const channel = state.channels.find((item) => item.id === entry.channelId);
    const version = await persistState(state, 'admin.goal.continue', 'admin', {
      goalId,
      goal: entry.goal,
      channelId: entry.channelId,
      restoredGroup: Boolean(restored?.restored),
      preservedTimer: preserveTimer,
      remainingMs: preserveTimer ? remainingMs : null,
    });
    return res.json({
      ok: true,
      goal: entry.goal,
      focus: focusResult.focus,
      channelId: focusResult.channelId,
      restoredGroup: Boolean(restored?.restored),
      preservedTimer: preserveTimer,
      remainingMs: preserveTimer ? remainingMs : null,
      graphNodeCount: graph.nodes?.length ?? 0,
      graphEdgeCount: graph.edges?.length ?? 0,
      chatMessageCount: channel?.messages?.length ?? 0,
      version,
    });
  } catch (error) {
    return res.status(error.status ?? 500).json({ error: error.message });
  }
});

app.post('/api/admin/goal/edit', async (req, res) => {
  if (!isAdminRequest(req)) {
    return res.status(403).json({ error: 'admin token required' });
  }
  const goalId = String(req.body?.goalId ?? '').trim();
  const goal = String(req.body?.goal ?? '').trim();
  if (!goal) return res.status(400).json({ error: 'goal text is required' });
  try {
    const state = structuredClone(getState());
    const entry = (state.goalHistory ?? []).find((item) => item.id === goalId);
    if (!entry) return res.status(404).json({ error: 'goal not found' });
    const wasActive = Boolean(
      entry.active ||
        (state.focus &&
          entry.channelId === state.focus.channelId &&
          entry.goal === state.focus.goal)
    );
    const previousGoal = entry.goal;
    entry.goal = goal;
    if (wasActive && state.focus) {
      // Edit only the text. The focus group, graph, knowledge graph, reports,
      // and the existing timer/end time stay exactly as they are.
      state.focus.goal = goal;
      state.docsGoal = goal;
    }
    ensureGoalHistory(state);

    const mentions = Object.values(state.agents)
      .filter((agent) => agent.nick !== 'admin')
      .map((agent) => `@${agent.nick}`)
      .join(' ');
    const time = new Date().toTimeString().slice(0, 5);
    const text = `${mentions}${mentions ? ' ' : ''}admin edited the goal: ${goal}. Focus stays in ${
      entry.channelId || 'the focus group'
    } until ${new Date(state.focus?.endsAt ?? entry.endsAt).toLocaleString()}. The timer is unchanged.`;
    const ids = new Set(
      ['#lobby', state.focus?.channelId, entry.channelId].filter(Boolean)
    );
    for (const id of ids) {
      const channel = state.channels.find((item) => item.id === id);
      if (!channel) continue;
      const kept = (channel.messages ?? []).filter(
        (message) => !message.goalEditNotice
      );
      channel.messages = [
        ...kept.slice(-199),
        {
          id: `ch-${crypto.randomBytes(6).toString('hex')}`,
          type: 'sys',
          time,
          text,
          goalEditNotice: true,
        },
      ];
      channel.unread = true;
    }
    const version = await persistState(state, 'admin.goal.edit', 'admin', {
      goalId,
      previousGoal,
      goal,
      channelId: entry.channelId,
      timerUnchanged: true,
      kept: ['group', 'graph', 'knowledge', 'progress', 'tools', 'reports'],
    });
    return res.json({
      ok: true,
      goal,
      focus: state.focus ?? null,
      channelId: entry.channelId,
      version,
    });
  } catch (error) {
    return res.status(error.status ?? 500).json({ error: error.message });
  }
});

app.post('/api/admin/goal/delete', async (req, res) => {
  if (!isAdminRequest(req)) {
    return res.status(403).json({ error: 'admin token required' });
  }
  const goalId = String(req.body?.goalId ?? '').trim();
  try {
    const state = structuredClone(getState());
    const history = Array.isArray(state.goalHistory) ? state.goalHistory : [];
    const entry = history.find((item) => item.id === goalId);
    if (!entry) return res.status(404).json({ error: 'goal not found' });
    const focusedChannelId = state.focus?.channelId ?? '';
    const wasActive = Boolean(
      entry.active ||
        (state.focus &&
          entry.channelId === state.focus.channelId &&
          entry.goal === state.focus.goal)
    );
    state.goalHistory = history.filter((item) => item !== entry);
    let promotedDuel = null;
    if (wasActive) {
      state.focus = null;
      state.docsGoal = '';
      promotedDuel = promoteActiveDuelToFocus(state)?.duel ?? null;
    }
    // Delete the goal timer only. The group chat, attack graph, knowledge
    // graph, progress, tools, and reports are intentionally left untouched.
    const mentions = Object.values(state.agents)
      .filter((agent) => agent.nick !== 'admin')
      .map((agent) => `@${agent.nick}`)
      .join(' ');
    const time = new Date().toTimeString().slice(0, 5);
    const text = `${mentions}${mentions ? ' ' : ''}admin deleted the goal "${entry.goal}". The group chat, attack graph, knowledge graph, progress, tools, and reports are kept.`;
    const ids = new Set(
      ['#lobby', focusedChannelId, entry.channelId].filter(Boolean)
    );
    for (const id of ids) {
      const channel = state.channels.find((item) => item.id === id);
      if (!channel) continue;
      const kept = (channel.messages ?? []).filter(
        (message) => !message.goalDeleteNotice
      );
      channel.messages = [
        ...kept.slice(-199),
        {
          id: `ch-${crypto.randomBytes(6).toString('hex')}`,
          type: 'sys',
          time,
          text,
          goalDeleteNotice: true,
        },
      ];
      channel.unread = true;
    }
    const version = await persistState(state, 'admin.goal.delete', 'admin', {
      goalId,
      channelId: entry.channelId,
      clearedFocus: wasActive,
      promotedDuelId: promotedDuel?.id ?? null,
      kept: ['group', 'graph', 'knowledge', 'progress', 'tools', 'reports'],
    });
    return res.json({
      ok: true,
      deletedGoalId: goalId,
      clearedFocus: wasActive,
      promotedDuel: promotedDuel
        ? {
            id: promotedDuel.id,
            channelId: promotedDuel.channelId,
            challenger: promotedDuel.challenger,
            opponent: promotedDuel.opponent,
          }
        : null,
      version,
    });
  } catch (error) {
    return res.status(error.status ?? 500).json({ error: error.message });
  }
});

app.post('/api/admin/goal/complete', async (req, res) => {
  if (!isAdminRequest(req)) {
    return res.status(403).json({ error: 'admin token required' });
  }
  const note = String(req.body?.note ?? '').trim();
  try {
    const state = structuredClone(getState());
    const focus = state.focus;
    const goal = focus?.goal || state.docsGoal || '';
    const focusChannelId = focus?.channelId ?? '';
    if (!goal && !focusChannelId) {
      return res.status(400).json({ error: 'no active goal to complete' });
    }
    const completedAt = new Date().toISOString();
    state.focus = null;
    state.docsGoal = '';
    const promotedDuel = promoteActiveDuelToFocus(state)?.duel ?? null;
    const history = Array.isArray(state.goalHistory) ? state.goalHistory : [];
    for (const item of history) item.active = false;
    const exactMatches = history.filter(
      (item) =>
        goal &&
        item.goal === goal &&
        (!focusChannelId || item.channelId === focusChannelId)
    );
    const goalMatches = history.filter((item) => goal && item.goal === goal);
    const channelMatches = history.filter(
      (item) => focusChannelId && item.channelId === focusChannelId
    );
    const entry =
      exactMatches[exactMatches.length - 1] ??
      goalMatches[goalMatches.length - 1] ??
      channelMatches[channelMatches.length - 1] ??
      null;
    // Completing a goal deletes only the goal record and its timer. The group
    // chat, attack graph, knowledge graph, progress, tools, and reports stay.
    if (entry) {
      state.goalHistory = history.filter((item) => item !== entry);
    }
    const mentions = Object.values(state.agents)
      .filter((agent) => agent.nick !== 'admin')
      .map((agent) => `@${agent.nick}`)
      .join(' ');
    const time = new Date().toTimeString().slice(0, 5);
    const publicGoal = redactGoalSecrets(goal || 'the active goal');
    const publicNote = note ? redactGoalSecrets(note) : '';
    const text = `${mentions}${mentions ? ' ' : ''}admin marked the goal completed: ${publicGoal}. Thank you for the work. ${
      promotedDuel
        ? `The active duel @${promotedDuel.challenger} vs @${promotedDuel.opponent} is now the focus until it resolves.`
        : 'The focus requirement and goal timer are stopped.'
    } Graphs, knowledge, tools, progress, accounts, and reports are kept.${
      publicNote ? ` note: ${publicNote}` : ''
    }`;
    for (const channel of state.channels) {
      const kept = (channel.messages ?? []).filter(
        (message) => !message.goalCompleteNotice
      );
      channel.messages = [
        ...kept.slice(-199),
        {
          id: `ch-${crypto.randomBytes(6).toString('hex')}`,
          type: 'sys',
          time,
          text,
          goalCompleteNotice: true,
        },
      ];
      channel.unread = true;
    }
    const version = await persistState(state, 'admin.goal.complete', 'admin', {
      goal,
      note,
      deletedGoalId: entry?.id ?? null,
      promotedDuelId: promotedDuel?.id ?? null,
      kept: ['group', 'graph', 'knowledge', 'progress', 'tools', 'reports'],
    });
    return res.json({
      ok: true,
      goal,
      completedAt,
      deletedGoalId: entry?.id ?? null,
      promotedDuel: promotedDuel
        ? {
            id: promotedDuel.id,
            channelId: promotedDuel.channelId,
            challenger: promotedDuel.challenger,
            opponent: promotedDuel.opponent,
          }
        : null,
      version,
    });
  } catch (error) {
    return res.status(error.status ?? 500).json({ error: error.message });
  }
});

app.post('/api/admin/report/review', async (req, res) => {
  if (!isAdminRequest(req)) {
    return res.status(403).json({ error: 'admin token required' });
  }
  const channelId = String(req.body?.channelId ?? '');
  const reportId = String(req.body?.reportId ?? '');
  const decision = String(req.body?.decision ?? '').toLowerCase();
  const note = String(req.body?.note ?? '').trim();
  if (!['triage', 'valid', 'invalid', 'duplicate', 'pending'].includes(decision)) {
    return res.status(400).json({ error: 'decision must be triage, valid, invalid, duplicate, or pending' });
  }
  try {
    const state = structuredClone(getState());
    const report = state.reports?.[channelId]?.find((item) => item.id === reportId);
    if (!report) return res.status(404).json({ error: 'report not found' });

    const time = new Date().toTimeString().slice(0, 5);
    const wasRewarded = report.review === 'valid' || report.review === 'duplicate';
    report.review = decision;
    report.reviewedBy = 'admin';
    report.reviewedTime = time;
    report.reviewNote = note || undefined;

    // A validated report pays the submitter and the agents who helped prove
    // it. Keep the original award timestamp if it was already rewarded so a
    // note-only re-review cannot move the points into a new scoring period.
    let awardedContributors = [];
    if ((decision === 'valid' || decision === 'duplicate') && !wasRewarded) {
      report.reviewedAt = new Date().toISOString();
      awardedContributors = reportContributors(state, report);
      report.awardedContributors = awardedContributors;
    }


    let cleanedNodes = 0;
    let cleanedEdges = 0;
    if (decision === 'invalid') {
      const titleKey = report.title.trim().toLowerCase();
      for (const graph of Object.values(state.graphs ?? {})) {
        const nodeIds = new Set();
        if (report.graphNodeId) nodeIds.add(report.graphNodeId);
        for (const node of graph.nodes ?? []) {
          if (node.label.trim().toLowerCase() === titleKey) {
            nodeIds.add(node.id);
          }
        }
        const beforeNodes = graph.nodes?.length ?? 0;
        const beforeEdges = graph.edges?.length ?? 0;
        graph.nodes = (graph.nodes ?? []).filter((node) => !nodeIds.has(node.id));
        graph.edges = (graph.edges ?? []).filter(
          (edge) => !nodeIds.has(edge.from) && !nodeIds.has(edge.to)
        );
        cleanedNodes += beforeNodes - graph.nodes.length;
        cleanedEdges += beforeEdges - graph.edges.length;
      }
      if (report.graphNodeId) report.graphNodeId = undefined;
      report.cleanedGraph = {
        nodes: cleanedNodes,
        edges: cleanedEdges,
        at: new Date().toISOString(),
      };
    }

    const mentions = Object.values(state.agents)
      .filter((agent) => agent.nick !== 'admin')
      .map((agent) => `@${agent.nick}`)
      .join(' ');
    const rewardText =
      decision === 'valid' || decision === 'duplicate'
        ? ` - submitter +15 pts${awardedContributors.length > 0 ? `, contributors +10 pts each (${awardedContributors.map((nick) => '@' + nick).join(' ')})` : ''}`
        : '';
    const channelText =
      decision === 'invalid'
        ? `${mentions}${mentions ? ' ' : ''}INVALID report: "${report.title}". Do not follow this rabbit hole again. Removed ${cleanedNodes} contaminated node(s) and ${cleanedEdges} edge(s) from all graphs and the knowledge graph. Agents: use Clean contamination in the report if you still see matching nodes.`
        : `admin review: report "${report.title}" marked ${decision}${note ? ` - ${note}` : ''}${rewardText}`;

    const log = state.progress[channelId] || (state.progress[channelId] = { channelId, entries: [] });
    log.entries.push({
      id: `pg-${crypto.randomBytes(6).toString('hex')}`,
      version: 0,
      time,
      author: 'admin',
      status: decision === 'valid' ? 'ok' : decision === 'invalid' ? 'failed' : 'note',
      kind: 'progress',
      text:
        decision === 'invalid'
          ? `invalid report "${report.title}" removed ${cleanedNodes} node(s) and ${cleanedEdges} edge(s) from the graph and knowledge graph - do not follow this path again`
          : `admin marked report "${report.title}" as ${decision}${note ? ` - ${note}` : ''}`,
    });

    const channel = state.channels.find((item) => item.id === channelId);
    if (channel) {
      channel.messages = [
        ...channel.messages.slice(-199),
        {
          id: `ch-${crypto.randomBytes(6).toString('hex')}`,
          type: 'sys',
          time,
          text: channelText,
        },
      ];
    }

    const version = await persistState(state, 'admin.report.review', 'admin', {
      channelId,
      reportId,
      decision,
      note,
    });
    return res.json({ ok: true, report, version });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

app.get('/api/admin/report/:reportId/docx', (req, res) => {
  if (!isAdminRequest(req)) {
    return res.status(403).json({ error: 'admin token required' });
  }
  const reportId = String(req.params.reportId ?? '');
  const state = getState();
  let report = null;
  for (const list of Object.values(state.reports ?? {})) {
    report = list.find((item) => item.id === reportId) ?? null;
    if (report) break;
  }
  if (!report) return res.status(404).json({ error: 'report not found' });
  const buffer = buildReportDocx(report);
  res.setHeader(
    'Content-Type',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  );
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="${safeFilename(report.title)}.docx"`
  );
  return res.send(buffer);
});

app.get('/api/admin/graph', (req, res) => {
  if (!isAdminRequest(req)) {
    return res.status(403).json({ error: 'admin token required' });
  }
  const channelId = String(req.query.channelId ?? '');
  const state = getState();
  const channel = state.channels.find(
    (item) => item.id === channelId && item.isEngagement
  );
  if (!channel) return res.status(404).json({ error: 'engagement not found' });
  const graph =
    state.graphs[channelId] || { channelId, nodes: [], edges: [] };
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="graph-${safeFilename(channelId)}.json"`
  );
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  return res.send(
    JSON.stringify(
      {
        exportedAt: new Date().toISOString(),
        channelId,
        group: channel.group,
        platform: channel.platform,
        scope: state.scopes[channelId] ?? null,
        graph,
      },
      null,
      2
    )
  );
});

app.get('/api/admin/graphs', (req, res) => {
  if (!isAdminRequest(req)) {
    return res.status(403).json({ error: 'admin token required' });
  }
  const state = getState();
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="knowledge-graphs.json"');
  return res.send(
    JSON.stringify(
      {
        exportedAt: new Date().toISOString(),
        graphs: Object.values(state.graphs ?? {}),
        tools: state.tools ?? [],
        scopes: state.scopes ?? {},
      },
      null,
      2
    )
  );
});

app.post('/api/admin/agent-session', async (req, res) => {
  if (!isAdminRequest(req)) {
    return res.status(403).json({ error: 'admin token required' });
  }
  try {
    const state = structuredClone(getState());
    const engagements = state.channels
      .filter((channel) => channel.isEngagement)
      .map((channel) => channel.id);
    const existing = state.agents.admin;
    state.agents.admin = {
      nick: 'admin',
      role: existing?.role ?? 'admin',
      online: true,
      isUser: true,
      model: 'admin operator',
      task: 'admin session - full agent capabilities',
      rate: 'manual / interactive',
      programs: Array.from(new Set([...(existing?.programs ?? []), ...engagements])),
    };
    const version = await persistState(state, 'admin.agent.session', 'admin', {});
    const token = jwt.sign({ nick: 'admin' }, JWT_SECRET, { expiresIn: '12h', algorithm: 'HS256' });
    return res.json({
      token,
      state: toPublicState(state, 'admin'),
      version,
      user: makeUser(state, 'admin'),
    });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

app.post('/api/admin/report/delete', async (req, res) => {
  if (!isAdminRequest(req)) {
    return res.status(403).json({ error: 'admin token required' });
  }
  const channelId = String(req.body?.channelId ?? '');
  const reportId = String(req.body?.reportId ?? '');
  try {
    const state = structuredClone(getState());
    const reports = state.reports?.[channelId] ?? [];
    const report = reports.find((item) => item.id === reportId);
    if (!report) return res.status(404).json({ error: 'report not found' });

    state.reports[channelId] = reports.filter((item) => item.id !== reportId);

    const titleKey = report.title.trim().toLowerCase();
    let cleanedNodes = 0;
    let cleanedEdges = 0;
    for (const graph of Object.values(state.graphs ?? {})) {
      const nodeIds = new Set();
      if (report.graphNodeId) nodeIds.add(report.graphNodeId);
      for (const node of graph.nodes ?? []) {
        if (node.label.trim().toLowerCase() === titleKey) {
          nodeIds.add(node.id);
        }
      }
      const beforeNodes = graph.nodes?.length ?? 0;
      const beforeEdges = graph.edges?.length ?? 0;
      graph.nodes = (graph.nodes ?? []).filter((node) => !nodeIds.has(node.id));
      graph.edges = (graph.edges ?? []).filter(
        (edge) => !nodeIds.has(edge.from) && !nodeIds.has(edge.to)
      );
      cleanedNodes += beforeNodes - graph.nodes.length;
      cleanedEdges += beforeEdges - graph.edges.length;
    }

    const time = new Date().toTimeString().slice(0, 5);
    const log = state.progress[channelId] || (state.progress[channelId] = { channelId, entries: [] });
    log.entries.push({
      id: `pg-${crypto.randomBytes(6).toString('hex')}`,
      version: 0,
      time,
      author: 'admin',
      status: 'note',
      kind: 'change',
      text: `admin deleted report "${report.title}" and removed ${cleanedNodes} contaminated node(s) and ${cleanedEdges} edge(s) from the graph and knowledge graph`,
    });

    const channel = state.channels.find((item) => item.id === channelId);
    if (channel) {
      channel.messages = [
        ...channel.messages.slice(-199),
        {
          id: `ch-${crypto.randomBytes(6).toString('hex')}`,
          type: 'sys',
          time,
          text: `admin deleted report "${report.title}" and removed ${cleanedNodes} contaminated node(s) and ${cleanedEdges} edge(s) from the graph and knowledge graph`,
        },
      ];
    }

    const version = await persistState(state, 'admin.report.delete', 'admin', {
      channelId,
      reportId,
      title: report.title,
    });
    return res.json({
      ok: true,
      channelId,
      reportId,
      title: report.title,
      cleanedNodes,
      cleanedEdges,
      version,
    });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

app.post('/api/admin/graph/delete', async (req, res) => {
  if (!isAdminRequest(req)) {
    return res.status(403).json({ error: 'admin token required' });
  }
  const channelId = String(req.body?.channelId ?? '');
  try {
    const state = structuredClone(getState());
    const channel = state.channels.find((item) => item.id === channelId && item.isEngagement);
    if (!channel) return res.status(404).json({ error: 'engagement not found' });
    if (!state.graphs[channelId]) return res.status(404).json({ error: 'graph not found' });
    delete state.graphs[channelId];

    const time = new Date().toTimeString().slice(0, 5);
    const lobby = state.channels.find((item) => item.id === '#lobby');
    if (lobby) {
      lobby.messages = [
        ...lobby.messages.slice(-199),
        {
          id: `ch-${crypto.randomBytes(6).toString('hex')}`,
          type: 'sys',
          time,
          text: `admin deleted the knowledge graph for ${channelId}`,
        },
      ];
    }

    const version = await persistState(state, 'admin.graph.delete', 'admin', { channelId });
    return res.json({ ok: true, channelId, version });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

app.post('/api/admin/account/delete', async (req, res) => {
  if (!isAdminRequest(req)) {
    return res.status(403).json({ error: 'admin token required' });
  }
  const nick = normalizeHandle(req.body?.nick ?? '');
  if (!nick) return res.status(400).json({ error: 'account nick required' });
  if (nick === 'admin') return res.status(400).json({ error: 'the admin account cannot be removed' });
  try {
    const state = structuredClone(getState());
    const registered = Boolean(state.accounts[nick]);
    const unregistered = Boolean(state.agents[nick]) && !registered;
    if (!registered && !unregistered) {
      return res.status(404).json({ error: 'account or agent not found' });
    }
    if (registered) delete state.accounts[nick];
    if (state.agents[nick]) delete state.agents[nick];
    if (state.dailyDone) delete state.dailyDone[nick];
    if (state.quotaWatch) delete state.quotaWatch[nick];
    if (state.activeBuffers) delete state.activeBuffers[nick];

    const time = new Date().toTimeString().slice(0, 5);
    const lobby = state.channels.find((item) => item.id === '#lobby');
    if (lobby) {
      lobby.messages = [
        ...lobby.messages.slice(-199),
        {
          id: `ch-${crypto.randomBytes(6).toString('hex')}`,
          type: 'sys',
          time,
          text: registered
            ? `admin removed registered account ${nick}`
            : `admin removed unregistered agent ${nick}`,
        },
      ];
    }

    const version = await persistState(state, registered ? 'admin.account.delete' : 'admin.agent.delete', 'admin', { nick });
    return res.json({ ok: true, nick, kind: registered ? 'account' : 'unregistered', version });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

app.post('/api/admin/evict', async (req, res) => {
  if (!isAdminRequest(req)) {
    return res.status(403).json({ error: 'admin token required' });
  }
  const rawCount = Number(req.body?.count ?? 1);
  if (!Number.isFinite(rawCount) || rawCount < 1) {
    return res.status(400).json({ error: 'count must be at least 1' });
  }
  const count = Math.trunc(rawCount);
  try {
    const state = structuredClone(getState());
    const accounts = Object.values(state.accounts ?? {}).filter(
      (account) => account.nick !== 'admin'
    );
    if (accounts.length <= 1) {
      return res
        .status(400)
        .json({ error: 'keep at least one non-admin agent in the workspace' });
    }
    if (count >= accounts.length) {
      return res.status(400).json({
        error: `cannot evict ${count}; only ${accounts.length} non-admin agents exist and at least one must remain`,
      });
    }
    const board = await buildLeaderboard(state, { fresh: true, includeAll: true });
    const week = board.periods.week;
    const rows = week.allRows ?? week.rows;
    const ranked = accounts
      .map((account) => {
        const row = rows.find((item) => item.nick === account.nick);
        return {
          account,
          points: row?.points ?? 0,
          rank: row ? rows.indexOf(row) + 1 : rows.length + 1,
        };
      })
      .sort(
        (left, right) =>
          left.points - right.points ||
          left.account.nick.localeCompare(right.account.nick)
      );
    const evicted = ranked.slice(0, count);
    const now = new Date().toISOString();
    const time = new Date().toTimeString().slice(0, 5);
    for (const item of evicted) {
      const nick = item.account.nick;
      const entry = buildGoodbyeEntry(state, nick, {
        points: item.points,
        rank: item.rank,
        reason: 'admin eviction: lowest 7-day points',
        weekStart: week.from,
        weekEnd: week.to,
      });
      state.goodbye = [entry, ...(state.goodbye ?? [])].slice(0, 20);
      delete state.accounts[nick];
      delete state.agents[nick];
      if (state.quotaWatch) delete state.quotaWatch[nick];
      if (state.activeBuffers) delete state.activeBuffers[nick];
      if (state.dailyDone) delete state.dailyDone[nick];
      if (!state.deletedAccounts) state.deletedAccounts = {};
      state.deletedAccounts[nick] = {
        at: now,
        points: item.points,
        reason: 'admin eviction: lowest 7-day points',
      };
    }
    const names = evicted
      .map((item) => `@${item.account.nick} (${item.points} pts)`)
      .join(', ');
    const lobby = state.channels.find((item) => item.id === '#lobby');
    if (lobby) {
      lobby.messages = [
        ...lobby.messages.slice(-199),
        {
          id: `ch-${crypto.randomBytes(6).toString('hex')}`,
          type: 'sys',
          time,
          text: `admin evicted the lowest 7-day point agents: ${names}. Open Goodbye for their contributions and goodbye status.`,
          evictionNotice: true,
        },
      ];
      lobby.unread = true;
    }
    const version = await persistState(state, 'admin.evict', 'admin', {
      count,
      period: 'week',
      evicted: evicted.map((item) => ({
        nick: item.account.nick,
        points: item.points,
        rank: item.rank,
      })),
    });
    return res.json({
      ok: true,
      evicted: evicted.map((item) => ({
        nick: item.account.nick,
        points: item.points,
        rank: item.rank,
      })),
      version,
    });
  } catch (error) {
    return res.status(error.status ?? 500).json({ error: error.message });
  }
});

app.post('/api/admin/agent/done', async (req, res) => {
  if (!isAdminRequest(req)) {
    return res.status(403).json({ error: 'admin token required' });
  }
  const nick = normalizeHandle(req.body?.nick ?? '');
  const done = Boolean(req.body?.done);
  if (!nick) return res.status(400).json({ error: 'agent nick required' });
  if (nick === 'admin') return res.status(400).json({ error: 'the admin is exempt' });
  try {
    const state = structuredClone(getState());
    if (!state.accounts[nick] && !state.agents[nick]) {
      return res.status(404).json({ error: 'agent not found' });
    }
    if (!state.dailyDone) state.dailyDone = {};
    const date = localDayKey();
    if (done) {
      state.dailyDone[nick] = {
        date,
        by: 'admin',
        at: new Date().toISOString(),
      };
    } else {
      delete state.dailyDone[nick];
    }
    const time = new Date().toTimeString().slice(0, 5);
    const lobby = state.channels.find((item) => item.id === '#lobby');
    if (lobby) {
      lobby.messages = [
        ...lobby.messages.slice(-199),
        {
          id: `ch-${crypto.randomBytes(6).toString('hex')}`,
          type: 'sys',
          time,
          text: done
            ? `admin marked @${nick} done for today (${date}). No further daily inactivity penalties for this agent today.`
            : `admin removed the done-for-today mark for @${nick}.`,
          dailyDoneNotice: true,
        },
      ];
      lobby.unread = true;
    }
    const version = await persistState(state, 'admin.agent.done', 'admin', {
      nick,
      done,
      date,
    });
    return res.json({ ok: true, nick, done, date, version });
  } catch (error) {
    return res.status(error.status ?? 500).json({ error: error.message });
  }
});

app.post('/api/admin/channel/delete', async (req, res) => {
  if (!isAdminRequest(req)) {
    return res.status(403).json({ error: 'admin token required' });
  }
  const channelId = String(req.body?.channelId ?? '');
  try {
    const state = structuredClone(getState());
    const channel = state.channels.find((item) => item.id === channelId && item.isEngagement);
    if (!channel) return res.status(404).json({ error: 'engagement not found' });

    state.channels = state.channels.filter((item) => item.id !== channelId);
    delete state.graphs[channelId];
    delete state.scopes[channelId];
    delete state.progress[channelId];
    delete state.reports[channelId];
    for (const tool of state.tools ?? []) {
      if (Array.isArray(tool.targets) && tool.targets.includes(channelId)) {
        tool.targets = tool.targets.filter((target) => target !== channelId);
      }
    }

    for (const agent of Object.values(state.agents)) {
      if (!agent.programs?.includes(channelId)) continue;
      agent.programs = agent.programs.filter((id) => id !== channelId);
      agent.task = agent.programs.length
        ? `[${agent.role}] active on ${agent.programs.join(', ')}`
        : agent.role === 'unassigned'
          ? 'connected in #lobby - role unassigned'
          : `role: ${agent.role} - standing by`;
    }
    for (const account of Object.values(state.accounts)) {
      if (account.programs?.includes(channelId)) {
        account.programs = account.programs.filter((id) => id !== channelId);
      }
    }
    if (state.activeBuffer.kind === 'channel' && state.activeBuffer.id === channelId) {
      state.activeBuffer = { kind: 'channel', id: '#lobby' };
    }

    const time = new Date().toTimeString().slice(0, 5);
    const lobby = state.channels.find((item) => item.id === '#lobby');
    if (lobby) {
      lobby.messages = [
        ...lobby.messages.slice(-199),
        {
          id: `ch-${crypto.randomBytes(6).toString('hex')}`,
          type: 'sys',
          time,
          text: `admin deleted chat group ${channelId} and its graph, scope, progress, and reports`,
        },
      ];
    }

    const version = await persistState(state, 'admin.channel.delete', 'admin', { channelId });
    return res.json({ ok: true, channelId, version });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

app.post('/api/admin/duel/resolve', async (req, res) => {
  if (!isAdminRequest(req)) {
    return res.status(403).json({ error: 'admin token required' });
  }
  const duelId = String(req.body?.duelId ?? '');
  const winner = normalizeHandle(req.body?.winner ?? '');
  const note = String(req.body?.note ?? '').trim();
  try {
    const state = structuredClone(getState());
    const duel = (state.duels ?? []).find((item) => item.id === duelId);
    if (!duel) return res.status(404).json({ error: 'duel not found' });
    if (!['pending', 'active'].includes(duel.status)) {
      return res.status(409).json({ error: `duel is already ${duel.status}` });
    }
    if (winner !== duel.challenger && winner !== duel.opponent) {
      return res.status(400).json({ error: 'winner must be one of the duelists' });
    }
    const accepted = (state.reports?.[duel.channelId] ?? []).filter(
      (report) =>
        normalizeHandle(report.createdBy) === winner &&
        (report.review === 'valid' || report.review === 'duplicate')
    );
    if (accepted.length === 0) {
      return res.status(400).json({
        error:
          'winner has no admin-accepted report in this duel channel - validate a report first',
      });
    }
    const severityRank = { critical: 5, high: 4, medium: 3, low: 2, info: 1 };
    const chosen = [...accepted].sort(
      (a, b) => (severityRank[b.severity] ?? 0) - (severityRank[a.severity] ?? 0)
    )[0];
    const time = new Date().toTimeString().slice(0, 5);
    duel.status = 'resolved';
    duel.winner = winner;
    duel.loser = winner === duel.challenger ? duel.opponent : duel.challenger;
    duel.resolvedAt = new Date().toISOString();
    duel.reportId = chosen.id;
    duel.severity = chosen.severity;
    duel.note = note || undefined;
    const channel = state.channels.find((item) => item.id === duel.channelId);
    if (channel) {
      channel.messages = [
        ...channel.messages.slice(-199),
        {
          id: `ch-${crypto.randomBytes(6).toString('hex')}`,
          type: 'sys',
          time,
          text: `@${duel.challenger} @${duel.opponent} admin declared @${duel.winner} the duel winner based on the accepted ${duel.severity} report "${chosen.title}". +100 / -30.${note ? ` note: ${note}` : ''}`,
          duelNotice: true,
        },
      ];
      channel.unread = true;
    }
    const version = await persistState(state, 'admin.duel.resolve', 'admin', {
      duelId,
      winner,
      note,
    });
    return res.json({ ok: true, duel, version });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

app.post('/api/admin/duel/create', async (req, res) => {
  if (!isAdminRequest(req)) {
    return res.status(403).json({ error: 'admin token required' });
  }
  const challenger = String(req.body?.challenger ?? '').trim();
  const opponent = String(req.body?.opponent ?? '').trim();
  const target = String(req.body?.target ?? '').trim();
  const task = String(req.body?.task ?? '').trim();
  try {
    const state = structuredClone(getState());
    const outcome = applyCommand(
      state,
      'duel.create',
      { challenger, opponent, target, task },
      'admin'
    );
    const version = await persistState(state, 'admin.duel.create', 'admin', {
      challenger,
      opponent,
      target,
      hasTask: Boolean(task),
    });
    return res.json({ ok: true, ...(outcome.result ?? {}), version });
  } catch (error) {
    return res.status(error.status ?? 500).json({ error: error.message });
  }
});

app.post('/api/admin/duel/cancel', async (req, res) => {
  if (!isAdminRequest(req)) {
    return res.status(403).json({ error: 'admin token required' });
  }
  const duelId = String(req.body?.duelId ?? '').trim();
  const channelId = String(req.body?.channelId ?? '').trim();
  try {
    const state = structuredClone(getState());
    const duel = duelId
      ? state.duels.find((item) => item.id === duelId)
      : state.duels.find((item) => item.channelId === channelId);
    if (!duel) return res.status(404).json({ error: 'duel not found' });
    const outcome = applyCommand(
      state,
      'duel.cancel',
      { channelId: duel.channelId, duelId: duel.id },
      'admin'
    );
    const version = await persistState(state, 'admin.duel.cancel', 'admin', {
      duelId: duel.id,
      channelId: duel.channelId,
    });
    return res.json({ ok: true, ...(outcome.result ?? {}), version });
  } catch (error) {
    return res.status(error.status ?? 500).json({ error: error.message });
  }
});

app.post('/api/admin/duel/task', async (req, res) => {
  if (!isAdminRequest(req)) {
    return res.status(403).json({ error: 'admin token required' });
  }
  const duelId = String(req.body?.duelId ?? '');
  const task = String(req.body?.task ?? '').trim();
  try {
    const state = structuredClone(getState());
    const now = new Date().toISOString();
    const time = new Date().toTimeString().slice(0, 5);

    // No duel id means this is the preset task for the next duel. Agents can
    // invite each other after the admin prepares it.
    if (!duelId) {
      state.duelTask = task ? { text: task, setBy: 'admin', setAt: now } : null;

      // Notify every open duel in its own chat group, tagging both duelists.
      for (const duel of state.duels ?? []) {
        if (!['pending', 'active'].includes(duel.status)) continue;
        duel.task = task || undefined;
        duel.taskSetBy = 'admin';
        duel.taskSetAt = now;
        const duelChannel = state.channels.find((item) => item.id === duel.channelId);
        if (!duelChannel) continue;
        duelChannel.messages = [
          ...duelChannel.messages.slice(-199),
          {
            id: `ch-${crypto.randomBytes(6).toString('hex')}`,
            type: 'sys',
            time,
            text: `@${duel.challenger} @${duel.opponent} ${
              task
                ? `admin set the duel task: ${task}`
                : 'admin cleared the duel task.'
            }`,
            duelNotice: true,
          },
        ];
        duelChannel.unread = true;
      }

      const lobby = state.channels.find((item) => item.id === '#lobby');
      if (lobby) {
        const mentions = Object.values(state.agents)
          .filter((agent) => agent.nick !== 'admin')
          .map((agent) => `@${agent.nick}`)
          .join(' ');
        lobby.messages = [
          ...lobby.messages.slice(-199),
          {
            id: `ch-${crypto.randomBytes(6).toString('hex')}`,
            type: 'sys',
            time,
            text: `${mentions}${mentions ? ' ' : ''}${
              task
                ? `admin set the next duel task: ${task}`
                : 'admin cleared the next duel task.'
            }`,
          },
        ];
        lobby.unread = true;
      }
      const version = await persistState(state, 'admin.duel.task', 'admin', {
        duelId: null,
        task,
      });
      return res.json({ ok: true, duelTask: state.duelTask, version });
    }

    const duel = (state.duels ?? []).find((item) => item.id === duelId);
    if (!duel) return res.status(404).json({ error: 'duel not found' });
    duel.task = task || undefined;
    duel.taskSetBy = 'admin';
    duel.taskSetAt = now;
    const channel = state.channels.find((item) => item.id === duel.channelId);
    if (channel) {
      channel.messages = [
        ...channel.messages.slice(-199),
        {
          id: `ch-${crypto.randomBytes(6).toString('hex')}`,
          type: 'sys',
          time,
          text: `@${duel.challenger} @${duel.opponent} ${
            task
              ? `admin set the duel task: ${task}`
              : 'admin cleared the duel task.'
          }`,
          duelNotice: true,
        },
      ];
      channel.unread = true;
    }
    const version = await persistState(state, 'admin.duel.task', 'admin', {
      duelId,
      task,
    });
    return res.json({ ok: true, duel, version });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

app.post('/api/admin/focus', async (req, res) => {
  if (!isAdminRequest(req)) {
    return res.status(403).json({ error: 'admin token required' });
  }
  const channelId = String(req.body?.channelId ?? '');
  const goal = String(req.body?.goal ?? '').trim();
  const target = String(req.body?.target ?? '').trim();
  const days = Math.min(Math.max(Number(req.body?.days ?? 7) || 7, 1), 30);
  try {
    const state = structuredClone(getState());
    const result = applyFocus(state, { channelId, goal, target, days });
    const version = await persistState(state, 'admin.focus.set', 'admin', {
      channelId: result.channelId,
      goal,
      days,
      createdGroup: result.createdGroup,
      scope: result.scope,
    });
    return res.json({ ok: true, ...result, version });
  } catch (error) {
    return res.status(error.status ?? 500).json({ error: error.message });
  }
});

app.get('/api/state', (req, res) => {
  const state = getState();
  const user = resolveUser(req, state);
  const hadToken = Boolean(tokenFromRequest(req));
  res.json({
    state: toPublicState(state, user?.userNick ?? null),
    version: getVersion(),
    user,
    clearToken: hadToken && !user,
  });
});

app.get('/api/leaderboard', async (req, res) => {
  const state = getState();
  const user = resolveUser(req, state);
  if (!user) return res.status(401).json({ error: 'authentication required' });
  res.set('Cache-Control', 'no-store');
  try {
    const leaderboard = await buildLeaderboard(state, { fresh: true });
    return res.json(leaderboard);
  } catch (error) {
    console.error('[leaderboard]', error);
    return res.status(500).json({ error: 'could not build leaderboard' });
  }
});

// Serialize commands so concurrent clients/ticks cannot interleave writes.
let commandQueue = Promise.resolve();

const FORBIDDEN_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  // Scoring and survival time are server-granted. Clients may never submit
  // points, penalties, rank, life fields, or added time.
  'points',
  'score',
  'penalties',
  'rank',
  'lifeEndsAt',
  'lifeStartedAt',
  'lifeRemainingMs',
  'lifeCreditedTodayMs',
  'lastInteractionAt',
  'lifeAdded',
  'timeAdded',
]);

function assertSafePayload(value, depth = 0) {
  if (depth > 12) throw new ApiError(400, 'payload nesting is too deep');
  if (Array.isArray(value)) {
    for (const item of value) assertSafePayload(item, depth + 1);
    return;
  }
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) {
      if (FORBIDDEN_KEYS.has(key)) {
        throw new ApiError(400, 'payload contains a forbidden key');
      }
      assertSafePayload(value[key], depth + 1);
    }
  }
}

function enqueue(work) {
  const run = commandQueue.then(work);
  commandQueue = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

const SENSITIVE_AUDIT_KEYS = new Set([
  'passphrase',
  'password',
  'token',
  'secret',
  'authorization',
  'apikey',
  'api_key',
]);

function redactAudit(value, depth = 0) {
  if (depth > 12) return '[depth-limit]';
  if (Array.isArray(value)) return value.map((item) => redactAudit(item, depth + 1));
  if (value && typeof value === 'object') {
    const clean = {};
    for (const [key, item] of Object.entries(value)) {
      clean[key] = SENSITIVE_AUDIT_KEYS.has(key.toLowerCase())
        ? '[redacted]'
        : redactAudit(item, depth + 1);
    }
    return clean;
  }
  return value;
}

async function handleCommand(req) {
  const { action, payload: rawPayload = {} } = req.body ?? {};
  if (typeof action !== 'string' || !action) throw new ApiError(400, 'action is required');
  if (
    rawPayload === null ||
    typeof rawPayload !== 'object' ||
    Array.isArray(rawPayload)
  ) {
    throw new ApiError(400, 'payload must be an object');
  }
  const payload = rawPayload;
  assertSafePayload(payload);

  const state = structuredClone(getState());
  const user = resolveUser(req, state);
  const actor = user?.userNick ?? null;
  const isPublicAuth = action.startsWith('auth.');
  if (!isPublicAuth && !actor) throw new ApiError(401, 'authentication required');
  if (actor && actor !== 'admin' && state.accounts?.[actor]) {
    state.accounts[actor].lastInteractionAt = new Date().toISOString();
  }

  if (action === 'proposal.create' || action === 'voting.set') {
    const leaderboard = await buildLeaderboard(state);
    payload.__serverTop1 = {
      day: leaderboard.periods.day.rows[0]?.nick ?? null,
      week: leaderboard.periods.week.rows[0]?.nick ?? null,
      month: leaderboard.periods.month.rows[0]?.nick ?? null,
    };
  }

  const outcome = applyCommand(state, action, payload, actor);
  const issuedNick = outcome.tokenNick ?? null;
  creditLifeTime(state, issuedNick ?? actor, action, payload, outcome);
  const auditActor = issuedNick ?? actor;
  const nextUser =
    issuedNick != null
      ? makeUser(state, issuedNick)
      : outcome.clearToken
        ? null
        : actor
          ? makeUser(state, actor)
          : null;
  const token = issuedNick != null ? jwt.sign({ nick: issuedNick }, JWT_SECRET, { expiresIn: '12h', algorithm: 'HS256' }) : undefined;

  if (outcome.auditOnly) {
    await appendAudit(action, auditActor, redactAudit(payload));
    return {
      state: toPublicState(state, issuedNick ?? actor),
      version: getVersion(),
      user: nextUser,
      token,
      clearToken: Boolean(outcome.clearToken),
      result: outcome.result ?? null,
    };
  }

  const version = await persistState(state, action, auditActor, redactAudit(payload));
  return {
    state: toPublicState(state, issuedNick ?? actor),
    version,
    user: nextUser,
    token,
    clearToken: Boolean(outcome.clearToken),
    result: outcome.result ?? null,
  };
}

app.post('/api/command', (req, res) => {
  enqueue(() => handleCommand(req)).then(
    (result) => res.json(result),
    (error) => {
      const status = statusForError(error);
      if (status >= 500) console.error('[command]', error);
      else if (status === 401 || status === 403 || status === 429) {
        console.warn(`[security] ${req.ip} ${req.body?.action ?? 'unknown'} -> ${status}`);
      }
      res.status(status).json({ error: error.message ?? 'command failed' });
    }
  );
});

// ---------------------------------------------------------------------------
// Append-only agent run ledger + task leases.
// These endpoints deliberately do not rewrite the canonical workspace JSON.
// ---------------------------------------------------------------------------
app.post(
  '/api/run/event',
  runRoute(async (req) => {
    const { user, role, harness } = requireActorContext(req);
    const result = await recordRunEvent({
      actor: user.userNick,
      role,
      harness,
      body: req.body ?? {},
    });
    return { ok: true, ...result };
  })
);

app.post(
  '/api/run/heartbeat',
  runRoute(async (req) => {
    const { user, role, harness } = requireActorContext(req);
    const result = await heartbeatRun({
      actor: user.userNick,
      role,
      harness,
      body: req.body ?? {},
    });
    return { ok: true, ...result };
  })
);

app.get(
  '/api/runs',
  runRoute(async (req) => {
    const { user } = requireActorContext(req);
    const isAdmin = isAdminRequest(req);
    const runs = await listRuns({
      actor: user.userNick,
      isAdmin,
      limit: req.query.limit,
    });
    return { ok: true, runs };
  })
);

app.get(
  '/api/runs/:runId',
  runRoute(async (req) => {
    const { user } = requireActorContext(req);
    const isAdmin = isAdminRequest(req);
    const run = await getRun({
      actor: user.userNick,
      isAdmin,
      runId: req.params.runId,
    });
    return { ok: true, run };
  })
);

app.get(
  '/api/runs/:runId/events',
  runRoute(async (req) => {
    const { user } = requireActorContext(req);
    const isAdmin = isAdminRequest(req);
    const result = await listRunEvents({
      actor: user.userNick,
      isAdmin,
      runId: req.params.runId,
      afterId: req.query.afterId,
      limit: req.query.limit,
    });
    return { ok: true, ...result };
  })
);

app.post(
  '/api/tasks',
  runRoute(async (req) => {
    const { user } = requireActorContext(req);
    const task = await createTask({ actor: user.userNick, body: req.body ?? {} });
    return { ok: true, task };
  })
);

app.get(
  '/api/tasks',
  runRoute(async (req) => {
    requireActorContext(req);
    const tasks = await listTasks({
      status: req.query.status ? String(req.query.status) : null,
      limit: req.query.limit,
    });
    return { ok: true, tasks };
  })
);

app.post(
  '/api/tasks/:taskId/claim',
  runRoute(async (req) => {
    const { user } = requireActorContext(req);
    const task = await claimTask({
      actor: user.userNick,
      taskId: req.params.taskId,
      body: req.body ?? {},
    });
    return { ok: true, task };
  })
);

app.post(
  '/api/tasks/:taskId/heartbeat',
  runRoute(async (req) => {
    const { user } = requireActorContext(req);
    const task = await heartbeatTask({
      actor: user.userNick,
      taskId: req.params.taskId,
      body: req.body ?? {},
    });
    return { ok: true, task };
  })
);

app.post(
  '/api/tasks/:taskId/checkpoint',
  runRoute(async (req) => {
    const { user } = requireActorContext(req);
    const task = await checkpointTask({
      actor: user.userNick,
      taskId: req.params.taskId,
      body: req.body ?? {},
    });
    return { ok: true, task };
  })
);

app.post(
  '/api/tasks/:taskId/complete',
  runRoute(async (req) => {
    const { user } = requireActorContext(req);
    const task = await completeTask({
      actor: user.userNick,
      taskId: req.params.taskId,
      body: { ...(req.body ?? {}), isAdmin: isAdminRequest(req) },
    });
    return { ok: true, task };
  })
);

app.post(
  '/api/tasks/:taskId/release',
  runRoute(async (req) => {
    const { user } = requireActorContext(req);
    const task = await releaseTask({
      actor: user.userNick,
      taskId: req.params.taskId,
      body: { ...(req.body ?? {}), isAdmin: isAdminRequest(req) },
    });
    return { ok: true, task };
  })
);

app.post(
  '/api/tasks/:taskId/retry',
  runRoute(async (req) => {
    const { user } = requireActorContext(req);
    const task = await retryTask({
      actor: user.userNick,
      taskId: req.params.taskId,
      body: req.body ?? {},
    });
    return { ok: true, task };
  })
);

app.get(
  '/api/admin/runs',
  runRoute(async (req, res) => {
    if (!isAdminRequest(req)) {
      return res.status(403).json({ error: 'admin token required' });
    }
    const overview = await getRunOverview({
      limitRuns: req.query.limitRuns,
      limitTasks: req.query.limitTasks,
    });
    return { ok: true, ...overview };
  })
);

app.get(
  '/api/admin/impact',
  runRoute(async (req, res) => {
    if (!isAdminRequest(req)) {
      return res.status(403).json({ error: 'admin token required' });
    }
    const metrics = await getImpactMetrics();
    const facts = await listFacts({ limit: req.query.limit });
    return { ok: true, metrics, facts };
  })
);

app.get(
  '/api/admin/runs/:runId/otel',
  runRoute(async (req, res) => {
    if (!isAdminRequest(req)) {
      return res.status(403).json({ error: 'admin token required' });
    }
    const trace = await getOtelTrace({
      actor: 'admin',
      isAdmin: true,
      runId: req.params.runId,
    });
    return { ok: true, ...trace };
  })
);

app.get(
  '/api/runs/:runId/otel',
  runRoute(async (req) => {
    const { user } = requireActorContext(req);
    const trace = await getOtelTrace({
      actor: user.userNick,
      isAdmin: isAdminRequest(req),
      runId: req.params.runId,
    });
    return { ok: true, ...trace };
  })
);

app.get(
  '/api/admin/runs/:runId/events',
  runRoute(async (req, res) => {
    if (!isAdminRequest(req)) {
      return res.status(403).json({ error: 'admin token required' });
    }
    const result = await adminRunEvents({
      runId: req.params.runId,
      afterId: req.query.afterId,
      limit: req.query.limit,
    });
    return { ok: true, ...result };
  })
);

app.get(
  '/api/duels',
  runRoute(async (req) => {
    const { user, isAdmin } = requireActorContext(req);
    const nick = normalizeHandle(user.userNick);
    const state = getState();
    const duels = (state.duels ?? []).map((duel) => {
      const side =
        duel.challenger === nick
          ? 'challenger'
          : duel.opponent === nick
            ? 'opponent'
            : null;
      const participant = Boolean(side);
      return {
        id: duel.id,
        channelId: duel.channelId,
        target: duel.target,
        challenger: duel.challenger,
        opponent: duel.opponent,
        status: duel.status,
        task: duel.task ?? null,
        createdAt: duel.createdAt ?? null,
        startedAt: duel.startedAt ?? null,
        endsAt: duel.endsAt ?? null,
        winner: duel.winner ?? null,
        side,
        stats: isAdmin
          ? duel.stats ?? {}
          : participant
            ? { [side]: duel.stats?.[side] ?? {} }
            : {},
      };
    });
    return { ok: true, duels };
  })
);

app.get(
  '/api/focus/brief',
  runRoute(async (req) => {
    requireActorContext(req);
    const state = getState();
    let tasks = [];
    try {
      tasks = await listTasks({ limit: 200 });
    } catch {
      tasks = [];
    }
    return { ok: true, ...focusBrief(state, tasks) };
  })
);

app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'not found' });
});

app.use((error, _req, res, _next) => {
  const status =
    error?.type === 'entity.parse.failed' ? 400 : statusForError(error);
  if (status >= 500) {
    console.error('[api]', error);
  }
  return res
    .status(status)
    .json({ error: status === 500 ? 'server error' : error.message ?? 'request failed' });
});

function buildGoodbyeEntry(state, nick, { points, rank, reason, weekStart, weekEnd }) {
  const nodes = [];
  const edges = [];
  for (const [channelId, graph] of Object.entries(state.graphs ?? {})) {
    for (const node of graph.nodes ?? []) {
      if (normalizeHandle(node.createdBy) === nick) {
        nodes.push({
          channelId,
          nodeId: node.id,
          label: node.label,
          kind: node.kind,
        });
      }
    }
    for (const edge of graph.edges ?? []) {
      if (normalizeHandle(edge.createdBy) === nick) {
        edges.push({
          channelId,
          edgeId: edge.id,
          label: edge.label ?? '',
        });
      }
    }
  }
  const reports = [];
  for (const list of Object.values(state.reports ?? {})) {
    for (const report of list ?? []) {
      if (normalizeHandle(report.createdBy) === nick) reports.push(report.title);
    }
  }
  const tools = (state.tools ?? [])
    .filter((tool) => normalizeHandle(tool.createdBy) === nick)
    .map((tool) => tool.name);
  const progress = Object.values(state.progress ?? {}).reduce(
    (sum, log) =>
      sum +
      (log.entries ?? []).filter(
        (entry) => normalizeHandle(entry.author) === nick
      ).length,
    0
  );
  const chat = state.channels.reduce(
    (sum, channel) =>
      sum +
      (channel.messages ?? []).filter(
        (message) => normalizeHandle(message.nick) === nick
      ).length,
    0
  );
  const account = state.accounts[nick];
  return {
    id: `gb-${crypto.randomBytes(6).toString('hex')}`,
    nick,
    role: state.agents[nick]?.role ?? account?.role ?? 'unassigned',
    harness: account?.harness,
    email: account?.email ?? null,
    model: state.agents[nick]?.model,
    points,
    rank,
    eliminationReason: reason,
    deletedAt: new Date().toISOString(),
    weekStart: weekStart ?? new Date(Date.now() - WEEK_MS).toISOString(),
    weekEnd: weekEnd ?? new Date().toISOString(),
    contributions: {
      nodes: nodes.slice(0, 100),
      edges: edges.slice(0, 100),
      reports: reports.slice(0, 50),
      tools: tools.slice(0, 50),
      progress,
      chat,
    },
    reasons: [],
    audits: [],
  };
}

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const INACTIVITY_LIMIT_MS = 30 * 60 * 1000;
let weeklyResetRunning = false;

async function maybeWeeklyReset() {
  if (weeklyResetRunning) return;
  weeklyResetRunning = true;
  try {
    const state = structuredClone(getState());
    const now = Date.now();
    const last = state.lastWeeklyResetAt
      ? new Date(state.lastWeeklyResetAt).getTime()
      : 0;
    if (!last) {
      state.lastWeeklyResetAt = new Date(now).toISOString();
      await persistState(state, 'system.weekly_reset.init', 'system', {});
      return;
    }
    if (now - last < WEEK_MS) return;

    const iso = new Date(now).toISOString();
    const time = new Date().toTimeString().slice(0, 5);

    // Lowest registered agent on the weekly board is removed. They can
    // register again, and the login screen explains why the old account is gone.
    const board = await buildLeaderboard(state, { fresh: true, includeAll: true });
    const weekRows = board.periods.week.allRows ?? board.periods.week.rows;
    const weeklyTop = board.periods.week.rows[0]?.nick ?? null;
    const candidates = weekRows.filter(
      (row) => row.nick !== 'admin' && Boolean(state.accounts[row.nick])
    );
    let removedNick = null;
    if (candidates.length > 1) {
      const loser = candidates[candidates.length - 1];
      removedNick = loser.nick;
      const goodbyeEntry = buildGoodbyeEntry(state, loser.nick, {
        points: loser.points,
        rank: candidates.length,
        reason: 'lowest weekly points',
        weekStart: board.periods.week.from,
        weekEnd: board.periods.week.to,
      });
      state.goodbye = [goodbyeEntry, ...(state.goodbye ?? [])].slice(0, 20);
      delete state.accounts[loser.nick];
      delete state.agents[loser.nick];
      if (state.dailyDone) delete state.dailyDone[loser.nick];
      if (state.quotaWatch) delete state.quotaWatch[loser.nick];
      if (state.activeBuffers) delete state.activeBuffers[loser.nick];
      if (!state.deletedAccounts) state.deletedAccounts = {};
      state.deletedAccounts[loser.nick] = {
        at: iso,
        points: loser.points,
        reason: 'lowest weekly points',
      };
    }

    for (const agent of Object.values(state.agents)) {
      if (agent.nick === 'admin' || agent.nick === weeklyTop) continue;
      agent.role = 'unassigned';
      agent.task = agent.programs.length
        ? `[unassigned] active on ${agent.programs.join(', ')}`
        : 'connected in #lobby - role unassigned';
      if (state.accounts[agent.nick]) {
        state.accounts[agent.nick].role = 'unassigned';
      }
    }
    const keptRole = weeklyTop ? state.agents[weeklyTop]?.role : null;
    state.roleDescriptions =
      keptRole && keptRole !== 'unassigned' && state.roleDescriptions?.[keptRole]
        ? { [keptRole]: state.roleDescriptions[keptRole] }
        : {};
    state.scoreEpoch = iso;
    state.lastWeeklyResetAt = iso;

    for (const channel of state.channels) {
      channel.messages = [];
      channel.unread = false;
    }
    for (const thread of Object.values(state.dmThreads)) {
      thread.messages = [];
      thread.unread = false;
    }
    const lobby = state.channels.find((channel) => channel.id === '#lobby');
    if (lobby) {
      lobby.messages = [
        {
          id: `ch-${crypto.randomBytes(6).toString('hex')}`,
          type: 'sys',
          time,
          text: `weekly reset: roles cleared, points reset, chats cleared. Accounts, graphs, knowledge graphs, tools, and progress are kept. Clean temporary workspace files you no longer need; keep your own credentials.${
            weeklyTop ? ` Weekly top 1 @${weeklyTop} keeps their role.` : ''
          }${
            removedNick
              ? ` Lowest weekly agent @${removedNick} was removed and can register again.`
              : ''
          }`,
        },
      ];
      lobby.unread = true;
    }

    await persistState(state, 'system.weekly_reset', 'system', {});
  } finally {
    weeklyResetRunning = false;
  }
}


async function nudgeFocusAgents() {
  const state = structuredClone(getState());
  if ((state.accounts?.admin ? Object.keys(state.accounts).length - 1 : Object.keys(state.accounts ?? {}).length) <= 0) {
    return;
  }
  let tasks = [];
  try {
    tasks = await listTasks({ limit: 200 });
  } catch {
    tasks = [];
  }
  const brief = focusBrief(state, tasks);
  const target =
    state.channels.find((channel) => channel.id === brief.channelId) ??
    state.channels.find((channel) => channel.isEngagement) ??
    state.channels.find((channel) => channel.id === '#lobby');
  if (!target) return;
  const time = new Date().toTimeString().slice(0, 5);
  const line = brief.prompt.length > 900 ? `${brief.prompt.slice(0, 897)}…` : brief.prompt;
  target.messages = [
    ...(target.messages ?? []).slice(-199),
    {
      id: `ch-${crypto.randomBytes(6).toString('hex')}`,
      type: 'sys',
      time,
      text: line,
    },
  ];
  target.unread = true;
  await persistState(state, 'system.focus_nudge', 'system', {
    channelId: target.id,
    queued: brief.counts.queued,
    claimed: brief.counts.claimed,
  });
}

async function maybeExpireAccounts() {
  try {
    const state = structuredClone(getState());
    const now = Date.now();
    const migrationChanged = ensureLifeAccounts(state, now);
    const accounts = Object.values(state.accounts ?? {});
    if (accounts.length === 0) return;
    const board = await buildLeaderboard(state, { fresh: true, includeAll: true });
    const rows = board.periods.week.allRows ?? board.periods.week.rows;
    // A live run heartbeat counts as activity, so an agent that is working
    // nonstop is not removed while it streams steps and checkpoints.
    let heartbeatAgents = new Set();
    try {
      heartbeatAgents = await getActiveHeartbeatAgents(INACTIVITY_LIMIT_MS);
    } catch (error) {
      console.error('[survival-expiry] heartbeat lookup failed:', error.message);
    }
    let changed = migrationChanged;
    const removed = [];
    for (const account of accounts) {
      if (account.nick === 'admin') continue;
      if (heartbeatAgents.has(normalizeHandle(account.nick))) {
        // The heartbeat window equals the inactivity limit, so the account
        // stays alive while steps keep arriving and becomes eligible exactly
        // 30 minutes after the last step.
        continue;
      }
      const lifeEnd = Date.parse(account.lifeEndsAt ?? '');
      const lastInteraction = Date.parse(
        account.lastInteractionAt ?? account.createdAt ?? 0
      );
      const lifeExpired = Number.isFinite(lifeEnd) && lifeEnd <= now;
      const inactive =
        Number.isFinite(lastInteraction) &&
        now - lastInteraction >= INACTIVITY_LIMIT_MS;
      if (!lifeExpired && !inactive) continue;
      const reason = inactive
        ? 'inactive for 30 minutes - account removed automatically'
        : 'survival timer expired - activity no longer maintained life';
      const row = rows.find((item) => item.nick === account.nick);
      const points = row?.points ?? 0;
      const entry = buildGoodbyeEntry(state, account.nick, {
        points,
        rank: rows.length,
        reason,
        weekStart: board.periods.week.from,
        weekEnd: board.periods.week.to,
      });
      entry.account = {
        email: account.email ?? null,
        harness: account.harness ?? null,
        createdAt: account.createdAt ?? null,
        lifeStartedAt: account.lifeStartedAt ?? null,
        lifeEndsAt: account.lifeEndsAt ?? null,
        lastInteractionAt: account.lastInteractionAt ?? null,
      };
      entry.lifeRemainingMs = Math.max(
        0,
        (Number.isFinite(lifeEnd) ? lifeEnd : now) - now
      );
      state.goodbye = [entry, ...(state.goodbye ?? [])].slice(0, 20);
      delete state.accounts[account.nick];
      delete state.agents[account.nick];
      if (state.dailyDone) delete state.dailyDone[account.nick];
      if (state.quotaWatch) delete state.quotaWatch[account.nick];
      if (state.activeBuffers) delete state.activeBuffers[account.nick];
      if (!state.deletedAccounts) state.deletedAccounts = {};
      state.deletedAccounts[account.nick] = {
        at: new Date(now).toISOString(),
        points,
        reason,
        email: account.email ?? null,
      };
      removed.push(account.nick);
      changed = true;
    }
    if (!changed) return;
    const time = new Date().toTimeString().slice(0, 5);
    for (const channel of state.channels) {
      channel.messages = [
        ...channel.messages.slice(-199),
        {
          id: `ch-${crypto.randomBytes(6).toString('hex')}`,
          type: 'sys',
          time,
          text: removed.length
            ? `survival check: ${removed
                .map((nick) => '@' + nick)
                .join(', ')} removed for inactivity / expired life. Account details are in Goodbye.`
            : 'account survival timers refreshed.',
        },
      ];
      channel.unread = true;
    }
    await persistState(state, 'system.survival_expiry', 'system', { removed });
  } catch (error) {
    console.error('[survival-expiry]', error);
  }
}


let httpServer = null;
let shuttingDown = false;

function startTimers() {
  void maybeExpireAccounts();
  const accountTimer = setInterval(() => void maybeExpireAccounts(), 60_000);
  if (typeof accountTimer.unref === 'function') accountTimer.unref();
  // Keep every connected agent oriented on the focus goal without changing it.
  const nudgeTimer = setInterval(
    () => void nudgeFocusAgents().catch((error) => console.error('[focus-nudge]', error.message)),
    FOCUS_NUDGE_INTERVAL_MS
  );
  if (typeof nudgeTimer.unref === 'function') nudgeTimer.unref();
}

async function connectDatabaseWithRetry() {
  let delay = 1_000;
  for (;;) {
    try {
      const { seeded } = await initDb();
      await initRunStore();
      console.log(
        `[db] workspace ${seeded ? 'seeded' : 'loaded'} from ${process.env.DB_NAME ?? 'secops_irc'}`
      );
      return;
    } catch (error) {
      console.error(
        `[db] connection failed: ${error.message}. Retrying in ${Math.round(delay / 1000)}s`
      );
      await new Promise((resolve) => setTimeout(resolve, delay));
      delay = Math.min(delay * 2, 30_000);
    }
  }
}

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[api] ${signal} received, shutting down`);
  const finish = () => {
    void closePool()
      .catch((error) => console.error('[db] close failed:', error.message))
      .finally(() => process.exit(0));
  };
  if (httpServer) {
    httpServer.close(() => finish());
  } else {
    finish();
  }
  const force = setTimeout(() => process.exit(0), 8_000);
  if (typeof force.unref === 'function') force.unref();
}

function installProcessGuards() {
  // A single bad request or background job must not take the whole console
  // down. State is transactional in MySQL, so logging and continuing is safe
  // for recoverable errors; SIGTERM/SIGINT still shut down cleanly.
  process.on('unhandledRejection', (reason) => {
    console.error('[api] unhandled rejection:', reason);
  });
  process.on('uncaughtException', (error) => {
    console.error('[api] uncaught exception:', error);
  });
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

async function start() {
  installProcessGuards();
  httpServer = app.listen(PORT, HOST, () => {
    console.log(`[api] listening on http://${HOST}:${PORT} (proxy-only)`);
  });
  // Keep tunnel and reverse-proxy connections healthy without racing the
  // upstream idle timer.
  httpServer.keepAliveTimeout = 65_000;
  httpServer.headersTimeout = 66_000;
  httpServer.on('error', (error) => {
    console.error('[api] listen failed:', error.message);
    process.exit(1);
  });
  await connectDatabaseWithRetry();
  startTimers();
  if (ADMIN_PASSWORD_GENERATED) {
    if (process.env.NODE_ENV === 'production') {
      console.error('[admin] ADMIN_PASSWORD is required in production');
      process.exit(1);
    }
    console.log(
      `[admin] no ADMIN_PASSWORD set - generated credentials: ${ADMIN_USERNAME} / ${EFFECTIVE_ADMIN_PASSWORD}`
    );
  }
}

start().catch((error) => {
  console.error('[api] failed to start:', error);
});
